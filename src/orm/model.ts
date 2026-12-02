import {
  DataType,
  type DbRow,
  type DbValue,
  type DmlOptions,
  type WebDB,
} from '@ahmadmoussawi/webdb';
import {
  TimestampColumnBuilder,
  type AnyColumnBuilder,
  type ColumnMap,
  type InferModelInstanceAttributes,
} from './columns.js';
import {
  InvalidModelConfigurationError,
  ModelNotFoundError,
} from './errors.js';
import {
  buildPrimaryKeyFilter,
  cloneAttributeValue,
  getInternalState,
  getModelMetadata,
  getPrimaryKeyValue,
  rowToAttributes,
  valuesEqual,
} from './metadata.js';
import {
  BelongsTo,
  BelongsToMany,
  HasMany,
  HasOne,
  type ApplyWith,
  type BelongsToDescriptor,
  type BelongsToManyDescriptor,
  type HasManyDescriptor,
  type HasOneDescriptor,
  type WithSpec,
} from './relations.js';
import type {
  InstanceAttributes,
  InstanceDataKeys,
  ModelConstructor,
  ModelHooks,
  ModelIndexDefinition,
  ModelLike,
  ModelsRegistry,
  MutableInstanceAttributes,
  TimestampsConfig,
} from './types.js';

export function makeTimestampValue(
  builder: AnyColumnBuilder | undefined,
  now: Date = new Date(),
): any {
  const fresh = new Date(now.getTime());
  if (!builder) return fresh;
  if (builder instanceof TimestampColumnBuilder || builder.config.isDate) {
    return fresh;
  }
  switch (builder.config.dbType) {
    case DataType.INT64:
      return BigInt(fresh.getTime());
    case DataType.INT32:
      return Math.floor(fresh.getTime() / 1000);
    case DataType.FLOAT64:
      return fresh.getTime();
    case DataType.TEXT:
      return fresh.toISOString();
    default:
      return fresh;
  }
}

function toJsonSafeValue(val: unknown): unknown {
  if (typeof val === 'bigint') {
    return val.toString();
  }
  if (val instanceof Date || val instanceof Uint8Array) {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => toJsonSafeValue(item));
  }
  if (val !== null && typeof val === 'object') {
    const proto = Object.getPrototypeOf(val);
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val)) {
        out[k] = toJsonSafeValue(v);
      }
      return out;
    }
  }
  return val;
}

/**
 * Options for defining a typed Model base class with `Model.define(...)` or `defineModel(...)`
 * so columns are declared once and automatically inferred as instance properties.
 */
export interface DefineModelOptions<
  TTable extends string,
  TCols extends ColumnMap,
  TCreatedAt extends keyof TCols & string = never,
  TUpdatedAt extends keyof TCols & string = never,
  TSoftDelete extends keyof TCols & string = never,
> {
  readonly table: TTable;
  readonly columns: TCols;
  readonly indexes?: readonly {
    readonly columns: readonly (keyof TCols & string)[];
    readonly unique?: boolean;
    readonly name?: string;
  }[];
  readonly timestamps?: {
    readonly createdAt?: TCreatedAt;
    readonly updatedAt?: TUpdatedAt;
  };
  readonly softDeletes?: TSoftDelete;
  readonly relationNames?: readonly string[];
  readonly hooks?: ModelHooks<Model & InferModelInstanceAttributes<TCols>>;
}

export type DefinedTimestamps<
  TCreatedAt extends string,
  TUpdatedAt extends string,
> = [TCreatedAt | TUpdatedAt] extends [never]
  ? undefined
  : ([TCreatedAt] extends [never]
      ? Record<never, never>
      : { readonly createdAt: TCreatedAt }) &
      ([TUpdatedAt] extends [never]
        ? Record<never, never>
        : { readonly updatedAt: TUpdatedAt });

export interface DefinedModelConstructor<
  TTable extends string,
  TCols extends ColumnMap,
  TCreatedAt extends keyof TCols & string = never,
  TUpdatedAt extends keyof TCols & string = never,
  TSoftDelete extends keyof TCols & string = never,
> {
  new (): Model & InferModelInstanceAttributes<TCols>;
  readonly table: TTable;
  readonly columns: TCols;
  readonly indexes?: readonly ModelIndexDefinition[];
  readonly timestamps: DefinedTimestamps<TCreatedAt, TUpdatedAt>;
  readonly softDeletes: [TSoftDelete] extends [never]
    ? undefined
    : TSoftDelete;
  readonly relationNames?: readonly string[];
  readonly hooks?: ModelHooks<any>;
}

/**
 * Abstract base class for all WebDB ORM models.
 *
 * Subclasses may either extend `Model.define({ table, columns, ... })` for single-source
 * column inference, or declare `static readonly table`, `static readonly columns`,
 * and explicit `declare` properties alongside relation methods.
 */
export abstract class Model implements ModelLike {
  public static readonly table: string;
  public static readonly columns: ColumnMap;
  public static readonly indexes?: readonly ModelIndexDefinition[];
  public static readonly timestamps?: TimestampsConfig;
  public static readonly softDeletes?: string;
  public static readonly relationNames?: readonly string[];
  public static readonly hooks?: ModelHooks<any>;

  /**
   * Defines a typed `Model` base class whose instance properties are inferred
   * directly from `columns` without needing duplicate `declare` fields.
   */
  public static define<
    TTable extends string,
    TCols extends ColumnMap,
    TCreatedAt extends keyof TCols & string = never,
    TUpdatedAt extends keyof TCols & string = never,
    TSoftDelete extends keyof TCols & string = never,
  >(
    options: DefineModelOptions<
      TTable,
      TCols,
      TCreatedAt,
      TUpdatedAt,
      TSoftDelete
    >,
  ): DefinedModelConstructor<
    TTable,
    TCols,
    TCreatedAt,
    TUpdatedAt,
    TSoftDelete
  > {
    class DefinedModel extends Model {
      public static override readonly table = options.table;
      public static override readonly columns = options.columns;
      public static override readonly indexes = options.indexes;
      public static override readonly timestamps = options.timestamps;
      public static override readonly softDeletes = options.softDeletes;
      public static override readonly relationNames = options.relationNames;
      public static override readonly hooks = options.hooks;
    }
    Object.defineProperty(DefinedModel, 'name', { value: options.table });
    return DefinedModel as unknown as DefinedModelConstructor<
      TTable,
      TCols,
      TCreatedAt,
      TUpdatedAt,
      TSoftDelete
    >;
  }

  /** Narrowed container for eager-loaded relations (`with(...)` / `load(...)`). */
  public get relations(): Record<never, never> {
    return getInternalState(this).relations as Record<never, never>;
  }

  /** Narrowed container for eager-loaded relation counts (`withCount(...)`). */
  public get counts(): Record<never, never> {
    return getInternalState(this).counts as Record<never, never>;
  }

  // --------------------------------------------------------------------------
  // Relation Definition Helpers (called inside subclass relation methods)
  // --------------------------------------------------------------------------

  protected hasOne<
    TCtor extends ModelConstructor,
    TFK extends keyof TCtor['columns'] & string,
    TLK extends string = 'id',
  >(
    target: () => TCtor,
    opts: { foreignKey: TFK; localKey?: TLK },
  ): HasOne<InstanceType<TCtor>, TFK> {
    const descriptor: HasOneDescriptor<InstanceType<TCtor>, TFK> = {
      kind: 'hasOne',
      target,
      foreignKey: opts.foreignKey,
      localKey: opts.localKey ?? 'id',
    };
    return new HasOne<InstanceType<TCtor>, TFK>(this, descriptor);
  }

  protected hasMany<
    TCtor extends ModelConstructor,
    TFK extends keyof TCtor['columns'] & string,
    TLK extends string = 'id',
  >(
    target: () => TCtor,
    opts: { foreignKey: TFK; localKey?: TLK },
  ): HasMany<InstanceType<TCtor>, TFK> {
    const descriptor: HasManyDescriptor<InstanceType<TCtor>, TFK> = {
      kind: 'hasMany',
      target,
      foreignKey: opts.foreignKey,
      localKey: opts.localKey ?? 'id',
    };
    return new HasMany<InstanceType<TCtor>, TFK>(this, descriptor);
  }

  protected belongsTo<
    TCtor extends ModelConstructor,
    TFK extends string,
    TOK extends keyof TCtor['columns'] & string = 'id' & keyof TCtor['columns'],
  >(
    target: () => TCtor,
    opts: { foreignKey: TFK; ownerKey?: TOK },
  ): BelongsTo<InstanceType<TCtor>> {
    const descriptor: BelongsToDescriptor<InstanceType<TCtor>> = {
      kind: 'belongsTo',
      target,
      foreignKey: opts.foreignKey,
      ownerKey: (opts.ownerKey ?? 'id') as string,
    };
    return new BelongsTo<InstanceType<TCtor>>(this, descriptor);
  }

  protected belongsToMany<
    TCtor extends ModelConstructor,
    TPivotCols extends ColumnMap = Record<never, never>,
  >(
    target: () => TCtor,
    opts: {
      pivotTable: string;
      foreignPivotKey: string;
      relatedPivotKey: string;
      localKey?: string;
      relatedKey?: keyof TCtor['columns'] & string;
      pivotColumns?: TPivotCols;
    },
  ): BelongsToMany<
    InstanceType<TCtor>,
    string extends keyof TPivotCols
      ? Record<never, never>
      : [keyof TPivotCols] extends [never]
        ? Record<never, never>
        : { [K in keyof TPivotCols]: TPivotCols[K]['_value'] }
  > {
    type PivotAttrs = string extends keyof TPivotCols
      ? Record<never, never>
      : [keyof TPivotCols] extends [never]
        ? Record<never, never>
        : { [K in keyof TPivotCols]: TPivotCols[K]['_value'] };
    const descriptor: BelongsToManyDescriptor<InstanceType<TCtor>, TPivotCols> = {
      kind: 'belongsToMany',
      target,
      pivotTable: opts.pivotTable,
      foreignPivotKey: opts.foreignPivotKey,
      relatedPivotKey: opts.relatedPivotKey,
      localKey: opts.localKey ?? 'id',
      relatedKey: (opts.relatedKey ?? 'id') as string,
      pivotColumns: opts.pivotColumns,
    };
    return new BelongsToMany<InstanceType<TCtor>, PivotAttrs>(this, descriptor);
  }

  // --------------------------------------------------------------------------
  // Dirty Tracking & Attribute Helpers
  // --------------------------------------------------------------------------

  public fill(attributes: Partial<MutableInstanceAttributes<this>>): this {
    const ctor = this.constructor as ModelConstructor;
    const meta = getModelMetadata(ctor);
    const state = getInternalState(this);
    for (const [key, value] of Object.entries(attributes as Record<string, any>)) {
      if (value === undefined) continue;
      if (!meta.columns[key]) continue;
      if (state.exists && meta.readonlyProps.has(key)) {
        throw new InvalidModelConfigurationError(
          `Cannot modify readonly column "${key}" on persisted "${meta.name}"`,
        );
      }
      (this as any)[key] = value;
    }
    return this;
  }

  public isDirty(key?: InstanceDataKeys<this>): boolean {
    const ctor = this.constructor as ModelConstructor;
    const meta = getModelMetadata(ctor);
    const state = getInternalState(this);

    if (key !== undefined) {
      const builder = meta.columns[key];
      if (!builder) return false;
      if (!state.exists) {
        return (this as any)[key] !== undefined;
      }
      return !valuesEqual((this as any)[key], state.original[key], builder);
    }

    for (const prop of meta.propNames) {
      if (!state.exists) {
        if ((this as any)[prop] !== undefined) return true;
      } else if (
        !valuesEqual((this as any)[prop], state.original[prop], meta.columns[prop])
      ) {
        return true;
      }
    }
    return false;
  }

  public getDirty(): Partial<InstanceAttributes<this>> {
    const ctor = this.constructor as ModelConstructor;
    const meta = getModelMetadata(ctor);
    const state = getInternalState(this);
    const dirty: Record<string, any> = {};

    for (const prop of meta.propNames) {
      const current = (this as any)[prop];
      if (!state.exists) {
        if (current !== undefined) {
          dirty[prop] = current;
        }
      } else if (
        !valuesEqual(current, state.original[prop], meta.columns[prop])
      ) {
        dirty[prop] = current;
      }
    }
    return dirty as Partial<InstanceAttributes<this>>;
  }

  public getOriginal(): InstanceAttributes<this>;
  public getOriginal<K extends InstanceDataKeys<this>>(key: K): this[K];
  public getOriginal(key?: InstanceDataKeys<this>): any {
    const state = getInternalState(this);
    if (key !== undefined) {
      return cloneAttributeValue(state.original[key]);
    }
    return cloneAttributeValue(state.original);
  }

  public wasChanged(key?: InstanceDataKeys<this>): boolean {
    const state = getInternalState(this);
    if (key !== undefined) {
      return Object.prototype.hasOwnProperty.call(state.changes, key);
    }
    return Object.keys(state.changes).length > 0;
  }

  // --------------------------------------------------------------------------
  // Persistence Lifecycle (save / update / delete / forceDelete / restore / refresh / load)
  // --------------------------------------------------------------------------

  private requireDb(action: string): WebDB {
    const state = getInternalState(this);
    if (!state.db) {
      throw new InvalidModelConfigurationError(
        `Cannot ${action} an unbound "${this.constructor.name}" instance. Use orm.<repo>.make() / create() or load it from a query.`,
      );
    }
    return state.db;
  }

  public async save(): Promise<this> {
    const db = this.requireDb('save');
    const ctor = this.constructor as ModelConstructor;
    const meta = getModelMetadata(ctor);
    const state = getInternalState(this);

    if (!state.exists) {
      // Apply defaults & nullable fallbacks
      for (const prop of meta.propNames) {
        const colBuilder = meta.columns[prop];
        if ((this as any)[prop] === undefined) {
          if (colBuilder.config.hasDefault) {
            const def =
              typeof colBuilder.config.defaultValue === 'function'
                ? (colBuilder.config.defaultValue as () => any)()
                : cloneAttributeValue(colBuilder.config.defaultValue);
            (this as any)[prop] = def;
          } else if (colBuilder.config.nullable) {
            (this as any)[prop] = null;
          }
        }
      }

      // Apply timestamps
      if (meta.timestamps) {
        const now = new Date();
        if (
          meta.timestamps.createdAt &&
          ((this as any)[meta.timestamps.createdAt] === undefined ||
            (this as any)[meta.timestamps.createdAt] === null)
        ) {
          (this as any)[meta.timestamps.createdAt] = makeTimestampValue(
            meta.columns[meta.timestamps.createdAt],
            now,
          );
        }
        if (
          meta.timestamps.updatedAt &&
          ((this as any)[meta.timestamps.updatedAt] === undefined ||
            (this as any)[meta.timestamps.updatedAt] === null)
        ) {
          (this as any)[meta.timestamps.updatedAt] = makeTimestampValue(
            meta.columns[meta.timestamps.updatedAt],
            now,
          );
        }
      }

      if (meta.hooks?.beforeCreate) {
        await meta.hooks.beforeCreate(this);
      }

      const row: DbRow = {};
      for (const prop of meta.propNames) {
        const colBuilder = meta.columns[prop];
        const dbCol = meta.propToDb.get(prop)!;
        const val = (this as any)[prop];
        if (colBuilder.config.autoInc && (val === undefined || val === null)) {
          continue;
        }
        row[dbCol] = colBuilder.toDb(val);
      }

      await db.insert(meta.table, row);

      // Hydrate autoInc primary key back onto the instance
      if (meta.autoIncProp) {
        const dbCol = meta.propToDb.get(meta.autoIncProp)!;
        const assigned = row[dbCol];
        if (assigned !== undefined && assigned !== null) {
          (this as any)[meta.autoIncProp] = meta.columns[meta.autoIncProp].fromDb(assigned);
        }
      }

      const snapshot: Record<string, any> = {};
      for (const prop of meta.propNames) {
        if ((this as any)[prop] === undefined) {
          (this as any)[prop] = null;
        }
        snapshot[prop] = cloneAttributeValue((this as any)[prop]);
      }

      state.exists = true;
      state.original = snapshot;
      state.changes = {};

      if (meta.hooks?.afterCreate) {
        await meta.hooks.afterCreate(this);
      }
      return this;
    }

    // Existing model -> update dirty fields
    const dirtyBefore = this.getDirty() as Record<string, any>;
    if (Object.keys(dirtyBefore).length === 0) {
      state.changes = {};
      return this;
    }

    if (meta.hooks?.beforeUpdate) {
      await meta.hooks.beforeUpdate(this);
    }

    const dirtyAfterHook = this.getDirty() as Record<string, any>;
    if (Object.keys(dirtyAfterHook).length === 0) {
      state.changes = {};
      return this;
    }

    if (
      meta.timestamps?.updatedAt &&
      !Object.prototype.hasOwnProperty.call(dirtyAfterHook, meta.timestamps.updatedAt)
    ) {
      (this as any)[meta.timestamps.updatedAt] = makeTimestampValue(
        meta.columns[meta.timestamps.updatedAt],
        new Date(),
      );
    }

    const finalDirty = this.getDirty() as Record<string, any>;
    const finalKeys = Object.keys(finalDirty);
    if (finalKeys.length === 0) {
      state.changes = {};
      return this;
    }

    const patch: Record<string, DbValue> = {};
    for (const prop of finalKeys) {
      if (meta.readonlyProps.has(prop)) {
        throw new InvalidModelConfigurationError(
          `Cannot update readonly column "${prop}" on model "${meta.name}"`,
        );
      }
      const dbCol = meta.propToDb.get(prop)!;
      patch[dbCol] = meta.columns[prop].toDb(finalDirty[prop]);
    }

    const pkFilter = buildPrimaryKeyFilter(meta, state.original);
    const updatedCount = await db.update(meta.table, pkFilter, patch);

    if (updatedCount > 0) {
      const changes: Record<string, any> = {};
      for (const prop of finalKeys) {
        changes[prop] = cloneAttributeValue(finalDirty[prop]);
        state.original[prop] = cloneAttributeValue((this as any)[prop]);
      }
      state.changes = changes;

      if (meta.hooks?.afterUpdate) {
        await meta.hooks.afterUpdate(this);
      }
    } else {
      state.changes = {};
    }
    return this;
  }

  public async update(patch: Partial<MutableInstanceAttributes<this>>): Promise<this> {
    this.fill(patch);
    return this.save();
  }

  public async delete(options?: DmlOptions): Promise<boolean> {
    const db = this.requireDb('delete');
    const ctor = this.constructor as ModelConstructor;
    const meta = getModelMetadata(ctor);
    const state = getInternalState(this);
    if (!state.exists) return false;

    if (meta.softDeletes) {
      if (meta.hooks?.beforeDelete) {
        await meta.hooks.beforeDelete(this);
      }
      const now = new Date();
      const deletedVal = makeTimestampValue(meta.columns[meta.softDeletes], now);
      (this as any)[meta.softDeletes] = deletedVal;
      if (
        meta.timestamps?.updatedAt &&
        !this.isDirty(meta.timestamps.updatedAt as InstanceDataKeys<this>)
      ) {
        (this as any)[meta.timestamps.updatedAt] = makeTimestampValue(
          meta.columns[meta.timestamps.updatedAt],
          now,
        );
      }

      const dirty = this.getDirty() as Record<string, any>;
      const dirtyKeys = Object.keys(dirty);
      const patch: Record<string, DbValue> = {};
      for (const prop of dirtyKeys) {
        if (meta.readonlyProps.has(prop)) {
          throw new InvalidModelConfigurationError(
            `Cannot update readonly column "${prop}" on model "${meta.name}"`,
          );
        }
        patch[meta.propToDb.get(prop)!] = meta.columns[prop].toDb(dirty[prop]);
      }

      const pkFilter = buildPrimaryKeyFilter(meta, state.original);
      const count = await db.update(meta.table, pkFilter, patch, options);
      if (count > 0) {
        const changes: Record<string, any> = {};
        for (const prop of dirtyKeys) {
          changes[prop] = cloneAttributeValue(dirty[prop]);
          state.original[prop] = cloneAttributeValue((this as any)[prop]);
        }
        state.changes = changes;
        if (meta.hooks?.afterDelete) {
          await meta.hooks.afterDelete(this);
        }
      }
      return count > 0;
    }

    return this.forceDelete(options);
  }

  public async forceDelete(options?: DmlOptions): Promise<boolean> {
    const db = this.requireDb('forceDelete');
    const ctor = this.constructor as ModelConstructor;
    const meta = getModelMetadata(ctor);
    const state = getInternalState(this);
    if (!state.exists) return false;

    if (meta.hooks?.beforeDelete) {
      await meta.hooks.beforeDelete(this);
    }

    const pkFilter = buildPrimaryKeyFilter(meta, state.original);
    const count = await db.delete(meta.table, pkFilter, options);
    if (count > 0) {
      state.exists = false;
      if (meta.hooks?.afterDelete) {
        await meta.hooks.afterDelete(this);
      }
    }
    return count > 0;
  }

  public async restore(options?: DmlOptions): Promise<this> {
    const db = this.requireDb('restore');
    const ctor = this.constructor as ModelConstructor;
    const meta = getModelMetadata(ctor);
    const state = getInternalState(this);
    if (!meta.softDeletes) {
      throw new InvalidModelConfigurationError(
        `Model "${meta.name}" does not configure softDeletes`,
      );
    }
    if (!state.exists) {
      throw new ModelNotFoundError(meta.name, getPrimaryKeyValue(meta, this));
    }

    if (meta.hooks?.beforeRestore) {
      await meta.hooks.beforeRestore(this);
    }

    (this as any)[meta.softDeletes] = null;
    if (
      meta.timestamps?.updatedAt &&
      !this.isDirty(meta.timestamps.updatedAt as InstanceDataKeys<this>)
    ) {
      (this as any)[meta.timestamps.updatedAt] = makeTimestampValue(
        meta.columns[meta.timestamps.updatedAt],
        new Date(),
      );
    }

    const dirty = this.getDirty() as Record<string, any>;
    const dirtyKeys = Object.keys(dirty);
    const patch: Record<string, DbValue> = {};
    for (const prop of dirtyKeys) {
      if (meta.readonlyProps.has(prop)) {
        throw new InvalidModelConfigurationError(
          `Cannot update readonly column "${prop}" on model "${meta.name}"`,
        );
      }
      patch[meta.propToDb.get(prop)!] = meta.columns[prop].toDb(dirty[prop]);
    }

    const pkFilter = buildPrimaryKeyFilter(meta, state.original);
    const count = await db.update(meta.table, pkFilter, patch, options);
    if (count > 0) {
      const changes: Record<string, any> = {};
      for (const prop of dirtyKeys) {
        changes[prop] = cloneAttributeValue(dirty[prop]);
        state.original[prop] = cloneAttributeValue((this as any)[prop]);
      }
      state.changes = changes;

      if (meta.hooks?.afterRestore) {
        await meta.hooks.afterRestore(this);
      }
    }
    return this;
  }

  public async refresh(): Promise<this> {
    const db = this.requireDb('refresh');
    const ctor = this.constructor as ModelConstructor;
    const meta = getModelMetadata(ctor);
    const state = getInternalState(this);
    const pkFilter = buildPrimaryKeyFilter(meta, state.exists ? state.original : this);

    const qb = db.from(meta.table);
    for (const [dbCol, dbVal] of Object.entries(pkFilter)) {
      qb.where(dbCol, '=', dbVal);
    }
    const row = await qb.first();
    if (!row) {
      throw new ModelNotFoundError(meta.name, pkFilter);
    }

    const attrs = rowToAttributes(meta, row);
    const original: Record<string, any> = {};
    for (const prop of meta.propNames) {
      (this as any)[prop] = attrs[prop];
      original[prop] = cloneAttributeValue(attrs[prop]);
    }
    state.exists = true;
    state.original = original;
    state.changes = {};
    state.relations = {};
    state.counts = {};
    return this;
  }

  public async load<TSpec extends WithSpec<this, ModelsRegistry>>(
    spec: TSpec,
  ): Promise<ApplyWith<this, ModelsRegistry, TSpec>> {
    const db = this.requireDb('load relations on');
    const ctor = this.constructor as ModelConstructor;
    const state = getInternalState(this);
    if (!state.runtime) {
      throw new InvalidModelConfigurationError(
        `Model "${ctor.name}" has no ORM runtime attached; load or create it via createOrm()`,
      );
    }
    await state.runtime.eagerLoadRelations(db, state.models, ctor, [this], spec);
    return this as unknown as ApplyWith<this, ModelsRegistry, TSpec>;
  }

  // --------------------------------------------------------------------------
  // Serialization
  // --------------------------------------------------------------------------

  private serializeModel(jsonSafe: boolean): Record<string, any> {
    const ctor = this.constructor as ModelConstructor;
    const meta = getModelMetadata(ctor);
    const state = getInternalState(this);
    const obj: Record<string, any> = {};

    for (const prop of meta.propNames) {
      if (meta.hiddenProps.has(prop)) continue;
      const val = (this as any)[prop];
      obj[prop] = jsonSafe ? toJsonSafeValue(val) : val;
    }

    if ((this as any).pivot !== undefined) {
      obj.pivot = jsonSafe
        ? toJsonSafeValue((this as any).pivot)
        : (this as any).pivot;
    }

    const relKeys = Object.keys(state.relations);
    if (relKeys.length > 0) {
      const relOut: Record<string, any> = {};
      const method = jsonSafe ? 'toJSON' : 'toObject';
      for (const rk of relKeys) {
        const val = state.relations[rk];
        if (Array.isArray(val)) {
          relOut[rk] = val.map((item) =>
            item && typeof item[method] === 'function'
              ? item[method]()
              : jsonSafe
                ? toJsonSafeValue(item)
                : item,
          );
        } else if (val && typeof val[method] === 'function') {
          relOut[rk] = val[method]();
        } else {
          relOut[rk] = jsonSafe ? toJsonSafeValue(val) : val;
        }
      }
      obj.relations = relOut;
    }

    const countKeys = Object.keys(state.counts);
    if (countKeys.length > 0) {
      obj.counts = { ...state.counts };
    }

    return obj;
  }

  public toObject(): Record<string, any> {
    return this.serializeModel(false);
  }

  public toJSON(): Record<string, any> {
    return this.serializeModel(true);
  }
}

/**
 * Standalone helper equivalent to `Model.define(options)`.
 */
export function defineModel<
  TTable extends string,
  TCols extends ColumnMap,
  TCreatedAt extends keyof TCols & string = never,
  TUpdatedAt extends keyof TCols & string = never,
  TSoftDelete extends keyof TCols & string = never,
>(
  options: DefineModelOptions<
    TTable,
    TCols,
    TCreatedAt,
    TUpdatedAt,
    TSoftDelete
  >,
): DefinedModelConstructor<
  TTable,
  TCols,
  TCreatedAt,
  TUpdatedAt,
  TSoftDelete
> {
  return Model.define(options);
}
