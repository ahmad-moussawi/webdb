import {
  liveQuery,
  type ComparisonOp,
  type DbRow,
  type DbValue,
  type DmlOptions,
  type LiveQueryController,
  type LiveQueryOptions,
  type LiveQueryState,
  type QueryBuilder,
  type WebDB,
} from '@ahmadmoussawi/webdb';
import type { PrimaryKeyValue } from './columns.js';
import {
  chunkArray,
  collectReferencedTables,
  eagerLoadCounts,
  eagerLoadRelations,
  mergeWithSpec,
  ORM_IN_CHUNK_SIZE,
  resolveWhereHasConstraint,
  type ResolvedWhereHasConstraint,
  type WhereHasClause,
} from './eager_loader.js';
import { InvalidModelConfigurationError, ModelNotFoundError } from './errors.js';
import {
  getDbColumnName,
  getModelMetadata,
  hydrateModelInstance,
  toDbFilterValue,
  type ModelMetadata,
} from './metadata.js';
import { makeTimestampValue } from './model.js';
import type {
  ApplyEager,
  RelationKeys,
  ResolveTargetCtor,
  WithCountSpec,
  WithSpec,
} from './relations.js';
import type {
  ComparisonOperator,
  ModelAttributes,
  ModelConstructor,
  ModelsRegistry,
  ModelUpdateInput,
  OrmRuntime,
  PaginationResult,
} from './types.js';

type FilterOp =
  | {
      readonly kind: 'cmp';
      readonly isOr: boolean;
      readonly negated: boolean;
      readonly prop: string;
      readonly op: ComparisonOperator;
      readonly value: any;
    }
  | {
      readonly kind: 'null';
      readonly isOr: boolean;
      readonly isNull: boolean;
      readonly prop: string;
    }
  | {
      readonly kind: 'in';
      readonly isOr: boolean;
      readonly notIn: boolean;
      readonly prop: string;
      readonly values: any[];
    }
  | {
      readonly kind: 'group';
      readonly isOr: boolean;
      readonly negated: boolean;
      readonly ops: readonly FilterOp[];
    }
  | {
      readonly kind: 'whereHas';
      readonly isOr: boolean;
      readonly negate: boolean;
      readonly relationName: string;
      readonly callback?: (q: any) => any;
    }
  | {
      readonly kind: 'resolvedWhereHas';
      readonly isOr: boolean;
      readonly constraint: ResolvedWhereHasConstraint | null;
    };

type TrashedMode = 'exclude' | 'with' | 'only';

export type ScopeName<TM extends ModelConstructor> =
  'scopes' extends keyof TM
    ? Exclude<TM['scopes'], undefined> extends infer S
      ? string extends keyof S
        ? never
        : keyof S & string
      : never
    : never;

export type ScopeArgs<
  TM extends ModelConstructor,
  S extends ScopeName<TM>,
> = 'scopes' extends keyof TM
  ? Exclude<TM['scopes'], undefined>[S] extends (
      q: any,
      ...args: infer A
    ) => any
    ? A
    : never
  : never;

export type ColumnKey<TM extends ModelConstructor> = keyof TM['columns'] & string;
export type ColumnValue<
  TM extends ModelConstructor,
  K extends ColumnKey<TM>,
> = TM['columns'][K]['_value'];

export type StringColumnKey<TM extends ModelConstructor> = {
  [K in ColumnKey<TM>]: NonNullable<ColumnValue<TM, K>> extends string
    ? K
    : never;
}[ColumnKey<TM>];

const createQueryFn = <
  TM extends ModelConstructor,
  TModels extends ModelsRegistry = ModelsRegistry,
>(
  db: WebDB,
  ctor: TM,
  models: TModels | null,
): ModelQueryBuilder<TM, TModels> =>
  new ModelQueryBuilder<TM, TModels>(db, ctor, models);

const defaultOrmRuntime: OrmRuntime = {
  createQuery: createQueryFn,
  eagerLoadRelations: (db, models, parentCtor, parents, withSpec) =>
    eagerLoadRelations(db, models, parentCtor, parents, withSpec, createQueryFn),
};

export function getDefaultOrmRuntime(): OrmRuntime {
  return defaultOrmRuntime;
}

export class ModelQueryBuilder<
  TM extends ModelConstructor,
  TModels extends ModelsRegistry = ModelsRegistry,
  TLoaded = Record<never, never>,
  TCounts = Record<never, never>,
> {
  private readonly db: WebDB;
  private readonly ctor: TM;
  private readonly meta: ModelMetadata;
  private readonly models: TModels | null;

  private baseOps: FilterOp[] = [];
  private filterOps: FilterOp[] = [];
  private orderClauses: Array<{ prop: string; direction: 'asc' | 'desc' }> = [];
  private limitCount: number | null = null;
  private offsetCount: number | null = null;
  private trashedMode: TrashedMode = 'exclude';
  private isGrouped: boolean = false;
  private withSpec: Record<string, any> = {};
  private withCountSpec: Record<string, any> = {};
  private whereHasClauses: WhereHasClause[] = [];

  constructor(db: WebDB, ctor: TM, models: TModels | null = null) {
    this.db = db;
    this.ctor = ctor;
    this.meta = getModelMetadata(ctor);
    this.models = models;
  }

  public clone(): ModelQueryBuilder<TM, TModels, TLoaded, TCounts> {
    const copy = new ModelQueryBuilder<TM, TModels, TLoaded, TCounts>(
      this.db,
      this.ctor,
      this.models,
    );
    copy.baseOps = this.baseOps.slice();
    copy.filterOps = this.filterOps.slice();
    copy.orderClauses = this.orderClauses.slice();
    copy.limitCount = this.limitCount;
    copy.offsetCount = this.offsetCount;
    copy.trashedMode = this.trashedMode;
    copy.isGrouped = this.isGrouped;
    copy.withSpec = mergeWithSpec({}, this.withSpec);
    copy.withCountSpec = { ...this.withCountSpec };
    copy.whereHasClauses = this.whereHasClauses.slice();
    return copy;
  }

  /** @internal Adds a base relation constraint that cannot be bypassed by user `orWhere`. */
  public addBaseWhere(prop: string, op: ComparisonOperator, value: any): this {
    this.baseOps.push({
      kind: 'cmp',
      isOr: false,
      negated: false,
      prop,
      op,
      value,
    });
    return this;
  }

  /** @internal Adds a base relation IN constraint that cannot be bypassed by user `orWhere`. */
  public addBaseWhereIn(prop: string, values: any[]): this {
    this.baseOps.push({
      kind: 'in',
      isOr: false,
      notIn: false,
      prop,
      values: values.slice(),
    });
    return this;
  }

  // --------------------------------------------------------------------------
  // Filter Methods
  // --------------------------------------------------------------------------

  private addWhere(
    isOr: boolean,
    negated: boolean,
    colOrRecordOrCb:
      | ColumnKey<TM>
      | Partial<ModelAttributes<TM>>
      | ((q: ModelQueryBuilder<TM, TModels, TLoaded, TCounts>) => void),
    op?: ComparisonOperator,
    value?: any,
  ): this {
    if (typeof colOrRecordOrCb === 'function') {
      const sub = new ModelQueryBuilder<TM, TModels, TLoaded, TCounts>(
        this.db,
        this.ctor,
        this.models,
      );
      sub.trashedMode = 'with';
      sub.isGrouped = true;
      colOrRecordOrCb(sub);
      if (sub.filterOps.length > 0) {
        this.filterOps.push({
          kind: 'group',
          isOr,
          negated,
          ops: sub.filterOps,
        });
      }
      return this;
    }

    if (
      op === undefined &&
      value === undefined &&
      typeof colOrRecordOrCb === 'object' &&
      colOrRecordOrCb !== null
    ) {
      const entries = Object.entries(colOrRecordOrCb).filter(
        ([, v]) => v !== undefined,
      );
      if (entries.length === 0) return this;
      const toRecordOp = (k: string, v: any, entryIsOr: boolean): FilterOp =>
        v === null
          ? { kind: 'null', isOr: entryIsOr, isNull: true, prop: k }
          : {
              kind: 'cmp',
              isOr: entryIsOr,
              negated: false,
              prop: k,
              op: '=',
              value: v,
            };

      if (!isOr && !negated) {
        for (const [k, v] of entries) {
          this.filterOps.push(toRecordOp(k, v, false));
        }
      } else {
        this.filterOps.push({
          kind: 'group',
          isOr,
          negated,
          ops: entries.map(([k, v]) => toRecordOp(k, v, false)),
        });
      }
      return this;
    }

    if (typeof colOrRecordOrCb === 'string' && op !== undefined) {
      this.filterOps.push({
        kind: 'cmp',
        isOr,
        negated,
        prop: colOrRecordOrCb,
        op,
        value,
      });
    }
    return this;
  }

  public where<K extends ColumnKey<TM>>(
    column: K,
    op: ComparisonOperator,
    value: ColumnValue<TM, K>,
  ): this;
  public where(record: Partial<ModelAttributes<TM>>): this;
  public where(
    callback: (q: ModelQueryBuilder<TM, TModels, TLoaded, TCounts>) => void,
  ): this;
  public where(
    colOrRecordOrCb:
      | ColumnKey<TM>
      | Partial<ModelAttributes<TM>>
      | ((q: ModelQueryBuilder<TM, TModels, TLoaded, TCounts>) => void),
    op?: ComparisonOperator,
    value?: any,
  ): this {
    return this.addWhere(false, false, colOrRecordOrCb, op, value);
  }

  public orWhere<K extends ColumnKey<TM>>(
    column: K,
    op: ComparisonOperator,
    value: ColumnValue<TM, K>,
  ): this;
  public orWhere(record: Partial<ModelAttributes<TM>>): this;
  public orWhere(
    callback: (q: ModelQueryBuilder<TM, TModels, TLoaded, TCounts>) => void,
  ): this;
  public orWhere(
    colOrRecordOrCb:
      | ColumnKey<TM>
      | Partial<ModelAttributes<TM>>
      | ((q: ModelQueryBuilder<TM, TModels, TLoaded, TCounts>) => void),
    op?: ComparisonOperator,
    value?: any,
  ): this {
    return this.addWhere(true, false, colOrRecordOrCb, op, value);
  }

  public whereNot<K extends ColumnKey<TM>>(
    column: K,
    op: ComparisonOperator,
    value: ColumnValue<TM, K>,
  ): this;
  public whereNot(
    callback: (q: ModelQueryBuilder<TM, TModels, TLoaded, TCounts>) => void,
  ): this;
  public whereNot(
    colOrCb:
      | ColumnKey<TM>
      | ((q: ModelQueryBuilder<TM, TModels, TLoaded, TCounts>) => void),
    op?: ComparisonOperator,
    value?: any,
  ): this {
    return this.addWhere(false, true, colOrCb, op, value);
  }

  public orWhereNot<K extends ColumnKey<TM>>(
    column: K,
    op: ComparisonOperator,
    value: ColumnValue<TM, K>,
  ): this;
  public orWhereNot(
    callback: (q: ModelQueryBuilder<TM, TModels, TLoaded, TCounts>) => void,
  ): this;
  public orWhereNot(
    colOrCb:
      | ColumnKey<TM>
      | ((q: ModelQueryBuilder<TM, TModels, TLoaded, TCounts>) => void),
    op?: ComparisonOperator,
    value?: any,
  ): this {
    return this.addWhere(true, true, colOrCb, op, value);
  }

  public whereIn<K extends ColumnKey<TM>>(
    column: K,
    values: readonly ColumnValue<TM, K>[],
  ): this {
    this.filterOps.push({
      kind: 'in',
      isOr: false,
      notIn: false,
      prop: column,
      values: values.slice(),
    });
    return this;
  }

  public whereNotIn<K extends ColumnKey<TM>>(
    column: K,
    values: readonly ColumnValue<TM, K>[],
  ): this {
    this.filterOps.push({
      kind: 'in',
      isOr: false,
      notIn: true,
      prop: column,
      values: values.slice(),
    });
    return this;
  }

  public orWhereIn<K extends ColumnKey<TM>>(
    column: K,
    values: readonly ColumnValue<TM, K>[],
  ): this {
    this.filterOps.push({
      kind: 'in',
      isOr: true,
      notIn: false,
      prop: column,
      values: values.slice(),
    });
    return this;
  }

  public orWhereNotIn<K extends ColumnKey<TM>>(
    column: K,
    values: readonly ColumnValue<TM, K>[],
  ): this {
    this.filterOps.push({
      kind: 'in',
      isOr: true,
      notIn: true,
      prop: column,
      values: values.slice(),
    });
    return this;
  }

  public whereNull<K extends ColumnKey<TM>>(column: K): this {
    this.filterOps.push({ kind: 'null', isOr: false, isNull: true, prop: column });
    return this;
  }

  public whereNotNull<K extends ColumnKey<TM>>(column: K): this {
    this.filterOps.push({ kind: 'null', isOr: false, isNull: false, prop: column });
    return this;
  }

  public orWhereNull<K extends ColumnKey<TM>>(column: K): this {
    this.filterOps.push({ kind: 'null', isOr: true, isNull: true, prop: column });
    return this;
  }

  public orWhereNotNull<K extends ColumnKey<TM>>(column: K): this {
    this.filterOps.push({ kind: 'null', isOr: true, isNull: false, prop: column });
    return this;
  }

  public whereLike<K extends StringColumnKey<TM>>(
    column: K,
    pattern: string,
  ): this {
    return this.where(column, 'like', pattern as ColumnValue<TM, K>);
  }

  public whereNotLike<K extends StringColumnKey<TM>>(
    column: K,
    pattern: string,
  ): this {
    return this.where(column, 'not like', pattern as ColumnValue<TM, K>);
  }

  public whereStartsWith<K extends StringColumnKey<TM>>(
    column: K,
    prefix: string,
  ): this {
    return this.where(column, 'starts_with', prefix as ColumnValue<TM, K>);
  }

  public whereEndsWith<K extends StringColumnKey<TM>>(
    column: K,
    suffix: string,
  ): this {
    return this.where(column, 'ends_with', suffix as ColumnValue<TM, K>);
  }

  public whereContains<K extends StringColumnKey<TM>>(
    column: K,
    substring: string,
  ): this {
    return this.where(column, 'contains', substring as ColumnValue<TM, K>);
  }

  public whereBetween<K extends ColumnKey<TM>>(
    column: K,
    range: readonly [ColumnValue<TM, K>, ColumnValue<TM, K>],
  ): this {
    this.filterOps.push({
      kind: 'group',
      isOr: false,
      negated: false,
      ops: [
        {
          kind: 'cmp',
          isOr: false,
          negated: false,
          prop: column,
          op: '>=',
          value: range[0],
        },
        {
          kind: 'cmp',
          isOr: false,
          negated: false,
          prop: column,
          op: '<=',
          value: range[1],
        },
      ],
    });
    return this;
  }

  // --------------------------------------------------------------------------
  // Ordering, Pagination & Soft Deletes
  // --------------------------------------------------------------------------

  public orderBy<K extends ColumnKey<TM>>(
    column: K,
    direction: 'asc' | 'desc' = 'asc',
  ): this {
    this.orderClauses.push({ prop: column, direction });
    return this;
  }

  public latest(column?: ColumnKey<TM>): this {
    const colName =
      column ??
      (this.meta.timestamps?.createdAt as ColumnKey<TM> | undefined) ??
      (this.meta.pkProps[0] as ColumnKey<TM> | undefined);
    if (!colName) {
      throw new InvalidModelConfigurationError(
        `latest() on "${this.meta.name}" requires a column argument or timestamps/primaryKey`,
      );
    }
    return this.orderBy(colName, 'desc');
  }

  public oldest(column?: ColumnKey<TM>): this {
    const colName =
      column ??
      (this.meta.timestamps?.createdAt as ColumnKey<TM> | undefined) ??
      (this.meta.pkProps[0] as ColumnKey<TM> | undefined);
    if (!colName) {
      throw new InvalidModelConfigurationError(
        `oldest() on "${this.meta.name}" requires a column argument or timestamps/primaryKey`,
      );
    }
    return this.orderBy(colName, 'asc');
  }

  public limit(count: number): this {
    this.limitCount = count;
    return this;
  }

  public offset(count: number): this {
    this.offsetCount = count;
    return this;
  }

  public withTrashed(): this {
    this.trashedMode = 'with';
    return this;
  }

  public onlyTrashed(): this {
    this.trashedMode = 'only';
    return this;
  }

  // --------------------------------------------------------------------------
  // Scopes, Relations, Eager Loading & Counts
  // --------------------------------------------------------------------------

  public scope<S extends ScopeName<TM>>(
    name: S,
    ...args: ScopeArgs<TM, S>
  ): this {
    const scopes = this.ctor.scopes;
    const fn = scopes?.[name as string];
    if (typeof fn !== 'function') {
      throw new InvalidModelConfigurationError(
        `Scope "${String(name)}" is not defined on model "${this.meta.name}"`,
      );
    }
    const res = fn(this, ...args);
    return (res ?? this) as this;
  }

  public apply(fn: (q: this) => any): this {
    const res = fn(this);
    return (res ?? this) as this;
  }

  public with<TSpec extends WithSpec<InstanceType<TM>, TModels>>(
    spec: TSpec,
  ): ModelQueryBuilder<TM, TModels, TLoaded & TSpec, TCounts> {
    this.withSpec = mergeWithSpec(this.withSpec, spec);
    return this as unknown as ModelQueryBuilder<
      TM,
      TModels,
      TLoaded & TSpec,
      TCounts
    >;
  }

  public withCount<TSpec extends WithCountSpec<InstanceType<TM>, TModels>>(
    spec: TSpec,
  ): ModelQueryBuilder<TM, TModels, TLoaded, TCounts & TSpec> {
    for (const [k, v] of Object.entries(spec)) {
      if (v) {
        this.withCountSpec[k] = v;
      }
    }
    return this as unknown as ModelQueryBuilder<
      TM,
      TModels,
      TLoaded,
      TCounts & TSpec
    >;
  }

  public whereHas<K extends RelationKeys<InstanceType<TM>>>(
    relationName: K,
    callback?: (
      q: ModelQueryBuilder<
        ResolveTargetCtor<InstanceType<TM>, K, TModels>,
        TModels
      >,
    ) => any,
  ): this {
    if (this.isGrouped) {
      this.filterOps.push({
        kind: 'whereHas',
        isOr: false,
        negate: false,
        relationName,
        callback,
      });
    } else {
      this.whereHasClauses.push({
        relationName,
        callback,
        negate: false,
      });
    }
    return this;
  }

  public orWhereHas<K extends RelationKeys<InstanceType<TM>>>(
    relationName: K,
    callback?: (
      q: ModelQueryBuilder<
        ResolveTargetCtor<InstanceType<TM>, K, TModels>,
        TModels
      >,
    ) => any,
  ): this {
    this.filterOps.push({
      kind: 'whereHas',
      isOr: true,
      negate: false,
      relationName,
      callback,
    });
    return this;
  }

  public whereDoesntHave<K extends RelationKeys<InstanceType<TM>>>(
    relationName: K,
    callback?: (
      q: ModelQueryBuilder<
        ResolveTargetCtor<InstanceType<TM>, K, TModels>,
        TModels
      >,
    ) => any,
  ): this {
    if (this.isGrouped) {
      this.filterOps.push({
        kind: 'whereHas',
        isOr: false,
        negate: true,
        relationName,
        callback,
      });
    } else {
      this.whereHasClauses.push({
        relationName,
        callback,
        negate: true,
      });
    }
    return this;
  }

  public orWhereDoesntHave<K extends RelationKeys<InstanceType<TM>>>(
    relationName: K,
    callback?: (
      q: ModelQueryBuilder<
        ResolveTargetCtor<InstanceType<TM>, K, TModels>,
        TModels
      >,
    ) => any,
  ): this {
    this.filterOps.push({
      kind: 'whereHas',
      isOr: true,
      negate: true,
      relationName,
      callback,
    });
    return this;
  }

  // --------------------------------------------------------------------------
  // Internal WebDB QueryBuilder Compilation
  // --------------------------------------------------------------------------

  private async resolveFilterOps(ops: readonly FilterOp[]): Promise<FilterOp[]> {
    const resolved: FilterOp[] = [];
    for (const op of ops) {
      if (op.kind === 'group') {
        resolved.push({
          ...op,
          ops: await this.resolveFilterOps(op.ops),
        });
      } else if (op.kind === 'whereHas') {
        const constraint = await resolveWhereHasConstraint(
          this.db,
          this.models as ModelsRegistry | null,
          this.ctor,
          {
            relationName: op.relationName,
            callback: op.callback,
            negate: op.negate,
          },
          createQueryFn,
        );
        resolved.push({
          kind: 'resolvedWhereHas',
          isOr: op.isOr,
          constraint,
        });
      } else {
        resolved.push(op);
      }
    }
    return resolved;
  }

  private applyResolvedWhereHasConstraint(
    qb: QueryBuilder,
    c: ResolvedWhereHasConstraint | null,
    isOr: boolean,
  ): void {
    if (c === null) {
      // Unconstrained NOT IN empty -> matches everything (TRUE)
      if (isOr) {
        qb.orWhereNotIn(
          getDbColumnName(
            this.meta,
            this.meta.pkProps[0] ?? this.meta.propNames[0],
          ),
          [],
        );
      }
      return;
    }

    const dbCol = getDbColumnName(this.meta, c.parentProp);
    if (c.alwaysEmpty) {
      if (isOr) qb.orWhereIn(dbCol, []);
      else qb.whereIn(dbCol, []);
      return;
    }

    const dbVals = c.values.map((v) =>
      toDbFilterValue(this.meta, c.parentProp, v),
    );
    if (c.mode === 'in') {
      if (dbVals.length <= ORM_IN_CHUNK_SIZE) {
        if (isOr) qb.orWhereIn(dbCol, dbVals);
        else qb.whereIn(dbCol, dbVals);
      } else {
        const chunks = chunkArray(dbVals, ORM_IN_CHUNK_SIZE);
        const wrapFn = isOr ? qb.orWhere.bind(qb) : qb.where.bind(qb);
        wrapFn((sub: QueryBuilder) => {
          for (let i = 0; i < chunks.length; i++) {
            if (i === 0) sub.whereIn(dbCol, chunks[i]);
            else sub.orWhereIn(dbCol, chunks[i]);
          }
        });
      }
    } else if (dbVals.length > 0) {
      const chunks = chunkArray(dbVals, ORM_IN_CHUNK_SIZE);
      const wrapFn = isOr ? qb.orWhere.bind(qb) : qb.where.bind(qb);
      if (c.includeNullInNotIn) {
        wrapFn((sub: QueryBuilder) => {
          sub.whereNull(dbCol).orWhere((inner: QueryBuilder) => {
            for (const ch of chunks) {
              inner.whereNotIn(dbCol, ch);
            }
          });
        });
      } else {
        wrapFn((sub: QueryBuilder) => {
          for (const ch of chunks) {
            sub.whereNotIn(dbCol, ch);
          }
        });
      }
    }
  }

  private applyFilterOpsToWebQb(
    qb: QueryBuilder,
    ops: readonly FilterOp[],
  ): void {
    for (const op of ops) {
      if (op.kind === 'cmp') {
        const dbCol = getDbColumnName(this.meta, op.prop);
        const dbVal = toDbFilterValue(this.meta, op.prop, op.value);
        const webOp: ComparisonOp = op.op === '<>' ? '!=' : op.op;
        if (op.isOr) {
          if (op.negated) qb.orWhereNot(dbCol, webOp, dbVal);
          else qb.orWhere(dbCol, webOp, dbVal);
        } else {
          if (op.negated) qb.whereNot(dbCol, webOp, dbVal);
          else qb.where(dbCol, webOp, dbVal);
        }
      } else if (op.kind === 'null') {
        const dbCol = getDbColumnName(this.meta, op.prop);
        if (op.isOr) {
          if (op.isNull) qb.orWhereNull(dbCol);
          else qb.orWhereNotNull(dbCol);
        } else {
          if (op.isNull) qb.whereNull(dbCol);
          else qb.whereNotNull(dbCol);
        }
      } else if (op.kind === 'in') {
        const dbCol = getDbColumnName(this.meta, op.prop);
        const dbVals = op.values.map((v) =>
          toDbFilterValue(this.meta, op.prop, v),
        );
        if (dbVals.length <= ORM_IN_CHUNK_SIZE) {
          if (op.isOr) {
            if (op.notIn) qb.orWhereNotIn(dbCol, dbVals);
            else qb.orWhereIn(dbCol, dbVals);
          } else {
            if (op.notIn) qb.whereNotIn(dbCol, dbVals);
            else qb.whereIn(dbCol, dbVals);
          }
        } else {
          const chunks = chunkArray(dbVals, ORM_IN_CHUNK_SIZE);
          const wrapFn = op.isOr ? qb.orWhere.bind(qb) : qb.where.bind(qb);
          wrapFn((sub: QueryBuilder) => {
            for (let i = 0; i < chunks.length; i++) {
              if (op.notIn) {
                sub.whereNotIn(dbCol, chunks[i]);
              } else if (i === 0) {
                sub.whereIn(dbCol, chunks[i]);
              } else {
                sub.orWhereIn(dbCol, chunks[i]);
              }
            }
          });
        }
      } else if (op.kind === 'group') {
        const cb = (sub: QueryBuilder) => {
          this.applyFilterOpsToWebQb(sub, op.ops);
        };
        if (op.isOr) {
          if (op.negated) qb.orWhereNot(cb);
          else qb.orWhere(cb);
        } else {
          if (op.negated) qb.whereNot(cb);
          else qb.where(cb);
        }
      } else if (op.kind === 'resolvedWhereHas') {
        this.applyResolvedWhereHasConstraint(qb, op.constraint, op.isOr);
      }
    }
  }

  private applySoftDeleteFilter(qb: QueryBuilder): void {
    if (!this.meta.softDeletes) return;
    const dbCol = getDbColumnName(this.meta, this.meta.softDeletes);
    if (this.trashedMode === 'exclude') {
      qb.whereNull(dbCol);
    } else if (this.trashedMode === 'only') {
      qb.whereNotNull(dbCol);
    }
  }

  private async buildWebQuery(includeOrderAndSlice: boolean): Promise<QueryBuilder> {
    const qb = this.db.from(this.meta.table);

    // 1. Soft-delete scope at root
    this.applySoftDeleteFilter(qb);

    // 2. Base relation constraints (never escapable by user `orWhere`)
    if (this.baseOps.length > 0) {
      this.applyFilterOpsToWebQb(qb, this.baseOps);
    }

    // 3. Top-level whereHas / whereDoesntHave constraints at root
    for (const clause of this.whereHasClauses) {
      const constraint = await resolveWhereHasConstraint(
        this.db,
        this.models as ModelsRegistry | null,
        this.ctor,
        clause,
        createQueryFn,
      );
      this.applyResolvedWhereHasConstraint(qb, constraint, false);
    }

    // 4. User filter operations wrapped in a parenthesized group when root constraints exist
    if (this.filterOps.length > 0) {
      const resolvedUserOps = await this.resolveFilterOps(this.filterOps);
      const hasRootConstraints =
        this.meta.softDeletes !== undefined && this.trashedMode !== 'with' ||
        this.baseOps.length > 0 ||
        this.whereHasClauses.length > 0;
      if (hasRootConstraints) {
        qb.where((sub: QueryBuilder) => {
          this.applyFilterOpsToWebQb(sub, resolvedUserOps);
        });
      } else {
        this.applyFilterOpsToWebQb(qb, resolvedUserOps);
      }
    }

    if (includeOrderAndSlice) {
      for (const ord of this.orderClauses) {
        qb.orderBy(getDbColumnName(this.meta, ord.prop), ord.direction);
      }
      if (this.offsetCount !== null) {
        qb.offset(this.offsetCount);
      }
      if (this.limitCount !== null) {
        qb.limit(this.limitCount);
      }
    }

    return qb;
  }

  private hydrateRows(
    rows: DbRow[],
  ): Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>> {
    const runtime = getDefaultOrmRuntime();
    return rows.map((row) =>
      hydrateModelInstance(
        this.ctor,
        row,
        this.db,
        (this.models as ModelsRegistry | null) ?? null,
        true,
        runtime,
      ),
    ) as Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>;
  }

  /** @internal Used by `collectReferencedTables` to gather tables from nested query callbacks. */
  public collectTablesInternal(ancestors: Set<string>): string[] {
    const tables = new Set<string>();
    const inspectOps = (ops: readonly FilterOp[]) => {
      for (const op of ops) {
        if (op.kind === 'group') {
          inspectOps(op.ops);
        } else if (op.kind === 'whereHas') {
          for (const t of collectReferencedTables(
            this.db,
            this.models as ModelsRegistry | null,
            this.ctor,
            {},
            {},
            [
              {
                relationName: op.relationName,
                callback: op.callback,
                negate: op.negate,
              },
            ],
            [],
            createQueryFn,
          )) {
            tables.add(t);
          }
        }
      }
    };

    for (const t of collectReferencedTables(
      this.db,
      this.models as ModelsRegistry | null,
      this.ctor,
      this.withSpec,
      this.withCountSpec,
      this.whereHasClauses,
      [],
      createQueryFn,
    )) {
      tables.add(t);
    }
    void ancestors;
    inspectOps(this.filterOps);
    return Array.from(tables);
  }

  // --------------------------------------------------------------------------
  // Terminal Execution Methods
  // --------------------------------------------------------------------------

  public async get(): Promise<
    Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>
  > {
    const qb = await this.buildWebQuery(true);
    const rows = await qb.toArray();
    if (rows.length === 0) return [];

    const instances = this.hydrateRows(rows);

    if (Object.keys(this.withSpec).length > 0) {
      await eagerLoadRelations(
        this.db,
        this.models as ModelsRegistry | null,
        this.ctor,
        instances,
        this.withSpec,
        createQueryFn,
      );
    }

    if (Object.keys(this.withCountSpec).length > 0) {
      await eagerLoadCounts(
        this.db,
        this.models as ModelsRegistry | null,
        this.ctor,
        instances,
        this.withCountSpec,
        createQueryFn,
      );
    }

    return instances;
  }

  public async first(): Promise<
    ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts> | null
  > {
    const cloned = this.clone().limit(1);
    const items = await cloned.get();
    return items[0] ?? null;
  }

  public async firstOrFail(): Promise<
    ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>
  > {
    const found = await this.first();
    if (!found) {
      throw new ModelNotFoundError(this.meta.name);
    }
    return found;
  }

  private applyPrimaryKeyLookup(
    qb: ModelQueryBuilder<TM, TModels, TLoaded, TCounts>,
    pk: PrimaryKeyValue<TM['columns']>,
  ): void {
    if (this.meta.pkProps.length === 0) {
      throw new InvalidModelConfigurationError(
        `Model "${this.meta.name}" does not define a primaryKey column`,
      );
    }
    if (this.meta.pkProps.length === 1) {
      const pkProp = this.meta.pkProps[0];
      const val =
        pk !== null &&
        typeof pk === 'object' &&
        !(pk instanceof Uint8Array) &&
        !(pk instanceof Date)
          ? (pk as Record<string, any>)[pkProp]
          : pk;
      qb.where(pkProp as ColumnKey<TM>, '=', val);
      return;
    }
    if (pk === null || typeof pk !== 'object' || pk instanceof Date || pk instanceof Uint8Array) {
      throw new InvalidModelConfigurationError(
        `Model "${this.meta.name}" has a composite primary key; pass an object with keys: ${this.meta.pkProps.join(', ')}`,
      );
    }
    for (const pkProp of this.meta.pkProps) {
      qb.where(pkProp as ColumnKey<TM>, '=', (pk as Record<string, any>)[pkProp]);
    }
  }

  public async find(
    pk: PrimaryKeyValue<TM['columns']>,
  ): Promise<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts> | null> {
    const cloned = this.clone();
    this.applyPrimaryKeyLookup(cloned, pk);
    return cloned.first();
  }

  public async findOrFail(
    pk: PrimaryKeyValue<TM['columns']>,
  ): Promise<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>> {
    const found = await this.find(pk);
    if (!found) {
      throw new ModelNotFoundError(this.meta.name, pk);
    }
    return found;
  }

  public async findMany(
    pks: readonly PrimaryKeyValue<TM['columns']>[],
  ): Promise<Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>> {
    if (pks.length === 0) return [];
    if (this.meta.pkProps.length === 0) {
      throw new InvalidModelConfigurationError(
        `Model "${this.meta.name}" does not define a primaryKey column`,
      );
    }
    if (this.meta.pkProps.length === 1) {
      const pkProp = this.meta.pkProps[0] as ColumnKey<TM>;
      const cloned = this.clone();
      cloned.whereIn(pkProp, pks as any);
      return cloned.get();
    }

    const cloned = this.clone();
    cloned.where((group) => {
      for (let i = 0; i < pks.length; i++) {
        const pk = pks[i];
        if (
          pk === null ||
          typeof pk !== 'object' ||
          pk instanceof Date ||
          pk instanceof Uint8Array
        ) {
          throw new InvalidModelConfigurationError(
            `Model "${this.meta.name}" has a composite primary key; pass objects with keys: ${this.meta.pkProps.join(', ')}`,
          );
        }
        const record: Record<string, any> = {};
        for (const pkProp of this.meta.pkProps) {
          record[pkProp] = (pk as Record<string, any>)[pkProp];
        }
        if (i === 0) {
          group.where(record as Partial<ModelAttributes<TM>>);
        } else {
          group.orWhere(record as Partial<ModelAttributes<TM>>);
        }
      }
    });
    return cloned.get();
  }

  public async count(): Promise<number> {
    const qb = await this.buildWebQuery(false);
    const row = await qb.count('*', '__orm_count').first();
    return Number(row?.__orm_count ?? 0);
  }

  public async exists(): Promise<boolean> {
    const qb = await this.buildWebQuery(false);
    const row = await qb.limit(1).first();
    return row !== null;
  }

  private async runRawAggregate(
    fnName: 'sum' | 'avg' | 'min' | 'max',
    column: ColumnKey<TM>,
  ): Promise<DbValue> {
    const qb = await this.buildWebQuery(false);
    const dbCol = getDbColumnName(this.meta, column);
    const alias = '__orm_agg';
    const row = await qb[fnName](dbCol, alias).first();
    const raw = row?.[alias];
    return raw === undefined ? null : raw;
  }

  public async sum<K extends ColumnKey<TM>>(
    column: K,
  ): Promise<bigint | number | null> {
    const raw = await this.runRawAggregate('sum', column);
    if (raw === null) return null;
    if (typeof raw === 'bigint') return raw;
    return Number(raw);
  }

  public async avg<K extends ColumnKey<TM>>(column: K): Promise<number | null> {
    const raw = await this.runRawAggregate('avg', column);
    if (raw === null) return null;
    return Number(raw);
  }

  public async min<K extends ColumnKey<TM>>(
    column: K,
  ): Promise<ColumnValue<TM, K> | null> {
    const raw = await this.runRawAggregate('min', column);
    if (raw === null) return null;
    return this.meta.columns[column].fromDb(raw) as ColumnValue<TM, K>;
  }

  public async max<K extends ColumnKey<TM>>(
    column: K,
  ): Promise<ColumnValue<TM, K> | null> {
    const raw = await this.runRawAggregate('max', column);
    if (raw === null) return null;
    return this.meta.columns[column].fromDb(raw) as ColumnValue<TM, K>;
  }

  public async pluck<K extends ColumnKey<TM>>(
    column: K,
  ): Promise<Array<ColumnValue<TM, K>>> {
    const qb = await this.buildWebQuery(true);
    const dbCol = getDbColumnName(this.meta, column);
    const rows = await qb.select([dbCol]).toArray();
    const builder = this.meta.columns[column];
    return rows.map((r) => builder.fromDb(r[dbCol]) as ColumnValue<TM, K>);
  }

  public async paginate(
    options: {
      page?: number;
      perPage?: number;
    } = {},
  ): Promise<
    PaginationResult<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>
  > {
    const page = Math.max(1, Math.floor(options.page ?? 1));
    const perPage = Math.max(1, Math.floor(options.perPage ?? 15));
    const total = await this.clone().count();
    const lastPage = Math.max(1, Math.ceil(total / perPage));
    const data =
      total === 0
        ? []
        : await this.clone()
            .offset((page - 1) * perPage)
            .limit(perPage)
            .get();
    return {
      data,
      total,
      page,
      perPage,
      lastPage,
      hasMore: page < lastPage,
    };
  }

  private resolveChunkSize(size: number): number {
    if (typeof size !== 'number' || !Number.isFinite(size)) {
      throw new InvalidModelConfigurationError(
        `Chunk size must be a finite positive number (received ${String(size)})`,
      );
    }
    return Math.max(1, Math.floor(size));
  }

  private resolveKeysetColumn(column?: ColumnKey<TM>): string {
    if (column !== undefined) {
      if (!this.meta.columns[column]) {
        throw new InvalidModelConfigurationError(
          `Keyset column "${column}" does not exist on model "${this.meta.name}"`,
        );
      }
      return column;
    }
    if (this.meta.pkProps.length === 1) {
      return this.meta.pkProps[0];
    }
    if (this.meta.pkProps.length === 0) {
      throw new InvalidModelConfigurationError(
        `Model "${this.meta.name}" has no primaryKey column; pass an explicit column to chunkById()/chunksById()/lazyById()`,
      );
    }
    throw new InvalidModelConfigurationError(
      `Model "${this.meta.name}" has a composite primary key (${this.meta.pkProps.join(', ')}); pass an explicit single column to chunkById()/chunksById()/lazyById()`,
    );
  }

  /**
   * Async-generator version of `chunk()` that yields each page of models cleanly
   * using OFFSET pagination while preserving custom `orderBy()`, `limit()`, and `offset()`.
   */
  public async *chunks(
    size: number = 500,
  ): AsyncGenerator<
    Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>,
    void,
    undefined
  > {
    const chunkSize = this.resolveChunkSize(size);
    const snapshot = this.clone();
    let offset = this.offsetCount ?? 0;
    let remaining = this.limitCount;

    while (true) {
      const take =
        remaining !== null ? Math.min(chunkSize, remaining) : chunkSize;
      if (take <= 0) break;

      const batch = await snapshot.clone().offset(offset).limit(take).get();
      if (batch.length === 0) break;

      yield batch;

      if (batch.length < take) break;
      offset += batch.length;
      if (remaining !== null) {
        remaining -= batch.length;
        if (remaining <= 0) break;
      }
    }
  }

  /**
   * Streams matching models one by one while internally fetching them in bounded chunks.
   * Honors custom `orderBy()`, `limit()`, and `offset()` clauses and stops immediately on `break`.
   */
  public async *lazy(
    chunkSize: number = 500,
  ): AsyncGenerator<
    ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>,
    void,
    undefined
  > {
    for await (const batch of this.chunks(chunkSize)) {
      for (const item of batch) {
        yield item;
      }
    }
  }

  public async chunk(
    size: number,
    callback: (
      items: Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>,
      page: number,
    ) => Promise<boolean | void> | boolean | void,
  ): Promise<void> {
    let page = 1;
    for await (const batch of this.chunks(size)) {
      const res = await callback(batch, page);
      if (res === false) break;
      page += 1;
    }
  }

  /**
   * Streams arrays of matching models using keyset (`WHERE col > lastKey`) pagination.
   * Safe against skipped or duplicated rows when records are updated or deleted mid-iteration.
   */
  public async *chunksById(
    size: number = 500,
    column?: ColumnKey<TM>,
    direction: 'asc' | 'desc' = 'asc',
  ): AsyncGenerator<
    Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>,
    void,
    undefined
  > {
    const chunkSize = this.resolveChunkSize(size);
    const keyProp = this.resolveKeysetColumn(column);
    const op: ComparisonOperator = direction === 'desc' ? '<' : '>';

    const base = this.clone();
    const initialOffset = this.offsetCount;
    let remaining = this.limitCount;
    base.orderClauses = [{ prop: keyProp, direction }];
    base.offsetCount = null;
    base.limitCount = null;

    let lastKey: unknown;
    let hasLastKey = false;

    while (true) {
      const take =
        remaining !== null ? Math.min(chunkSize, remaining) : chunkSize;
      if (take <= 0) break;

      const batchQuery = base.clone();
      if (hasLastKey) {
        batchQuery.addBaseWhere(keyProp, op, lastKey);
      } else if (initialOffset !== null) {
        batchQuery.offset(initialOffset);
      }

      const batch = await batchQuery.limit(take).get();
      if (batch.length === 0) break;

      yield batch;

      if (batch.length < take) break;
      if (remaining !== null) {
        remaining -= batch.length;
        if (remaining <= 0) break;
      }

      const nextKey = (batch[batch.length - 1] as Record<string, unknown>)[
        keyProp
      ];
      if (nextKey === null || nextKey === undefined) break;
      lastKey = nextKey;
      hasLastKey = true;
    }
  }

  /**
   * Streams matching models one by one using keyset (`WHERE col > lastKey`) pagination.
   * Ideal for large ULID / integer tables and syncing or mutating records during iteration.
   */
  public async *lazyById(
    chunkSize: number = 500,
    column?: ColumnKey<TM>,
    direction: 'asc' | 'desc' = 'asc',
  ): AsyncGenerator<
    ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>,
    void,
    undefined
  > {
    for await (const batch of this.chunksById(chunkSize, column, direction)) {
      for (const item of batch) {
        yield item;
      }
    }
  }

  /**
   * Callback-based keyset chunking (`WHERE col > lastKey`). Return `false` to stop early.
   */
  public async chunkById(
    size: number,
    callback: (
      items: Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>,
      page: number,
    ) => Promise<boolean | void> | boolean | void,
    column?: ColumnKey<TM>,
    direction: 'asc' | 'desc' = 'asc',
  ): Promise<void> {
    let page = 1;
    for await (const batch of this.chunksById(size, column, direction)) {
      const res = await callback(batch, page);
      if (res === false) break;
      page += 1;
    }
  }

  // --------------------------------------------------------------------------
  // Bulk Mutations (update / delete / forceDelete / restore)
  // --------------------------------------------------------------------------

  public async update(
    patch: ModelUpdateInput<TM>,
    options?: DmlOptions,
  ): Promise<number> {
    const qb = await this.buildWebQuery(true);

    const dbPatch: Record<string, DbValue> = {};
    for (const [prop, val] of Object.entries(patch as Record<string, any>)) {
      if (val === undefined) continue;
      if (!this.meta.columns[prop]) {
        throw new InvalidModelConfigurationError(
          `Column "${prop}" does not exist on model "${this.meta.name}"`,
        );
      }
      if (this.meta.readonlyProps.has(prop)) {
        throw new InvalidModelConfigurationError(
          `Cannot update readonly column "${prop}" on model "${this.meta.name}"`,
        );
      }
      const dbCol = getDbColumnName(this.meta, prop);
      dbPatch[dbCol] = this.meta.columns[prop].toDb(val);
    }

    if (
      this.meta.timestamps?.updatedAt &&
      (patch as Record<string, any>)[this.meta.timestamps.updatedAt] ===
        undefined
    ) {
      const updatedProp = this.meta.timestamps.updatedAt;
      const updatedCol = this.meta.columns[updatedProp];
      dbPatch[getDbColumnName(this.meta, updatedProp)] = updatedCol.toDb(
        makeTimestampValue(updatedCol, new Date()),
      );
    }

    if (Object.keys(dbPatch).length === 0) return 0;
    return qb.update(dbPatch, options);
  }

  public async delete(options?: DmlOptions): Promise<number> {
    if (this.meta.softDeletes) {
      const qb = await this.buildWebQuery(true);
      const sdProp = this.meta.softDeletes;
      const sdCol = this.meta.columns[sdProp];
      const now = new Date();
      const dbPatch: Record<string, DbValue> = {
        [getDbColumnName(this.meta, sdProp)]: sdCol.toDb(
          makeTimestampValue(sdCol, now),
        ),
      };
      if (this.meta.timestamps?.updatedAt) {
        const upProp = this.meta.timestamps.updatedAt;
        const upCol = this.meta.columns[upProp];
        dbPatch[getDbColumnName(this.meta, upProp)] = upCol.toDb(
          makeTimestampValue(upCol, now),
        );
      }
      return qb.update(dbPatch, options);
    }
    return this.forceDelete(options);
  }

  public async forceDelete(options?: DmlOptions): Promise<number> {
    const qb = await this.buildWebQuery(true);
    return qb.delete(options);
  }

  public async restore(options?: DmlOptions): Promise<number> {
    if (!this.meta.softDeletes) {
      throw new InvalidModelConfigurationError(
        `Model "${this.meta.name}" does not configure softDeletes`,
      );
    }
    const prevMode = this.trashedMode;
    this.trashedMode = 'only';
    try {
      const qb = await this.buildWebQuery(true);
      const sdProp = this.meta.softDeletes;
      const dbPatch: Record<string, DbValue> = {
        [getDbColumnName(this.meta, sdProp)]: null,
      };
      if (this.meta.timestamps?.updatedAt) {
        const upProp = this.meta.timestamps.updatedAt;
        const upCol = this.meta.columns[upProp];
        dbPatch[getDbColumnName(this.meta, upProp)] = upCol.toDb(
          makeTimestampValue(upCol, new Date()),
        );
      }
      return await qb.update(dbPatch, options);
    } finally {
      this.trashedMode = prevMode;
    }
  }

  // --------------------------------------------------------------------------
  // Reactive Live Queries
  // --------------------------------------------------------------------------

  public live(
    callbackOrOptions?:
      | ((
          rows: Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>,
          state: LiveQueryState<
            Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>
          >,
        ) => void)
      | LiveQueryOptions<
          Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>
        >,
    options?: LiveQueryOptions<
      Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>
    >,
  ): LiveQueryController<
    Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>
  > {
    const snapshot = this.clone();
    const tables = collectReferencedTables(
      this.db,
      this.models as ModelsRegistry | null,
      this.ctor,
      this.withSpec,
      this.withCountSpec,
      this.whereHasClauses,
      this.filterOps,
      createQueryFn,
    );
    const baseOpts =
      typeof callbackOrOptions === 'function' ? options : callbackOrOptions;
    const mergedOpts: LiveQueryOptions<
      Array<ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts>>
    > = {
      db: this.db,
      tables,
      ...baseOpts,
    };
    if (typeof callbackOrOptions === 'function') {
      return liveQuery(
        () => snapshot.clone().get(),
        callbackOrOptions,
        mergedOpts,
      );
    }
    return liveQuery(() => snapshot.clone().get(), mergedOpts);
  }

  public liveFirst(
    callbackOrOptions?:
      | ((
          row: ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts> | null,
          state: LiveQueryState<
            ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts> | null
          >,
        ) => void)
      | LiveQueryOptions<
          ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts> | null
        >,
    options?: LiveQueryOptions<
      ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts> | null
    >,
  ): LiveQueryController<
    ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts> | null
  > {
    const snapshot = this.clone();
    const tables = collectReferencedTables(
      this.db,
      this.models as ModelsRegistry | null,
      this.ctor,
      this.withSpec,
      this.withCountSpec,
      this.whereHasClauses,
      this.filterOps,
      createQueryFn,
    );
    const baseOpts =
      typeof callbackOrOptions === 'function' ? options : callbackOrOptions;
    const mergedOpts: LiveQueryOptions<
      ApplyEager<InstanceType<TM>, TModels, TLoaded, TCounts> | null
    > = {
      db: this.db,
      tables,
      ...baseOpts,
    };
    if (typeof callbackOrOptions === 'function') {
      return liveQuery(
        () => snapshot.clone().first(),
        callbackOrOptions,
        mergedOpts,
      );
    }
    return liveQuery(() => snapshot.clone().first(), mergedOpts);
  }
}
