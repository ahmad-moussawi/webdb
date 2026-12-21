import {
  DbRow,
  TableMeta,
  ColumnMeta,
  DataType,
  ColumnFlag,
  JoinType,
  attachTableMetaHelpers,
} from '../../types/index.js';
import { MAX_IN_LIST_SIZE } from '../../constants.js';
import {
  QueryPlan,
  JoinPlan,
  QueryFilter,
  ComparisonOp,
  SortKey,
  GroupKey,
  AggExpr,
} from '../compiler/compiler.js';
import {
  QueryPlanner,
  resolveQueryPlanner,
  partitionFiltersByTable,
  findIndexOnColumn,
  buildJoinEdges,
  JoinEdge,
} from '../compiler/planner/index.js';
import {
  ExprNode,
  parseExpression,
  evalExprNode,
  evalExprNodeBatch,
  evalComparisonOp,
  isAggregateFunction,
  deriveDefaultAlias,
} from '../compiler/expr_parser.js';
import type {
  QueryBuilder,
  NormalizedSelectField,
  JoinClause,
  ExplainOutput,
  IDatabaseQueryExecutor,
} from '../api/query_builder.js';

const MAX_TOPK_HEAP_ITEMS = 1024;

// ============================================================================
// 1. Safe Row Property & Canonical Key Utilities
// ============================================================================

export function setRowProp(obj: DbRow, key: string, value: any): void {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    obj[key] = value;
  }
}

export function getRowValue(row: DbRow, colRef: string): any {
  if (Object.hasOwn(row, colRef)) return row[colRef];
  if (colRef.startsWith('outer.')) {
    const stripped = colRef.slice('outer.'.length);
    if (Object.hasOwn(row, stripped)) return row[stripped];
  }
  if (colRef.includes('.')) {
    const short = colRef.slice(colRef.lastIndexOf('.') + 1);
    if (Object.hasOwn(row, short)) return row[short];
  }
  return undefined;
}

function uint8ArrayToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Type-safe canonical key encoder for hash joins, GROUP BY buckets, and
 * correlated-subquery memoization. Handles BigInt, Uint8Array, null/undefined,
 * booleans, strings (length-prefixed), and numeric equality (1 === 1n).
 */
export function canonicalValueKey(val: unknown): string {
  if (val === null || val === undefined) return '0:';
  if (typeof val === 'number') {
    return Object.is(val, -0) ? 'n:0' : `n:${String(val)}`;
  }
  if (typeof val === 'bigint') {
    return `n:${val.toString()}`;
  }
  if (typeof val === 'boolean') {
    return val ? 'b:1' : 'b:0';
  }
  if (typeof val === 'string') {
    return `s:${val.length}:${val}`;
  }
  if (val instanceof Uint8Array) {
    return `u:${val.byteLength}:${uint8ArrayToHex(val)}`;
  }
  return `o:${String(val)}`;
}

export function canonicalTupleKey(parts: unknown[]): string {
  let out = '';
  for (let i = 0; i < parts.length; i++) {
    if (i > 0) out += '\x1f';
    out += canonicalValueKey(parts[i]);
  }
  return out;
}

/**
 * SQL-compatible equality: returns false for null/undefined, treats integer
 * number and bigint as equal (e.g. 1 === 1n), and compares Uint8Array by byte.
 */
export function valuesEqualSql(a: unknown, b: unknown): boolean {
  if (a === null || a === undefined || b === null || b === undefined) {
    return false;
  }
  if (a === b) return true;
  if (
    (typeof a === 'number' && typeof b === 'bigint') ||
    (typeof a === 'bigint' && typeof b === 'number')
  ) {
    const num = typeof a === 'number' ? a : (b as number);
    const big = typeof a === 'bigint' ? a : (b as bigint);
    if (!Number.isFinite(num) || !Number.isInteger(num)) return false;
    return BigInt(num) === big;
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  return false;
}

/**
 * Compares two non-null values matching existing WebDB JS/VDBE sort conventions.
 */
export function compareValuesJs(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (
    (typeof a === 'bigint' || typeof a === 'number') &&
    (typeof b === 'bigint' || typeof b === 'number')
  ) {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return Number(a) - Number(b);
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    const minLen = Math.min(a.byteLength, b.byteLength);
    for (let i = 0; i < minLen; i++) {
      if (a[i] !== b[i]) return a[i] - b[i];
    }
    if (a.byteLength !== b.byteLength) return a.byteLength - b.byteLength;
    return 0;
  }
  return String(a).localeCompare(String(b));
}

// ============================================================================
// 2. AST Aggregate Extraction, Rewriting & Streaming Hash Aggregator
// ============================================================================

interface AggSlot {
  key: string;
  sig: string;
  func: string;
  argExpr?: ExprNode;
  colName?: string;
  explicitAliases: string[];
}

interface AggSlotState {
  count: number;
  sum: number;
  bigintSum: bigint;
  isAllBigInt: boolean;
  min: any;
  max: any;
  hasVal: boolean;
}

function serializeExprAst(expr: ExprNode | undefined): string {
  if (!expr) return '*';
  if (expr.type === 'literal') return `l:${canonicalValueKey(expr.value)}`;
  if (expr.type === 'col') return `c:${expr.name.toLowerCase()}`;
  if (expr.type === 'binary') {
    return `b:${expr.op}(${serializeExprAst(expr.left)},${serializeExprAst(expr.right)})`;
  }
  return `f:${expr.name.toLowerCase()}(${expr.args.map(serializeExprAst).join(',')})`;
}

function exprContainsAggregate(expr: ExprNode | undefined): boolean {
  if (!expr) return false;
  if (expr.type === 'fn') {
    if (isAggregateFunction(expr.name)) return true;
    return expr.args.some(exprContainsAggregate);
  }
  if (expr.type === 'binary') {
    return exprContainsAggregate(expr.left) || exprContainsAggregate(expr.right);
  }
  return false;
}

function extractAndRewriteAggregates(
  selectFields: NormalizedSelectField[],
  havingFilters: QueryFilter[],
  orderKeys: SortKey[],
  aggExprs: AggExpr[],
  groupKeys: GroupKey[],
  groupCols: string[],
): {
  slots: AggSlot[];
  groupExprSlots: Map<string, string>;
  selectFields: NormalizedSelectField[];
  havingFilters: QueryFilter[];
  orderKeys: SortKey[];
} {
  const slots: AggSlot[] = [];
  const sigToSlot = new Map<string, AggSlot>();
  const groupExprSlots = new Map<string, string>();
  const G = Math.max(groupKeys.length, groupCols.length);
  for (let i = 0; i < G; i++) {
    const gk = groupKeys[i];
    if (gk?.expr && gk.expr.type !== 'col') {
      groupExprSlots.set(serializeExprAst(gk.expr), `__grp_${i}`);
    } else if (!gk?.expr && groupCols[i] && groupCols[i].includes('(')) {
      try {
        const parsed = parseExpression(groupCols[i]);
        if (parsed.type !== 'col') {
          groupExprSlots.set(serializeExprAst(parsed), `__grp_${i}`);
        }
      } catch {
        // ignore unparseable
      }
    }
  }

  const registerSlot = (
    funcRaw: string,
    argExpr?: ExprNode,
    colName?: string,
    alias?: string,
  ): AggSlot => {
    const func = funcRaw.toLowerCase();
    const isStar =
      (!argExpr && (!colName || colName === '*')) ||
      (argExpr?.type === 'col' && argExpr.name === '*');
    const effectiveArg = isStar
      ? undefined
      : argExpr ?? (colName ? { type: 'col', name: colName } : undefined);
    const sig = `${func}(${serializeExprAst(effectiveArg)})`;
    let slot = sigToSlot.get(sig);
    if (!slot) {
      slot = {
        key: `__agg_${slots.length}`,
        sig,
        func,
        argExpr: effectiveArg,
        colName:
          effectiveArg && effectiveArg.type === 'col'
            ? effectiveArg.name
            : undefined,
        explicitAliases: [],
      };
      slots.push(slot);
      sigToSlot.set(sig, slot);
    }
    if (alias && !slot.explicitAliases.includes(alias)) {
      slot.explicitAliases.push(alias);
    }
    return slot;
  };

  const rewriteExpr = (expr: ExprNode): ExprNode => {
    if (groupExprSlots.size > 0 && expr.type !== 'col') {
      const gKey = groupExprSlots.get(serializeExprAst(expr));
      if (gKey) {
        return { type: 'col', name: gKey };
      }
    }
    if (expr.type === 'fn') {
      if (isAggregateFunction(expr.name)) {
        const arg0 = expr.args[0];
        const slot = registerSlot(expr.name, arg0);
        return { type: 'col', name: slot.key };
      }
      return {
        ...expr,
        args: expr.args.map(rewriteExpr),
      };
    }
    if (expr.type === 'binary') {
      return {
        ...expr,
        left: rewriteExpr(expr.left),
        right: rewriteExpr(expr.right),
      };
    }
    return expr;
  };

  const isRhsExpr = (val: unknown): val is ExprNode | { node: ExprNode } =>
    Boolean(
      typeof val === 'object' &&
        val !== null &&
        !(val instanceof Uint8Array) &&
        !Array.isArray(val) &&
        (('node' in val && typeof (val as any).node === 'object') ||
          ('type' in val &&
            ['literal', 'col', 'binary', 'fn'].includes((val as any).type))),
    );

  // 1. Register explicit aggregates (e.g. .count(), .sum(), .avg())
  for (const agg of aggExprs) {
    const alias =
      agg.alias ?? (agg.colName ? `${agg.func}_${agg.colName}` : agg.func);
    registerSlot(agg.func, agg.expr, agg.colName, alias);
  }

  // 2. Rewrite SELECT fields & build alias lookup map for HAVING / ORDER BY
  const selectAliasExprMap = new Map<string, ExprNode>();
  const rewrittenSelectFields = selectFields.map((f) => {
    if (f.subquery) return f;
    if (f.expr) {
      const needsRewrite =
        exprContainsAggregate(f.expr) ||
        (groupExprSlots.size > 0 &&
          (groupExprSlots.has(serializeExprAst(f.expr)) ||
            f.expr.type !== 'col'));
      if (needsRewrite) {
        const rewritten = rewriteExpr(f.expr);
        selectAliasExprMap.set(f.alias.toLowerCase(), rewritten);
        return {
          ...f,
          expr: rewritten,
          sourceCol: rewritten.type === 'col' ? rewritten.name : undefined,
          fn: rewritten.type === 'fn' ? rewritten.name : undefined,
        };
      }
      selectAliasExprMap.set(f.alias.toLowerCase(), f.expr);
      return f;
    }
    if (!f.expr && typeof f.fn === 'string' && isAggregateFunction(f.fn)) {
      const slot = registerSlot(
        f.fn,
        undefined,
        f.sourceCol && f.sourceCol !== '*' ? f.sourceCol : undefined,
        f.alias,
      );
      const colExpr: ExprNode = { type: 'col', name: slot.key };
      selectAliasExprMap.set(f.alias.toLowerCase(), colExpr);
      return {
        ...f,
        expr: colExpr,
        sourceCol: slot.key,
        fn: undefined,
      };
    }
    if (f.sourceCol) {
      selectAliasExprMap.set(f.alias.toLowerCase(), {
        type: 'col',
        name: f.sourceCol,
      });
    }
    return f;
  });

  const substituteSelectAliases = (expr: ExprNode): ExprNode => {
    if (expr.type === 'col') {
      const mapped = selectAliasExprMap.get(expr.name.toLowerCase());
      return mapped ? { ...mapped } : expr;
    }
    if (expr.type === 'binary') {
      return {
        ...expr,
        left: substituteSelectAliases(expr.left),
        right: substituteSelectAliases(expr.right),
      };
    }
    if (expr.type === 'fn') {
      return { ...expr, args: expr.args.map(substituteSelectAliases) };
    }
    return expr;
  };

  const rewriteFilter = (filter: QueryFilter): QueryFilter => {
    if (filter.type === 'and' || filter.type === 'or') {
      return {
        ...filter,
        children: filter.children?.map(rewriteFilter),
      };
    }
    if (filter.type === 'not' && filter.child) {
      return { ...filter, child: rewriteFilter(filter.child) };
    }
    if (filter.type === 'exists') {
      return filter;
    }
    let expr = filter.expr;
    const colName = filter.colName;
    if (!expr && colName && colName.includes('(')) {
      try {
        expr = parseExpression(colName);
      } catch {
        // leave unparseable as-is
      }
    }
    // Check if HAVING references a SELECT alias (e.g. `having('avg_sal', '>', 80000)` or `having('d', '=', 'Eng')`)
    if (colName && !colName.includes('.') && selectAliasExprMap.has(colName.toLowerCase())) {
      const mapped = selectAliasExprMap.get(colName.toLowerCase())!;
      if (!expr || (expr.type === 'col' && expr.name.toLowerCase() === colName.toLowerCase())) {
        expr = mapped;
      }
    }

    let rewrittenLhs: ExprNode | undefined;
    if (expr) {
      const subExpr = substituteSelectAliases(rewriteExpr(expr));
      if (
        exprContainsAggregate(expr) ||
        groupExprSlots.size > 0 ||
        (colName && selectAliasExprMap.has(colName.toLowerCase())) ||
        serializeExprAst(subExpr) !== serializeExprAst(expr)
      ) {
        rewrittenLhs = subExpr;
      }
    }

    // Also rewrite aggregate/alias expressions on the RHS of HAVING comparisons
    if (filter.type === 'cmp' && isRhsExpr(filter.value)) {
      const rawRhs: ExprNode = 'node' in filter.value ? filter.value.node : filter.value;
      const rewrittenRhs = substituteSelectAliases(rewriteExpr(rawRhs));
      const leftNode: ExprNode =
        rewrittenLhs ?? expr ?? (colName ? { type: 'col', name: colName } : { type: 'literal', value: null });
      const op = filter.op ?? '=';
      return {
        type: 'expr',
        expr: {
          type: 'binary',
          op: op as any,
          left: leftNode,
          right: rewrittenRhs,
        },
      };
    }

    if (rewrittenLhs) {
      if (rewrittenLhs.type === 'col') {
        return { ...filter, colName: rewrittenLhs.name, expr: rewrittenLhs };
      }
      return { ...filter, colName: undefined, expr: rewrittenLhs };
    }
    return filter;
  };

  // 3. Rewrite HAVING filters
  const rewrittenHavingFilters = havingFilters.map(rewriteFilter);

  // 4. Rewrite ORDER BY keys
  const rewrittenOrderKeys = orderKeys.map((k) => {
    let expr = k.expr;
    if (!expr && k.colName && k.colName.includes('(')) {
      try {
        expr = parseExpression(k.colName);
      } catch {
        // leave unparseable as-is
      }
    }
    if (
      expr &&
      (exprContainsAggregate(expr) ||
        (groupExprSlots.size > 0 && groupExprSlots.has(serializeExprAst(expr))))
    ) {
      const rewritten = rewriteExpr(expr);
      return {
        ...k,
        colName: rewritten.type === 'col' ? rewritten.name : undefined,
        expr: rewritten,
      };
    }
    return k;
  });

  return {
    slots,
    groupExprSlots,
    selectFields: rewrittenSelectFields,
    havingFilters: rewrittenHavingFilters,
    orderKeys: rewrittenOrderKeys,
  };
}

function createInitialAggState(): AggSlotState {
  return {
    count: 0,
    sum: 0,
    bigintSum: 0n,
    isAllBigInt: true,
    min: null,
    max: null,
    hasVal: false,
  };
}

function updateAggState(state: AggSlotState, slot: AggSlot, val: any): void {
  if (slot.func === 'count') {
    if (!slot.argExpr || (val !== null && val !== undefined)) {
      state.count++;
    }
    return;
  }
  if (val === null || val === undefined) return;
  if (slot.func === 'sum' || slot.func === 'avg') {
    if (slot.func === 'sum' && state.isAllBigInt && typeof val === 'bigint') {
      state.bigintSum += val;
    } else {
      if (state.isAllBigInt && state.hasVal) {
        state.sum = Number(state.bigintSum);
      }
      state.isAllBigInt = false;
      state.sum += Number(val);
    }
    state.count++;
    state.hasVal = true;
  } else if (slot.func === 'min') {
    if (!state.hasVal || compareValuesJs(val, state.min) < 0) {
      state.min = val;
    }
    state.hasVal = true;
    state.count++;
  } else if (slot.func === 'max') {
    if (!state.hasVal || compareValuesJs(val, state.max) > 0) {
      state.max = val;
    }
    state.hasVal = true;
    state.count++;
  }
}

function finalizeAggState(state: AggSlotState, func: string): any {
  if (func === 'count') return state.count;
  if (!state.hasVal || state.count === 0) return null;
  if (func === 'sum') return state.isAllBigInt ? state.bigintSum : state.sum;
  if (func === 'avg') return state.sum / state.count;
  if (func === 'min') return state.min;
  if (func === 'max') return state.max;
  return null;
}

export interface StreamingAggResult {
  rows: DbRow[];
  selectFields: NormalizedSelectField[];
  havingFilters: QueryFilter[];
  orderKeys: SortKey[];
}

export function performStreamingAggregation(
  rows: DbRow[],
  groupKeys: GroupKey[],
  groupCols: string[],
  aggExprs: AggExpr[],
  selectFields: NormalizedSelectField[],
  havingFilters: QueryFilter[],
  orderKeys: SortKey[],
  getUdf?: (name: string) => any,
): StreamingAggResult {
  const rewritten = extractAndRewriteAggregates(
    selectFields,
    havingFilters,
    orderKeys,
    aggExprs,
    groupKeys,
    groupCols,
  );
  const { slots, groupExprSlots } = rewritten;
  const G = Math.max(groupKeys.length, groupCols.length);
  const udfs = getUdf ? (name: string) => getUdf(name) : undefined;

  const evalGroupOrArg = (row: DbRow, colName?: string, expr?: ExprNode): any => {
    if (colName && !expr) {
      const direct = getRowValue(row, colName);
      if (direct !== undefined) return direct;
    }
    if (expr) {
      if (expr.type === 'col') {
        const direct = getRowValue(row, expr.name);
        if (direct !== undefined) return direct;
      }
      const defAlias = deriveDefaultAlias(expr);
      if (Object.hasOwn(row, defAlias) && row[defAlias] !== undefined) {
        return row[defAlias];
      }
      return evalExprNode(expr, row, udfs);
    }
    if (colName) {
      return getRowValue(row, colName);
    }
    return undefined;
  };

  const buckets = new Map<string, { keyRow: DbRow; states: AggSlotState[] }>();

  const initBucketStates = (): AggSlotState[] => {
    const states = new Array<AggSlotState>(slots.length);
    for (let s = 0; s < slots.length; s++) {
      states[s] = createInitialAggState();
    }
    return states;
  };

  if (G === 0) {
    const globalBucket = { keyRow: {} as DbRow, states: initBucketStates() };
    buckets.set('__global__', globalBucket);
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      for (let s = 0; s < slots.length; s++) {
        const slot = slots[s];
        const val = slot.argExpr
          ? slot.colName
            ? getRowValue(row, slot.colName)
            : evalExprNode(slot.argExpr, row, udfs)
          : undefined;
        updateAggState(globalBucket.states[s], slot, val);
      }
    }
  } else {
    const keyParts = new Array<any>(G);
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      for (let i = 0; i < G; i++) {
        const gk = groupKeys[i];
        const gc = groupCols[i];
        keyParts[i] = evalGroupOrArg(row, gk?.colName ?? gc, gk?.expr);
      }
      const mapKey = canonicalTupleKey(keyParts);
      let bucket = buckets.get(mapKey);
      if (!bucket) {
        const keyRow: DbRow = {};
        for (let i = 0; i < G; i++) {
          const gk = groupKeys[i];
          const gc = groupCols[i];
          const val = keyParts[i] === undefined ? null : keyParts[i];
          const isPlainCol = !gk?.expr || gk.expr.type === 'col';
          const colKey =
            gk?.colName ?? (gk?.expr ? deriveDefaultAlias(gk.expr) : gc);
          if (colKey) {
            setRowProp(keyRow, colKey, val);
            if (isPlainCol && colKey.includes('.')) {
              const short = colKey.slice(colKey.lastIndexOf('.') + 1);
              if (!Object.hasOwn(keyRow, short)) {
                setRowProp(keyRow, short, val);
              }
            }
          }
          if (gc && !Object.hasOwn(keyRow, gc)) {
            setRowProp(keyRow, gc, val);
          }
          if (groupExprSlots.size > 0) {
            const grpExpr = gk?.expr;
            if (grpExpr && grpExpr.type !== 'col') {
              const gKey = groupExprSlots.get(serializeExprAst(grpExpr));
              if (gKey) setRowProp(keyRow, gKey, val);
            } else if (gc && gc.includes('(')) {
              setRowProp(keyRow, `__grp_${i}`, val);
            }
          }
        }
        bucket = { keyRow, states: initBucketStates() };
        buckets.set(mapKey, bucket);
      }
      for (let s = 0; s < slots.length; s++) {
        const slot = slots[s];
        const val = slot.argExpr
          ? slot.colName
            ? getRowValue(row, slot.colName)
            : evalExprNode(slot.argExpr, row, udfs)
          : undefined;
        updateAggState(bucket.states[s], slot, val);
      }
    }
  }

  const outRows: DbRow[] = [];
  for (const { keyRow, states } of buckets.values()) {
    const outRow: DbRow = { ...keyRow };
    for (let s = 0; s < slots.length; s++) {
      const slot = slots[s];
      const val = finalizeAggState(states[s], slot.func);
      setRowProp(outRow, slot.key, val);
      for (const alias of slot.explicitAliases) {
        setRowProp(outRow, alias, val);
      }
    }
    outRows.push(outRow);
  }

  return {
    rows: outRows,
    selectFields: rewritten.selectFields,
    havingFilters: rewritten.havingFilters,
    orderKeys: rewritten.orderKeys,
  };
}

// ============================================================================
// 3. Pre-Keyed Sort & Bounded Top-K Heap
// ============================================================================

export function sortRowsPreKeyed(
  rows: DbRow[],
  orderKeys: SortKey[],
  selectFields: NormalizedSelectField[],
  computedCols?: Map<string, any[]>,
  getUdf?: (name: string) => any,
  limitCount?: number | null,
  offsetCount?: number | null,
): { rows: DbRow[]; indices: number[] } {
  const n = rows.length;
  if (n <= 1 || orderKeys.length === 0) {
    const start = offsetCount !== null && offsetCount !== undefined && offsetCount > 0 ? offsetCount : 0;
    const end =
      limitCount !== null && limitCount !== undefined && limitCount >= 0
        ? start + limitCount
        : n;
    const slicedRows = rows.slice(start, end);
    const indices: number[] = [];
    for (let i = start; i < Math.min(end, n); i++) {
      indices.push(i);
    }
    return { rows: slicedRows, indices };
  }

  const udfs = getUdf ? (name: string) => getUdf(name)?.call : undefined;
  const numKeys = orderKeys.length;
  const directions = new Int8Array(numKeys);
  const nullsFirstFlags = new Uint8Array(numKeys);

  // Build one extractor closure per SortKey (O(K), not O(N log N))
  const extractors: Array<(row: DbRow, idx: number) => any> = new Array(numKeys);
  const sampleRow = rows[0];
  const sampleKeys = Object.keys(sampleRow);
  const sampleKeyLowerMap = new Map<string, string>();
  for (const sk of sampleKeys) {
    const lower = sk.toLowerCase();
    if (!sampleKeyLowerMap.has(lower)) {
      sampleKeyLowerMap.set(lower, sk);
    }
  }

  for (let ki = 0; ki < numKeys; ki++) {
    const k = orderKeys[ki];
    directions[ki] = k.direction === 'desc' ? -1 : 1;
    nullsFirstFlags[ki] =
      k.nullOrder === 'nulls_first'
        ? 1
        : k.nullOrder === 'nulls_last'
          ? 0
          : k.direction !== 'desc'
            ? 1
            : 0;

    const rawKey = k.colName ?? (k.expr ? deriveDefaultAlias(k.expr) : undefined);
    if (!rawKey) {
      extractors[ki] = k.expr
        ? (row) => evalExprNode(k.expr!, row, udfs)
        : () => undefined;
      continue;
    }

    const shortCol = rawKey.includes('.')
      ? rawKey.slice(rawKey.lastIndexOf('.') + 1)
      : rawKey;
    const isQualified = rawKey.includes('.');
    const rawLower = rawKey.toLowerCase();
    const shortLower = shortCol.toLowerCase();

    // Only match SELECT aliases when ORDER BY is unqualified (or matches the alias verbatim)
    const matchingSelectField = selectFields.find((f) => {
      const aLower = f.alias.toLowerCase();
      const sLower = f.sourceCol?.toLowerCase();
      const sShort =
        sLower && sLower.includes('.')
          ? sLower.slice(sLower.lastIndexOf('.') + 1)
          : sLower;
      if (isQualified) {
        return aLower === rawLower || sLower === rawLower;
      }
      return (
        aLower === rawLower ||
        aLower === shortLower ||
        sLower === rawLower ||
        sLower === shortLower ||
        sShort === shortLower
      );
    });

    if (matchingSelectField && computedCols?.has(matchingSelectField.alias)) {
      const colArr = computedCols.get(matchingSelectField.alias)!;
      extractors[ki] = (_row, idx) => colArr[idx];
      continue;
    }
    if (computedCols?.has(rawKey)) {
      const colArr = computedCols.get(rawKey)!;
      extractors[ki] = (_row, idx) => colArr[idx];
      continue;
    }
    if (matchingSelectField && matchingSelectField.subquery) {
      const alias = matchingSelectField.alias;
      extractors[ki] = (row) => row[alias];
      continue;
    }

    const exactSampleKey = sampleKeyLowerMap.get(rawLower) ?? (isQualified ? undefined : sampleKeyLowerMap.get(shortLower));
    const sortAlias = `__sort_${rawKey}`;
    const sortShortAlias = `__sort_${shortCol}`;
    const fieldAlias = matchingSelectField?.alias;
    const fieldSourceRef =
      matchingSelectField?.sourceCol ??
      (matchingSelectField?.expr?.type === 'col'
        ? matchingSelectField.expr.name
        : undefined);

    extractors[ki] = (row) => {
      if (Object.hasOwn(row, rawKey) && row[rawKey] !== undefined) return row[rawKey];
      if (!isQualified && Object.hasOwn(row, shortCol) && row[shortCol] !== undefined) return row[shortCol];
      if (exactSampleKey && Object.hasOwn(row, exactSampleKey) && row[exactSampleKey] !== undefined) {
        return row[exactSampleKey];
      }
      if (isQualified) {
        if (Object.hasOwn(row, shortCol) && row[shortCol] !== undefined) return row[shortCol];
        if (fieldAlias && Object.hasOwn(row, fieldAlias) && row[fieldAlias] !== undefined) {
          return row[fieldAlias];
        }
      } else {
        if (fieldAlias && Object.hasOwn(row, fieldAlias) && row[fieldAlias] !== undefined) {
          return row[fieldAlias];
        }
        if (fieldSourceRef) {
          const srcVal = getRowValue(row, fieldSourceRef);
          if (srcVal !== undefined) return srcVal;
        }
      }
      if (Object.hasOwn(row, sortAlias) && row[sortAlias] !== undefined) return row[sortAlias];
      if (Object.hasOwn(row, sortShortAlias) && row[sortShortAlias] !== undefined) return row[sortShortAlias];
      if (k.expr) return evalExprNode(k.expr, row, udfs);
      return undefined;
    };
  }

  const hasLimit = limitCount !== null && limitCount !== undefined && limitCount >= 0;
  if (hasLimit && limitCount === 0) {
    return { rows: [], indices: [] };
  }

  // Pre-extract key tuples once per row (Schwartzian transform)
  const keysByRow = new Array<any[]>(n);
  for (let i = 0; i < n; i++) {
    const row = rows[i];
    const tuple = new Array<any>(numKeys);
    for (let ki = 0; ki < numKeys; ki++) {
      tuple[ki] = extractors[ki](row, i);
    }
    keysByRow[i] = tuple;
  }

  const compareIndices = (idxA: number, idxB: number): number => {
    const ka = keysByRow[idxA];
    const kb = keysByRow[idxB];
    for (let ki = 0; ki < numKeys; ki++) {
      const va = ka[ki];
      const vb = kb[ki];
      const aNull = va === null || va === undefined;
      const bNull = vb === null || vb === undefined;
      if (aNull && bNull) continue;
      if (aNull) return nullsFirstFlags[ki] ? -1 : 1;
      if (bNull) return nullsFirstFlags[ki] ? 1 : -1;
      const cmp = compareValuesJs(va, vb);
      if (cmp !== 0) return cmp * directions[ki];
    }
    return idxA - idxB; // keep sort stable
  };

  const start = offsetCount !== null && offsetCount !== undefined && offsetCount > 0 ? offsetCount : 0;
  const topK = hasLimit ? start + limitCount! : n;

  let sortedIndices: number[];

  if (hasLimit && topK > 0 && topK <= MAX_TOPK_HEAP_ITEMS && topK * 2 < n) {
    // Bounded max-heap of size topK: root holds the worst element among kept items
    const heap = new Array<number>(topK);
    for (let i = 0; i < topK; i++) heap[i] = i;

    const siftDown = (root: number, size: number): void => {
      let cur = root;
      while (true) {
        let worst = cur;
        const left = (cur << 1) + 1;
        const right = left + 1;
        if (left < size && compareIndices(heap[left], heap[worst]) > 0) {
          worst = left;
        }
        if (right < size && compareIndices(heap[right], heap[worst]) > 0) {
          worst = right;
        }
        if (worst === cur) break;
        const tmp = heap[cur];
        heap[cur] = heap[worst];
        heap[worst] = tmp;
        cur = worst;
      }
    };

    for (let i = (topK >> 1) - 1; i >= 0; i--) {
      siftDown(i, topK);
    }
    for (let i = topK; i < n; i++) {
      if (compareIndices(i, heap[0]) < 0) {
        heap[0] = i;
        siftDown(0, topK);
      }
    }
    heap.sort(compareIndices);
    sortedIndices = heap;
  } else {
    sortedIndices = new Array<number>(n);
    for (let i = 0; i < n; i++) sortedIndices[i] = i;
    sortedIndices.sort(compareIndices);
  }

  const end = hasLimit ? Math.min(topK, sortedIndices.length) : sortedIndices.length;
  const finalIndices = sortedIndices.slice(start, end);
  const outRows = new Array<DbRow>(finalIndices.length);
  for (let i = 0; i < finalIndices.length; i++) {
    outRows[i] = rows[finalIndices[i]];
  }
  return { rows: outRows, indices: finalIndices };
}

// ============================================================================
// 4. Schema-Safe Projection
// ============================================================================

export function projectRowsSafe(
  rows: DbRow[],
  selectFields: NormalizedSelectField[],
  aggExprs: AggExpr[],
  computedCols?: Map<string, any[]>,
  rowIndices?: number[],
  getUdf?: (name: string) => any,
  exprCache?: WeakMap<DbRow, Map<string, any>>,
  alreadyProjectedByVdbe: boolean = false,
): DbRow[] {
  const n = rows.length;
  if (n === 0) return rows;

  const explicitAggs = aggExprs.filter((a) => !a.fromHaving);
  const explicitAggNames = explicitAggs.map(
    (a) => a.alias ?? (a.colName ? `${a.func}_${a.colName}` : a.func),
  );

  // Fast check: only safe when VDBE already projected exact unrenamed pass-through columns
  const isUnrenamedPassThrough = (f: NormalizedSelectField): boolean => {
    if (f.subquery) return false;
    if (f.expr && f.expr.type !== 'col') return false;
    const src = f.sourceCol ?? (f.expr?.type === 'col' ? f.expr.name : undefined);
    return src === f.alias;
  };
  if (
    alreadyProjectedByVdbe &&
    explicitAggNames.length === 0 &&
    (!computedCols || computedCols.size === 0) &&
    selectFields.length > 0 &&
    selectFields.every(isUnrenamedPassThrough)
  ) {
    const first = rows[0];
    const firstKeys = Object.keys(first);
    if (
      firstKeys.length === selectFields.length &&
      selectFields.every((f) => Object.hasOwn(first, f.alias))
    ) {
      return rows;
    }
  }

  const udfs = getUdf ? (name: string) => getUdf(name) : undefined;
  const localComputed = new Map<string, any[]>();
  const sampleRow = rows[0];

  for (const field of selectFields) {
    if (field.subquery) continue;
    if (computedCols?.has(field.alias)) {
      localComputed.set(field.alias, computedCols.get(field.alias)!);
    } else if (field.expr && field.expr.type !== 'col') {
      const defAlias = deriveDefaultAlias(field.expr);
      const vdbeHasIt =
        alreadyProjectedByVdbe &&
        ((Object.hasOwn(sampleRow, field.alias) && sampleRow[field.alias] !== undefined) ||
          (Object.hasOwn(sampleRow, defAlias) && sampleRow[defAlias] !== undefined));
      if (!vdbeHasIt) {
        localComputed.set(
          field.alias,
          evalExprNodeBatch(field.expr, rows, udfs, 128, exprCache),
        );
      }
    }
  }

  const outRows = new Array<DbRow>(n);
  const numFields = selectFields.length;

  for (let i = 0; i < n; i++) {
    const row = rows[i];
    const origIdx = rowIndices ? rowIndices[i] : i;
    const obj: DbRow = {};

    for (let j = 0; j < numFields; j++) {
      const f = selectFields[j];
      if (f.subquery) {
        setRowProp(obj, f.alias, Object.hasOwn(row, f.alias) ? row[f.alias] : null);
      } else if (localComputed.has(f.alias)) {
        const arr = localComputed.get(f.alias)!;
        const val = computedCols?.has(f.alias) ? arr[origIdx] : arr[i];
        setRowProp(obj, f.alias, val === undefined ? null : val);
      } else if (f.expr && f.expr.type === 'col') {
        let val = getRowValue(row, f.expr.name);
        if (val === undefined && Object.hasOwn(row, f.alias)) {
          val = row[f.alias];
        }
        setRowProp(obj, f.alias, val === undefined ? null : val);
      } else {
        const defAlias = f.expr ? deriveDefaultAlias(f.expr) : undefined;
        let val = Object.hasOwn(row, f.alias) ? row[f.alias] : undefined;
        if (val === undefined && defAlias !== undefined) {
          val = getRowValue(row, defAlias);
        }
        if (val === undefined && f.sourceCol) {
          val = getRowValue(row, f.sourceCol);
        }
        setRowProp(obj, f.alias, val === undefined ? null : val);
      }
    }

    for (let k = 0; k < explicitAggNames.length; k++) {
      const aName = explicitAggNames[k];
      if (!Object.hasOwn(obj, aName) && Object.hasOwn(row, aName)) {
        setRowProp(obj, aName, row[aName]);
      }
    }

    outRows[i] = obj;
  }

  return outRows;
}

function stripInternalAggKeys(
  rows: DbRow[],
  groupKeys: GroupKey[],
  groupCols: string[],
  aggExprs: AggExpr[],
): DbRow[] {
  if (rows.length === 0) return rows;
  const expectedKeys: string[] = [];
  const seen = new Set<string>();
  const addKey = (k: string | undefined) => {
    if (k && !seen.has(k)) {
      seen.add(k);
      expectedKeys.push(k);
    }
  };
  const G = Math.max(groupKeys.length, groupCols.length);
  for (let i = 0; i < G; i++) {
    const gk = groupKeys[i];
    const gc = groupCols[i];
    addKey(gk?.colName ?? (gk?.expr ? deriveDefaultAlias(gk.expr) : gc));
  }
  for (const a of aggExprs) {
    if (a.fromHaving) continue;
    addKey(a.alias ?? (a.colName ? `${a.func}_${a.colName}` : a.func));
  }

  const out = new Array<DbRow>(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const obj: DbRow = {};
    if (expectedKeys.length > 0) {
      for (let k = 0; k < expectedKeys.length; k++) {
        const key = expectedKeys[k];
        if (Object.hasOwn(r, key)) {
          setRowProp(obj, key, r[key]);
        }
      }
    } else {
      for (const [k, v] of Object.entries(r)) {
        if (k.startsWith('__agg_') || k.startsWith('__grp_') || k.startsWith('__sort_')) {
          continue;
        }
        setRowProp(obj, k, v);
      }
    }
    out[i] = obj;
  }
  return out;
}

function normalizeWildcardJoinRows(
  rows: DbRow[],
  tables: TableMeta[],
): DbRow[] {
  if (rows.length === 0) return rows;
  const colCounts = new Map<string, number>();
  for (const t of tables) {
    for (const c of t.columns) {
      const lower = c.name.toLowerCase();
      colCounts.set(lower, (colCounts.get(lower) ?? 0) + 1);
    }
  }
  const outRows = new Array<DbRow>(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const obj: DbRow = {};
    for (const t of tables) {
      for (const c of t.columns) {
        const isDup = (colCounts.get(c.name.toLowerCase()) ?? 0) > 1;
        const qualKey = `${t.name}.${c.name}`;
        const val = Object.hasOwn(r, qualKey)
          ? r[qualKey]
          : Object.hasOwn(r, c.name)
            ? r[c.name]
            : null;
        const outKey = isDup ? qualKey : c.name;
        setRowProp(obj, outKey, val);
      }
    }
    outRows[i] = obj;
  }
  return outRows;
}

// ============================================================================
// 5. Unified JS Post-Processing Pipeline
// ============================================================================

export interface JsPostPipelineInput {
  rows: DbRow[];
  selectFields: NormalizedSelectField[];
  groupKeys: GroupKey[];
  groupCols: string[];
  aggExprs: AggExpr[];
  havingFilters: QueryFilter[];
  orderKeys: SortKey[];
  limitCount: number | null;
  offsetCount: number | null;
  needsAggregation: boolean;
  needsHaving: boolean;
  needsSort: boolean;
  needsSlice: boolean;
  hasSelectSubqueries: boolean;
  attachSelectSubqueries: (rows: DbRow[]) => Promise<void>;
  evalFiltersOnRows: (
    rows: DbRow[],
    filters: QueryFilter[],
    exprCache?: WeakMap<DbRow, Map<string, any>>,
  ) => Promise<DbRow[]>;
  getUdf?: (name: string) => any;
  exprCache?: WeakMap<DbRow, Map<string, any>>;
  wildcardTables?: TableMeta[];
  alreadyProjectedByVdbe?: boolean;
}

export function doesOrderByReferenceSelectSubquery(
  orderKeys: SortKey[],
  selectFields: NormalizedSelectField[],
): boolean {
  if (orderKeys.length === 0) return false;
  const subAliases = new Set<string>();
  for (const f of selectFields) {
    if (f.subquery) subAliases.add(f.alias.toLowerCase());
  }
  if (subAliases.size === 0) return false;
  return orderKeys.some((k) => {
    const raw = k.colName ?? (k.expr ? deriveDefaultAlias(k.expr) : undefined);
    return raw ? subAliases.has(raw.toLowerCase()) : false;
  });
}

export async function runJsPostPipeline(
  input: JsPostPipelineInput,
): Promise<DbRow[]> {
  let rows = input.rows;
  let activeSelectFields = input.selectFields;
  let activeHavingFilters = input.havingFilters;
  let activeOrderKeys = input.orderKeys;
  const exprCache = input.exprCache ?? new WeakMap<DbRow, Map<string, any>>();
  const udfs = input.getUdf ? (name: string) => input.getUdf!(name) : undefined;

  // Stage 1: Streaming Hash Aggregation with AST aggregate rewriting
  if (input.needsAggregation) {
    const aggRes = performStreamingAggregation(
      rows,
      input.groupKeys,
      input.groupCols,
      input.aggExprs,
      activeSelectFields,
      activeHavingFilters,
      activeOrderKeys,
      input.getUdf,
    );
    rows = aggRes.rows;
    activeSelectFields = aggRes.selectFields;
    activeHavingFilters = aggRes.havingFilters;
    activeOrderKeys = aggRes.orderKeys;
  }

  // Stage 2: HAVING
  if (input.needsHaving && activeHavingFilters.length > 0 && rows.length > 0) {
    rows = await input.evalFiltersOnRows(rows, activeHavingFilters, exprCache);
  }

  // Stage 3/4: If ORDER BY references a SELECT scalar subquery alias, evaluate BEFORE sort
  const sortUsesSubquery =
    input.hasSelectSubqueries &&
    doesOrderByReferenceSelectSubquery(activeOrderKeys, activeSelectFields);
  if (sortUsesSubquery && rows.length > 0) {
    await input.attachSelectSubqueries(rows);
  }

  // Stage 5: Evaluate non-subquery computed SELECT fields into a side map (zero row mutation)
  // Skip expressions already materialized by VDBE when `alreadyProjectedByVdbe` is true.
  const computedCols = new Map<string, any[]>();
  if (activeSelectFields.length > 0 && rows.length > 0) {
    const sampleRow = rows[0];
    for (const f of activeSelectFields) {
      if (!f.subquery && f.expr && f.expr.type !== 'col') {
        if (input.alreadyProjectedByVdbe === true) {
          if (Object.hasOwn(sampleRow, f.alias)) continue;
          const defAlias = deriveDefaultAlias(f.expr);
          if (Object.hasOwn(sampleRow, defAlias)) continue;
        }
        computedCols.set(
          f.alias,
          evalExprNodeBatch(f.expr, rows, udfs, 128, exprCache),
        );
      }
    }
  }

  // Stage 6: Pre-keyed Sort (with Top-K heap) + Slice
  let rowIndices: number[] | undefined;
  if (input.needsSort && activeOrderKeys.length > 0) {
    const sorted = sortRowsPreKeyed(
      rows,
      activeOrderKeys,
      activeSelectFields,
      computedCols,
      input.getUdf,
      input.needsSlice ? input.limitCount : null,
      input.needsSlice ? input.offsetCount : null,
    );
    rows = sorted.rows;
    rowIndices = sorted.indices;
  } else if (input.needsSlice) {
    const start =
      input.offsetCount !== null && input.offsetCount > 0 ? input.offsetCount : 0;
    const end =
      input.limitCount !== null && input.limitCount >= 0
        ? start + input.limitCount
        : rows.length;
    if (start > 0 || end < rows.length) {
      rows = rows.slice(start, end);
      if (computedCols.size > 0) {
        rowIndices = [];
        for (let i = start; i < Math.min(end, start + rows.length); i++) {
          rowIndices.push(i);
        }
      }
    }
  }

  // Stage 7: Attach remaining SELECT scalar subqueries ONLY on surviving post-LIMIT rows
  if (input.hasSelectSubqueries && !sortUsesSubquery && rows.length > 0) {
    await input.attachSelectSubqueries(rows);
  }

  // Stage 8: Schema-safe Projection (or wildcard join key normalization / internal key cleanup)
  if (activeSelectFields.length > 0) {
    rows = projectRowsSafe(
      rows,
      activeSelectFields,
      input.aggExprs,
      computedCols,
      rowIndices,
      input.getUdf,
      exprCache,
      input.alreadyProjectedByVdbe === true,
    );
  } else if (input.needsAggregation) {
    rows = stripInternalAggKeys(
      rows,
      input.groupKeys,
      input.groupCols,
      input.aggExprs,
    );
  } else if (input.wildcardTables && input.wildcardTables.length > 0) {
    rows = normalizeWildcardJoinRows(rows, input.wildcardTables);
  }

  return rows;
}

// ============================================================================
// 6. Virtual TableMeta & Planner-Driven Hybrid Join Executor
// ============================================================================

function makeVirtualColumn(name: string): ColumnMeta {
  return {
    name,
    type: DataType.TEXT,
    flags: ColumnFlag.NONE,
    colOffset: 0,
  };
}

export async function buildDerivedTableMeta(
  alias: string,
  sub: QueryBuilder,
  rows: DbRow[] | null,
  db: IDatabaseQueryExecutor,
  estimatedRows?: number,
): Promise<TableMeta> {
  const colNames = new Set<string>();
  const selectFields = sub.getSelectFields();

  if (selectFields.length > 0) {
    for (const f of selectFields) {
      colNames.add(f.alias);
    }
  } else if (rows && rows.length > 0) {
    for (const k of Object.keys(rows[0])) {
      if (!k.startsWith('__')) {
        colNames.add(k);
      }
    }
  } else if (
    sub.getAggregates().length > 0 ||
    (sub.getGroupCols?.().length ?? 0) > 0 ||
    (sub.getGroupKeys?.().length ?? 0) > 0
  ) {
    const gKeys = sub.getGroupKeys?.() ?? [];
    const gCols = sub.getGroupCols?.() ?? [];
    const G = Math.max(gKeys.length, gCols.length);
    for (let i = 0; i < G; i++) {
      const name =
        gKeys[i]?.colName ??
        (gKeys[i]?.expr ? deriveDefaultAlias(gKeys[i].expr!) : gCols[i]);
      if (name) colNames.add(name);
    }
    for (const agg of sub.getAggregates()) {
      const aggName =
        agg.alias ?? (agg.colName ? `${agg.func}_${agg.colName}` : agg.func);
      colNames.add(aggName);
    }
  } else {
    const innerSub = sub.getSourceSubquery();
    if (innerSub) {
      const innerMeta = await buildDerivedTableMeta(
        sub.getTableName(),
        innerSub,
        null,
        db,
      );
      for (const c of innerMeta.columns) {
        colNames.add(c.name);
      }
    } else if (db.getTable && sub.getTableName() !== '__subquery__') {
      try {
        const baseMeta = await db.getTable(sub.getTableName());
        for (const c of baseMeta.columns) {
          colNames.add(c.name);
        }
      } catch {
        // leave empty if table metadata unavailable
      }
    }
    for (const j of sub.getJoins()) {
      if (j.subquery) {
        const jMeta = await buildDerivedTableMeta(j.table, j.subquery, null, db);
        for (const c of jMeta.columns) {
          colNames.add(c.name);
        }
      } else if (db.getTable) {
        try {
          const jBase = await db.getTable(j.table);
          for (const c of jBase.columns) {
            colNames.add(c.name);
          }
        } catch {
          // ignore
        }
      }
    }
  }

  const columns = Array.from(colNames).map(makeVirtualColumn);
  return attachTableMetaHelpers({
    tableId: 0,
    columnCount: columns.length,
    flags: 0,
    rootPageId: 0,
    colCatalogPageId: 0,
    name: alias,
    columns,
    primaryKey: [],
    indexes: [],
    rowCountEstimate: Math.max(1, rows ? rows.length : estimatedRows ?? 10),
    autoIncNext: 0n,
  });
}

function tagTableRows(
  rows: DbRow[],
  table: TableMeta,
  isDerived: boolean,
): DbRow[] {
  const tblName = table.name;
  const shouldQualify = Boolean(tblName);
  const out = new Array<DbRow>(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const src = rows[i];
    const tagged: DbRow = {};
    for (const [k, v] of Object.entries(src)) {
      if (k.startsWith('__agg_') || k.startsWith('__grp_') || k.startsWith('__sort_')) {
        continue;
      }
      setRowProp(tagged, k, v);
      if (shouldQualify && (!k.includes('.') || isDerived)) {
        const qual = k.includes('.') ? k : `${tblName}.${k}`;
        if (!Object.hasOwn(tagged, qual)) {
          setRowProp(tagged, qual, v);
        }
      }
    }
    out[i] = tagged;
  }
  return out;
}

function mergeJoinedRows(
  leftRow: DbRow,
  rightRow: DbRow | null,
  rightTable: TableMeta,
): DbRow {
  const merged: DbRow = { ...leftRow };
  const tblName = rightTable.name;
  const qualify = Boolean(tblName);

  if (rightRow === null) {
    for (const c of rightTable.columns) {
      if (qualify) {
        setRowProp(merged, `${tblName}.${c.name}`, null);
      }
      if (!Object.hasOwn(merged, c.name)) {
        setRowProp(merged, c.name, null);
      }
    }
    return merged;
  }

  for (const [k, v] of Object.entries(rightRow)) {
    if (k.startsWith('__agg_') || k.startsWith('__grp_') || k.startsWith('__sort_')) {
      continue;
    }
    if (qualify && !k.includes('.')) {
      setRowProp(merged, `${tblName}.${k}`, v);
    } else if (k.includes('.')) {
      setRowProp(merged, k, v);
    }
    if (!Object.hasOwn(merged, k)) {
      setRowProp(merged, k, v);
    }
  }
  return merged;
}

export interface HybridSourceSpec {
  tableName: string;
  sourceSubquery?: QueryBuilder;
  joins: JoinClause[];
  uncorrelatedFilters: QueryFilter[];
  correlatedFilters: QueryFilter[];
  selectFields: NormalizedSelectField[];
  groupKeys: GroupKey[];
  groupCols: string[];
  aggExprs: AggExpr[];
  havingFilters: QueryFilter[];
  orderKeys: SortKey[];
  limitCount: number | null;
  offsetCount: number | null;
  planner?: QueryPlanner;
  hasSelectSubqueries: boolean;
  attachSelectSubqueries: (rows: DbRow[]) => Promise<void>;
  evalFiltersOnRows: (
    rows: DbRow[],
    filters: QueryFilter[],
    exprCache?: WeakMap<DbRow, Map<string, any>>,
  ) => Promise<DbRow[]>;
  getUdf?: (name: string) => any;
}

export async function executeHybridPlan(
  db: IDatabaseQueryExecutor,
  spec: HybridSourceSpec,
): Promise<DbRow[]> {
  const derivedRowsByTable = new Map<TableMeta, DbRow[]>();
  const origIdxByTable = new Map<TableMeta, number>();
  const originalTables: TableMeta[] = [];

  // 1. Materialize derived sources and fetch real TableMeta for base tables
  if (spec.sourceSubquery) {
    const rows = await spec.sourceSubquery.clone(db).toArray();
    const alias = spec.tableName || '__subquery__';
    const tblMeta = await buildDerivedTableMeta(
      alias,
      spec.sourceSubquery,
      rows,
      db,
    );
    derivedRowsByTable.set(tblMeta, rows);
    origIdxByTable.set(tblMeta, originalTables.length);
    originalTables.push(tblMeta);
  } else {
    if (!db.getTable) {
      throw new Error('Database executor does not support getTable for hybrid joins');
    }
    const tblMeta = await db.getTable(spec.tableName);
    origIdxByTable.set(tblMeta, originalTables.length);
    originalTables.push(tblMeta);
  }

  const joinPlans: JoinPlan[] = [];
  for (let i = 0; i < spec.joins.length; i++) {
    const j = spec.joins[i];
    let tblMeta: TableMeta;
    if (j.subquery) {
      const rows = await j.subquery.clone(db).toArray();
      tblMeta = await buildDerivedTableMeta(j.table, j.subquery, rows, db);
      derivedRowsByTable.set(tblMeta, rows);
    } else {
      if (!db.getTable) {
        throw new Error('Database executor does not support getTable for hybrid joins');
      }
      tblMeta = await db.getTable(j.table);
    }
    origIdxByTable.set(tblMeta, originalTables.length);
    originalTables.push(tblMeta);
    joinPlans.push({
      type: j.type,
      table: tblMeta,
      cursor: i + 1,
      leftCol: j.leftCol,
      op: j.op,
      rightCol: j.rightCol,
    });
  }

  // 2. Run WebDB's existing QueryPlanner over [realTables..., derivedTables...]
  const hybridPlan: QueryPlan = {
    table: originalTables[0],
    joinedTables: joinPlans.length > 0 ? joinPlans : undefined,
    filters: spec.uncorrelatedFilters,
    orderBy: spec.orderKeys.length > 0 ? spec.orderKeys : undefined,
    groupBy:
      spec.groupKeys.length > 0
        ? spec.groupKeys
        : spec.groupCols.length > 0
          ? spec.groupCols
          : undefined,
    aggregates: spec.aggExprs.length > 0 ? spec.aggExprs : undefined,
    having: spec.havingFilters.length > 0 ? spec.havingFilters : undefined,
    planner: spec.planner ?? db.getPlanner?.(),
  };

  const activePlanner = resolveQueryPlanner(hybridPlan.planner);
  const opt = activePlanner.optimize(hybridPlan);
  const { edges: allJoinEdges } = buildJoinEdges(hybridPlan, originalTables);

  const hasAggsOrGrouping =
    spec.aggExprs.length > 0 ||
    spec.groupKeys.length > 0 ||
    spec.groupCols.length > 0;
  const isGlobalAgg =
    hasAggsOrGrouping &&
    spec.groupKeys.length === 0 &&
    spec.groupCols.length === 0;

  const exprCache = new WeakMap<DbRow, Map<string, any>>();

  const finishPipeline = (rows: DbRow[]) =>
    runJsPostPipeline({
      rows,
      selectFields: spec.selectFields,
      groupKeys: spec.groupKeys,
      groupCols: spec.groupCols,
      aggExprs: spec.aggExprs,
      havingFilters: spec.havingFilters,
      orderKeys: spec.orderKeys,
      limitCount: spec.limitCount,
      offsetCount: spec.offsetCount,
      needsAggregation: hasAggsOrGrouping,
      needsHaving: spec.havingFilters.length > 0,
      needsSort: spec.orderKeys.length > 0,
      needsSlice: true,
      hasSelectSubqueries: spec.hasSelectSubqueries,
      attachSelectSubqueries: spec.attachSelectSubqueries,
      evalFiltersOnRows: spec.evalFiltersOnRows,
      getUdf: spec.getUdf,
      exprCache,
      wildcardTables: originalTables,
      alreadyProjectedByVdbe: false,
    });

  if (opt.isAlwaysFalse) {
    return isGlobalAgg ? finishPipeline([]) : [];
  }

  const allTopConjs: QueryFilter[] = [];
  const flattenAnd = (f: QueryFilter) => {
    if (f.type === 'and' && f.children) {
      for (const c of f.children) flattenAnd(c);
    } else {
      allTopConjs.push(f);
    }
  };
  for (const f of opt.plan.filters ?? []) {
    flattenAnd(f);
  }
  const pushableCandidates: QueryFilter[] = [];
  const deferredFilters: QueryFilter[] = [];
  for (const f of allTopConjs) {
    if ((f.type === 'cmp' || f.type === 'in' || f.type === 'null') && !f.expr) {
      pushableCandidates.push(f);
    } else {
      deferredFilters.push(f);
    }
  }
  const partitioned = partitionFiltersByTable(pushableCandidates, originalTables);
  const singleTableFilters = partitioned.singleTableFilters;
  const crossFilters: QueryFilter[] = [
    ...partitioned.crossFilters,
    ...deferredFilters,
  ];

  const orderedTables = opt.orderedTables;
  const orderedJoinPlans = opt.plan.joinedTables ?? [];

  // CRITICAL: Never push WHERE filters targeting the nullable right side of a LEFT JOIN
  const leftJoinRightTables = new Set<TableMeta>();
  for (const jp of orderedJoinPlans) {
    if (jp.type === 'left') {
      leftJoinRightTables.add(jp.table);
    }
  }

  const postJoinFilters: QueryFilter[] = [...crossFilters];
  const getPushableFilters = (tbl: TableMeta): QueryFilter[] => {
    const origIdx = origIdxByTable.get(tbl);
    if (origIdx === undefined) return [];
    const list = singleTableFilters.get(origIdx) ?? [];
    if (list.length === 0) return [];
    if (leftJoinRightTables.has(tbl)) {
      postJoinFilters.push(...list);
      return [];
    }
    return list;
  };

  // Resolve original TableMeta object identity even if planner cloned descriptors
  const resolveOrigTable = (tbl: TableMeta): TableMeta => {
    if (origIdxByTable.has(tbl)) return tbl;
    const byName = originalTables.find((t) => t.name === tbl.name);
    return byName ?? tbl;
  };

  const orientEdge = (
    edge: JoinEdge,
    origRightIdx: number,
  ): { leftColRef: string; rightColRef: string; rightColShort: string; op: ComparisonOp } => {
    if (edge.tableA === origRightIdx) {
      let flippedOp: ComparisonOp = edge.op;
      if (edge.op === '<') flippedOp = '>';
      else if (edge.op === '>') flippedOp = '<';
      else if (edge.op === '<=') flippedOp = '>=';
      else if (edge.op === '>=') flippedOp = '<=';
      return {
        leftColRef: `${originalTables[edge.tableB].name}.${edge.colB}`,
        rightColRef: `${originalTables[edge.tableA].name}.${edge.colA}`,
        rightColShort: edge.colA,
        op: flippedOp,
      };
    }
    return {
      leftColRef: `${originalTables[edge.tableA].name}.${edge.colA}`,
      rightColRef: `${originalTables[edge.tableB].name}.${edge.colB}`,
      rightColShort: edge.colB,
      op: edge.op,
    };
  };

  // 3. Execute driving table (index 0 in planner's winning order)
  const drivingTable = resolveOrigTable(orderedTables[0]);
  const drivingOrigIdx = origIdxByTable.get(drivingTable) ?? 0;
  const drivingPushable = getPushableFilters(drivingTable);
  let accumulatedRows: DbRow[];
  if (derivedRowsByTable.has(drivingTable)) {
    const raw = tagTableRows(
      derivedRowsByTable.get(drivingTable)!,
      drivingTable,
      true,
    );
    accumulatedRows =
      drivingPushable.length > 0
        ? await spec.evalFiltersOnRows(raw, drivingPushable, exprCache)
        : raw;
  } else {
    const raw = await db.executeQuery(drivingTable.name, drivingPushable, {
      limit: null,
      offset: null,
      sortCol: null,
      sortDir: 'asc',
      planner: spec.planner,
    });
    accumulatedRows = tagTableRows(raw, drivingTable, false);
  }

  const accumulatedTables: TableMeta[] = [drivingTable];
  const accumulatedOrigIndices = new Set<number>([drivingOrigIdx]);

  // 4. Execute each planned join in the planner's exact order, evaluating ALL connecting edges
  for (let i = 1; i < orderedTables.length; i++) {
    const rightTable = resolveOrigTable(orderedTables[i]);
    const rightOrigIdx = origIdxByTable.get(rightTable) ?? i;
    const jp = orderedJoinPlans[i - 1];

    // Collect every join edge connecting rightTable to any already-accumulated table
    const connectingEdges = allJoinEdges.filter(
      (e) =>
        (e.tableA === rightOrigIdx && accumulatedOrigIndices.has(e.tableB)) ||
        (e.tableB === rightOrigIdx && accumulatedOrigIndices.has(e.tableA)),
    );

    const isLeftJoinStep =
      connectingEdges.some(
        (e) => e.type === 'left' && e.declaredRightTable === rightOrigIdx,
      ) ||
      (connectingEdges.length === 0 && jp?.type === 'left');
    const joinType: JoinType = isLeftJoinStep ? 'left' : 'inner';

    const rawRightFilters = getPushableFilters(rightTable);
    const rightFilters = joinType === 'left' ? [] : rawRightFilters;

    if (accumulatedRows.length === 0) {
      accumulatedTables.push(rightTable);
      accumulatedOrigIndices.add(rightOrigIdx);
      continue;
    }

    const primaryEdge =
      connectingEdges.find((e) => e.op === '=') ?? connectingEdges[0];
    const secondaryEdges = connectingEdges.filter((e) => e !== primaryEdge);
    const orientedPrimary = primaryEdge
      ? orientEdge(primaryEdge, rightOrigIdx)
      : null;
    const orientedSecondary = secondaryEdges.map((e) =>
      orientEdge(e, rightOrigIdx),
    );

    const isDerived = derivedRowsByTable.has(rightTable);
    let rightRows: DbRow[];
    let skipRightScan = false;

    if (isDerived) {
      const tagged = tagTableRows(
        derivedRowsByTable.get(rightTable)!,
        rightTable,
        true,
      );
      rightRows =
        rightFilters.length > 0
          ? await spec.evalFiltersOnRows(tagged, rightFilters, exprCache)
          : tagged;
    } else {
      const execFilters = [...rightFilters];
      // Semi-join index probe optimization for equi-joins against indexed base tables
      if (
        orientedPrimary &&
        orientedPrimary.op === '=' &&
        findIndexOnColumn(rightTable, orientedPrimary.rightColShort)
      ) {
        const distinctMap = new Map<string, any>();
        for (let l = 0; l < accumulatedRows.length; l++) {
          const lv = getRowValue(accumulatedRows[l], orientedPrimary.leftColRef);
          if (lv !== null && lv !== undefined) {
            const key = canonicalValueKey(lv);
            if (!distinctMap.has(key)) distinctMap.set(key, lv);
            if (distinctMap.size > MAX_IN_LIST_SIZE) break;
          }
        }
        if (distinctMap.size === 0) {
          if (joinType === 'inner') {
            accumulatedRows = [];
            accumulatedTables.push(rightTable);
            accumulatedOrigIndices.add(rightOrigIdx);
            continue;
          }
          // All left join keys are NULL on LEFT JOIN: skip scanning rightTable completely
          skipRightScan = true;
        } else if (distinctMap.size <= MAX_IN_LIST_SIZE) {
          execFilters.push({
            type: 'in',
            colName: orientedPrimary.rightColShort,
            values: Array.from(distinctMap.values()),
            notIn: false,
          });
        }
      }
      if (skipRightScan) {
        rightRows = [];
      } else {
        const raw = await db.executeQuery(rightTable.name, execFilters, {
          limit: null,
          offset: null,
          sortCol: null,
          sortDir: 'asc',
          planner: spec.planner,
        });
        rightRows = tagTableRows(raw, rightTable, false);
      }
    }

    const matchesSecondary = (lr: DbRow, rr: DbRow): boolean => {
      for (let s = 0; s < orientedSecondary.length; s++) {
        const se = orientedSecondary[s];
        if (
          !evalComparisonOp(
            getRowValue(lr, se.leftColRef),
            se.op,
            getRowValue(rr, se.rightColRef),
            valuesEqualSql,
            true,
          )
        ) {
          return false;
        }
      }
      return true;
    };

    const joined: DbRow[] = [];
    if (!orientedPrimary) {
      // Disconnected step (true cross join)
      for (let l = 0; l < accumulatedRows.length; l++) {
        const lr = accumulatedRows[l];
        if (rightRows.length === 0) {
          if (joinType === 'left') {
            joined.push(mergeJoinedRows(lr, null, rightTable));
          }
        } else {
          for (let r = 0; r < rightRows.length; r++) {
            joined.push(mergeJoinedRows(lr, rightRows[r], rightTable));
          }
        }
      }
    } else if (orientedPrimary.op === '=') {
      // O(N + M) Hash Join on canonical value key
      const rightMap = new Map<string, DbRow[]>();
      for (let r = 0; r < rightRows.length; r++) {
        const rr = rightRows[r];
        const rv = getRowValue(rr, orientedPrimary.rightColRef);
        if (rv === null || rv === undefined) continue;
        const k = canonicalValueKey(rv);
        let bucket = rightMap.get(k);
        if (!bucket) {
          bucket = [];
          rightMap.set(k, bucket);
        }
        bucket.push(rr);
      }

      for (let l = 0; l < accumulatedRows.length; l++) {
        const lr = accumulatedRows[l];
        const lv = getRowValue(lr, orientedPrimary.leftColRef);
        if (lv === null || lv === undefined) {
          if (joinType === 'left') {
            joined.push(mergeJoinedRows(lr, null, rightTable));
          }
          continue;
        }
        const matches = rightMap.get(canonicalValueKey(lv));
        let matchedAny = false;
        if (matches && matches.length > 0) {
          for (let m = 0; m < matches.length; m++) {
            if (matchesSecondary(lr, matches[m])) {
              matchedAny = true;
              joined.push(mergeJoinedRows(lr, matches[m], rightTable));
            }
          }
        }
        if (!matchedAny && joinType === 'left') {
          joined.push(mergeJoinedRows(lr, null, rightTable));
        }
      }
    } else {
      // Non-equi join with SQL numeric-tolerant comparison
      for (let l = 0; l < accumulatedRows.length; l++) {
        const lr = accumulatedRows[l];
        const lv = getRowValue(lr, orientedPrimary.leftColRef);
        let matchedAny = false;
        for (let r = 0; r < rightRows.length; r++) {
          const rr = rightRows[r];
          const rv = getRowValue(rr, orientedPrimary.rightColRef);
          if (
            evalComparisonOp(lv, orientedPrimary.op, rv, valuesEqualSql, true) &&
            matchesSecondary(lr, rr)
          ) {
            matchedAny = true;
            joined.push(mergeJoinedRows(lr, rr, rightTable));
          }
        }
        if (!matchedAny && joinType === 'left') {
          joined.push(mergeJoinedRows(lr, null, rightTable));
        }
      }
    }

    accumulatedRows = joined;
    accumulatedTables.push(rightTable);
    accumulatedOrigIndices.add(rightOrigIdx);
  }

  // 5. Evaluate cross-table filters, deferred LEFT JOIN right-table filters, and correlated WHERE
  if (postJoinFilters.length > 0 && accumulatedRows.length > 0) {
    accumulatedRows = await spec.evalFiltersOnRows(
      accumulatedRows,
      postJoinFilters,
      exprCache,
    );
  }
  if (spec.correlatedFilters.length > 0 && accumulatedRows.length > 0) {
    accumulatedRows = await spec.evalFiltersOnRows(
      accumulatedRows,
      spec.correlatedFilters,
      exprCache,
    );
  }

  // 6. Execute unified post-processing tail
  return finishPipeline(accumulatedRows);
}

export async function explainHybridPlan(
  db: IDatabaseQueryExecutor,
  spec: {
    tableName: string;
    sourceSubquery?: QueryBuilder;
    joins: JoinClause[];
    filters: QueryFilter[];
    selectFields: NormalizedSelectField[];
    groupKeys: GroupKey[];
    groupCols: string[];
    aggExprs: AggExpr[];
    havingFilters: QueryFilter[];
    orderKeys: SortKey[];
    limitCount: number | null;
    offsetCount: number | null;
    planner?: QueryPlanner;
  },
): Promise<ExplainOutput> {
  const originalTables: TableMeta[] = [];
  let innerExplain: ExplainOutput | undefined;

  if (spec.sourceSubquery) {
    innerExplain = await spec.sourceSubquery.clone(db).explain();
    originalTables.push(
      await buildDerivedTableMeta(
        spec.tableName || '__subquery__',
        spec.sourceSubquery,
        null,
        db,
        innerExplain.plan.estimatedRows,
      ),
    );
  } else if (db.getTable) {
    originalTables.push(await db.getTable(spec.tableName));
  } else {
    originalTables.push(
      attachTableMetaHelpers({
        tableId: 0,
        columnCount: 0,
        flags: 0,
        rootPageId: 0,
        colCatalogPageId: 0,
        name: spec.tableName,
        columns: [],
        primaryKey: [],
        indexes: [],
        rowCountEstimate: 10,
        autoIncNext: 0n,
      }),
    );
  }

  const joinPlans: JoinPlan[] = [];
  for (let i = 0; i < spec.joins.length; i++) {
    const j = spec.joins[i];
    let tblMeta: TableMeta;
    if (j.subquery) {
      const subExp = await j.subquery.clone(db).explain();
      tblMeta = await buildDerivedTableMeta(
        j.table,
        j.subquery,
        null,
        db,
        subExp.plan.estimatedRows,
      );
    } else if (db.getTable) {
      tblMeta = await db.getTable(j.table);
    } else {
      tblMeta = attachTableMetaHelpers({
        tableId: 0,
        columnCount: 0,
        flags: 0,
        rootPageId: 0,
        colCatalogPageId: 0,
        name: j.table,
        columns: [],
        primaryKey: [],
        indexes: [],
        rowCountEstimate: 10,
        autoIncNext: 0n,
      });
    }
    originalTables.push(tblMeta);
    joinPlans.push({
      type: j.type,
      table: tblMeta,
      cursor: i + 1,
      leftCol: j.leftCol,
      op: j.op,
      rightCol: j.rightCol,
    });
  }

  const hybridPlan: QueryPlan = {
    table: originalTables[0],
    joinedTables: joinPlans.length > 0 ? joinPlans : undefined,
    filters: spec.filters,
    orderBy: spec.orderKeys.length > 0 ? spec.orderKeys : undefined,
    groupBy:
      spec.groupKeys.length > 0
        ? spec.groupKeys
        : spec.groupCols.length > 0
          ? spec.groupCols
          : undefined,
    aggregates: spec.aggExprs.length > 0 ? spec.aggExprs : undefined,
    having: spec.havingFilters.length > 0 ? spec.havingFilters : undefined,
    limit: spec.limitCount !== null ? spec.limitCount : undefined,
    offset: spec.offsetCount !== null ? spec.offsetCount : undefined,
    planner: spec.planner ?? db.getPlanner?.(),
  };

  const activePlanner = resolveQueryPlanner(hybridPlan.planner);
  const opt = activePlanner.optimize(hybridPlan);
  const metrics = opt.metrics;

  const decoratedJoins: JoinClause[] = (opt.plan.joinedTables ?? []).map(
    (jp, idx) => ({
      type: jp.type,
      table: jp.table.name,
      leftCol: jp.leftCol,
      op: jp.op,
      rightCol: jp.rightCol,
      scanType: metrics?.tableScanTypes[idx + 1],
      indexName: metrics?.tableIndexNames[idx + 1],
    }),
  );

  return {
    plan: {
      table: opt.orderedTables[0]?.name ?? spec.tableName,
      rootPageId: opt.orderedTables[0]?.rootPageId ?? innerExplain?.plan.rootPageId ?? 0,
      scanType: metrics?.tableScanTypes[0] ?? 'TableScan',
      indexName: metrics?.tableIndexNames[0],
      filters: opt.plan.filters,
      orderBy: spec.orderKeys.length > 0 ? spec.orderKeys : undefined,
      groupBy:
        spec.groupKeys.length > 0
          ? spec.groupKeys
          : spec.groupCols.length > 0
            ? spec.groupCols
            : undefined,
      aggregates: spec.aggExprs.length > 0 ? spec.aggExprs : undefined,
      having: spec.havingFilters.length > 0 ? spec.havingFilters : undefined,
      select: spec.selectFields.length > 0 ? spec.selectFields : undefined,
      joins: decoratedJoins.length > 0 ? decoratedJoins : undefined,
      limit: spec.limitCount !== null ? spec.limitCount : undefined,
      offset: spec.offsetCount !== null ? spec.offsetCount : undefined,
      estimatedCost: metrics?.totalCost,
      estimatedRows: metrics?.estimatedRows,
      joinOrder: metrics?.joinOrder ?? opt.orderedTables.map((t) => t.name),
      isOrderSatisfied: false,
      sortCostAvoided: undefined,
    },
    bytecodeSize: innerExplain?.bytecodeSize ?? 0,
    instructions: innerExplain?.instructions ?? [],
    assembly: innerExplain?.assembly ?? '',
  };
}
