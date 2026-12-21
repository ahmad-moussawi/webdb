import {
  DbRow,
  TableMeta,
  AggregateNotAllowedInWhereError,
  SubqueryNestingTooDeepError,
  JoinType,
  DmlOptions,
} from '../../types/index.js';
import { MAX_IN_LIST_SIZE } from '../../constants.js';
import {
  ComparisonOp,
  QueryFilter,
  SortKey,
  GroupKey,
  AggExpr,
  AggFunc,
  DisassembledInstruction,
} from '../compiler/compiler.js';
import {
  QueryPlanner,
} from '../compiler/planner/index.js';
import {
  ExprNode,
  ParsedSelectExpr,
  parseSelectExpr,
  parseExpression,
  evalExprNode,
  evalExprNodeBatch,
  evalComparisonOp,
  validateClause,
  isAggregateFunction,
  ExpressionBuilder,
  deriveDefaultAlias,
  extractReferencedColumns,
  exprHasBatchedUdf,
} from '../compiler/expr_parser.js';
import {
  notifyLiveQueryTableRead,
  getActiveLiveQueryTracker,
  trackLiveQueryPromise,
  liveQuery,
  type LiveQueryController,
  type LiveQueryOptions,
  type LiveQueryState,
} from './live_query.js';
import {
  canonicalTupleKey,
  valuesEqualSql,
  getRowValue as getRowValueHelper,
  runJsPostPipeline,
  doesOrderByReferenceSelectSubquery,
  executeHybridPlan,
  explainHybridPlan,
} from '../executor/js_post_processor.js';

export type SelectFunction =
  | 'count'
  | 'sum'
  | 'avg'
  | 'min'
  | 'max'
  | 'upper'
  | 'lower'
  | 'length'
  | 'substr'
  | 'trim'
  | 'round'
  | 'floor'
  | 'ceil'
  | 'abs';

export interface SelectColumnSpec {
  col: string;
  as: string;
}

export interface SubquerySelectSpec {
  subquery: QueryBuilder;
  as: string;
}

export function isSubquerySelectSpec(val: any): val is SubquerySelectSpec {
  return (
    typeof val === 'object' &&
    val !== null &&
    'subquery' in val &&
    'as' in val &&
    typeof val.as === 'string' &&
    isQueryBuilder(val.subquery)
  );
}

export function isQueryBuilder(val: any): val is QueryBuilder {
  return (
    val instanceof QueryBuilder ||
    (typeof val === 'object' &&
      val !== null &&
      typeof val.toArray === 'function' &&
      typeof val.where === 'function' &&
      typeof val.select === 'function' &&
      'filters' in val)
  );
}

export interface NormalizedSelectField {
  sourceCol?: string;
  alias: string;
  fn?: SelectFunction | string;
  args?: any[];
  expr?: ExprNode;
  subquery?: QueryBuilder;
}

export type SelectItem =
  | string
  | SelectColumnSpec
  | SubquerySelectSpec
  | QueryBuilder
  | Record<string, string | QueryBuilder | SubquerySelectSpec | ExpressionBuilder | ExprNode>
  | ExpressionBuilder
  | ParsedSelectExpr;

export function parseFilterTarget(
  target: string | ExprNode | ExpressionBuilder,
): { colName?: string; expr?: ExprNode } {
  if (
    target instanceof ExpressionBuilder ||
    (typeof target === 'object' && target !== null && 'node' in target)
  ) {
    return { expr: (target as any).node };
  }
  if (typeof target === 'object' && target !== null && 'type' in target) {
    return { expr: target as ExprNode };
  }
  if (typeof target === 'string') {
    const trimmed = target.trim();
    if (
      trimmed.includes('(') ||
      trimmed.includes('+') ||
      trimmed.includes('-') ||
      trimmed.includes('*') ||
      trimmed.includes('/') ||
      trimmed.includes('%')
    ) {
      return { expr: parseExpression(trimmed), colName: trimmed };
    }
    return { colName: trimmed };
  }
  return {};
}

export type GroupByItem = string | ExprNode | ExpressionBuilder;

export function extractAggregatesFromExpr(expr: ExprNode): AggExpr[] {
  const aggs: AggExpr[] = [];
  function walk(node: ExprNode) {
    if (node.type === 'fn') {
      const fnName = node.name.toLowerCase();
      if (isAggregateFunction(fnName)) {
        const arg0 = node.args[0];
        const colName =
          arg0 && arg0.type === 'col' && arg0.name !== '*'
            ? arg0.name
            : undefined;
        aggs.push({
          func: fnName as AggFunc,
          colName,
        });
      }
      for (const arg of node.args) {
        walk(arg);
      }
    } else if (node.type === 'binary') {
      walk(node.left);
      walk(node.right);
    }
  }
  walk(expr);
  return aggs;
}

export function normalizeSelectItem(item: any): NormalizedSelectField[] {
  if (!item) return [];

  if (Array.isArray(item)) {
    const fields: NormalizedSelectField[] = [];
    for (const sub of item) {
      fields.push(...normalizeSelectItem(sub));
    }
    return fields;
  }

  if (isQueryBuilder(item)) {
    const subFields = item.getSelectFields();
    const subAggs = item.getAggregates();
    const defaultAlias =
      subFields.length > 0
        ? subFields[0].alias
        : subAggs.length > 0
          ? subAggs[0].alias ??
            (subAggs[0].colName
              ? `${subAggs[0].func}_${subAggs[0].colName}`
              : subAggs[0].func)
          : 'subquery';
    return [
      {
        alias: defaultAlias,
        subquery: item,
      },
    ];
  }

  if (
    item instanceof ExpressionBuilder ||
    (typeof item === 'object' && item !== null && 'node' in item)
  ) {
    const expr: ExprNode = item.node;
    const alias = deriveDefaultAlias(expr);
    return [
      {
        alias,
        expr,
        sourceCol:
          expr.type === 'col' && expr.name !== '*' ? expr.name : undefined,
        fn: expr.type === 'fn' ? expr.name : undefined,
      },
    ];
  }

  if (typeof item === 'string') {
    const trimmed = item.trim();
    if (!trimmed) return [];

    const parsed = parseSelectExpr(trimmed);
    return [
      {
        alias: parsed.alias,
        expr: parsed.expr,
        sourceCol:
          parsed.expr.type === 'col' && parsed.expr.name !== '*'
            ? parsed.expr.name
            : undefined,
        fn: parsed.expr.type === 'fn' ? parsed.expr.name : undefined,
      },
    ];
  }

  if (typeof item === 'object' && item !== null) {
    if (
      'subquery' in item &&
      'as' in item &&
      isQueryBuilder(item.subquery) &&
      typeof item.as === 'string'
    ) {
      return [
        {
          alias: item.as,
          subquery: item.subquery,
        },
      ];
    }

    if ('expr' in item && 'alias' in item) {
      const expr: ExprNode = item.expr;
      return [
        {
          alias: item.alias,
          expr,
          sourceCol:
            expr.type === 'col' && expr.name !== '*' ? expr.name : undefined,
          fn: expr.type === 'fn' ? expr.name : undefined,
        },
      ];
    }

    // SelectColumnSpec: { col: string; as: string }
    if (
      'col' in item &&
      'as' in item &&
      typeof item.col === 'string' &&
      typeof item.as === 'string'
    ) {
      const parsed = parseSelectExpr(`${item.col} as ${item.as}`);
      return [
        {
          sourceCol: item.col === '*' ? undefined : item.col,
          alias: item.as,
          expr: parsed.expr,
          fn: parsed.expr.type === 'fn' ? parsed.expr.name : undefined,
        },
      ];
    }

    // Key-value dictionary: {[col]: alias} or {[alias]: subquery | expr}
    const fields: NormalizedSelectField[] = [];
    for (const [col, val] of Object.entries(item)) {
      if (typeof val === 'string') {
        const parsed = parseSelectExpr(`${col} as ${val}`);
        fields.push({
          sourceCol: col === '*' ? undefined : col,
          alias: val,
          expr: parsed.expr,
          fn: parsed.expr.type === 'fn' ? parsed.expr.name : undefined,
        });
      } else if (isQueryBuilder(val)) {
        fields.push({
          alias: col,
          subquery: val,
        });
      } else if (
        typeof val === 'object' &&
        val !== null &&
        'subquery' in val &&
        isQueryBuilder((val as any).subquery)
      ) {
        fields.push({
          alias: col,
          subquery: (val as any).subquery,
        });
      } else if (
        val instanceof ExpressionBuilder ||
        (typeof val === 'object' && val !== null && 'node' in val)
      ) {
        const expr: ExprNode = (val as any).node;
        fields.push({
          alias: col,
          expr,
          sourceCol:
            expr.type === 'col' && expr.name !== '*' ? expr.name : undefined,
          fn: expr.type === 'fn' ? expr.name : undefined,
        });
      } else if (
        typeof val === 'object' &&
        val !== null &&
        'type' in val
      ) {
        const expr = val as ExprNode;
        fields.push({
          alias: col,
          expr,
          sourceCol:
            expr.type === 'col' && expr.name !== '*' ? expr.name : undefined,
          fn: expr.type === 'fn' ? expr.name : undefined,
        });
      }
    }
    return fields;
  }

  return [];
}

export interface ExplainOutput {
  plan: {
    table: string;
    rootPageId: number;
    scanType: 'TableScan' | 'IndexScan';
    indexName?: string;
    filters: QueryFilter[];
    orderBy?: SortKey[];
    groupBy?: (string | GroupKey)[];
    aggregates?: AggExpr[];
    having?: QueryFilter[];
    select?: NormalizedSelectField[];
    joins?: JoinClause[];
    limit?: number;
    offset?: number;
    estimatedCost?: number;
    estimatedRows?: number;
    joinOrder?: string[];
    isOrderSatisfied?: boolean;
    sortCostAvoided?: number;
  };
  bytecodeSize: number;
  instructions: DisassembledInstruction[];
  assembly: string;
}

export interface QueryShape {
  /** Source table name, or `'__subquery__'` when selecting from a derived table. */
  table: string;
  fromSubquery: boolean;
  joins: Array<{ type: JoinType; table: string }>;
  /** Explicit projections. Empty when the query selects all columns. */
  select: Array<{ alias: string; sourceCol?: string; computed: boolean }>;
  /** True when the query groups, aggregates or uses HAVING. */
  grouped: boolean;
}

export interface JoinClause {
  type: JoinType;
  table: string;
  subquery?: QueryBuilder;
  leftCol: string;
  op: ComparisonOp;
  rightCol: string;
  scanType?: 'TableScan' | 'IndexScan';
  indexName?: string;
}

export interface QueryExecutionOptions {
  limit: number | null;
  offset: number | null;
  sortCol: string | null;
  sortDir: 'asc' | 'desc';
  orderBy?: SortKey[];
  groupBy?: (string | GroupKey)[];
  aggregates?: AggExpr[];
  having?: QueryFilter[];
  select?: NormalizedSelectField[];
  selectExprs?: ParsedSelectExpr[];
  joins?: JoinClause[];
  planner?: QueryPlanner;
  batchedWhereFilters?: QueryFilter[];
  exprCache?: WeakMap<DbRow, Map<string, any>>;
}

export interface IDatabaseQueryExecutor {
  explainQuery(
    tableName: string,
    filters: QueryFilter[],
    options?: {
      orderBy?: SortKey[];
      groupBy?: (string | GroupKey)[];
      aggregates?: AggExpr[];
      having?: QueryFilter[];
      select?: NormalizedSelectField[];
      selectExprs?: ParsedSelectExpr[];
      joins?: JoinClause[];
      limit?: number;
      offset?: number;
      planner?: QueryPlanner;
    },
  ): Promise<ExplainOutput>;
  executeQuery(
    tableName: string,
    filters: QueryFilter[],
    options: QueryExecutionOptions,
  ): Promise<DbRow[]>;
  executeUpdate?(
    tableName: string,
    filters: QueryFilter[],
    patch: Partial<DbRow>,
    options?: DmlOptions,
  ): Promise<number>;
  executeDelete?(
    tableName: string,
    filters: QueryFilter[],
    options?: DmlOptions,
  ): Promise<number>;
  getTable?(tableName: string): Promise<TableMeta>;
  getPlanner?(): QueryPlanner | undefined;
  transaction?<T>(
    callback: (tx: IDatabaseQueryExecutor) => Promise<T>,
    options?: DmlOptions,
  ): Promise<T>;
}

function assertNotAggregateInWhere(colOrExpr: any): void {
  if (isQueryBuilder(colOrExpr)) {
    return;
  }
  if (typeof colOrExpr === 'string') {
    const trimmed = colOrExpr.trim();
    if (isAggregateFunction(trimmed)) {
      throw new AggregateNotAllowedInWhereError(trimmed);
    }
    if (trimmed.includes('(')) {
      try {
        const expr = parseExpression(trimmed);
        validateClause(expr, 'where');
      } catch (e) {
        if (e instanceof AggregateNotAllowedInWhereError) {
          throw e;
        }
      }
    }
  } else if (
    colOrExpr instanceof ExpressionBuilder ||
    (typeof colOrExpr === 'object' && colOrExpr !== null && 'node' in colOrExpr)
  ) {
    validateClause(colOrExpr.node, 'where');
  } else if (
    typeof colOrExpr === 'object' &&
    colOrExpr !== null &&
    'type' in colOrExpr
  ) {
    validateClause(colOrExpr as ExprNode, 'where');
  }
}

export class QueryBuilder {
  private db: IDatabaseQueryExecutor;
  private tableName: string;
  private sourceSubquery?: QueryBuilder;
  private sourceAlias?: string;
  private filters: QueryFilter[] = [];
  private selectFields: NormalizedSelectField[] = [];
  private limitCount: number | null = null;
  private offsetCount: number | null = null;
  private sortCol: string | null = null;
  private sortDir: 'asc' | 'desc' = 'asc';
  private orderKeys: SortKey[] = [];
  private groupCols: string[] = [];
  private groupKeys: GroupKey[] = [];
  private aggExprs: AggExpr[] = [];
  private havingFilters: QueryFilter[] = [];
  private joins: JoinClause[] = [];
  private planner?: QueryPlanner;

  withPlanner(planner: QueryPlanner): this {
    this.planner = planner;
    return this;
  }

  constructor(
    db: IDatabaseQueryExecutor,
    tableOrSubquery: string | QueryBuilder | SubquerySelectSpec,
  ) {
    this.db = db;
    if (isSubquerySelectSpec(tableOrSubquery)) {
      this.sourceSubquery = tableOrSubquery.subquery;
      this.sourceAlias = tableOrSubquery.as;
      this.tableName = tableOrSubquery.as;
      this.assertSubqueryDepth();
      notifyLiveQueryTableRead(
        this.db,
        tableOrSubquery.subquery.getReferencedTables(),
      );
    } else if (isQueryBuilder(tableOrSubquery)) {
      this.sourceSubquery = tableOrSubquery;
      this.tableName = '__subquery__';
      this.assertSubqueryDepth();
      notifyLiveQueryTableRead(this.db, tableOrSubquery.getReferencedTables());
    } else {
      this.tableName = tableOrSubquery;
      notifyLiveQueryTableRead(this.db, tableOrSubquery);
    }
  }

  as(alias: string): SubquerySelectSpec {
    return { subquery: this, as: alias };
  }

  getDb(): IDatabaseQueryExecutor {
    return this.db;
  }

  getTableName(): string {
    return this.tableName;
  }

  getReferencedTables(): string[] {
    const tables = new Set<string>();
    const collectFromQb = (qb: QueryBuilder | undefined) => {
      if (!qb) return;
      if (qb.sourceSubquery) {
        collectFromQb(qb.sourceSubquery);
      } else if (qb.tableName && qb.tableName !== '__subquery__') {
        tables.add(qb.tableName);
      }
      for (const j of qb.joins) {
        if (j.subquery && isQueryBuilder(j.subquery)) {
          collectFromQb(j.subquery);
        } else if (j.table) {
          tables.add(j.table);
        }
      }
      for (const f of qb.selectFields) {
        if (f.subquery && isQueryBuilder(f.subquery)) {
          collectFromQb(f.subquery);
        }
      }
      const collectFromFilter = (filter: QueryFilter | undefined) => {
        if (!filter) return;
        if (filter.subquery && isQueryBuilder(filter.subquery)) {
          collectFromQb(filter.subquery);
        }
        if (filter.value && isQueryBuilder(filter.value)) {
          collectFromQb(filter.value);
        }
        if (filter.child) {
          collectFromFilter(filter.child);
        }
        if (filter.children) {
          for (const c of filter.children) {
            collectFromFilter(c);
          }
        }
      };
      for (const f of qb.filters) collectFromFilter(f);
      for (const f of qb.havingFilters) collectFromFilter(f);
    };
    collectFromQb(this);
    return Array.from(tables);
  }

  getSourceSubquery(): QueryBuilder | undefined {
    return this.sourceSubquery;
  }

  getAggregates(): AggExpr[] {
    return this.aggExprs;
  }

  getGroupCols(): string[] {
    return this.groupCols;
  }

  getGroupKeys(): GroupKey[] {
    return this.groupKeys;
  }

  private getFilterSubqueryDepth(filter: QueryFilter): number {
    let max = 0;
    if (filter.subquery && isQueryBuilder(filter.subquery)) {
      max = Math.max(max, 1 + filter.subquery.getMaxSubqueryDepth());
    }
    if (filter.value && isQueryBuilder(filter.value)) {
      max = Math.max(max, 1 + filter.value.getMaxSubqueryDepth());
    }
    if (filter.child) {
      max = Math.max(max, this.getFilterSubqueryDepth(filter.child));
    }
    if (filter.children) {
      for (const child of filter.children) {
        max = Math.max(max, this.getFilterSubqueryDepth(child));
      }
    }
    return max;
  }

  getMaxSubqueryDepth(): number {
    let max = 0;
    if (this.sourceSubquery) {
      max = Math.max(max, 1 + this.sourceSubquery.getMaxSubqueryDepth());
    }
    for (const j of this.joins) {
      if (j.subquery) {
        max = Math.max(max, 1 + j.subquery.getMaxSubqueryDepth());
      }
    }
    for (const f of this.selectFields) {
      if (f.subquery) {
        max = Math.max(max, 1 + f.subquery.getMaxSubqueryDepth());
      }
    }
    for (const f of this.filters) {
      max = Math.max(max, this.getFilterSubqueryDepth(f));
    }
    for (const f of this.havingFilters) {
      max = Math.max(max, this.getFilterSubqueryDepth(f));
    }
    return max;
  }

  private assertSubqueryDepth(): void {
    const depth = this.getMaxSubqueryDepth();
    if (depth > 7) {
      throw new SubqueryNestingTooDeepError(depth, 7);
    }
  }

  private addJoin(
    type: JoinType,
    tableOrSubquery: string | QueryBuilder | SubquerySelectSpec,
    leftCol: string,
    opOrRightCol: string,
    rightCol?: string,
  ): this {
    const op = (rightCol !== undefined ? opOrRightCol : '=') as ComparisonOp;
    const rCol = rightCol !== undefined ? rightCol : opOrRightCol;
    if (isSubquerySelectSpec(tableOrSubquery)) {
      this.joins.push({
        type,
        table: tableOrSubquery.as,
        subquery: tableOrSubquery.subquery,
        leftCol,
        op,
        rightCol: rCol,
      });
      this.assertSubqueryDepth();
      notifyLiveQueryTableRead(
        this.db,
        tableOrSubquery.subquery.getReferencedTables(),
      );
    } else if (isQueryBuilder(tableOrSubquery)) {
      this.joins.push({
        type,
        table: `__subquery_${this.joins.length}__`,
        subquery: tableOrSubquery,
        leftCol,
        op,
        rightCol: rCol,
      });
      this.assertSubqueryDepth();
      notifyLiveQueryTableRead(this.db, tableOrSubquery.getReferencedTables());
    } else {
      this.joins.push({
        type,
        table: tableOrSubquery,
        leftCol,
        op,
        rightCol: rCol,
      });
      notifyLiveQueryTableRead(this.db, tableOrSubquery);
    }
    return this;
  }

  join(
    table: string | QueryBuilder | SubquerySelectSpec,
    leftCol: string,
    rightCol: string,
  ): this;
  join(
    table: string | QueryBuilder | SubquerySelectSpec,
    leftCol: string,
    op: ComparisonOp,
    rightCol: string,
  ): this;
  join(
    table: string | QueryBuilder | SubquerySelectSpec,
    leftCol: string,
    opOrRightCol: string,
    rightCol?: string,
  ): this {
    return this.addJoin('inner', table, leftCol, opOrRightCol, rightCol);
  }

  innerJoin(
    table: string | QueryBuilder | SubquerySelectSpec,
    leftCol: string,
    rightCol: string,
  ): this;
  innerJoin(
    table: string | QueryBuilder | SubquerySelectSpec,
    leftCol: string,
    op: ComparisonOp,
    rightCol: string,
  ): this;
  innerJoin(
    table: string | QueryBuilder | SubquerySelectSpec,
    leftCol: string,
    opOrRightCol: string,
    rightCol?: string,
  ): this {
    return this.addJoin('inner', table, leftCol, opOrRightCol, rightCol);
  }

  leftJoin(
    table: string | QueryBuilder | SubquerySelectSpec,
    leftCol: string,
    rightCol: string,
  ): this;
  leftJoin(
    table: string | QueryBuilder | SubquerySelectSpec,
    leftCol: string,
    op: ComparisonOp,
    rightCol: string,
  ): this;
  leftJoin(
    table: string | QueryBuilder | SubquerySelectSpec,
    leftCol: string,
    opOrRightCol: string,
    rightCol?: string,
  ): this {
    return this.addJoin('left', table, leftCol, opOrRightCol, rightCol);
  }

  /**
   * Deterministic string describing everything that affects this query's result
   * (source, joins, filters with their values, projections, grouping, ordering, limits).
   * Two builders written differently but meaning the same query produce the same string.
   * Useful for de-duplicating queries (e.g. history, caching keys).
   */
  toCanonicalString(): string {
    const replacer = (_key: string, value: unknown): unknown => {
      if (value === undefined || typeof value === 'function') return undefined;
      if (typeof value === 'bigint') return `${value}n`;
      if (value instanceof Uint8Array) {
        return `0x${Array.from(value, (b) => b.toString(16).padStart(2, '0')).join('')}`;
      }
      if (isQueryBuilder(value)) return `(${(value as QueryBuilder).toCanonicalString()})`;
      return value;
    };
    return JSON.stringify(
      {
        from: this.sourceSubquery ?? this.tableName,
        sourceAlias: this.sourceAlias,
        joins: this.joins.map((j) => ({
          type: j.type,
          table: j.table,
          subquery: j.subquery,
          leftCol: j.leftCol,
          op: j.op,
          rightCol: j.rightCol,
        })),
        filters: this.filters,
        select: this.selectFields,
        groupCols: this.groupCols,
        groupKeys: this.groupKeys,
        aggs: this.aggExprs,
        having: this.havingFilters,
        order:
          this.orderKeys.length > 0
            ? this.orderKeys
            : this.sortCol
              ? [{ col: this.sortCol, dir: this.sortDir }]
              : [],
        limit: this.limitCount,
        offset: this.offsetCount,
      },
      replacer,
    );
  }

  getJoins(): JoinClause[] {
    return this.joins;
  }

  /**
   * Returns a read-only structural description of this query (source table,
   * joined tables, projected columns and grouping). Tools such as result grids
   * use it to decide whether result rows map 1:1 onto records of real tables.
   */
  getQueryShape(): QueryShape {
    return {
      table: this.tableName,
      fromSubquery: this.sourceSubquery !== undefined,
      joins: this.joins.map((j) => ({ type: j.type, table: j.table })),
      select: this.selectFields.map((f) => ({
        alias: f.alias,
        sourceCol: f.sourceCol,
        computed:
          f.subquery !== undefined ||
          typeof f.fn === 'string' ||
          (f.expr !== undefined && f.expr.type !== 'col'),
      })),
      grouped:
        this.groupCols.length > 0 ||
        this.groupKeys.length > 0 ||
        this.aggExprs.length > 0 ||
        this.havingFilters.length > 0,
    };
  }

  private extractSingleExprArg(
    colOrExpr: unknown,
    forbidAggregate: boolean,
  ): ExprNode | null {
    if (typeof colOrExpr === 'string') {
      if (forbidAggregate) assertNotAggregateInWhere(colOrExpr);
      return parseExpression(colOrExpr);
    }
    if (
      colOrExpr instanceof ExpressionBuilder ||
      (typeof colOrExpr === 'object' && colOrExpr !== null && 'node' in colOrExpr)
    ) {
      if (forbidAggregate) assertNotAggregateInWhere(colOrExpr);
      return (colOrExpr as any).node;
    }
    if (typeof colOrExpr === 'object' && colOrExpr !== null && 'type' in colOrExpr) {
      if (forbidAggregate) assertNotAggregateInWhere(colOrExpr);
      return colOrExpr as ExprNode;
    }
    return null;
  }

  private appendFilter(
    target: 'where' | 'having',
    isOr: boolean,
    filter: QueryFilter,
  ): void {
    const list = target === 'where' ? this.filters : this.havingFilters;
    if (!isOr || list.length === 0) {
      list.push(filter);
      return;
    }
    if (list.length === 1 && list[0].type === 'or' && list[0].children) {
      list[0].children.push(filter);
      return;
    }
    const prev: QueryFilter =
      list.length === 1 ? list[0] : { type: 'and', children: [...list] };
    const next: QueryFilter[] = [{ type: 'or', children: [prev, filter] }];
    if (target === 'where') {
      this.filters = next;
    } else {
      this.havingFilters = next;
    }
  }

  private addWhereClause(
    isOr: boolean,
    negated: boolean,
    colOrCbOrExpr:
      | string
      | ((qb: QueryBuilder) => void)
      | ExprNode
      | ExpressionBuilder
      | Record<string, any>,
    op?: ComparisonOp,
    value?: any,
  ): this {
    const wrap = (f: QueryFilter): QueryFilter =>
      negated ? { type: 'not', child: f } : f;

    if (typeof colOrCbOrExpr === 'function') {
      const sub = new QueryBuilder(this.db, this.tableName);
      colOrCbOrExpr(sub);
      const subFilter = sub.getRootFilter();
      if (subFilter) {
        this.appendFilter('where', isOr, wrap(subFilter));
        this.assertSubqueryDepth();
      }
    } else if (op === undefined && value === undefined) {
      const expr = this.extractSingleExprArg(colOrCbOrExpr, true);
      if (expr) {
        this.appendFilter('where', isOr, wrap({ type: 'expr', expr }));
      } else if (
        !isOr &&
        !negated &&
        typeof colOrCbOrExpr === 'object' &&
        colOrCbOrExpr !== null
      ) {
        for (const [k, v] of Object.entries(colOrCbOrExpr)) {
          this.where(k, '=', v);
        }
      }
    } else {
      assertNotAggregateInWhere(colOrCbOrExpr);
      assertNotAggregateInWhere(value);
      const normOp = typeof op === 'string' ? op.trim().toLowerCase() : '';
      if (normOp === 'in' || normOp === 'not in') {
        const effectiveNotIn = negated ? normOp === 'in' : normOp === 'not in';
        const methodName = isOr
          ? effectiveNotIn
            ? 'orWhereNotIn'
            : 'orWhereIn'
          : effectiveNotIn
            ? 'whereNotIn'
            : 'whereIn';
        return this.addWhereIn(
          methodName,
          isOr,
          effectiveNotIn,
          colOrCbOrExpr as string,
          value,
        );
      }
      const target = parseFilterTarget(colOrCbOrExpr as any);
      const isSub = isQueryBuilder(value);
      const cmp: QueryFilter = isSub
        ? {
            type: 'cmp',
            colName: target.colName,
            expr: target.expr,
            op: op!,
            value,
            subquery: value,
          }
        : {
            type: 'cmp',
            colName: target.colName,
            expr: target.expr,
            op: op!,
            value,
          };
      this.appendFilter('where', isOr, wrap(cmp));
      if (isSub) {
        this.assertSubqueryDepth();
      }
    }
    return this;
  }

  private addWhereNull(isOr: boolean, isNull: boolean, colName: string): this {
    assertNotAggregateInWhere(colName);
    this.appendFilter('where', isOr, { type: 'null', colName, isNull });
    return this;
  }

  private addWhereIn(
    methodName: string,
    isOr: boolean,
    notIn: boolean,
    colName: string | ExprNode | ExpressionBuilder,
    values: any[] | QueryBuilder,
  ): this {
    assertNotAggregateInWhere(colName);
    const target = parseFilterTarget(colName);
    if (isQueryBuilder(values)) {
      this.appendFilter('where', isOr, {
        type: 'in',
        colName: target.colName,
        expr: target.expr,
        subquery: values,
        notIn,
      });
      this.assertSubqueryDepth();
      return this;
    }
    if (!Array.isArray(values)) {
      throw new TypeError(`WebDB: ${methodName} requires an array of values`);
    }
    if (values.length > MAX_IN_LIST_SIZE) {
      throw new RangeError(
        `WebDB: ${methodName} list exceeds maximum limit of ${MAX_IN_LIST_SIZE} elements`,
      );
    }
    this.appendFilter('where', isOr, {
      type: 'in',
      colName: target.colName,
      expr: target.expr,
      values,
      notIn,
    });
    return this;
  }

  private addWhereExists(
    methodName: string,
    isOr: boolean,
    notExists: boolean,
    subquery: QueryBuilder,
  ): this {
    if (!isQueryBuilder(subquery)) {
      throw new TypeError(`WebDB: ${methodName} requires a QueryBuilder subquery`);
    }
    this.appendFilter('where', isOr, {
      type: 'exists',
      subquery,
      notExists,
    });
    this.assertSubqueryDepth();
    return this;
  }

  where(exprSql: string): this;
  where(expr: ExprNode | ExpressionBuilder): this;
  where(record: Record<string, any>): this;
  where(
    colOrExpr: string | ExprNode | ExpressionBuilder,
    op: ComparisonOp,
    value: any,
  ): this;
  where(callback: (qb: QueryBuilder) => void): this;
  where(
    colOrCbOrExpr:
      | string
      | ((qb: QueryBuilder) => void)
      | ExprNode
      | ExpressionBuilder
      | Record<string, any>,
    op?: ComparisonOp,
    value?: any,
  ): this {
    return this.addWhereClause(false, false, colOrCbOrExpr, op, value);
  }

  orWhere(exprSql: string): this;
  orWhere(expr: ExprNode | ExpressionBuilder): this;
  orWhere(
    colOrExpr: string | ExprNode | ExpressionBuilder,
    op: ComparisonOp,
    value: any,
  ): this;
  orWhere(callback: (qb: QueryBuilder) => void): this;
  orWhere(
    colOrCbOrExpr:
      | string
      | ((qb: QueryBuilder) => void)
      | ExprNode
      | ExpressionBuilder,
    op?: ComparisonOp,
    value?: any,
  ): this {
    return this.addWhereClause(true, false, colOrCbOrExpr, op, value);
  }

  whereNot(exprSql: string): this;
  whereNot(expr: ExprNode | ExpressionBuilder): this;
  whereNot(
    colOrExpr: string | ExprNode | ExpressionBuilder,
    op: ComparisonOp,
    value: any,
  ): this;
  whereNot(callback: (qb: QueryBuilder) => void): this;
  whereNot(
    colOrCbOrExpr:
      | string
      | ((qb: QueryBuilder) => void)
      | ExprNode
      | ExpressionBuilder,
    op?: ComparisonOp,
    value?: any,
  ): this {
    return this.addWhereClause(false, true, colOrCbOrExpr, op, value);
  }

  orWhereNot(exprSql: string): this;
  orWhereNot(expr: ExprNode | ExpressionBuilder): this;
  orWhereNot(
    colOrExpr: string | ExprNode | ExpressionBuilder,
    op: ComparisonOp,
    value: any,
  ): this;
  orWhereNot(callback: (qb: QueryBuilder) => void): this;
  orWhereNot(
    colOrCbOrExpr:
      | string
      | ((qb: QueryBuilder) => void)
      | ExprNode
      | ExpressionBuilder,
    op?: ComparisonOp,
    value?: any,
  ): this {
    return this.addWhereClause(true, true, colOrCbOrExpr, op, value);
  }

  whereRaw(sqlStr: string): this {
    return this.where(sqlStr);
  }

  orWhereRaw(sqlStr: string): this {
    return this.orWhere(sqlStr);
  }

  whereNull(colName: string): this {
    return this.addWhereNull(false, true, colName);
  }

  whereNotNull(colName: string): this {
    return this.addWhereNull(false, false, colName);
  }

  orWhereNull(colName: string): this {
    return this.addWhereNull(true, true, colName);
  }

  orWhereNotNull(colName: string): this {
    return this.addWhereNull(true, false, colName);
  }

  whereLike(colName: string, pattern: string): this {
    return this.where(colName, 'like', pattern);
  }

  whereNotLike(colName: string, pattern: string): this {
    return this.where(colName, 'not like', pattern);
  }

  whereStartsWith(colName: string, prefix: string): this {
    return this.where(colName, 'starts_with', prefix);
  }

  whereEndsWith(colName: string, suffix: string): this {
    return this.where(colName, 'ends_with', suffix);
  }

  whereContains(colName: string, substring: string): this {
    return this.where(colName, 'contains', substring);
  }

  orWhereLike(colName: string, pattern: string): this {
    return this.orWhere(colName, 'like', pattern);
  }

  orWhereNotLike(colName: string, pattern: string): this {
    return this.orWhere(colName, 'not like', pattern);
  }

  orWhereStartsWith(colName: string, prefix: string): this {
    return this.orWhere(colName, 'starts_with', prefix);
  }

  orWhereEndsWith(colName: string, suffix: string): this {
    return this.orWhere(colName, 'ends_with', suffix);
  }

  orWhereContains(colName: string, substring: string): this {
    return this.orWhere(colName, 'contains', substring);
  }

  whereIn(colName: string | ExprNode | ExpressionBuilder, values: any[] | QueryBuilder): this {
    return this.addWhereIn('whereIn', false, false, colName, values);
  }

  whereNotIn(colName: string | ExprNode | ExpressionBuilder, values: any[] | QueryBuilder): this {
    return this.addWhereIn('whereNotIn', false, true, colName, values);
  }

  orWhereIn(colName: string | ExprNode | ExpressionBuilder, values: any[] | QueryBuilder): this {
    return this.addWhereIn('orWhereIn', true, false, colName, values);
  }

  orWhereNotIn(colName: string | ExprNode | ExpressionBuilder, values: any[] | QueryBuilder): this {
    return this.addWhereIn('orWhereNotIn', true, true, colName, values);
  }

  whereExists(subquery: QueryBuilder): this {
    return this.addWhereExists('whereExists', false, false, subquery);
  }

  whereNotExists(subquery: QueryBuilder): this {
    return this.addWhereExists('whereNotExists', false, true, subquery);
  }

  orWhereExists(subquery: QueryBuilder): this {
    return this.addWhereExists('orWhereExists', true, false, subquery);
  }

  orWhereNotExists(subquery: QueryBuilder): this {
    return this.addWhereExists('orWhereNotExists', true, true, subquery);
  }

  getFilters(): QueryFilter[] {
    return this.filters;
  }

  getRootFilter(): QueryFilter | null {
    if (this.filters.length === 0) return null;
    if (this.filters.length === 1) return this.filters[0];
    return { type: 'and', children: [...this.filters] };
  }

  limit(count: number): this {
    this.limitCount = count;
    return this;
  }

  offset(count: number): this {
    this.offsetCount = count;
    return this;
  }

  orderBy(
    colOrKeys: string | SortKey | SortKey[] | ExpressionBuilder | ExprNode,
    direction: 'asc' | 'desc' = 'asc',
    nullOrder?: 'nulls_first' | 'nulls_last',
  ): this {
    if (typeof colOrKeys === 'string') {
      this.sortCol = colOrKeys;
      this.sortDir = direction;
      const target = parseFilterTarget(colOrKeys);
      this.orderKeys.push({
        colName: target.colName ?? colOrKeys,
        expr: target.expr,
        direction,
        nullOrder,
      });
    } else if (
      colOrKeys instanceof ExpressionBuilder ||
      (typeof colOrKeys === 'object' && colOrKeys !== null && 'node' in colOrKeys)
    ) {
      this.orderKeys.push({
        expr: (colOrKeys as any).node,
        direction,
        nullOrder,
      });
    } else if (
      typeof colOrKeys === 'object' &&
      colOrKeys !== null &&
      'type' in colOrKeys
    ) {
      this.orderKeys.push({
        expr: colOrKeys as ExprNode,
        direction,
        nullOrder,
      });
    } else if (Array.isArray(colOrKeys)) {
      for (const item of colOrKeys) {
        if (typeof item === 'string') {
          const target = parseFilterTarget(item);
          this.orderKeys.push({
            colName: target.colName ?? item,
            expr: target.expr,
            direction: 'asc',
          });
        } else {
          this.orderKeys.push(item);
        }
      }
    } else {
      this.orderKeys.push(colOrKeys);
    }
    return this;
  }

  groupBy(...columns: (GroupByItem | GroupByItem[])[]): this {
    for (const item of columns) {
      if (Array.isArray(item)) {
        for (const sub of item) {
          this.addGroupByItem(sub);
        }
      } else {
        this.addGroupByItem(item);
      }
    }
    return this;
  }

  private addGroupByItem(item: GroupByItem): void {
    if (
      item instanceof ExpressionBuilder ||
      (typeof item === 'object' && item !== null && 'node' in item)
    ) {
      this.groupKeys.push({ expr: (item as any).node });
      this.groupCols.push(deriveDefaultAlias((item as any).node));
    } else if (
      typeof item === 'object' &&
      item !== null &&
      'type' in item
    ) {
      this.groupKeys.push({ expr: item as ExprNode });
      this.groupCols.push(deriveDefaultAlias(item as ExprNode));
    } else if (typeof item === 'string') {
      const target = parseFilterTarget(item);
      this.groupKeys.push({
        colName: target.colName ?? item,
        expr: target.expr,
      });
      this.groupCols.push(item);
    }
  }

  private registerAggregatesFromFilter(filter: QueryFilter): void {
    const registerAggs = (expr: ExprNode) => {
      for (const agg of extractAggregatesFromExpr(expr)) {
        const already = this.aggExprs.some(
          (a) =>
            a.func === agg.func &&
            (a.colName === agg.colName ||
              (a.colName === undefined && agg.colName === undefined)),
        );
        if (!already) {
          agg.fromHaving = true;
          this.aggExprs.push(agg);
        }
      }
    };
    const checkTarget = (colName?: string, expr?: ExprNode) => {
      if (expr) {
        registerAggs(expr);
      } else if (colName && colName.includes('(')) {
        try {
          registerAggs(parseExpression(colName));
        } catch {
          // ignore unparseable
        }
      }
    };

    if (filter.type === 'cmp' || filter.type === 'null' || filter.type === 'in') {
      checkTarget(filter.colName, filter.expr);
    } else if (filter.type === 'expr' && filter.expr) {
      checkTarget(undefined, filter.expr);
    } else if (filter.type === 'not' && filter.child) {
      this.registerAggregatesFromFilter(filter.child);
    } else if (
      (filter.type === 'and' || filter.type === 'or') &&
      filter.children
    ) {
      for (const child of filter.children) {
        this.registerAggregatesFromFilter(child);
      }
    }
  }

  private addHavingClause(
    isOr: boolean,
    negated: boolean,
    colOrCbOrExpr:
      | string
      | ((qb: QueryBuilder) => void)
      | ExprNode
      | ExpressionBuilder,
    op?: ComparisonOp,
    value?: any,
  ): this {
    const pushHaving = (raw: QueryFilter): void => {
      const filter: QueryFilter = negated ? { type: 'not', child: raw } : raw;
      this.appendFilter('having', isOr, filter);
      this.registerAggregatesFromFilter(filter);
    };

    if (typeof colOrCbOrExpr === 'function') {
      const sub = new QueryBuilder(this.db, this.tableName);
      colOrCbOrExpr(sub);
      const subFilter = sub.getRootHavingFilter();
      if (subFilter) {
        pushHaving(subFilter);
        this.assertSubqueryDepth();
      }
    } else if (op === undefined && value === undefined) {
      const expr = this.extractSingleExprArg(colOrCbOrExpr, false);
      if (expr) {
        pushHaving({ type: 'expr', expr });
      }
    } else {
      const target = parseFilterTarget(colOrCbOrExpr);
      const normOp = typeof op === 'string' ? op.trim().toLowerCase() : '';
      if (normOp === 'in' || normOp === 'not in') {
        const notIn = negated ? normOp === 'in' : normOp === 'not in';
        let filter: QueryFilter;
        if (isQueryBuilder(value)) {
          filter = {
            type: 'in',
            colName: target.colName,
            expr: target.expr,
            subquery: value,
            notIn,
          };
        } else {
          const methodName = isOr
            ? negated
              ? 'orHavingNot'
              : 'orHaving'
            : negated
              ? 'havingNot'
              : 'having';
          if (!Array.isArray(value)) {
            throw new TypeError(`WebDB: ${methodName} IN requires an array of values`);
          }
          if (value.length > MAX_IN_LIST_SIZE) {
            throw new RangeError(
              `WebDB: ${methodName} IN list exceeds maximum limit of ${MAX_IN_LIST_SIZE} elements`,
            );
          }
          filter = {
            type: 'in',
            colName: target.colName,
            expr: target.expr,
            values: value,
            notIn,
          };
        }
        this.appendFilter('having', isOr, filter);
        this.registerAggregatesFromFilter(filter);
        if (isQueryBuilder(value)) {
          this.assertSubqueryDepth();
        }
        return this;
      }
      const isSub = isQueryBuilder(value);
      pushHaving({
        type: 'cmp',
        colName: target.colName,
        expr: target.expr,
        op: op!,
        value,
        subquery: isSub ? value : undefined,
      });
      if (isSub) {
        this.assertSubqueryDepth();
      }
    }
    return this;
  }

  private addHavingNull(
    isOr: boolean,
    isNull: boolean,
    colOrExpr: string | ExprNode | ExpressionBuilder,
  ): this {
    const target = parseFilterTarget(colOrExpr);
    const filter: QueryFilter = {
      type: 'null',
      colName: target.colName,
      expr: target.expr,
      isNull,
    };
    this.appendFilter('having', isOr, filter);
    this.registerAggregatesFromFilter(filter);
    return this;
  }

  having(exprSql: string): this;
  having(expr: ExprNode | ExpressionBuilder): this;
  having(
    colOrExpr: string | ExprNode | ExpressionBuilder,
    op: ComparisonOp,
    value: any,
  ): this;
  having(callback: (qb: QueryBuilder) => void): this;
  having(
    colOrCbOrExpr:
      | string
      | ((qb: QueryBuilder) => void)
      | ExprNode
      | ExpressionBuilder,
    op?: ComparisonOp,
    value?: any,
  ): this {
    return this.addHavingClause(false, false, colOrCbOrExpr, op, value);
  }

  orHaving(exprSql: string): this;
  orHaving(expr: ExprNode | ExpressionBuilder): this;
  orHaving(
    colOrExpr: string | ExprNode | ExpressionBuilder,
    op: ComparisonOp,
    value: any,
  ): this;
  orHaving(callback: (qb: QueryBuilder) => void): this;
  orHaving(
    colOrCbOrExpr:
      | string
      | ((qb: QueryBuilder) => void)
      | ExprNode
      | ExpressionBuilder,
    op?: ComparisonOp,
    value?: any,
  ): this {
    return this.addHavingClause(true, false, colOrCbOrExpr, op, value);
  }

  havingNot(exprSql: string): this;
  havingNot(expr: ExprNode | ExpressionBuilder): this;
  havingNot(
    colOrExpr: string | ExprNode | ExpressionBuilder,
    op: ComparisonOp,
    value: any,
  ): this;
  havingNot(callback: (qb: QueryBuilder) => void): this;
  havingNot(
    colOrCbOrExpr:
      | string
      | ((qb: QueryBuilder) => void)
      | ExprNode
      | ExpressionBuilder,
    op?: ComparisonOp,
    value?: any,
  ): this {
    return this.addHavingClause(false, true, colOrCbOrExpr, op, value);
  }

  orHavingNot(exprSql: string): this;
  orHavingNot(expr: ExprNode | ExpressionBuilder): this;
  orHavingNot(
    colOrExpr: string | ExprNode | ExpressionBuilder,
    op: ComparisonOp,
    value: any,
  ): this;
  orHavingNot(callback: (qb: QueryBuilder) => void): this;
  orHavingNot(
    colOrCbOrExpr:
      | string
      | ((qb: QueryBuilder) => void)
      | ExprNode
      | ExpressionBuilder,
    op?: ComparisonOp,
    value?: any,
  ): this {
    return this.addHavingClause(true, true, colOrCbOrExpr, op, value);
  }

  havingRaw(sqlStr: string): this {
    return this.having(sqlStr);
  }

  orHavingRaw(sqlStr: string): this {
    return this.orHaving(sqlStr);
  }

  havingNull(colOrExpr: string | ExprNode | ExpressionBuilder): this {
    return this.addHavingNull(false, true, colOrExpr);
  }

  havingNotNull(colOrExpr: string | ExprNode | ExpressionBuilder): this {
    return this.addHavingNull(false, false, colOrExpr);
  }

  orHavingNull(colOrExpr: string | ExprNode | ExpressionBuilder): this {
    return this.addHavingNull(true, true, colOrExpr);
  }

  orHavingNotNull(colOrExpr: string | ExprNode | ExpressionBuilder): this {
    return this.addHavingNull(true, false, colOrExpr);
  }

  getHavingFilters(): QueryFilter[] {
    return this.havingFilters;
  }

  getRootHavingFilter(): QueryFilter | null {
    if (this.havingFilters.length === 0) return null;
    if (this.havingFilters.length === 1) return this.havingFilters[0];
    return { type: 'and', children: [...this.havingFilters] };
  }

  aggregate(aggregates: AggExpr[]): this {
    this.aggExprs.push(...aggregates);
    return this;
  }

  count(colName?: string, alias?: string): this {
    this.aggExprs.push({ func: 'count', colName, alias });
    return this;
  }

  sum(colName: string, alias?: string): this {
    this.aggExprs.push({ func: 'sum', colName, alias });
    return this;
  }

  avg(colName: string, alias?: string): this {
    this.aggExprs.push({ func: 'avg', colName, alias });
    return this;
  }

  min(colName: string, alias?: string): this {
    this.aggExprs.push({ func: 'min', colName, alias });
    return this;
  }

  max(colName: string, alias?: string): this {
    this.aggExprs.push({ func: 'max', colName, alias });
    return this;
  }

  select(...columns: SelectItem[]): this;
  select(columns: SelectItem[]): this;
  select(
    columnsMap: Record<
      string,
      string | QueryBuilder | SubquerySelectSpec | ExpressionBuilder | ExprNode
    >,
  ): this;
  select(
    first?: SelectItem | SelectItem[],
    ...rest: SelectItem[]
  ): this {
    if (first === undefined) return this;

    const fields: NormalizedSelectField[] = [];
    fields.push(...normalizeSelectItem(first));
    for (const r of rest) {
      fields.push(...normalizeSelectItem(r));
    }
    this.selectFields.push(...fields);
    this.assertSubqueryDepth();

    // Auto-register aggregate functions into aggExprs if present (including nested aggregates)
    for (const f of fields) {
      if (f.expr && f.expr.type === 'fn') {
        const fnName = f.expr.name.toLowerCase();
        if (isAggregateFunction(fnName)) {
          const already = this.aggExprs.some((a) => a.alias === f.alias);
          if (!already) {
            const arg0 = f.expr.args[0];
            const isColArg = arg0 && arg0.type === 'col';
            const colName =
              isColArg && arg0.name !== '*' ? arg0.name : undefined;
            const aggArgExpr =
              arg0 && !isColArg ? arg0 : undefined;
            this.aggExprs.push({
              func: fnName as AggFunc,
              colName,
              expr: aggArgExpr,
              alias: f.alias,
            });
          }
          continue;
        }
        // Expression-wrapped aggregate (e.g. `round(avg(salary))`)
        for (const agg of extractAggregatesFromExpr(f.expr)) {
          const already = this.aggExprs.some(
            (a) =>
              a.func === agg.func &&
              a.colName === agg.colName &&
              Boolean(a.expr) === Boolean(agg.expr),
          );
          if (!already) {
            agg.fromHaving = true;
            this.aggExprs.push(agg);
          }
        }
      } else if (f.expr && f.expr.type === 'binary') {
        // Binary-wrapped aggregate (e.g. `sum(salary) * 2`)
        for (const agg of extractAggregatesFromExpr(f.expr)) {
          const already = this.aggExprs.some(
            (a) =>
              a.func === agg.func &&
              a.colName === agg.colName &&
              Boolean(a.expr) === Boolean(agg.expr),
          );
          if (!already) {
            agg.fromHaving = true;
            this.aggExprs.push(agg);
          }
        }
      } else if (typeof f.fn === 'string') {
        const fnName = f.fn.toLowerCase();
        if (isAggregateFunction(fnName)) {
          const already = this.aggExprs.some((a) => a.alias === f.alias);
          if (!already) {
            this.aggExprs.push({
              func: fnName as AggFunc,
              colName: f.sourceCol === '*' ? undefined : f.sourceCol,
              alias: f.alias,
            });
          }
        }
      }
    }

    return this;
  }

  getSelectFields(): NormalizedSelectField[] {
    return this.selectFields;
  }

  clone(overrideDb?: IDatabaseQueryExecutor): QueryBuilder {
    const targetDb = overrideDb ?? this.db;
    const cloned = new QueryBuilder(
      targetDb,
      this.sourceSubquery
        ? this.sourceAlias
          ? { subquery: this.sourceSubquery.clone(targetDb), as: this.sourceAlias }
          : this.sourceSubquery.clone(targetDb)
        : this.tableName,
    );
    const cloneFilter = (f: QueryFilter): QueryFilter => ({
      ...f,
      values: f.values ? [...f.values] : undefined,
      subquery: f.subquery && isQueryBuilder(f.subquery) ? f.subquery.clone(targetDb) : f.subquery,
      value: isQueryBuilder(f.value) ? f.value.clone(targetDb) : f.value,
      child: f.child ? cloneFilter(f.child) : undefined,
      children: f.children ? f.children.map(cloneFilter) : undefined,
    });
    cloned.filters = this.filters.map(cloneFilter);
    cloned.selectFields = this.selectFields.map((f) => ({
      ...f,
      args: f.args ? [...f.args] : undefined,
      subquery: f.subquery ? f.subquery.clone(targetDb) : undefined,
    }));
    cloned.limitCount = this.limitCount;
    cloned.offsetCount = this.offsetCount;
    cloned.sortCol = this.sortCol;
    cloned.sortDir = this.sortDir;
    cloned.orderKeys = this.orderKeys.map((k) => ({ ...k }));
    cloned.groupCols = [...this.groupCols];
    cloned.groupKeys = this.groupKeys.map((k) => ({ ...k }));
    cloned.aggExprs = this.aggExprs.map((a) => ({ ...a }));
    cloned.havingFilters = this.havingFilters.map(cloneFilter);
    cloned.joins = this.joins.map((j) => ({
      ...j,
      subquery: j.subquery ? j.subquery.clone(targetDb) : undefined,
    }));
    cloned.planner = this.planner;
    return cloned;
  }

  private cloneExprNode(expr: ExprNode): ExprNode {
    if (expr.type === 'binary') {
      return {
        ...expr,
        left: this.cloneExprNode(expr.left),
        right: this.cloneExprNode(expr.right),
      };
    }
    if (expr.type === 'fn') {
      return {
        ...expr,
        args: expr.args.map((a) => this.cloneExprNode(a)),
      };
    }
    return { ...expr };
  }

  private substituteExpr(
    expr: ExprNode,
    aliasMap: Map<string, ExprNode>,
    sourceAlias?: string,
  ): ExprNode {
    if (expr.type === 'col') {
      if (expr.name === '*') return expr;
      const stripped =
        sourceAlias && expr.name.startsWith(`${sourceAlias}.`)
          ? expr.name.slice(sourceAlias.length + 1)
          : expr.name;
      const shortName = stripped.includes('.')
        ? stripped.slice(stripped.lastIndexOf('.') + 1)
        : stripped;
      const mapped = aliasMap.get(stripped) ?? aliasMap.get(shortName);
      if (mapped) {
        return this.cloneExprNode(mapped);
      }
      return stripped !== expr.name ? { ...expr, name: stripped } : { ...expr };
    }
    if (expr.type === 'binary') {
      return {
        ...expr,
        left: this.substituteExpr(expr.left, aliasMap, sourceAlias),
        right: this.substituteExpr(expr.right, aliasMap, sourceAlias),
      };
    }
    if (expr.type === 'fn') {
      return {
        ...expr,
        args: expr.args.map((a) => this.substituteExpr(a, aliasMap, sourceAlias)),
      };
    }
    return { ...expr };
  }

  private substituteColOrExpr(
    colName: string | undefined,
    expr: ExprNode | undefined,
    aliasMap: Map<string, ExprNode>,
    sourceAlias?: string,
  ): { colName?: string; expr?: ExprNode } {
    if (expr) {
      const sub = this.substituteExpr(expr, aliasMap, sourceAlias);
      if (sub.type === 'col') {
        return { colName: sub.name, expr: sub };
      }
      return { expr: sub };
    }
    if (colName) {
      const stripped =
        sourceAlias && colName.startsWith(`${sourceAlias}.`)
          ? colName.slice(sourceAlias.length + 1)
          : colName;
      const shortName = stripped.includes('.')
        ? stripped.slice(stripped.lastIndexOf('.') + 1)
        : stripped;
      const mapped = aliasMap.get(stripped) ?? aliasMap.get(shortName);
      if (mapped) {
        const cloned = this.cloneExprNode(mapped);
        if (cloned.type === 'col') {
          return { colName: cloned.name };
        }
        return { expr: cloned };
      }
      return { colName: stripped };
    }
    return { colName, expr };
  }

  private substituteFilter(
    filter: QueryFilter,
    aliasMap: Map<string, ExprNode>,
    sourceAlias?: string,
  ): QueryFilter {
    if (filter.type === 'and' || filter.type === 'or') {
      return {
        ...filter,
        children: filter.children?.map((c) =>
          this.substituteFilter(c, aliasMap, sourceAlias),
        ),
      };
    }
    if (filter.type === 'not' && filter.child) {
      return {
        ...filter,
        child: this.substituteFilter(filter.child, aliasMap, sourceAlias),
      };
    }
    if (filter.type === 'exists') {
      return { ...filter };
    }
    const subTarget = this.substituteColOrExpr(
      filter.colName,
      filter.expr,
      aliasMap,
      sourceAlias,
    );
    let nextValue = filter.value;
    if (filter.type === 'cmp' && this.isRhsExprValue(filter.value)) {
      const rawNode: ExprNode =
        'node' in filter.value ? filter.value.node : filter.value;
      nextValue = this.substituteExpr(rawNode, aliasMap, sourceAlias);
    }
    return {
      ...filter,
      colName: subTarget.colName,
      expr: subTarget.expr,
      value: nextValue,
    };
  }

  /**
   * Attempts to flatten a derived table subquery (`db.from(subquery)`) into a
   * single-table QueryBuilder by substituting outer column references with inner
   * expressions and merging WHERE predicates.
   */
  tryFlatten(): QueryBuilder | null {
    if (!this.sourceSubquery) {
      return null;
    }

    const inner =
      this.sourceSubquery.tryFlatten() ?? this.sourceSubquery.clone(this.db);

    if (
      inner.sourceSubquery ||
      inner.groupKeys.length > 0 ||
      inner.groupCols.length > 0 ||
      inner.aggExprs.length > 0 ||
      inner.havingFilters.length > 0 ||
      inner.limitCount !== null ||
      inner.offsetCount !== null ||
      inner.joins.length > 0 ||
      inner.selectFields.some((f) => f.subquery) ||
      this.joins.length > 0
    ) {
      return null;
    }

    const aliasMap = new Map<string, ExprNode>();
    for (const f of inner.selectFields) {
      const expr: ExprNode =
        f.expr ?? { type: 'col', name: f.sourceCol ?? f.alias };
      aliasMap.set(f.alias, expr);
    }

    const srcAlias = this.sourceAlias;
    const stripSrcAlias = (name: string): string =>
      srcAlias && name.startsWith(`${srcAlias}.`)
        ? name.slice(srcAlias.length + 1)
        : name;

    // Verify that any outer aggregate or groupBy references a simple column
    const isComputedAlias = (name: string): boolean => {
      const stripped = stripSrcAlias(name);
      const shortName = stripped.includes('.')
        ? stripped.slice(stripped.lastIndexOf('.') + 1)
        : stripped;
      const mapped = aliasMap.get(stripped) ?? aliasMap.get(shortName);
      return Boolean(mapped && mapped.type !== 'col');
    };
    const exprUsesComputedAlias = (expr: ExprNode | undefined): boolean => {
      if (!expr) return false;
      if (expr.type === 'col') return isComputedAlias(expr.name);
      if (expr.type === 'binary') {
        return (
          exprUsesComputedAlias(expr.left) || exprUsesComputedAlias(expr.right)
        );
      }
      if (expr.type === 'fn') {
        return expr.args.some(exprUsesComputedAlias);
      }
      return false;
    };
    for (const agg of this.aggExprs) {
      if (agg.colName && isComputedAlias(agg.colName)) {
        return null;
      }
      if (agg.expr && exprUsesComputedAlias(agg.expr)) {
        return null;
      }
    }
    for (const gk of this.groupKeys) {
      const subTarget = this.substituteColOrExpr(
        gk.colName,
        gk.expr,
        aliasMap,
        srcAlias,
      );
      if (!subTarget.colName && subTarget.expr && subTarget.expr.type !== 'col') {
        return null;
      }
    }
    // Bail out if outer correlated subqueries reference a computed inner alias or sourceAlias
    const hasComputedAlias = Array.from(aliasMap.values()).some(
      (e) => e.type !== 'col',
    );
    if (hasComputedAlias || srcAlias) {
      const outerTables = new Set<string>([inner.tableName]);
      if (srcAlias) outerTables.add(srcAlias);
      if (
        this.filters.some((f) => this.filterContainsCorrelatedSubquery(f, outerTables)) ||
        this.havingFilters.some((f) => this.filterContainsCorrelatedSubquery(f, outerTables)) ||
        this.selectFields.some(
          (f) => f.subquery && this.isSubqueryCorrelated(f.subquery, outerTables),
        )
      ) {
        return null;
      }
    }

    const flattened = new QueryBuilder(this.db, inner.tableName);
    flattened.planner = this.planner ?? inner.planner;
    flattened.filters = [
      ...inner.filters.map((f) => ({ ...f })),
      ...this.filters.map((f) => this.substituteFilter(f, aliasMap, srcAlias)),
    ];

    if (this.selectFields.length > 0) {
      flattened.selectFields = this.selectFields.map((f) => {
        if (f.subquery) {
          return { ...f, subquery: f.subquery.clone(this.db) };
        }
        const rawExpr: ExprNode =
          f.expr ?? { type: 'col', name: f.sourceCol ?? f.alias };
        const subExpr = this.substituteExpr(rawExpr, aliasMap, srcAlias);
        return {
          alias: f.alias,
          expr: subExpr,
          sourceCol:
            subExpr.type === 'col' && subExpr.name !== '*'
              ? subExpr.name
              : undefined,
          fn: subExpr.type === 'fn' ? subExpr.name : undefined,
        };
      });
    } else if (inner.selectFields.length > 0) {
      flattened.selectFields = inner.selectFields.map((f) => ({ ...f }));
    }

    const hasOuterAggsOrGrouping =
      this.aggExprs.length > 0 ||
      this.groupKeys.length > 0 ||
      this.groupCols.length > 0;

    if (this.orderKeys.length > 0) {
      flattened.orderKeys = this.orderKeys.map((k) => {
        const subTarget = this.substituteColOrExpr(
          k.colName,
          k.expr,
          aliasMap,
          srcAlias,
        );
        return {
          ...k,
          colName: subTarget.colName,
          expr: subTarget.expr,
        };
      });
      if (flattened.orderKeys[0]?.colName) {
        flattened.sortCol = flattened.orderKeys[0].colName!;
        flattened.sortDir = flattened.orderKeys[0].direction ?? 'asc';
      }
    } else if (!hasOuterAggsOrGrouping && inner.orderKeys.length > 0) {
      flattened.orderKeys = inner.orderKeys.map((k) => ({ ...k }));
      flattened.sortCol = inner.sortCol;
      flattened.sortDir = inner.sortDir;
    }

    flattened.groupKeys = this.groupKeys.map((gk) => {
      const subTarget = this.substituteColOrExpr(
        gk.colName,
        gk.expr,
        aliasMap,
        srcAlias,
      );
      return {
        colName: subTarget.colName,
        expr: subTarget.expr,
      };
    });
    flattened.groupCols = this.groupCols.map((gc) => {
      const stripped = stripSrcAlias(gc);
      const mapped = aliasMap.get(stripped);
      return mapped && mapped.type === 'col' ? mapped.name : stripped;
    });
    flattened.aggExprs = this.aggExprs.map((agg) => {
      const nextAgg = { ...agg };
      if (nextAgg.colName) {
        const stripped = stripSrcAlias(nextAgg.colName);
        const mapped = aliasMap.get(stripped);
        nextAgg.colName = mapped && mapped.type === 'col' ? mapped.name : stripped;
      }
      if (nextAgg.expr) {
        nextAgg.expr = this.substituteExpr(nextAgg.expr, aliasMap, srcAlias);
      }
      return nextAgg;
    });
    flattened.havingFilters = this.havingFilters.map((f) =>
      this.substituteFilter(f, aliasMap, srcAlias),
    );
    flattened.limitCount = this.limitCount;
    flattened.offsetCount = this.offsetCount;

    return flattened;
  }

  private getQueryTables(qb: QueryBuilder): Set<string> {
    const tables = new Set<string>();
    if (qb.tableName && qb.tableName !== '__subquery__') {
      tables.add(qb.tableName);
    }
    for (const j of qb.joins) {
      if (j.table) tables.add(j.table);
    }
    return tables;
  }

  private isColRefOuter(
    colName: string,
    innerTables: Set<string>,
    outerTables?: Set<string>,
  ): boolean {
    if (!colName.includes('.')) return false;
    const prefix = colName.slice(0, colName.indexOf('.'));
    if (prefix === 'outer') return true;
    if (!innerTables.has(prefix)) {
      return outerTables ? outerTables.has(prefix) : true;
    }
    return false;
  }

  private exprReferencesOuter(
    expr: ExprNode | undefined,
    innerTables: Set<string>,
    outerTables?: Set<string>,
    allowSelfQualifiedOuter: boolean = false,
  ): boolean {
    if (!expr) return false;
    if (expr.type === 'col') {
      if (this.isColRefOuter(expr.name, innerTables, outerTables)) {
        return true;
      }
      if (allowSelfQualifiedOuter && expr.name.includes('.') && outerTables) {
        const prefix = expr.name.slice(0, expr.name.indexOf('.'));
        if (outerTables.has(prefix)) {
          return true;
        }
      }
      return false;
    }
    if (expr.type === 'binary') {
      return (
        this.exprReferencesOuter(expr.left, innerTables, outerTables, allowSelfQualifiedOuter) ||
        this.exprReferencesOuter(expr.right, innerTables, outerTables, allowSelfQualifiedOuter)
      );
    }
    if (expr.type === 'fn') {
      return expr.args.some((a) =>
        this.exprReferencesOuter(a, innerTables, outerTables, allowSelfQualifiedOuter),
      );
    }
    return false;
  }

  private isRhsExprValue(val: unknown): val is ExpressionBuilder | ExprNode {
    return Boolean(
      val instanceof ExpressionBuilder ||
        (typeof val === 'object' &&
          val !== null &&
          !isQueryBuilder(val) &&
          ('node' in val || 'type' in val)),
    );
  }

  private exprContainsCol(expr: ExprNode | undefined): boolean {
    if (!expr) return false;
    if (expr.type === 'col') return true;
    if (expr.type === 'binary') {
      return this.exprContainsCol(expr.left) || this.exprContainsCol(expr.right);
    }
    if (expr.type === 'fn') {
      return expr.args.some((a) => this.exprContainsCol(a));
    }
    return false;
  }

  private getNestedOuterTables(
    innerTables: Set<string>,
    outerTables?: Set<string>,
  ): Set<string> | undefined {
    if (!outerTables) return undefined;
    return new Set(
      Array.from(outerTables).filter((t) => !innerTables.has(t)),
    );
  }

  private filterIsCorrelatedWithOuter(
    filter: QueryFilter,
    innerTables: Set<string>,
    outerTables?: Set<string>,
  ): boolean {
    if (filter.type === 'and' || filter.type === 'or') {
      return (
        filter.children?.some((c) =>
          this.filterIsCorrelatedWithOuter(c, innerTables, outerTables),
        ) ?? false
      );
    }
    if (filter.type === 'not' && filter.child) {
      return this.filterIsCorrelatedWithOuter(filter.child, innerTables, outerTables);
    }
    if (filter.type === 'cmp') {
      if (this.isRhsExprValue(filter.value)) {
        const valNode: ExprNode =
          'node' in filter.value ? filter.value.node : filter.value;
        // Self-correlation (e.g. `where('dept', '=', col('employees.dept'))` or
        // `where(col('salary').mul(2), '>', col('employees.salary'))`)
        const lhsUnqualified = !filter.colName?.includes('.');
        if (
          this.exprReferencesOuter(
            valNode,
            innerTables,
            outerTables,
            lhsUnqualified || !outerTables,
          )
        ) {
          return true;
        }
        // Preserve legacy behavior when outerTables is not supplied and RHS explicitly uses a table prefix
        if (
          !outerTables &&
          valNode.type === 'col' &&
          valNode.name.includes('.')
        ) {
          return true;
        }
      }
      const nestedSub =
        filter.subquery && isQueryBuilder(filter.subquery)
          ? filter.subquery
          : isQueryBuilder(filter.value)
            ? filter.value
            : undefined;
      if (nestedSub) {
        const nestedOuter = this.getNestedOuterTables(innerTables, outerTables);
        if (!nestedOuter || nestedOuter.size > 0) {
          if (this.isSubqueryCorrelated(nestedSub, nestedOuter)) return true;
        }
      }
    }
    if (filter.type === 'in' || filter.type === 'exists') {
      if (filter.subquery && isQueryBuilder(filter.subquery)) {
        const nestedOuter = this.getNestedOuterTables(innerTables, outerTables);
        if (!nestedOuter || nestedOuter.size > 0) {
          if (this.isSubqueryCorrelated(filter.subquery, nestedOuter)) return true;
        }
      }
    }
    if (filter.colName && this.isColRefOuter(filter.colName, innerTables, outerTables)) {
      return true;
    }
    if (this.exprReferencesOuter(filter.expr, innerTables, outerTables, false)) {
      return true;
    }
    // Check raw binary expression for self-correlation (e.g. `where('salary > employees.salary')`)
    if (filter.type === 'expr' && filter.expr?.type === 'binary') {
      const lhsUnqual = !this.exprReferencesOuter(filter.expr.left, innerTables, outerTables, true);
      if (lhsUnqual && this.exprReferencesOuter(filter.expr.right, innerTables, outerTables, true)) {
        return true;
      }
    }
    return false;
  }

  private isSubqueryCorrelated(
    sub: QueryBuilder,
    outerTables?: Set<string>,
  ): boolean {
    const innerTables = this.getQueryTables(sub);
    if (
      sub.filters.some((f) =>
        this.filterIsCorrelatedWithOuter(f, innerTables, outerTables),
      )
    ) {
      return true;
    }
    if (
      sub.havingFilters.some((f) =>
        this.filterIsCorrelatedWithOuter(f, innerTables, outerTables),
      )
    ) {
      return true;
    }
    if (
      sub.sourceSubquery &&
      this.isSubqueryCorrelated(sub.sourceSubquery, outerTables)
    ) {
      return true;
    }
    for (const j of sub.joins) {
      if (j.subquery && this.isSubqueryCorrelated(j.subquery, outerTables)) {
        return true;
      }
    }
    const nestedOuter = this.getNestedOuterTables(innerTables, outerTables);
    for (const f of sub.selectFields) {
      if (f.expr && this.exprReferencesOuter(f.expr, innerTables, outerTables, false)) {
        return true;
      }
      if (
        f.subquery &&
        (!nestedOuter || nestedOuter.size > 0) &&
        this.isSubqueryCorrelated(f.subquery, nestedOuter)
      ) {
        return true;
      }
    }
    return false;
  }

  private filterContainsCorrelatedSubquery(
    filter: QueryFilter,
    outerTables?: Set<string>,
  ): boolean {
    if (filter.type === 'and' || filter.type === 'or') {
      return (
        filter.children?.some((c) =>
          this.filterContainsCorrelatedSubquery(c, outerTables),
        ) ?? false
      );
    }
    if (filter.type === 'not' && filter.child) {
      return this.filterContainsCorrelatedSubquery(filter.child, outerTables);
    }
    const sub =
      filter.subquery && isQueryBuilder(filter.subquery)
        ? filter.subquery
        : isQueryBuilder(filter.value)
          ? filter.value
          : undefined;
    if (sub && this.isSubqueryCorrelated(sub, outerTables)) {
      return true;
    }
    return false;
  }

  private collectOuterRefCols(
    sub: QueryBuilder,
    outerTables: Set<string>,
    out: Set<string>,
  ): void {
    const innerTables = this.getQueryTables(sub);
    const visitExpr = (expr: ExprNode | undefined, allowSelfQual: boolean) => {
      if (!expr) return;
      if (expr.type === 'col') {
        if (
          this.isColRefOuter(expr.name, innerTables, outerTables) ||
          (allowSelfQual &&
            expr.name.includes('.') &&
            outerTables.has(expr.name.slice(0, expr.name.indexOf('.'))))
        ) {
          out.add(expr.name);
        }
      } else if (expr.type === 'binary') {
        visitExpr(expr.left, allowSelfQual);
        visitExpr(expr.right, allowSelfQual);
      } else if (expr.type === 'fn') {
        for (const a of expr.args) visitExpr(a, allowSelfQual);
      }
    };
    const nestedOuter = this.getNestedOuterTables(innerTables, outerTables)!;
    const visitFilter = (f: QueryFilter) => {
      if (f.type === 'and' || f.type === 'or') {
        for (const c of f.children ?? []) visitFilter(c);
        return;
      }
      if (f.type === 'not' && f.child) {
        visitFilter(f.child);
        return;
      }
      if (f.colName && this.isColRefOuter(f.colName, innerTables, outerTables)) {
        out.add(f.colName);
      }
      visitExpr(f.expr, false);
      if (f.type === 'expr' && f.expr?.type === 'binary') {
        visitExpr(f.expr.right, true);
      }
      if (f.type === 'cmp' && this.isRhsExprValue(f.value)) {
        const valNode: ExprNode = 'node' in f.value ? f.value.node : f.value;
        const lhsUnqual = !f.colName?.includes('.');
        visitExpr(valNode, lhsUnqual);
      }
      if (nestedOuter.size > 0) {
        if (f.subquery && isQueryBuilder(f.subquery)) {
          this.collectOuterRefCols(f.subquery, nestedOuter, out);
        }
        if (isQueryBuilder(f.value)) {
          this.collectOuterRefCols(f.value, nestedOuter, out);
        }
      }
    };
    for (const f of sub.filters) visitFilter(f);
    for (const f of sub.havingFilters) visitFilter(f);
    if (sub.sourceSubquery) {
      this.collectOuterRefCols(sub.sourceSubquery, outerTables, out);
    }
    for (const j of sub.joins) {
      if (j.subquery) {
        this.collectOuterRefCols(j.subquery, outerTables, out);
      }
    }
    for (const f of sub.selectFields) {
      if (f.expr) visitExpr(f.expr, false);
      if (f.subquery && nestedOuter.size > 0) {
        this.collectOuterRefCols(f.subquery, nestedOuter, out);
      }
    }
  }

  private getRowValue(row: DbRow, colRef: string): any {
    return getRowValueHelper(row, colRef);
  }

  private bindOuterRowToExpr(
    expr: ExprNode,
    outerRow: DbRow,
    innerTables: Set<string>,
    forceOuterResolution: boolean = false,
    outerTables?: Set<string>,
    allowSelfQualifiedOuter: boolean = false,
  ): ExprNode {
    if (expr.type === 'col') {
      if (forceOuterResolution) {
        return {
          type: 'literal',
          value: this.getRowValue(outerRow, expr.name) ?? null,
        };
      }
      const isOuter =
        this.isColRefOuter(expr.name, innerTables, outerTables) ||
        (allowSelfQualifiedOuter &&
          expr.name.includes('.') &&
          Boolean(
            outerTables?.has(expr.name.slice(0, expr.name.indexOf('.'))),
          ));
      if (isOuter) {
        return {
          type: 'literal',
          value: this.getRowValue(outerRow, expr.name) ?? null,
        };
      }
      return { ...expr };
    }
    if (expr.type === 'binary') {
      return {
        ...expr,
        left: this.bindOuterRowToExpr(
          expr.left,
          outerRow,
          innerTables,
          forceOuterResolution,
          outerTables,
          allowSelfQualifiedOuter,
        ),
        right: this.bindOuterRowToExpr(
          expr.right,
          outerRow,
          innerTables,
          forceOuterResolution,
          outerTables,
          allowSelfQualifiedOuter,
        ),
      };
    }
    if (expr.type === 'fn') {
      return {
        ...expr,
        args: expr.args.map((a) =>
          this.bindOuterRowToExpr(
            a,
            outerRow,
            innerTables,
            forceOuterResolution,
            outerTables,
            allowSelfQualifiedOuter,
          ),
        ),
      };
    }
    return { ...expr };
  }

  private flipComparisonOp(op: ComparisonOp): ComparisonOp {
    if (op === '<') return '>';
    if (op === '>') return '<';
    if (op === '<=') return '>=';
    if (op === '>=') return '<=';
    return op;
  }

  private bindOuterRowToFilter(
    filter: QueryFilter,
    outerRow: DbRow,
    innerTables: Set<string>,
    outerTables?: Set<string>,
  ): QueryFilter {
    if (filter.type === 'and' || filter.type === 'or') {
      return {
        ...filter,
        children: filter.children?.map((c) =>
          this.bindOuterRowToFilter(c, outerRow, innerTables, outerTables),
        ),
      };
    }
    if (filter.type === 'not' && filter.child) {
      const boundChild = this.bindOuterRowToFilter(
        filter.child,
        outerRow,
        innerTables,
        outerTables,
      );
      // SQL 3VL: NOT (UNKNOWN) must remain FALSE/UNKNOWN, never flip to TRUE
      if ((boundChild as any).__unknown) {
        return boundChild;
      }
      return {
        ...filter,
        child: boundChild,
      };
    }

    const boundExpr = filter.expr
      ? this.bindOuterRowToExpr(
          filter.expr,
          outerRow,
          innerTables,
          false,
          outerTables,
          false,
        )
      : undefined;

    // For nested subqueries, only bind columns belonging to `outerTables` (leave inner/middle refs intact)
    const nestedOuterTables = this.getNestedOuterTables(innerTables, outerTables);

    // Bind correlated LEFT-hand column references (e.g. `where('employees.id', '=', col('orders.emp_id'))`)
    if (
      filter.colName &&
      this.isColRefOuter(filter.colName, innerTables, outerTables)
    ) {
      const outerVal = this.getRowValue(outerRow, filter.colName);
      if (filter.type === 'in') {
        if (filter.subquery && isQueryBuilder(filter.subquery)) {
          return {
            type: 'in',
            expr: { type: 'literal', value: outerVal ?? null },
            subquery: this.bindOuterRowToSubquery(
              filter.subquery,
              outerRow,
              nestedOuterTables,
            ),
            notIn: filter.notIn,
          };
        }
        if (outerVal === null || outerVal === undefined) {
          return { type: 'in', values: [], notIn: false, __unknown: true } as any;
        }
        const vals = filter.values ?? [];
        if (filter.notIn && vals.some((v) => v === null || v === undefined)) {
          return { type: 'in', values: [], notIn: false, __unknown: true } as any;
        }
        const matched = vals.some((v) => valuesEqualSql(outerVal, v));
        const res = filter.notIn ? !matched : matched;
        return { type: 'in', values: [], notIn: res };
      }
      if (filter.type === 'cmp') {
        if (outerVal === null || outerVal === undefined) {
          return { type: 'in', values: [], notIn: false, __unknown: true } as any;
        }
        const rhsSub =
          filter.subquery && isQueryBuilder(filter.subquery)
            ? filter.subquery
            : isQueryBuilder(filter.value)
              ? filter.value
              : undefined;
        if (rhsSub) {
          const boundSub = this.bindOuterRowToSubquery(
            rhsSub,
            outerRow,
            nestedOuterTables,
          );
          return {
            type: 'cmp',
            expr: { type: 'literal', value: outerVal },
            op: filter.op ?? '=',
            subquery: boundSub,
            value: boundSub,
          };
        }
        if (this.isRhsExprValue(filter.value)) {
          const valNode: ExprNode =
            'node' in filter.value ? filter.value.node : filter.value;
          const resolvedRhs = this.bindOuterRowToExpr(
            valNode,
            outerRow,
            innerTables,
            false,
            outerTables,
            false,
          );
          if (resolvedRhs.type === 'col') {
            return {
              type: 'cmp',
              colName: resolvedRhs.name,
              op: this.flipComparisonOp(filter.op ?? '='),
              value: outerVal,
            };
          }
          if (resolvedRhs.type === 'literal') {
            if (resolvedRhs.value === null || resolvedRhs.value === undefined) {
              return { type: 'in', values: [], notIn: false, __unknown: true } as any;
            }
            const match = evalComparisonOp(
              outerVal,
              filter.op ?? '=',
              resolvedRhs.value,
              valuesEqualSql,
              true,
            );
            return { type: 'in', values: [], notIn: match };
          }
          return {
            type: 'cmp',
            expr: resolvedRhs,
            op: this.flipComparisonOp(filter.op ?? '='),
            value: outerVal,
          };
        }
        if (filter.value === null || filter.value === undefined) {
          return { type: 'in', values: [], notIn: false, __unknown: true } as any;
        }
        const match = evalComparisonOp(
          outerVal,
          filter.op ?? '=',
          filter.value,
          valuesEqualSql,
          true,
        );
        return { type: 'in', values: [], notIn: match };
      }
      if (filter.type === 'null') {
        const isNull = outerVal === null || outerVal === undefined;
        const match = filter.isNull ? isNull : !isNull;
        return { type: 'in', values: [], notIn: match };
      }
    }

    if (
      filter.type === 'expr' &&
      boundExpr?.type === 'binary' &&
      filter.expr?.type === 'binary'
    ) {
      const lhsUnqual = !this.exprReferencesOuter(
        filter.expr.left,
        innerTables,
        outerTables,
        true,
      );
      const rightBound = this.bindOuterRowToExpr(
        filter.expr.right,
        outerRow,
        innerTables,
        false,
        outerTables,
        lhsUnqual,
      );
      return {
        ...filter,
        expr: { ...boundExpr, right: rightBound },
      };
    }

    if (filter.type === 'cmp' && this.isRhsExprValue(filter.value)) {
      const valNode: ExprNode =
        'node' in filter.value ? filter.value.node : filter.value;
      const lhsUnqual = !filter.colName?.includes('.');
      const shouldBindRhs = this.exprReferencesOuter(
        valNode,
        innerTables,
        outerTables,
        lhsUnqual || !outerTables,
      );
      if (shouldBindRhs) {
        const resolvedExpr = this.bindOuterRowToExpr(
          valNode,
          outerRow,
          innerTables,
          !outerTables,
          outerTables,
          lhsUnqual,
        );
        // If inner column references remain (mixed inner+outer RHS), do NOT evaluate against outerRow!
        if (this.exprContainsCol(resolvedExpr)) {
          return {
            ...filter,
            expr: boundExpr,
            value: resolvedExpr,
          };
        }
        const outerVal = evalExprNode(
          resolvedExpr,
          outerRow,
          this.getUdfDefGetter(),
        );
        if (outerVal === null || outerVal === undefined) {
          return { type: 'in', values: [], notIn: false, __unknown: true } as any;
        }
        return {
          ...filter,
          expr: boundExpr,
          value: outerVal,
        };
      }
    }

    return {
      ...filter,
      expr: boundExpr,
      subquery:
        filter.subquery && isQueryBuilder(filter.subquery)
          ? this.bindOuterRowToSubquery(
              filter.subquery,
              outerRow,
              nestedOuterTables,
            )
          : filter.subquery,
      value: isQueryBuilder(filter.value)
        ? this.bindOuterRowToSubquery(
            filter.value,
            outerRow,
            nestedOuterTables,
          )
        : filter.value,
    };
  }

  private bindOuterRowToSubquery(
    sub: QueryBuilder,
    outerRow: DbRow,
    outerTables?: Set<string>,
  ): QueryBuilder {
    const cloned = sub.clone(this.db);
    const innerTables = this.getQueryTables(cloned);
    cloned.filters = cloned.filters.map((f) =>
      this.bindOuterRowToFilter(f, outerRow, innerTables, outerTables),
    );
    cloned.havingFilters = cloned.havingFilters.map((f) =>
      this.bindOuterRowToFilter(f, outerRow, innerTables, outerTables),
    );
    if (cloned.sourceSubquery) {
      cloned.sourceSubquery = this.bindOuterRowToSubquery(
        cloned.sourceSubquery,
        outerRow,
        outerTables,
      );
    }
    for (const j of cloned.joins) {
      if (j.subquery) {
        j.subquery = this.bindOuterRowToSubquery(
          j.subquery,
          outerRow,
          outerTables,
        );
      }
    }
    // Recurse into correlated SELECT expressions & subqueries while preserving intermediate table refs
    const nestedOuterTables = this.getNestedOuterTables(innerTables, outerTables);
    cloned.selectFields = cloned.selectFields.map((f) => {
      if (f.subquery) {
        return {
          ...f,
          subquery: this.bindOuterRowToSubquery(
            f.subquery,
            outerRow,
            nestedOuterTables,
          ),
        };
      }
      if (f.expr) {
        return {
          ...f,
          expr: this.bindOuterRowToExpr(
            f.expr,
            outerRow,
            innerTables,
            false,
            outerTables,
            false,
          ),
        };
      }
      return f;
    });
    return cloned;
  }

  private buildSubqueryMemoKey(
    sub: QueryBuilder,
    outerRow: DbRow,
    outerTables: Set<string>,
  ): string | null {
    const refCols = new Set<string>();
    this.collectOuterRefCols(sub, outerTables, refCols);
    if (refCols.size === 0) return null;
    const sorted = Array.from(refCols).sort();
    const vals = sorted.map((c) => this.getRowValue(outerRow, c));
    return canonicalTupleKey(vals);
  }

  private async evalScalarSubquery(
    sub: QueryBuilder,
    outerRow?: DbRow,
    outerTables?: Set<string>,
    memo?: Map<string, any>,
  ): Promise<any> {
    const isCorr = this.isSubqueryCorrelated(sub, outerTables);
    let memoKey: string | null = null;
    if (isCorr && outerRow && outerTables && memo) {
      memoKey = this.buildSubqueryMemoKey(sub, outerRow, outerTables);
      if (memoKey !== null && memo.has(memoKey)) {
        return memo.get(memoKey);
      }
    }
    const targetSub =
      outerRow && isCorr
        ? this.bindOuterRowToSubquery(sub, outerRow, outerTables)
        : sub.clone(this.db);
    const firstRow = await targetSub.first();
    const keys = firstRow ? Object.keys(firstRow) : [];
    const result = firstRow && keys.length > 0 ? firstRow[keys[0]] : null;
    if (memoKey !== null && memo) {
      memo.set(memoKey, result);
    }
    return result;
  }

  private async resolveUncorrelatedFilter(
    filter: QueryFilter,
  ): Promise<QueryFilter> {
    if (filter.type === 'and' || filter.type === 'or') {
      const children: QueryFilter[] = [];
      for (const c of filter.children ?? []) {
        children.push(await this.resolveUncorrelatedFilter(c));
      }
      return { ...filter, children };
    }
    if (filter.type === 'not' && filter.child) {
      return {
        ...filter,
        child: await this.resolveUncorrelatedFilter(filter.child),
      };
    }

    if (
      filter.type === 'in' &&
      filter.subquery &&
      isQueryBuilder(filter.subquery)
    ) {
      if (!this.isSubqueryCorrelated(filter.subquery, this.getQueryTables(this))) {
        const subRows = await filter.subquery.clone(this.db).toArray();
        const rawVals = subRows.map((r) => {
          const keys = Object.keys(r);
          return keys.length > 0 ? r[keys[0]] : null;
        });
        if (
          filter.notIn &&
          rawVals.some((v) => v === null || v === undefined)
        ) {
          // SQL 3VL: x NOT IN (..., NULL) is always UNKNOWN (FALSE in WHERE)
          return {
            type: 'in',
            colName: filter.colName,
            expr: filter.expr,
            values: [],
            notIn: false,
          };
        }
        const values = rawVals.filter((v) => v !== null && v !== undefined);
        if (values.length > MAX_IN_LIST_SIZE) {
          throw new RangeError(
            `WebDB: whereIn subquery result exceeds maximum limit of ${MAX_IN_LIST_SIZE} elements`,
          );
        }
        return {
          type: 'in',
          colName: filter.colName,
          expr: filter.expr,
          values,
          notIn: filter.notIn,
        };
      }
    }

    if (filter.type === 'exists' && filter.subquery && isQueryBuilder(filter.subquery)) {
      if (!this.isSubqueryCorrelated(filter.subquery, this.getQueryTables(this))) {
        const firstRow = await filter.subquery.clone(this.db).first();
        const exists = firstRow !== null;
        const isTrue = filter.notExists ? !exists : exists;
        return {
          type: 'in',
          values: [],
          notIn: isTrue,
        };
      }
    }

    if (filter.type === 'cmp') {
      const sub =
        filter.subquery && isQueryBuilder(filter.subquery)
          ? filter.subquery
          : isQueryBuilder(filter.value)
            ? filter.value
            : undefined;
      if (sub && !this.isSubqueryCorrelated(sub, this.getQueryTables(this))) {
        const scalarVal = await this.evalScalarSubquery(sub);
        if (scalarVal === null || scalarVal === undefined) {
          return {
            type: 'in',
            colName: filter.colName,
            expr: filter.expr,
            values: [],
            notIn: false,
          };
        }
        return {
          ...filter,
          value: scalarVal,
          subquery: undefined,
        };
      }
      if (!sub && this.isRhsExprValue(filter.value)) {
        const innerTables = this.getQueryTables(this);
        const valNode: ExprNode =
          'node' in filter.value ? filter.value.node : filter.value;
        if (!this.exprReferencesOuter(valNode, innerTables, undefined, false)) {
          const op = filter.op ?? '=';
          if (
            op === '=' ||
            op === '!=' ||
            op === '<' ||
            op === '<=' ||
            op === '>' ||
            op === '>='
          ) {
            const leftNode: ExprNode =
              filter.expr ?? { type: 'col', name: filter.colName! };
            return {
              type: 'expr',
              expr: {
                type: 'binary',
                op,
                left: leftNode,
                right: valNode,
              },
            };
          }
        }
      }
    }

    return filter;
  }

  private async resolveUncorrelatedFilters(
    filters: QueryFilter[],
  ): Promise<QueryFilter[]> {
    const out: QueryFilter[] = [];
    for (const f of filters) {
      out.push(await this.resolveUncorrelatedFilter(f));
    }
    return out;
  }

  private evalFilterTargetValue(
    row: DbRow,
    colName?: string,
    expr?: ExprNode,
  ): any {
    const udfs = this.getUdfDefGetter();
    if (colName && Object.hasOwn(row, colName) && row[colName] !== undefined) {
      return row[colName];
    }
    if (expr) {
      const defaultAlias = deriveDefaultAlias(expr);
      if (Object.hasOwn(row, defaultAlias) && row[defaultAlias] !== undefined) {
        return row[defaultAlias];
      }
      return evalExprNode(expr, row, udfs);
    }
    if (colName) {
      return this.getRowValue(row, colName);
    }
    return undefined;
  }

  private evalComparisonValues(
    leftVal: any,
    op: ComparisonOp | undefined,
    rightVal: any,
  ): boolean {
    return evalComparisonOp(leftVal, op, rightVal, valuesEqualSql, true);
  }

  private async evalFilterOnRow(
    row: DbRow,
    filter: QueryFilter,
    outerTables?: Set<string>,
    memo?: Map<QueryFilter, Map<string, any>>,
  ): Promise<boolean> {
    if (filter.type === 'and') {
      for (const c of filter.children ?? []) {
        if (!(await this.evalFilterOnRow(row, c, outerTables, memo))) return false;
      }
      return true;
    }
    if (filter.type === 'or') {
      for (const c of filter.children ?? []) {
        if (await this.evalFilterOnRow(row, c, outerTables, memo)) return true;
      }
      return false;
    }
    if (filter.type === 'not' && filter.child) {
      if ((filter.child as any).__unknown) {
        return false;
      }
      // Handle SQL 3VL for null values inside NOT (skip for constant boolean sentinels)
      if (
        (filter.child.type === 'cmp' || filter.child.type === 'in') &&
        (filter.child.colName || filter.child.expr)
      ) {
        const leftVal = this.evalFilterTargetValue(
          row,
          filter.child.colName,
          filter.child.expr,
        );
        if (leftVal === null || leftVal === undefined) {
          return false;
        }
      }
      return !(await this.evalFilterOnRow(row, filter.child, outerTables, memo));
    }
    if (filter.type === 'null') {
      const val = this.evalFilterTargetValue(row, filter.colName, filter.expr);
      const isNull = val === null || val === undefined;
      return filter.isNull ? isNull : !isNull;
    }
    if (filter.type === 'expr' && filter.expr) {
      let udfs: any;
      if (typeof (this.db as any).getUdf === 'function') {
        udfs = (name: string) => (this.db as any).getUdf(name)?.def;
      }
      const res = evalExprNode(filter.expr, row, udfs);
      return Boolean(res && res !== 0);
    }
    if (filter.type === 'exists') {
      if (filter.subquery && isQueryBuilder(filter.subquery)) {
        const activeOuter = outerTables ?? this.getQueryTables(this);
        const isCorr = this.isSubqueryCorrelated(filter.subquery, activeOuter);
        let filterMemo = memo?.get(filter);
        if (isCorr && memo && !filterMemo) {
          filterMemo = new Map<string, any>();
          memo.set(filter, filterMemo);
        }
        const memoKey =
          isCorr && filterMemo
            ? this.buildSubqueryMemoKey(filter.subquery, row, activeOuter)
            : null;
        let exists: boolean;
        if (memoKey !== null && filterMemo?.has(memoKey)) {
          exists = filterMemo.get(memoKey);
        } else {
          const bound = isCorr
            ? this.bindOuterRowToSubquery(filter.subquery, row, activeOuter)
            : filter.subquery.clone(this.db);
          const firstRow = await bound.first();
          exists = firstRow !== null;
          if (memoKey !== null && filterMemo) {
            filterMemo.set(memoKey, exists);
          }
        }
        return filter.notExists ? !exists : exists;
      }
      return Boolean(filter.notExists);
    }
    if (filter.type === 'in') {
      let values = filter.values ?? [];
      if (filter.subquery && isQueryBuilder(filter.subquery)) {
        const activeOuter = outerTables ?? this.getQueryTables(this);
        const isCorr = this.isSubqueryCorrelated(filter.subquery, activeOuter);
        let filterMemo = memo?.get(filter);
        if (isCorr && memo && !filterMemo) {
          filterMemo = new Map<string, any>();
          memo.set(filter, filterMemo);
        }
        const memoKey =
          isCorr && filterMemo
            ? this.buildSubqueryMemoKey(filter.subquery, row, activeOuter)
            : null;
        let cached: { values: any[]; hasNull: boolean } | undefined;
        if (memoKey !== null && filterMemo?.has(memoKey)) {
          cached = filterMemo.get(memoKey);
        } else {
          const bound = isCorr
            ? this.bindOuterRowToSubquery(filter.subquery, row, activeOuter)
            : filter.subquery.clone(this.db);
          const subRows = await bound.toArray();
          const rawVals = subRows.map((r) => {
            const keys = Object.keys(r);
            return keys.length > 0 ? r[keys[0]] : null;
          });
          const hasNull = rawVals.some((v) => v === null || v === undefined);
          const nonNullVals = rawVals.filter((v) => v !== null && v !== undefined);
          if (nonNullVals.length > MAX_IN_LIST_SIZE) {
            throw new RangeError(
              `WebDB: whereIn subquery result exceeds maximum limit of ${MAX_IN_LIST_SIZE} elements`,
            );
          }
          cached = { values: nonNullVals, hasNull };
          if (memoKey !== null && filterMemo) {
            filterMemo.set(memoKey, cached);
          }
        }
        if (filter.notIn && cached!.hasNull) {
          return false;
        }
        values = cached!.values;
      }
      if (!filter.colName && !filter.expr) {
        return filter.notIn ? values.length === 0 : values.length > 0;
      }
      if (values.length === 0) {
        return Boolean(filter.notIn);
      }
      const leftVal = this.evalFilterTargetValue(
        row,
        filter.colName,
        filter.expr,
      );
      if (leftVal === null || leftVal === undefined) {
        return false;
      }
      if (filter.notIn && values.some((v) => v === null || v === undefined)) {
        return false;
      }
      const matched = values.some((v) => valuesEqualSql(leftVal, v));
      return filter.notIn ? !matched : matched;
    }
    if (filter.type === 'cmp') {
      const leftVal = this.evalFilterTargetValue(
        row,
        filter.colName,
        filter.expr,
      );
      const sub =
        filter.subquery && isQueryBuilder(filter.subquery)
          ? filter.subquery
          : isQueryBuilder(filter.value)
            ? filter.value
            : undefined;
      let rightVal: any;
      if (sub) {
        const activeOuter = outerTables ?? this.getQueryTables(this);
        let filterMemo = memo?.get(filter);
        if (memo && !filterMemo) {
          filterMemo = new Map<string, any>();
          memo.set(filter, filterMemo);
        }
        rightVal = await this.evalScalarSubquery(
          sub,
          row,
          activeOuter,
          filterMemo,
        );
      } else {
        rightVal = filter.value;
      }
      return this.evalComparisonValues(leftVal, filter.op, rightVal);
    }
    return true;
  }

  private async evalFiltersOnRows(
    rows: DbRow[],
    filters: QueryFilter[],
    exprCache?: WeakMap<DbRow, Map<string, any>>,
  ): Promise<DbRow[]> {
    if (filters.length === 0 || rows.length === 0) return rows;
    const resolved = await this.resolveUncorrelatedFilters(filters);
    const outerTables = this.getQueryTables(this);
    const memo = new Map<QueryFilter, Map<string, any>>();
    let currentRows = rows;
    for (const f of resolved) {
      if (currentRows.length === 0) break;
      if (f.type === 'expr' && f.expr) {
        let udfs: any;
        if (typeof (this.db as any).getUdf === 'function') {
          udfs = (name: string) => (this.db as any).getUdf(name)?.def;
        }
        const batchResults = evalExprNodeBatch(f.expr, currentRows, udfs, 128, exprCache);
        const out: DbRow[] = [];
        const n = currentRows.length;
        for (let i = 0; i < n; i++) {
          const val = batchResults[i];
          if (val && val !== 0) {
            out.push(currentRows[i]);
          }
        }
        currentRows = out;
      } else {
        const out: DbRow[] = [];
        for (const row of currentRows) {
          if (await this.evalFilterOnRow(row, f, outerTables, memo)) {
            out.push(row);
          }
        }
        currentRows = out;
      }
    }
    return currentRows;
  }

  private getUdfDefGetter(): ((name: string) => any) | undefined {
    if (typeof (this.db as any).getUdf === 'function') {
      return (name: string) => (this.db as any).getUdf(name)?.def;
    }
    return undefined;
  }

  private async attachSelectSubqueries(rows: DbRow[]): Promise<void> {
    const subFields = this.selectFields.filter((f) => f.subquery);
    if (subFields.length === 0 || rows.length === 0) return;

    const outerTables = this.getQueryTables(this);
    const uncorrelatedCache = new Map<NormalizedSelectField, any>();
    const correlatedMemos = new Map<NormalizedSelectField, Map<string, any>>();

    for (const f of subFields) {
      if (f.subquery && !this.isSubqueryCorrelated(f.subquery, outerTables)) {
        const val = await this.evalScalarSubquery(f.subquery, undefined, outerTables);
        uncorrelatedCache.set(f, val);
      } else if (f.subquery) {
        correlatedMemos.set(f, new Map<string, any>());
      }
    }

    for (const row of rows) {
      for (const f of subFields) {
        if (uncorrelatedCache.has(f)) {
          row[f.alias] = uncorrelatedCache.get(f);
        } else if (f.subquery) {
          row[f.alias] = await this.evalScalarSubquery(
            f.subquery,
            row,
            outerTables,
            correlatedMemos.get(f),
          );
        }
      }
    }
  }

  async explain(): Promise<ExplainOutput> {
    this.assertSubqueryDepth();

    const hasHybridJoin = this.joins.some((j) => j.subquery !== undefined);
    if (this.sourceSubquery && !hasHybridJoin) {
      const flattened = this.tryFlatten();
      if (flattened) {
        return flattened.explain();
      }
    }
    if (this.sourceSubquery || hasHybridJoin) {
      const outerTables = this.getQueryTables(this);
      const resolvedFilters = await this.resolveUncorrelatedFilters(
        this.filters.filter(
          (f) => !this.filterContainsCorrelatedSubquery(f, outerTables),
        ),
      );
      const resolvedHaving = await this.resolveUncorrelatedFilters(
        this.havingFilters.filter(
          (f) => !this.filterContainsCorrelatedSubquery(f, outerTables),
        ),
      );
      return explainHybridPlan(this.db, {
        tableName: this.tableName,
        sourceSubquery: this.sourceSubquery,
        joins: this.joins,
        filters: resolvedFilters,
        selectFields: this.selectFields,
        groupKeys: this.groupKeys,
        groupCols: this.groupCols,
        aggExprs: this.aggExprs,
        havingFilters: resolvedHaving,
        orderKeys: this.orderKeys,
        limitCount: this.limitCount,
        offsetCount: this.offsetCount,
        planner: this.planner,
      });
    }

    const outerTables = this.getQueryTables(this);
    const resolvedFilters = await this.resolveUncorrelatedFilters(
      this.filters.filter(
        (f) => !this.filterContainsCorrelatedSubquery(f, outerTables),
      ),
    );
    const resolvedHaving = await this.resolveUncorrelatedFilters(
      this.havingFilters.filter(
        (f) => !this.filterContainsCorrelatedSubquery(f, outerTables),
      ),
    );
    const nonSubSelectFields = this.selectFields.filter((f) => !f.subquery);
    const selectExprs: ParsedSelectExpr[] = nonSubSelectFields.map((f) => ({
      expr: f.expr ?? { type: 'col', name: f.sourceCol ?? f.alias },
      alias: f.alias,
    }));

    return this.db.explainQuery(this.tableName, resolvedFilters, {
      joins: this.joins.length > 0 ? this.joins : undefined,
      orderBy: this.orderKeys.length > 0 ? this.orderKeys : undefined,
      groupBy:
        this.groupKeys.length > 0
          ? this.groupKeys
          : this.groupCols.length > 0
            ? this.groupCols
            : undefined,
      aggregates: this.aggExprs.length > 0 ? this.aggExprs : undefined,
      having: resolvedHaving.length > 0 ? resolvedHaving : undefined,
      select: nonSubSelectFields.length > 0 ? nonSubSelectFields : undefined,
      selectExprs: selectExprs.length > 0 ? selectExprs : undefined,
      limit: this.limitCount !== null ? this.limitCount : undefined,
      offset: this.offsetCount !== null ? this.offsetCount : undefined,
      planner: this.planner,
    });
  }

  toArray(): Promise<DbRow[]> {
    this.assertSubqueryDepth();
    const callerTracker = getActiveLiveQueryTracker();
    notifyLiveQueryTableRead(this.db, this.getReferencedTables());
    const promise = this._toArrayInternal();
    return trackLiveQueryPromise(promise, callerTracker);
  }

  private async _toArrayInternal(): Promise<DbRow[]> {
    const hasHybridJoin = this.joins.some((j) => j.subquery !== undefined);

    // 1. Derived table (`db.from(subquery)`) or hybrid JOIN with subquery
    if (this.sourceSubquery && !hasHybridJoin) {
      const flattened = this.tryFlatten();
      if (flattened) {
        return flattened._toArrayInternal();
      }
    }

    const outerTables = this.getQueryTables(this);
    const hasCorrelatedWhere = this.filters.some((f) =>
      this.filterContainsCorrelatedSubquery(f, outerTables),
    );
    const hasCorrelatedHaving = this.havingFilters.some((f) =>
      this.filterContainsCorrelatedSubquery(f, outerTables),
    );
    const hasSelectSubqueries = this.selectFields.some((f) => f.subquery);
    const hasCorrelatedSelectSubqueries = this.selectFields.some(
      (f) => f.subquery && this.isSubqueryCorrelated(f.subquery, outerTables),
    );
    const orderByReferencesSelectSubquery =
      hasSelectSubqueries &&
      doesOrderByReferenceSelectSubquery(this.orderKeys, this.selectFields);

    const uncorrelatedWhereFilters = await this.resolveUncorrelatedFilters(
      this.filters.filter(
        (f) => !this.filterContainsCorrelatedSubquery(f, outerTables),
      ),
    );
    const correlatedWhereFilters = this.filters.filter((f) =>
      this.filterContainsCorrelatedSubquery(f, outerTables),
    );

    const hasJoins = this.joins.length > 0;
    const hasOrderBy = this.orderKeys.length > 0;
    const hasAggsOrGrouping =
      this.aggExprs.length > 0 ||
      this.groupKeys.length > 0 ||
      this.groupCols.length > 0;

    if (this.sourceSubquery || hasHybridJoin) {
      return executeHybridPlan(this.db, {
        tableName: this.tableName,
        sourceSubquery: this.sourceSubquery,
        joins: this.joins,
        uncorrelatedFilters: uncorrelatedWhereFilters,
        correlatedFilters: correlatedWhereFilters,
        selectFields: this.selectFields,
        groupKeys: this.groupKeys,
        groupCols: this.groupCols,
        aggExprs: this.aggExprs,
        havingFilters: this.havingFilters,
        orderKeys: this.orderKeys,
        limitCount: this.limitCount,
        offsetCount: this.offsetCount,
        planner: this.planner,
        hasSelectSubqueries,
        attachSelectSubqueries: (r) => this.attachSelectSubqueries(r),
        evalFiltersOnRows: (r, f, c) => this.evalFiltersOnRows(r, f, c),
        getUdf: this.getUdfDefGetter(),
      });
    }

    // 2. Correlated WHERE: execute base scan via VDBE, filter in JS, then run unified pipeline
    if (hasCorrelatedWhere) {
      const exprCache = new WeakMap<DbRow, Map<string, any>>();
      let rows = await this.db.executeQuery(
        this.tableName,
        uncorrelatedWhereFilters,
        {
          limit: null,
          offset: null,
          sortCol: null,
          sortDir: this.sortDir,
          joins: hasJoins ? this.joins : undefined,
          planner: this.planner,
        },
      );

      rows = await this.evalFiltersOnRows(
        rows,
        correlatedWhereFilters,
        exprCache,
      );

      return runJsPostPipeline({
        rows,
        selectFields: this.selectFields,
        groupKeys: this.groupKeys,
        groupCols: this.groupCols,
        aggExprs: this.aggExprs,
        havingFilters: this.havingFilters,
        orderKeys: this.orderKeys,
        limitCount: this.limitCount,
        offsetCount: this.offsetCount,
        needsAggregation: hasAggsOrGrouping,
        needsHaving: this.havingFilters.length > 0,
        needsSort: hasOrderBy,
        needsSlice: true,
        hasSelectSubqueries,
        attachSelectSubqueries: (r) => this.attachSelectSubqueries(r),
        evalFiltersOnRows: (r, f, c) => this.evalFiltersOnRows(r, f, c),
        getUdf: this.getUdfDefGetter(),
        exprCache,
      });
    }

    // 3. Standard VDBE execution + unified JS post-processing tail
    const resolvedHavingFilters = await this.resolveUncorrelatedFilters(
      this.havingFilters.filter(
        (f) => !this.filterContainsCorrelatedSubquery(f, outerTables),
      ),
    );

    const nonSubSelectFields = this.selectFields.filter((f) => !f.subquery);
    const selectExprs: ParsedSelectExpr[] = nonSubSelectFields.map((f) => ({
      expr: f.expr ?? { type: 'col', name: f.sourceCol ?? f.alias },
      alias: f.alias,
    }));

    const hasBatchedUdfsInSelect =
      !hasAggsOrGrouping &&
      nonSubSelectFields.some((f) => f.expr && exprHasBatchedUdf(f.expr, this.db));

    const hasBatchedUdfsInWhere =
      !hasAggsOrGrouping &&
      uncorrelatedWhereFilters.some(
        (f) => f.type === 'expr' && f.expr && exprHasBatchedUdf(f.expr, this.db),
      );

    const batchedWhereFilters = hasBatchedUdfsInWhere
      ? uncorrelatedWhereFilters.filter(
          (f) => f.type === 'expr' && f.expr && exprHasBatchedUdf(f.expr, this.db),
        )
      : [];
    const vdbeWhereFilters = hasBatchedUdfsInWhere
      ? uncorrelatedWhereFilters.filter(
          (f) => !(f.type === 'expr' && f.expr && exprHasBatchedUdf(f.expr, this.db)),
        )
      : uncorrelatedWhereFilters;

    const orderByReferencesBatchedUdf =
      hasOrderBy &&
      this.orderKeys.some((k) => {
        const col =
          k.colName ?? (k.expr ? deriveDefaultAlias(k.expr) : undefined);
        if (!col) return false;
        const matchingField = nonSubSelectFields.find(
          (f) => f.alias === col || f.sourceCol === col,
        );
        if (
          matchingField &&
          matchingField.expr &&
          exprHasBatchedUdf(matchingField.expr, this.db)
        ) {
          return true;
        }
        if (k.expr && exprHasBatchedUdf(k.expr, this.db)) {
          return true;
        }
        return false;
      });

    let vdbeSelectExprs: ParsedSelectExpr[] = selectExprs;
    let vdbeSelectFields: typeof nonSubSelectFields | undefined =
      nonSubSelectFields;

    if (
      nonSubSelectFields.length > 0 &&
      (hasBatchedUdfsInSelect || hasBatchedUdfsInWhere)
    ) {
      const vdbeExprMap = new Map<string, ParsedSelectExpr>();
      const neededCols = new Set<string>();
      const batchedAliases = new Set<string>();

      for (const f of nonSubSelectFields) {
        if (f.expr && exprHasBatchedUdf(f.expr, this.db)) {
          batchedAliases.add(f.alias);
          const cols = extractReferencedColumns(f.expr);
          for (const c of cols) neededCols.add(c);
        } else {
          const expr = f.expr ?? { type: 'col', name: f.sourceCol ?? f.alias };
          vdbeExprMap.set(f.alias, { expr, alias: f.alias });
        }
      }

      for (const f of batchedWhereFilters) {
        if (f.expr) {
          const cols = extractReferencedColumns(f.expr);
          for (const c of cols) neededCols.add(c);
        }
      }

      if (hasOrderBy) {
        for (const k of this.orderKeys) {
          const col = k.colName;
          if (col && !batchedAliases.has(col)) neededCols.add(col);
          if (k.expr) {
            const cols = extractReferencedColumns(k.expr);
            for (const c of cols) neededCols.add(c);
          }
        }
      }

      for (const colName of neededCols) {
        if (!batchedAliases.has(colName) && !vdbeExprMap.has(colName)) {
          vdbeExprMap.set(colName, {
            expr: { type: 'col', name: colName },
            alias: colName,
          });
        }
      }

      vdbeSelectExprs = Array.from(vdbeExprMap.values());
      vdbeSelectFields = undefined;
    }

    if (
      hasJoins &&
      hasOrderBy &&
      !hasAggsOrGrouping &&
      vdbeSelectExprs.length > 0
    ) {
      for (const k of this.orderKeys) {
        const col = k.colName;
        if (col) {
          const short = col.includes('.')
            ? col.slice(col.lastIndexOf('.') + 1)
            : col;
          const found = nonSubSelectFields.some(
            (f) =>
              f.alias === col ||
              f.alias === short ||
              f.sourceCol === col ||
              f.sourceCol === short,
          );
          if (
            !found &&
            !vdbeSelectExprs.some((s) => s.alias === `__sort_${col}`) &&
            !(
              orderByReferencesSelectSubquery &&
              this.selectFields.some((f) => f.subquery && f.alias === col)
            )
          ) {
            vdbeSelectExprs.push({
              expr: { type: 'col', name: col },
              alias: `__sort_${col}`,
            });
          }
        }
      }
    }

    // If correlated SELECT subqueries or ORDER BY on subquery alias need outer row
    // columns that weren't explicitly selected, fetch full rows from VDBE when not aggregating.
    const passSelectToVdbe =
      (!hasCorrelatedSelectSubqueries && !orderByReferencesSelectSubquery) ||
      hasAggsOrGrouping;

    const orderByReferencesNonBaseSelectAlias =
      !passSelectToVdbe &&
      hasOrderBy &&
      this.orderKeys.some((k) => {
        const raw = k.colName ?? (k.expr ? deriveDefaultAlias(k.expr) : undefined);
        if (!raw) return false;
        const lower = raw.toLowerCase();
        return this.selectFields.some(
          (f) =>
            f.alias.toLowerCase() === lower &&
            (f.subquery !== undefined ||
              (f.expr !== undefined && f.expr.type !== 'col') ||
              (f.sourceCol !== undefined && f.sourceCol !== f.alias)),
        );
      });

    const deferSortAndSlice =
      orderByReferencesSelectSubquery ||
      orderByReferencesNonBaseSelectAlias ||
      orderByReferencesBatchedUdf ||
      hasCorrelatedHaving ||
      (batchedWhereFilters.length > 0 && hasOrderBy);

    const exprCache = new WeakMap<DbRow, Map<string, any>>();

    const rawRows = await this.db.executeQuery(
      this.tableName,
      vdbeWhereFilters,
      {
        limit:
          (hasOrderBy && hasAggsOrGrouping) || deferSortAndSlice
            ? null
            : this.limitCount,
        offset:
          (hasOrderBy && hasAggsOrGrouping) || deferSortAndSlice
            ? null
            : this.offsetCount,
        sortCol:
          hasJoins ||
          orderByReferencesBatchedUdf ||
          orderByReferencesSelectSubquery ||
          orderByReferencesNonBaseSelectAlias
            ? null
            : this.sortCol,
        sortDir: this.sortDir,
        orderBy:
          (hasJoins && hasAggsOrGrouping) ||
          orderByReferencesBatchedUdf ||
          orderByReferencesSelectSubquery ||
          orderByReferencesNonBaseSelectAlias
            ? undefined
            : hasOrderBy
              ? this.orderKeys
              : undefined,
        joins: hasJoins ? this.joins : undefined,
        groupBy:
          this.groupKeys.length > 0
            ? this.groupKeys
            : this.groupCols.length > 0
              ? this.groupCols
              : undefined,
        aggregates: this.aggExprs.length > 0 ? this.aggExprs : undefined,
        having:
          resolvedHavingFilters.length > 0 ? resolvedHavingFilters : undefined,
        select:
          passSelectToVdbe && vdbeSelectFields && vdbeSelectFields.length > 0
            ? vdbeSelectFields
            : undefined,
        selectExprs:
          passSelectToVdbe && vdbeSelectExprs.length > 0
            ? vdbeSelectExprs
            : undefined,
        planner: this.planner,
        batchedWhereFilters:
          batchedWhereFilters.length > 0 ? batchedWhereFilters : undefined,
        exprCache,
      },
    );

    let rows = rawRows;
    const batchedAlreadySliced =
      batchedWhereFilters.length > 0 && !hasOrderBy && !hasCorrelatedHaving;
    if (batchedWhereFilters.length > 0 && !(rawRows as any).batchedWhereFiltered) {
      rows = await this.evalFiltersOnRows(rows, batchedWhereFilters, exprCache);
    }

    const corrHaving = hasCorrelatedHaving
      ? this.havingFilters.filter((f) =>
          this.filterContainsCorrelatedSubquery(f, outerTables),
        )
      : [];

    const isOrderSatisfied = (rawRows as any).isOrderSatisfied === true;
    const needsJsSort =
      hasOrderBy &&
      (orderByReferencesSelectSubquery ||
        orderByReferencesNonBaseSelectAlias ||
        orderByReferencesBatchedUdf ||
        ((hasAggsOrGrouping || hasJoins) && !isOrderSatisfied));
    const needsJsSlice =
      needsJsSort ||
      hasCorrelatedHaving ||
      batchedAlreadySliced ||
      (batchedWhereFilters.length > 0 && hasOrderBy);

    const alreadyProjectedByVdbe =
      passSelectToVdbe && nonSubSelectFields.length > 0;

    return runJsPostPipeline({
      rows,
      selectFields: this.selectFields,
      groupKeys: this.groupKeys,
      groupCols: this.groupCols,
      aggExprs: this.aggExprs,
      havingFilters: corrHaving,
      orderKeys: this.orderKeys,
      limitCount: this.limitCount,
      offsetCount: this.offsetCount,
      needsAggregation: false,
      needsHaving: hasCorrelatedHaving,
      needsSort: needsJsSort,
      needsSlice: needsJsSlice,
      hasSelectSubqueries,
      attachSelectSubqueries: (r) => this.attachSelectSubqueries(r),
      evalFiltersOnRows: (r, f, c) => this.evalFiltersOnRows(r, f, c),
      getUdf: this.getUdfDefGetter(),
      exprCache,
      alreadyProjectedByVdbe,
    });
  }

  first(): Promise<DbRow | null> {
    const callerTracker = getActiveLiveQueryTracker();
    this.limit(1);
    this.assertSubqueryDepth();
    notifyLiveQueryTableRead(this.db, this.getReferencedTables());
    const promise = this._toArrayInternal().then((rows) =>
      rows.length > 0 ? rows[0] : null,
    );
    return trackLiveQueryPromise(promise, callerTracker);
  }

  /**
   * Turns this query into a reactive LiveQueryController that automatically
   * re-executes whenever any table referenced by the query (including JOINs
   * and subqueries) is modified locally or from another tab/worker.
   *
   * @example
   * ```ts
   * const live = db
   *   .from('todos')
   *   .where('completed', '=', false)
   *   .live((rows) => render(rows));
   *
   * // Later:
   * live.destroy();
   * ```
   */
  live<T = DbRow[]>(
    callbackOrOptions?: ((rows: T, state: LiveQueryState<T>) => void) | LiveQueryOptions<T>,
    options?: LiveQueryOptions<T>,
  ): LiveQueryController<T> {
    return liveQuery<T>(
      () => this.clone(this.db).toArray() as unknown as Promise<T>,
      callbackOrOptions,
      options,
    );
  }

  private resolveDmlOptions(options?: DmlOptions): DmlOptions | undefined {
    const effectiveLimit =
      options?.limit ?? (this.limitCount !== null ? this.limitCount : undefined);
    if (effectiveLimit === undefined) return options;
    return { ...options, limit: effectiveLimit };
  }

  private async resolveDmlFilters(
    execDb: IDatabaseQueryExecutor,
    dmlOptions?: DmlOptions,
  ): Promise<{ filters: QueryFilter[]; emptyMatch: boolean }> {
    const bound = execDb === this.db ? this : this.clone(execDb);
    const resolvedFilters = await bound.resolveUncorrelatedFilters(bound.filters);
    const hasCorrelated = resolvedFilters.some((f) =>
      bound.filterContainsCorrelatedSubquery(f, bound.getQueryTables(bound)),
    );
    if (!hasCorrelated) {
      return { filters: resolvedFilters, emptyMatch: false };
    }

    // Evaluate correlated filters cleanly via QueryBuilder's correlated executor,
    // then translate matched rows into concrete PK / exact-row filters for DML.
    const matcher = bound.clone(execDb);
    matcher.selectFields = [];
    matcher.aggExprs = [];
    matcher.groupCols = [];
    matcher.groupKeys = [];
    matcher.havingFilters = [];
    matcher.offsetCount = null;
    matcher.limitCount = dmlOptions?.limit ?? matcher.limitCount;
    const matchedRows = await matcher.toArray();
    if (matchedRows.length === 0) {
      return { filters: [], emptyMatch: true };
    }

    const tableMeta = execDb.getTable
      ? await execDb.getTable(this.tableName)
      : undefined;
    const pkCols: string[] = tableMeta?.primaryKey ?? [];
    if (pkCols.length === 1) {
      const pkCol = pkCols[0];
      return {
        filters: [
          {
            type: 'in',
            colName: pkCol,
            values: matchedRows.map((r) => r[pkCol]),
          },
        ],
        emptyMatch: false,
      };
    }

    const keyCols: string[] =
      pkCols.length > 1
        ? pkCols
        : tableMeta
          ? tableMeta.columns.map((c) => c.name)
          : Object.keys(matchedRows[0]);
    const rowPredicates: QueryFilter[] = matchedRows.map((row) => ({
      type: 'and',
      children: keyCols.map((col: string) => {
        const val = row[col];
        if (val === null || val === undefined) {
          return { type: 'null', colName: col, isNull: true } as QueryFilter;
        }
        return {
          type: 'cmp',
          colName: col,
          op: '=',
          value: val,
        } as QueryFilter;
      }),
    }));

    return {
      filters:
        rowPredicates.length === 1
          ? [rowPredicates[0]]
          : [{ type: 'or', children: rowPredicates }],
      emptyMatch: false,
    };
  }

  private async runIsolatedDml(
    dmlOptions: DmlOptions | undefined,
    mutate: (
      execDb: IDatabaseQueryExecutor,
      filters: QueryFilter[],
    ) => Promise<number>,
  ): Promise<number> {
    const hasCorrelated = this.filters.some((f) =>
      this.filterContainsCorrelatedSubquery(f, this.getQueryTables(this)),
    );
    const inActiveTx = (this.db as any).currentLeaseId != null;

    if (
      hasCorrelated &&
      !inActiveTx &&
      typeof this.db.transaction === 'function'
    ) {
      return this.db.transaction(async (tx) => {
        const { filters, emptyMatch } = await this.resolveDmlFilters(
          tx,
          dmlOptions,
        );
        if (emptyMatch) return 0;
        return mutate(tx, filters);
      }, dmlOptions);
    }

    const { filters, emptyMatch } = await this.resolveDmlFilters(
      this.db,
      dmlOptions,
    );
    if (emptyMatch) return 0;
    return mutate(this.db, filters);
  }

  async update(
    patch: Partial<DbRow>,
    options?: DmlOptions,
  ): Promise<number> {
    if (this.sourceSubquery) {
      throw new Error(
        'WebDB: UPDATE is not supported on derived table subqueries',
      );
    }
    if (!this.db.executeUpdate) {
      throw new Error('Database executor does not support executeUpdate');
    }
    this.assertSubqueryDepth();
    const dmlOptions = this.resolveDmlOptions(options);
    return this.runIsolatedDml(dmlOptions, (execDb, filters) =>
      execDb.executeUpdate!(this.tableName, filters, patch, dmlOptions),
    );
  }

  async delete(options?: DmlOptions): Promise<number> {
    if (this.sourceSubquery) {
      throw new Error(
        'WebDB: DELETE is not supported on derived table subqueries',
      );
    }
    if (!this.db.executeDelete) {
      throw new Error('Database executor does not support executeDelete');
    }
    this.assertSubqueryDepth();
    const dmlOptions = this.resolveDmlOptions(options);
    return this.runIsolatedDml(dmlOptions, (execDb, filters) =>
      execDb.executeDelete!(this.tableName, filters, dmlOptions),
    );
  }
}
