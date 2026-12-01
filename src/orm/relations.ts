import type { DbRow, DbValue, WebDB } from '@ahmadmoussawi/webdb';
import type { ColumnMap } from './columns.js';
import { chunkArray, ORM_IN_CHUNK_SIZE } from './eager_loader.js';
import { InvalidModelConfigurationError } from './errors.js';
import {
  getInternalState,
  getModelMetadata,
  toComparableKey,
  toDbFilterValue,
} from './metadata.js';
import type { ColumnKey, ColumnValue, ModelQueryBuilder } from './query_builder.js';
import type {
  ComparisonOperator,
  FindModelCtor,
  InstanceAttributes,
  InstanceColumnMap,
  InstanceDataKeys,
  ModelConstructor,
  ModelCreateInput,
  ModelLike,
  ModelsRegistry,
  PivotSyncResult,
  PivotToggleResult,
} from './types.js';

type InstanceCtor<TTarget extends ModelLike> = ModelConstructor<
  TTarget,
  InstanceColumnMap<TTarget>
>;

// ============================================================================
// Relation Descriptors
// ============================================================================

export interface HasOneDescriptor<
  TTarget extends ModelLike = any,
  TFK extends string = string,
> {
  readonly kind: 'hasOne';
  readonly target: () => ModelConstructor<TTarget>;
  readonly foreignKey: TFK;
  readonly localKey: string;
}

export interface HasManyDescriptor<
  TTarget extends ModelLike = any,
  TFK extends string = string,
> {
  readonly kind: 'hasMany';
  readonly target: () => ModelConstructor<TTarget>;
  readonly foreignKey: TFK;
  readonly localKey: string;
}

export interface BelongsToDescriptor<TTarget extends ModelLike = any> {
  readonly kind: 'belongsTo';
  readonly target: () => ModelConstructor<TTarget>;
  readonly foreignKey: string;
  readonly ownerKey: string;
}

export interface BelongsToManyDescriptor<
  TTarget extends ModelLike = any,
  TPivotCols extends ColumnMap = ColumnMap,
> {
  readonly kind: 'belongsToMany';
  readonly target: () => ModelConstructor<TTarget>;
  readonly pivotTable: string;
  readonly foreignPivotKey: string;
  readonly relatedPivotKey: string;
  readonly localKey: string;
  readonly relatedKey: string;
  readonly pivotColumns?: TPivotCols;
}

export type AnyRelationDescriptor =
  | HasOneDescriptor<any>
  | HasManyDescriptor<any>
  | BelongsToDescriptor<any>
  | BelongsToManyDescriptor<any, any>;

export type WithPivot<TTarget, TPivot extends Record<string, any>> =
  [keyof TPivot] extends [never]
    ? TTarget
    : TTarget & { readonly pivot: TPivot };

function createTargetQuery<TTarget extends ModelLike>(
  parent: ModelLike,
  targetCtor: ModelConstructor<TTarget>,
  execDb?: WebDB,
): ModelQueryBuilder<InstanceCtor<TTarget>> {
  const state = getInternalState(parent);
  const db = execDb ?? state.db;
  if (!db) {
    throw new InvalidModelConfigurationError(
      `Cannot query relation on an unbound "${parent.constructor.name}" model instance. Load or create it via orm.<repo> first.`,
    );
  }
  if (!state.runtime) {
    throw new InvalidModelConfigurationError(
      `Model "${parent.constructor.name}" has no ORM runtime attached; load or create it via createOrm()`,
    );
  }
  return state.runtime.createQuery(
    db,
    targetCtor,
    (state.models as ModelsRegistry | null) ?? null,
  ) as ModelQueryBuilder<InstanceCtor<TTarget>>;
}

function getParentKeyValue(
  parent: ModelLike,
  keyProp: string,
): { raw: any; dbVal: DbValue } {
  const ctor = parent.constructor as ModelConstructor;
  const meta = getModelMetadata(ctor);
  const raw = (parent as any)[keyProp];
  if (raw === null || raw === undefined) {
    return { raw: null, dbVal: null };
  }
  const builder = meta.columns[keyProp];
  return {
    raw,
    dbVal: builder ? builder.toDb(raw) : (raw as DbValue),
  };
}

// ============================================================================
// Relation Handle Classes
// ============================================================================

export class HasOne<
  TTarget extends ModelLike,
  TFK extends string = string,
  TCreate extends Record<string, any> = Partial<InstanceAttributes<TTarget>>,
> {
  public readonly $descriptor: HasOneDescriptor<TTarget, TFK>;
  private readonly parent: ModelLike;

  constructor(parent: ModelLike, descriptor: HasOneDescriptor<TTarget, TFK>) {
    this.parent = parent;
    this.$descriptor = descriptor;
  }

  public query(): ModelQueryBuilder<InstanceCtor<TTarget>> {
    const targetCtor = this.$descriptor.target();
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    const qb = createTargetQuery<TTarget>(this.parent, targetCtor);
    if (raw === null || raw === undefined) {
      return qb.addBaseWhereIn(this.$descriptor.foreignKey, []);
    }
    return qb.addBaseWhere(this.$descriptor.foreignKey, '=', raw);
  }

  public where<K extends ColumnKey<InstanceCtor<TTarget>>>(
    column: K,
    op: ComparisonOperator,
    value: ColumnValue<InstanceCtor<TTarget>, K>,
  ): ModelQueryBuilder<InstanceCtor<TTarget>> {
    return this.query().where(column, op, value);
  }

  public async get(): Promise<TTarget | null> {
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    if (raw === null || raw === undefined) return null;
    return this.query().first();
  }

  public async first(): Promise<TTarget | null> {
    return this.get();
  }

  public async exists(): Promise<boolean> {
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    if (raw === null || raw === undefined) return false;
    return this.query().exists();
  }

  public async create(data: TCreate): Promise<TTarget> {
    const state = getInternalState(this.parent);
    if (!state.db) {
      throw new InvalidModelConfigurationError(
        'Cannot create related model on an unbound parent instance',
      );
    }
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    if (raw === null || raw === undefined) {
      throw new InvalidModelConfigurationError(
        `Parent localKey "${this.$descriptor.localKey}" is null; save the parent before creating a related model`,
      );
    }
    const targetCtor = this.$descriptor.target();
    const child = new targetCtor();
    const childState = getInternalState(child);
    childState.db = state.db;
    childState.models = state.models;
    childState.runtime = state.runtime;
    child.fill({
      ...(data as Record<string, any>),
      [this.$descriptor.foreignKey]: raw,
    } as any);
    await child.save();
    return child;
  }

  public async save(child: TTarget): Promise<TTarget> {
    const state = getInternalState(this.parent);
    if (!state.db) {
      throw new InvalidModelConfigurationError(
        'Cannot save related model on an unbound parent instance',
      );
    }
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    if (raw === null || raw === undefined) {
      throw new InvalidModelConfigurationError(
        `Parent localKey "${this.$descriptor.localKey}" is null`,
      );
    }
    const childState = getInternalState(child);
    if (!childState.db) {
      childState.db = state.db;
      childState.models = state.models;
    }
    if (!childState.runtime) {
      childState.runtime = state.runtime;
    }
    (child as any)[this.$descriptor.foreignKey] = raw;
    await child.save();
    return child;
  }

  public async delete(): Promise<number> {
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    if (raw === null || raw === undefined) return 0;
    return this.query().delete();
  }
}

export class HasMany<
  TTarget extends ModelLike,
  TFK extends string = string,
  TCreate extends Record<string, any> = Partial<InstanceAttributes<TTarget>>,
> {
  public readonly $descriptor: HasManyDescriptor<TTarget, TFK>;
  private readonly parent: ModelLike;

  constructor(parent: ModelLike, descriptor: HasManyDescriptor<TTarget, TFK>) {
    this.parent = parent;
    this.$descriptor = descriptor;
  }

  public query(): ModelQueryBuilder<InstanceCtor<TTarget>> {
    const targetCtor = this.$descriptor.target();
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    const qb = createTargetQuery<TTarget>(this.parent, targetCtor);
    if (raw === null || raw === undefined) {
      return qb.addBaseWhereIn(this.$descriptor.foreignKey, []);
    }
    return qb.addBaseWhere(this.$descriptor.foreignKey, '=', raw);
  }

  public where<K extends ColumnKey<InstanceCtor<TTarget>>>(
    column: K,
    op: ComparisonOperator,
    value: ColumnValue<InstanceCtor<TTarget>, K>,
  ): ModelQueryBuilder<InstanceCtor<TTarget>> {
    return this.query().where(column, op, value);
  }

  public orderBy<K extends ColumnKey<InstanceCtor<TTarget>>>(
    column: K,
    direction: 'asc' | 'desc' = 'asc',
  ): ModelQueryBuilder<InstanceCtor<TTarget>> {
    return this.query().orderBy(column, direction);
  }

  public limit(count: number): ModelQueryBuilder<InstanceCtor<TTarget>> {
    return this.query().limit(count);
  }

  public offset(count: number): ModelQueryBuilder<InstanceCtor<TTarget>> {
    return this.query().offset(count);
  }

  public async get(): Promise<TTarget[]> {
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    if (raw === null || raw === undefined) return [];
    return this.query().get() as Promise<TTarget[]>;
  }

  public async first(): Promise<TTarget | null> {
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    if (raw === null || raw === undefined) return null;
    return this.query().first() as Promise<TTarget | null>;
  }

  public async count(): Promise<number> {
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    if (raw === null || raw === undefined) return 0;
    return this.query().count();
  }

  public async exists(): Promise<boolean> {
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    if (raw === null || raw === undefined) return false;
    return this.query().exists();
  }

  public async create(data: TCreate): Promise<TTarget> {
    const state = getInternalState(this.parent);
    if (!state.db) {
      throw new InvalidModelConfigurationError(
        'Cannot create related model on an unbound parent instance',
      );
    }
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    if (raw === null || raw === undefined) {
      throw new InvalidModelConfigurationError(
        `Parent localKey "${this.$descriptor.localKey}" is null; save the parent before creating related models`,
      );
    }
    const targetCtor = this.$descriptor.target();
    const child = new targetCtor();
    const childState = getInternalState(child);
    childState.db = state.db;
    childState.models = state.models;
    childState.runtime = state.runtime;
    child.fill({
      ...(data as Record<string, any>),
      [this.$descriptor.foreignKey]: raw,
    } as any);
    await child.save();
    return child;
  }

  public async createMany(items: readonly TCreate[]): Promise<TTarget[]> {
    if (items.length === 0) return [];
    const state = getInternalState(this.parent);
    if (!state.db) {
      throw new InvalidModelConfigurationError(
        'Cannot create related models on an unbound parent instance',
      );
    }
    const outerDb = state.db;
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    if (raw === null || raw === undefined) {
      throw new InvalidModelConfigurationError(
        `Parent localKey "${this.$descriptor.localKey}" is null`,
      );
    }
    const run = async (execDb: WebDB): Promise<TTarget[]> => {
      const targetCtor = this.$descriptor.target();
      const created: TTarget[] = [];
      for (const item of items) {
        const child = new targetCtor();
        const childState = getInternalState(child);
        childState.db = execDb;
        childState.models = state.models;
        childState.runtime = state.runtime;
        child.fill({
          ...(item as Record<string, any>),
          [this.$descriptor.foreignKey]: raw,
        } as any);
        await child.save();
        created.push(child);
      }
      return created;
    };

    if (
      (outerDb as any).currentLeaseId !== null &&
      (outerDb as any).currentLeaseId !== undefined
    ) {
      return run(outerDb);
    }
    const created = await outerDb.transaction((tx) => run(tx));
    for (const child of created) {
      getInternalState(child).db = outerDb;
    }
    return created;
  }

  public async save(child: TTarget): Promise<TTarget> {
    const state = getInternalState(this.parent);
    if (!state.db) {
      throw new InvalidModelConfigurationError(
        'Cannot save related model on an unbound parent instance',
      );
    }
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    if (raw === null || raw === undefined) {
      throw new InvalidModelConfigurationError(
        `Parent localKey "${this.$descriptor.localKey}" is null`,
      );
    }
    const childState = getInternalState(child);
    if (!childState.db) {
      childState.db = state.db;
      childState.models = state.models;
    }
    if (!childState.runtime) {
      childState.runtime = state.runtime;
    }
    (child as any)[this.$descriptor.foreignKey] = raw;
    await child.save();
    return child;
  }

  public async delete(): Promise<number> {
    const { raw } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    if (raw === null || raw === undefined) return 0;
    return this.query().delete();
  }
}

export class BelongsTo<TTarget extends ModelLike> {
  public readonly $descriptor: BelongsToDescriptor<TTarget>;
  private readonly child: ModelLike;

  constructor(child: ModelLike, descriptor: BelongsToDescriptor<TTarget>) {
    this.child = child;
    this.$descriptor = descriptor;
  }

  public query(): ModelQueryBuilder<InstanceCtor<TTarget>> {
    const targetCtor = this.$descriptor.target();
    const fkVal = (this.child as any)[this.$descriptor.foreignKey];
    const qb = createTargetQuery<TTarget>(this.child, targetCtor);
    if (fkVal === null || fkVal === undefined) {
      return qb.addBaseWhereIn(this.$descriptor.ownerKey, []);
    }
    return qb.addBaseWhere(this.$descriptor.ownerKey, '=', fkVal);
  }

  public async get(): Promise<TTarget | null> {
    const fkVal = (this.child as any)[this.$descriptor.foreignKey];
    if (fkVal === null || fkVal === undefined) return null;
    return this.query().first();
  }

  public async first(): Promise<TTarget | null> {
    return this.get();
  }

  public async exists(): Promise<boolean> {
    const fkVal = (this.child as any)[this.$descriptor.foreignKey];
    if (fkVal === null || fkVal === undefined) return false;
    return this.query().exists();
  }

  /** Sets the foreign key on this model to match `parent[ownerKey]` (call `save()` to persist). */
  public associate(parent: TTarget): this {
    const ownerVal = (parent as any)[this.$descriptor.ownerKey];
    if (ownerVal === undefined) {
      throw new InvalidModelConfigurationError(
        `Owner key "${this.$descriptor.ownerKey}" is undefined on associated parent`,
      );
    }
    (this.child as any)[this.$descriptor.foreignKey] = ownerVal;
    return this;
  }

  /** Clears the foreign key on this model to `null` (call `save()` to persist). */
  public dissociate(): this {
    (this.child as any)[this.$descriptor.foreignKey] = null;
    return this;
  }
}

export type PivotInput<TPivot extends Record<string, any>> =
  | DbValue
  | Date
  | readonly (DbValue | Date)[]
  | Record<string | number, Partial<TPivot>>
  | Map<DbValue | Date, Partial<TPivot>>;

interface PivotFilterClause {
  column: string;
  op: ComparisonOperator;
  value: any;
}

export class BelongsToMany<
  TTarget extends ModelLike,
  TPivot extends Record<string, any> = Record<never, never>,
> {
  public readonly $descriptor: BelongsToManyDescriptor<TTarget, any>;
  private readonly parent: ModelLike;
  private readonly filters: PivotFilterClause[] = [];
  private readonly orderClauses: Array<{
    column: string;
    direction: 'asc' | 'desc';
  }> = [];
  private limitCount: number | null = null;
  private offsetCount: number | null = null;

  constructor(
    parent: ModelLike,
    descriptor: BelongsToManyDescriptor<TTarget, any>,
  ) {
    this.parent = parent;
    this.$descriptor = descriptor;
  }

  public where<K extends InstanceDataKeys<TTarget>>(
    column: K,
    op: ComparisonOperator,
    value: TTarget[K],
  ): this {
    this.filters.push({ column, op, value });
    return this;
  }

  public orderBy<K extends InstanceDataKeys<TTarget>>(
    column: K,
    direction: 'asc' | 'desc' = 'asc',
  ): this {
    this.orderClauses.push({ column, direction });
    return this;
  }

  public limit(count: number): this {
    this.limitCount = count;
    return this;
  }

  public offset(count: number): this {
    this.offsetCount = count;
    return this;
  }

  private getRequiredDb(): WebDB {
    const state = getInternalState(this.parent);
    if (!state.db) {
      throw new InvalidModelConfigurationError(
        `Cannot query or mutate belongsToMany relation on an unbound "${this.parent.constructor.name}" model`,
      );
    }
    return state.db;
  }

  private getParentPivotKey(): DbValue | null {
    const { dbVal } = getParentKeyValue(this.parent, this.$descriptor.localKey);
    return dbVal;
  }

  private coerceRelatedDbId(rawId: DbValue | Date | string | number): DbValue {
    const targetMeta = getModelMetadata(this.$descriptor.target());
    const relCol = targetMeta.columns[this.$descriptor.relatedKey];
    if (!relCol) return rawId as DbValue;
    return relCol.toDb(rawId as any);
  }

  private normalizePivotEntries(
    input: PivotInput<TPivot>,
  ): Array<{ relatedId: DbValue; attrs: Partial<TPivot> }> {
    if (input instanceof Map) {
      const entries: Array<{ relatedId: DbValue; attrs: Partial<TPivot> }> = [];
      for (const [k, v] of input.entries()) {
        entries.push({
          relatedId: this.coerceRelatedDbId(k),
          attrs: (v ?? {}) as Partial<TPivot>,
        });
      }
      return entries;
    }
    if (Array.isArray(input)) {
      return input.map((id) => ({
        relatedId: this.coerceRelatedDbId(id),
        attrs: {},
      }));
    }
    if (
      input !== null &&
      typeof input === 'object' &&
      !(input instanceof Uint8Array) &&
      !(input instanceof Date)
    ) {
      return Object.entries(input).map(([k, v]) => ({
        relatedId: this.coerceRelatedDbId(k),
        attrs: (v ?? {}) as Partial<TPivot>,
      }));
    }
    return [{ relatedId: this.coerceRelatedDbId(input as DbValue | Date), attrs: {} }];
  }

  private buildPivotRow(
    parentDbId: DbValue,
    relatedDbId: DbValue,
    attrs: Record<string, any>,
    applyDefaults: boolean,
  ): DbRow {
    const row: DbRow = {
      [this.$descriptor.foreignPivotKey]: parentDbId,
      [this.$descriptor.relatedPivotKey]: relatedDbId,
    };
    const pivotCols = this.$descriptor.pivotColumns as ColumnMap | undefined;
    if (pivotCols) {
      for (const [prop, builder] of Object.entries(pivotCols)) {
        const dbCol = builder.config.columnName ?? prop;
        if (attrs[prop] !== undefined) {
          row[dbCol] = builder.toDb(attrs[prop]);
        } else if (attrs[dbCol] !== undefined) {
          row[dbCol] = builder.toDb(attrs[dbCol]);
        } else if (applyDefaults && builder.config.hasDefault) {
          const defVal =
            typeof builder.config.defaultValue === 'function'
              ? (builder.config.defaultValue as () => any)()
              : builder.config.defaultValue;
          row[dbCol] = builder.toDb(defVal);
        }
      }
    }
    return row;
  }

  private buildPivotPatch(attrs: Record<string, any>): Record<string, DbValue> {
    const patch: Record<string, DbValue> = {};
    const pivotCols = this.$descriptor.pivotColumns as ColumnMap | undefined;
    if (!pivotCols) return patch;
    for (const [prop, builder] of Object.entries(pivotCols)) {
      const dbCol = builder.config.columnName ?? prop;
      if (attrs[prop] !== undefined) {
        patch[dbCol] = builder.toDb(attrs[prop]);
      } else if (attrs[dbCol] !== undefined) {
        patch[dbCol] = builder.toDb(attrs[dbCol]);
      }
    }
    return patch;
  }

  public decodePivotRow(pivotRow: DbRow): TPivot {
    const out: Record<string, any> = {};
    const pivotCols = this.$descriptor.pivotColumns as ColumnMap | undefined;
    if (!pivotCols) return out as TPivot;
    for (const [prop, builder] of Object.entries(pivotCols)) {
      const dbCol = builder.config.columnName ?? prop;
      out[prop] = builder.fromDb(pivotRow[dbCol]);
    }
    return out as TPivot;
  }

  public async get(): Promise<Array<WithPivot<TTarget, TPivot>>> {
    const db = this.getRequiredDb();
    const parentId = this.getParentPivotKey();
    if (parentId === null || parentId === undefined) return [];

    const pivotRows = await db
      .from(this.$descriptor.pivotTable)
      .where(this.$descriptor.foreignPivotKey, '=', parentId)
      .toArray();
    if (pivotRows.length === 0) return [];

    const targetCtor = this.$descriptor.target();
    const targetMeta = getModelMetadata(targetCtor);
    const relColBuilder = targetMeta.columns[this.$descriptor.relatedKey];

    const pivotByRelated = new Map<string, DbRow>();
    const decodedRelatedIds: any[] = [];
    for (const pr of pivotRows) {
      const relId = pr[this.$descriptor.relatedPivotKey];
      if (relId === null || relId === undefined) continue;
      const key = toComparableKey(relId);
      if (!pivotByRelated.has(key)) {
        pivotByRelated.set(key, pr);
        decodedRelatedIds.push(relColBuilder ? relColBuilder.fromDb(relId) : relId);
      }
    }
    if (decodedRelatedIds.length === 0) return [];

    const qb = createTargetQuery(this.parent, targetCtor).addBaseWhereIn(
      this.$descriptor.relatedKey,
      decodedRelatedIds,
    );
    for (const f of this.filters) {
      qb.where(f.column as any, f.op, f.value);
    }
    for (const o of this.orderClauses) {
      qb.orderBy(o.column as any, o.direction);
    }
    if (this.offsetCount !== null) qb.offset(this.offsetCount);
    if (this.limitCount !== null) qb.limit(this.limitCount);

    const targets = (await qb.get()) as TTarget[];
    const hasPivotCols =
      this.$descriptor.pivotColumns !== undefined &&
      Object.keys(this.$descriptor.pivotColumns).length > 0;

    if (hasPivotCols) {
      for (const t of targets) {
        const key = toComparableKey(
          toDbFilterValue(
            targetMeta,
            this.$descriptor.relatedKey,
            (t as any)[this.$descriptor.relatedKey],
          ),
        );
        const pRow = pivotByRelated.get(key);
        const decoded = pRow ? this.decodePivotRow(pRow) : ({} as TPivot);
        Object.defineProperty(t, 'pivot', {
          value: decoded,
          writable: false,
          enumerable: true,
          configurable: true,
        });
      }
    }

    return targets as Array<WithPivot<TTarget, TPivot>>;
  }

  public async first(): Promise<WithPivot<TTarget, TPivot> | null> {
    const prevLimit = this.limitCount;
    this.limitCount = 1;
    try {
      const items = await this.get();
      return items[0] ?? null;
    } finally {
      this.limitCount = prevLimit;
    }
  }

  public async count(): Promise<number> {
    const db = this.getRequiredDb();
    const parentId = this.getParentPivotKey();
    if (parentId === null || parentId === undefined) return 0;

    const targetCtor = this.$descriptor.target();
    const targetMeta = getModelMetadata(targetCtor);

    if (this.filters.length === 0 && targetMeta.softDeletes === undefined) {
      const row = await db
        .from(this.$descriptor.pivotTable)
        .where(this.$descriptor.foreignPivotKey, '=', parentId)
        .count('*', 'c')
        .first();
      return Number(row?.c ?? 0);
    }

    const pivotRows = await db
      .from(this.$descriptor.pivotTable)
      .where(this.$descriptor.foreignPivotKey, '=', parentId)
      .toArray();
    if (pivotRows.length === 0) return 0;

    const relColBuilder = targetMeta.columns[this.$descriptor.relatedKey];
    const seen = new Set<string>();
    const decodedIds: any[] = [];
    for (const pr of pivotRows) {
      const relId = pr[this.$descriptor.relatedPivotKey];
      if (relId === null || relId === undefined) continue;
      const k = toComparableKey(relId);
      if (!seen.has(k)) {
        seen.add(k);
        decodedIds.push(relColBuilder ? relColBuilder.fromDb(relId) : relId);
      }
    }
    if (decodedIds.length === 0) return 0;

    const qb = createTargetQuery(this.parent, targetCtor).addBaseWhereIn(
      this.$descriptor.relatedKey,
      decodedIds,
    );
    for (const f of this.filters) {
      qb.where(f.column as any, f.op, f.value);
    }
    return qb.count();
  }

  public async exists(): Promise<boolean> {
    return (await this.count()) > 0;
  }

  public async attach(input: PivotInput<TPivot>): Promise<void> {
    const db = this.getRequiredDb();
    const parentId = this.getParentPivotKey();
    if (parentId === null || parentId === undefined) {
      throw new InvalidModelConfigurationError(
        `Parent key "${this.$descriptor.localKey}" is null; save the parent before attaching`,
      );
    }
    const entries = this.normalizePivotEntries(input);
    if (entries.length === 0) return;

    const rows = entries.map((e) =>
      this.buildPivotRow(parentId, e.relatedId, e.attrs, true),
    );
    await db.insertMany(this.$descriptor.pivotTable, rows);
  }

  public async detach(
    ids?: DbValue | Date | readonly (DbValue | Date)[],
  ): Promise<number> {
    const db = this.getRequiredDb();
    const parentId = this.getParentPivotKey();
    if (parentId === null || parentId === undefined) return 0;

    if (ids === undefined) {
      return db
        .from(this.$descriptor.pivotTable)
        .where(this.$descriptor.foreignPivotKey, '=', parentId)
        .delete();
    }

    const list = (Array.isArray(ids) ? ids : [ids]).map((id) =>
      this.coerceRelatedDbId(id),
    );
    if (list.length === 0) return 0;

    let totalDeleted = 0;
    for (const chunk of chunkArray(list, ORM_IN_CHUNK_SIZE)) {
      totalDeleted += await db
        .from(this.$descriptor.pivotTable)
        .where(this.$descriptor.foreignPivotKey, '=', parentId)
        .whereIn(this.$descriptor.relatedPivotKey, chunk)
        .delete();
    }
    return totalDeleted;
  }

  public async updateExistingPivot(
    relatedId: DbValue | Date,
    attributes: Partial<TPivot>,
  ): Promise<number> {
    const db = this.getRequiredDb();
    const parentId = this.getParentPivotKey();
    if (parentId === null || parentId === undefined) return 0;
    const coercedRelatedId = this.coerceRelatedDbId(relatedId);
    const patch = this.buildPivotPatch(attributes as Record<string, any>);
    if (Object.keys(patch).length === 0) return 0;
    return db
      .from(this.$descriptor.pivotTable)
      .where(this.$descriptor.foreignPivotKey, '=', parentId)
      .where(this.$descriptor.relatedPivotKey, '=', coercedRelatedId)
      .update(patch);
  }

  public async sync(
    input: PivotInput<TPivot>,
    options?: { detaching?: boolean },
  ): Promise<PivotSyncResult> {
    const db = this.getRequiredDb();
    const parentId = this.getParentPivotKey();
    if (parentId === null || parentId === undefined) {
      throw new InvalidModelConfigurationError(
        `Parent key "${this.$descriptor.localKey}" is null; save the parent before syncing`,
      );
    }
    const entries = this.normalizePivotEntries(input);
    const detaching = options?.detaching ?? true;

    const run = async (execDb: WebDB): Promise<PivotSyncResult> => {
      const existingRows = await execDb
        .from(this.$descriptor.pivotTable)
        .where(this.$descriptor.foreignPivotKey, '=', parentId)
        .toArray();

      const existingByKey = new Map<string, DbValue>();
      for (const row of existingRows) {
        const relId = row[this.$descriptor.relatedPivotKey];
        if (relId !== null && relId !== undefined) {
          existingByKey.set(toComparableKey(relId), relId);
        }
      }

      const desiredByKey = new Map<
        string,
        { relatedId: DbValue; attrs: Partial<TPivot> }
      >();
      for (const e of entries) {
        desiredByKey.set(toComparableKey(e.relatedId), e);
      }

      const toDetach: DbValue[] = [];
      if (detaching) {
        for (const [k, relId] of existingByKey.entries()) {
          if (!desiredByKey.has(k)) {
            toDetach.push(relId);
          }
        }
      }

      const toAttach: Array<{ relatedId: DbValue; attrs: Partial<TPivot> }> = [];
      const toUpdate: Array<{ relatedId: DbValue; patch: Record<string, DbValue> }> = [];

      for (const [k, entry] of desiredByKey.entries()) {
        if (!existingByKey.has(k)) {
          toAttach.push(entry);
        } else {
          const patch = this.buildPivotPatch(entry.attrs as Record<string, any>);
          if (Object.keys(patch).length > 0) {
            toUpdate.push({ relatedId: entry.relatedId, patch });
          }
        }
      }

      for (const chunk of chunkArray(toDetach, ORM_IN_CHUNK_SIZE)) {
        await execDb
          .from(this.$descriptor.pivotTable)
          .where(this.$descriptor.foreignPivotKey, '=', parentId)
          .whereIn(this.$descriptor.relatedPivotKey, chunk)
          .delete();
      }

      if (toAttach.length > 0) {
        const insertRows = toAttach.map((e) =>
          this.buildPivotRow(parentId, e.relatedId, e.attrs, true),
        );
        await execDb.insertMany(this.$descriptor.pivotTable, insertRows);
      }

      for (const u of toUpdate) {
        await execDb
          .from(this.$descriptor.pivotTable)
          .where(this.$descriptor.foreignPivotKey, '=', parentId)
          .where(this.$descriptor.relatedPivotKey, '=', u.relatedId)
          .update(u.patch);
      }

      return {
        attached: toAttach.map((e) => e.relatedId),
        detached: toDetach,
        updated: toUpdate.map((u) => u.relatedId),
      };
    };

    if (
      (db as any).currentLeaseId !== null &&
      (db as any).currentLeaseId !== undefined
    ) {
      return run(db);
    }
    return db.transaction((tx) => run(tx));
  }

  public async toggle(input: PivotInput<TPivot>): Promise<PivotToggleResult> {
    const db = this.getRequiredDb();
    const parentId = this.getParentPivotKey();
    if (parentId === null || parentId === undefined) {
      throw new InvalidModelConfigurationError(
        `Parent key "${this.$descriptor.localKey}" is null; save the parent before toggling`,
      );
    }
    const entries = this.normalizePivotEntries(input);
    if (entries.length === 0) return { attached: [], detached: [] };

    const run = async (execDb: WebDB): Promise<PivotToggleResult> => {
      const existingRows = await execDb
        .from(this.$descriptor.pivotTable)
        .where(this.$descriptor.foreignPivotKey, '=', parentId)
        .toArray();
      const existingKeys = new Set(
        existingRows.map((r) =>
          toComparableKey(r[this.$descriptor.relatedPivotKey]),
        ),
      );

      const toAttach: Array<{ relatedId: DbValue; attrs: Partial<TPivot> }> = [];
      const toDetach: DbValue[] = [];
      const seenInputKeys = new Set<string>();

      for (const e of entries) {
        const key = toComparableKey(e.relatedId);
        if (seenInputKeys.has(key)) continue;
        seenInputKeys.add(key);

        if (existingKeys.has(key)) {
          toDetach.push(e.relatedId);
          existingKeys.delete(key);
        } else {
          toAttach.push(e);
          existingKeys.add(key);
        }
      }

      for (const chunk of chunkArray(toDetach, ORM_IN_CHUNK_SIZE)) {
        await execDb
          .from(this.$descriptor.pivotTable)
          .where(this.$descriptor.foreignPivotKey, '=', parentId)
          .whereIn(this.$descriptor.relatedPivotKey, chunk)
          .delete();
      }
      if (toAttach.length > 0) {
        const insertRows = toAttach.map((e) =>
          this.buildPivotRow(parentId, e.relatedId, e.attrs, true),
        );
        await execDb.insertMany(this.$descriptor.pivotTable, insertRows);
      }

      return {
        attached: toAttach.map((e) => e.relatedId),
        detached: toDetach,
      };
    };

    if (
      (db as any).currentLeaseId !== null &&
      (db as any).currentLeaseId !== undefined
    ) {
      return run(db);
    }
    return db.transaction((tx) => run(tx));
  }
}

export type AnyRelationHandle =
  | HasOne<any, any, any>
  | HasMany<any, any, any>
  | BelongsTo<any>
  | BelongsToMany<any, any>;

// ============================================================================
// Type-level Eager Loading & Relation Resolution Helpers
// ============================================================================

export type RelationKeys<TInst> = {
  [K in keyof TInst]: TInst[K] extends () => AnyRelationHandle ? K : never;
}[keyof TInst] &
  string;

export type RelationReturn<
  TInst,
  K extends keyof TInst,
> = TInst[K] extends () => infer R ? R : never;

export type RelationTargetInstance<R> = R extends HasOne<infer T, any, any>
  ? T
  : R extends HasMany<infer T, any, any>
    ? T
    : R extends BelongsTo<infer T>
      ? T
      : R extends BelongsToMany<infer T, any>
        ? T
        : never;

type IsWideRegistry<TModels extends ModelsRegistry> =
  string extends keyof TModels ? true : false;

export type ResolveTargetCtor<
  TInst,
  K extends keyof TInst,
  TModels extends ModelsRegistry,
> = IsWideRegistry<TModels> extends true
  ? ModelConstructor<
      RelationTargetInstance<RelationReturn<TInst, K>> & ModelLike,
      InstanceColumnMap<RelationTargetInstance<RelationReturn<TInst, K>>>
    >
  : FindModelCtor<TModels, RelationTargetInstance<RelationReturn<TInst, K>>>;

type PrevDepth = [never, 0, 1, 2, 3, 4];

export type RelationLoadOption<
  TTargetInst extends ModelLike,
  TTargetCtor extends ModelConstructor,
  TModels extends ModelsRegistry,
  D extends number,
> =
  | true
  | {
      readonly where?: (q: ModelQueryBuilder<TTargetCtor, TModels>) => any;
      readonly orderBy?: {
        readonly column: InstanceDataKeys<TTargetInst>;
        readonly direction?: 'asc' | 'desc';
      };
      readonly limit?: number;
      readonly with?: WithSpec<TTargetInst, TModels, D>;
    };

export type WithSpec<
  TInst extends ModelLike,
  TModels extends ModelsRegistry = ModelsRegistry,
  D extends number = 4,
> = [D] extends [never]
  ? never
  : {
      [K in RelationKeys<TInst>]?: RelationLoadOption<
        RelationTargetInstance<RelationReturn<TInst, K>> & ModelLike,
        ResolveTargetCtor<TInst, K, TModels>,
        TModels,
        PrevDepth[D]
      >;
    };

type ResolvedRelationValue<
  R,
  TModels extends ModelsRegistry,
  TOpt,
  D extends number,
> = R extends HasMany<infer T, any, any>
  ? Array<
      TOpt extends { with: infer Nested }
        ? ApplyWith<T & ModelLike, TModels, Nested, D>
        : T
    >
  : R extends HasOne<infer T, any, any>
    ?
        | (TOpt extends { with: infer Nested }
            ? ApplyWith<T & ModelLike, TModels, Nested, D>
            : T)
        | null
    : R extends BelongsTo<infer T>
      ?
          | (TOpt extends { with: infer Nested }
              ? ApplyWith<T & ModelLike, TModels, Nested, D>
              : T)
          | null
      : R extends BelongsToMany<infer T, infer TPivot>
        ? Array<
            WithPivot<
              TOpt extends { with: infer Nested }
                ? ApplyWith<T & ModelLike, TModels, Nested, D>
                : T,
              TPivot
            >
          >
        : never;

export type ApplyWith<
  TInst extends ModelLike,
  TModels extends ModelsRegistry,
  TSpec,
  D extends number = 4,
> = [D] extends [never]
  ? TInst
  : [keyof TSpec] extends [never]
    ? TInst
    : TInst & {
        readonly relations: {
          [K in keyof TSpec as K extends RelationKeys<TInst>
            ? K
            : never]: ResolvedRelationValue<
            RelationReturn<TInst, K & keyof TInst>,
            TModels,
            TSpec[K],
            PrevDepth[D]
          >;
        };
      };

export type WithCountSpec<
  TInst extends ModelLike,
  TModels extends ModelsRegistry = ModelsRegistry,
> = {
  [K in RelationKeys<TInst>]?:
    | true
    | ((
        q: ModelQueryBuilder<ResolveTargetCtor<TInst, K, TModels>, TModels>,
      ) => any);
};

export type ApplyWithCount<TInst extends ModelLike, TCountSpec> =
  [keyof TCountSpec] extends [never]
    ? TInst
    : TInst & {
        readonly counts: {
          [K in keyof TCountSpec]: number;
        };
      };

export type ApplyEager<
  TInst extends ModelLike,
  TModels extends ModelsRegistry,
  TLoaded,
  TCounts,
> = ApplyWithCount<ApplyWith<TInst, TModels, TLoaded>, TCounts>;

export type RelationCreateInput<
  R,
  TTargetCtor extends ModelConstructor,
> = R extends HasMany<any, infer TFK, any>
  ? string extends TFK
    ? Partial<ModelCreateInput<TTargetCtor>>
    : Omit<
        ModelCreateInput<TTargetCtor>,
        TFK & keyof ModelCreateInput<TTargetCtor>
      > &
        Partial<
          Pick<
            ModelCreateInput<TTargetCtor>,
            TFK & keyof ModelCreateInput<TTargetCtor>
          >
        >
  : R extends HasOne<any, infer TFK, any>
    ? string extends TFK
      ? Partial<ModelCreateInput<TTargetCtor>>
      : Omit<
          ModelCreateInput<TTargetCtor>,
          TFK & keyof ModelCreateInput<TTargetCtor>
        > &
          Partial<
            Pick<
              ModelCreateInput<TTargetCtor>,
              TFK & keyof ModelCreateInput<TTargetCtor>
            >
          >
    : never;
