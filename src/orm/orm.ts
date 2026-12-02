import type {
  DbRow,
  DbValue,
  DmlOptions,
  TransactionOptions,
  UpsertOptions,
  WebDB,
} from '@ahmadmoussawi/webdb';
import type { PrimaryKeyValue } from './columns.js';
import { InvalidModelConfigurationError } from './errors.js';
import {
  cloneAttributeValue,
  getInternalState,
  getModelMetadata,
  hydrateModelInstance,
  type ModelMetadata,
} from './metadata.js';
import { makeTimestampValue } from './model.js';
import {
  getDefaultOrmRuntime,
  ModelQueryBuilder,
  type ColumnKey,
  type ColumnValue,
} from './query_builder.js';
import type {
  HasMany,
  HasOne,
  RelationCreateInput,
  RelationKeys,
  RelationReturn,
  ResolveTargetCtor,
  WithCountSpec,
  WithSpec,
} from './relations.js';
import { syncOrmSchema, type SyncSchemaOptions } from './schema.js';
import type {
  ComparisonOperator,
  ModelAttributes,
  ModelConstructor,
  ModelCreateInput,
  ModelsRegistry,
  ModelUpdateInput,
  ValidatedModelsMap,
} from './types.js';

export type StrictRelationHandle<
  TInst,
  K extends keyof TInst,
  TModels extends ModelsRegistry,
> = RelationReturn<TInst, K> extends HasMany<infer TTarget, infer TFK, any>
  ? HasMany<
      TTarget,
      TFK,
      RelationCreateInput<
        RelationReturn<TInst, K>,
        ResolveTargetCtor<TInst, K, TModels>
      >
    >
  : RelationReturn<TInst, K> extends HasOne<infer TTarget, infer TFK, any>
    ? HasOne<
        TTarget,
        TFK,
        RelationCreateInput<
          RelationReturn<TInst, K>,
          ResolveTargetCtor<TInst, K, TModels>
        >
      >
    : RelationReturn<TInst, K>;

export class Repository<
  TM extends ModelConstructor,
  TModels extends ModelsRegistry = ModelsRegistry,
> {
  private readonly db: WebDB;
  private readonly ctor: TM;
  private readonly meta: ModelMetadata;
  private readonly models: TModels;

  constructor(db: WebDB, ctor: TM, models: TModels) {
    this.db = db;
    this.ctor = ctor;
    this.meta = getModelMetadata(ctor);
    this.models = models;
  }

  public query(): ModelQueryBuilder<TM, TModels> {
    return new ModelQueryBuilder<TM, TModels>(this.db, this.ctor, this.models);
  }

  public all(): Promise<Array<InstanceType<TM>>> {
    return this.query().get() as Promise<Array<InstanceType<TM>>>;
  }

  public find(
    pk: PrimaryKeyValue<TM['columns']>,
  ): Promise<InstanceType<TM> | null> {
    return this.query().find(pk) as Promise<InstanceType<TM> | null>;
  }

  public findOrFail(
    pk: PrimaryKeyValue<TM['columns']>,
  ): Promise<InstanceType<TM>> {
    return this.query().findOrFail(pk) as Promise<InstanceType<TM>>;
  }

  public findMany(
    pks: readonly PrimaryKeyValue<TM['columns']>[],
  ): Promise<Array<InstanceType<TM>>> {
    return this.query().findMany(pks) as Promise<Array<InstanceType<TM>>>;
  }

  public where<K extends ColumnKey<TM>>(
    column: K,
    op: ComparisonOperator,
    value: ColumnValue<TM, K>,
  ): ModelQueryBuilder<TM, TModels>;
  public where(
    record: Partial<ModelAttributes<TM>>,
  ): ModelQueryBuilder<TM, TModels>;
  public where(
    callback: (q: ModelQueryBuilder<TM, TModels>) => void,
  ): ModelQueryBuilder<TM, TModels>;
  public where(
    colOrRecordOrCb: any,
    op?: ComparisonOperator,
    value?: any,
  ): ModelQueryBuilder<TM, TModels> {
    return this.query().where(colOrRecordOrCb, op as any, value);
  }

  public with<TSpec extends WithSpec<InstanceType<TM>, TModels>>(
    spec: TSpec,
  ): ModelQueryBuilder<TM, TModels, TSpec> {
    return this.query().with(spec);
  }

  public withCount<TSpec extends WithCountSpec<InstanceType<TM>, TModels>>(
    spec: TSpec,
  ): ModelQueryBuilder<TM, TModels, Record<never, never>, TSpec> {
    return this.query().withCount(spec);
  }

  public whereHas<K extends RelationKeys<InstanceType<TM>>>(
    relationName: K,
    callback?: (
      q: ModelQueryBuilder<
        ResolveTargetCtor<InstanceType<TM>, K, TModels>,
        TModels
      >,
    ) => any,
  ): ModelQueryBuilder<TM, TModels> {
    return this.query().whereHas(relationName, callback);
  }

  public whereDoesntHave<K extends RelationKeys<InstanceType<TM>>>(
    relationName: K,
    callback?: (
      q: ModelQueryBuilder<
        ResolveTargetCtor<InstanceType<TM>, K, TModels>,
        TModels
      >,
    ) => any,
  ): ModelQueryBuilder<TM, TModels> {
    return this.query().whereDoesntHave(relationName, callback);
  }

  public count(): Promise<number> {
    return this.query().count();
  }

  public exists(): Promise<boolean> {
    return this.query().exists();
  }

  public chunk(
    size: number,
    callback: (items: Array<InstanceType<TM>>, page: number) => Promise<boolean | void> | boolean | void,
  ): Promise<void> {
    return this.query().chunk(size, callback);
  }

  public chunkById(
    size: number,
    callback: (items: Array<InstanceType<TM>>, page: number) => Promise<boolean | void> | boolean | void,
    column?: ColumnKey<TM>,
    direction: 'asc' | 'desc' = 'asc',
  ): Promise<void> {
    return this.query().chunkById(size, callback, column, direction);
  }

  public chunks(
    size: number = 500,
  ): AsyncGenerator<Array<InstanceType<TM>>, void, undefined> {
    return this.query().chunks(size);
  }

  public chunksById(
    size: number = 500,
    column?: ColumnKey<TM>,
    direction: 'asc' | 'desc' = 'asc',
  ): AsyncGenerator<Array<InstanceType<TM>>, void, undefined> {
    return this.query().chunksById(size, column, direction);
  }

  public lazy(
    chunkSize: number = 500,
  ): AsyncGenerator<InstanceType<TM>, void, undefined> {
    return this.query().lazy(chunkSize);
  }

  public lazyById(
    chunkSize: number = 500,
    column?: ColumnKey<TM>,
    direction: 'asc' | 'desc' = 'asc',
  ): AsyncGenerator<InstanceType<TM>, void, undefined> {
    return this.query().lazyById(chunkSize, column, direction);
  }

  /**
   * Instantiates an unsaved model instance bound to this repository's DB/transaction.
   */
  public make(data: Partial<ModelAttributes<TM>> = {}): InstanceType<TM> {
    const instance = new this.ctor() as InstanceType<TM>;
    const state = getInternalState(instance);
    state.db = this.db;
    state.models = this.models;
    state.runtime = getDefaultOrmRuntime();
    state.exists = false;
    instance.fill(data as any);
    return instance;
  }

  /**
   * Creates and persists a new model record (applying defaults, timestamps, hooks, and autoInc PK).
   */
  public async create(data: ModelCreateInput<TM>): Promise<InstanceType<TM>> {
    const instance = this.make(data as unknown as Partial<ModelAttributes<TM>>);
    await instance.save();
    return instance;
  }

  /**
   * Batch-creates and persists multiple model records inside a single transaction.
   */
  public async createMany(
    items: readonly ModelCreateInput<TM>[],
  ): Promise<Array<InstanceType<TM>>> {
    if (items.length === 0) return [];

    const outerDb = this.db;
    const runtime = getDefaultOrmRuntime();

    const run = async (execDb: WebDB): Promise<Array<InstanceType<TM>>> => {
      const instances: Array<InstanceType<TM>> = [];
      const rows: DbRow[] = [];
      const now = new Date();

      for (const item of items) {
        const instance = new this.ctor() as InstanceType<TM>;
        const state = getInternalState(instance);
        state.db = execDb;
        state.models = this.models;
        state.runtime = runtime;
        state.exists = false;
        instance.fill(item as any);

        for (const prop of this.meta.propNames) {
          const colBuilder = this.meta.columns[prop];
          if ((instance as any)[prop] === undefined) {
            if (colBuilder.config.hasDefault) {
              const def =
                typeof colBuilder.config.defaultValue === 'function'
                  ? (colBuilder.config.defaultValue as () => any)()
                  : cloneAttributeValue(colBuilder.config.defaultValue);
              (instance as any)[prop] = def;
            } else if (colBuilder.config.nullable) {
              (instance as any)[prop] = null;
            }
          }
        }

        if (this.meta.timestamps) {
          if (
            this.meta.timestamps.createdAt &&
            ((instance as any)[this.meta.timestamps.createdAt] === undefined ||
              (instance as any)[this.meta.timestamps.createdAt] === null)
          ) {
            (instance as any)[this.meta.timestamps.createdAt] = makeTimestampValue(
              this.meta.columns[this.meta.timestamps.createdAt],
              now,
            );
          }
          if (
            this.meta.timestamps.updatedAt &&
            ((instance as any)[this.meta.timestamps.updatedAt] === undefined ||
              (instance as any)[this.meta.timestamps.updatedAt] === null)
          ) {
            (instance as any)[this.meta.timestamps.updatedAt] = makeTimestampValue(
              this.meta.columns[this.meta.timestamps.updatedAt],
              now,
            );
          }
        }

        if (this.meta.hooks?.beforeCreate) {
          await this.meta.hooks.beforeCreate(instance);
        }

        const row: DbRow = {};
        for (const prop of this.meta.propNames) {
          const colBuilder = this.meta.columns[prop];
          const dbCol = this.meta.propToDb.get(prop)!;
          const val = (instance as any)[prop];
          if (colBuilder.config.autoInc && (val === undefined || val === null)) {
            continue;
          }
          row[dbCol] = colBuilder.toDb(val);
        }

        instances.push(instance);
        rows.push(row);
      }

      await execDb.insertMany(this.meta.table, rows);

      for (let i = 0; i < instances.length; i++) {
        const instance = instances[i];
        const row = rows[i];
        const state = getInternalState(instance);

        if (this.meta.autoIncProp) {
          const dbCol = this.meta.propToDb.get(this.meta.autoIncProp)!;
          const assigned = row[dbCol];
          if (assigned !== undefined && assigned !== null) {
            (instance as any)[this.meta.autoIncProp] = this.meta.columns[
              this.meta.autoIncProp
            ].fromDb(assigned);
          }
        }

        const snapshot: Record<string, any> = {};
        for (const prop of this.meta.propNames) {
          if ((instance as any)[prop] === undefined) {
            (instance as any)[prop] = null;
          }
          snapshot[prop] = cloneAttributeValue((instance as any)[prop]);
        }

        state.exists = true;
        state.original = snapshot;
        state.changes = {};

        if (this.meta.hooks?.afterCreate) {
          await this.meta.hooks.afterCreate(instance);
        }
      }

      return instances;
    };

    if (
      (outerDb as any).currentLeaseId !== null &&
      (outerDb as any).currentLeaseId !== undefined
    ) {
      return run(outerDb);
    }
    const created = await outerDb.transaction((tx) => run(tx));
    for (const inst of created) {
      getInternalState(inst).db = outerDb;
    }
    return created;
  }

  private buildInsertRowForUpsert(data: Record<string, any>): DbRow {
    const row: DbRow = {};
    const now = new Date();

    for (const prop of this.meta.propNames) {
      const colBuilder = this.meta.columns[prop];
      const dbCol = this.meta.propToDb.get(prop)!;
      let val = data[prop];

      if (val === undefined) {
        if (
          this.meta.timestamps?.createdAt === prop ||
          this.meta.timestamps?.updatedAt === prop
        ) {
          val = makeTimestampValue(colBuilder, now);
        } else if (colBuilder.config.hasDefault) {
          val =
            typeof colBuilder.config.defaultValue === 'function'
              ? (colBuilder.config.defaultValue as () => any)()
              : cloneAttributeValue(colBuilder.config.defaultValue);
        } else if (colBuilder.config.nullable) {
          val = null;
        }
      }

      if (colBuilder.config.autoInc && (val === undefined || val === null)) {
        continue;
      }
      row[dbCol] = colBuilder.toDb(val);
    }

    return row;
  }

  public async upsert(
    data: ModelCreateInput<TM>,
    options?: UpsertOptions,
  ): Promise<'inserted' | 'updated' | 'ignored'> {
    const rawData = data as Record<string, any>;
    const mode = options?.mode ?? 'merge';

    const conflictProps: string[] = options?.conflictTarget
      ? (Array.isArray(options.conflictTarget)
          ? options.conflictTarget
          : [options.conflictTarget]
        ).map((c) => this.meta.dbToProp.get(c) ?? c)
      : this.meta.pkProps.slice();

    const mappedOptions: UpsertOptions | undefined = options
      ? {
          ...options,
          conflictTarget: Array.isArray(options.conflictTarget)
            ? options.conflictTarget.map((c) => this.meta.propToDb.get(c) ?? c)
            : options.conflictTarget
              ? (this.meta.propToDb.get(options.conflictTarget) ??
                options.conflictTarget)
              : undefined,
        }
      : undefined;

    const run = async (
      execDb: WebDB,
    ): Promise<'inserted' | 'updated' | 'ignored'> => {
      let existingRow: DbRow | null = null;
      const conflictFilter: Record<string, DbValue> = {};
      let canLookupConflict = conflictProps.length > 0;

      for (const prop of conflictProps) {
        const val = rawData[prop];
        if (val === undefined || val === null) {
          canLookupConflict = false;
          break;
        }
        const dbCol = this.meta.propToDb.get(prop) ?? prop;
        const colBuilder = this.meta.columns[prop];
        conflictFilter[dbCol] = colBuilder ? colBuilder.toDb(val) : (val as DbValue);
      }

      if (canLookupConflict) {
        const qb = execDb.from(this.meta.table);
        for (const [dbCol, dbVal] of Object.entries(conflictFilter)) {
          qb.where(dbCol, '=', dbVal);
        }
        existingRow = await qb.first();
      }

      if (!existingRow) {
        const insertRow = this.buildInsertRowForUpsert(rawData);
        await execDb.insert(this.meta.table, insertRow, mappedOptions);
        return 'inserted';
      }

      if (mode === 'ignore') {
        return 'ignored';
      }

      if (mode === 'replace') {
        const replaceRow = this.buildInsertRowForUpsert(rawData);
        if (options?.where && !options.where(existingRow, replaceRow)) {
          return 'ignored';
        }
        return execDb.upsert(this.meta.table, replaceRow, {
          ...mappedOptions,
          mode: 'replace',
          where: undefined,
        });
      }

      // mode === 'merge': only update explicitly supplied non-readonly columns (+ updatedAt)
      const mergePatch: Record<string, DbValue> = {};
      for (const prop of this.meta.propNames) {
        if (rawData[prop] === undefined) continue;
        if (this.meta.readonlyProps.has(prop)) continue;
        if (
          this.meta.timestamps?.createdAt === prop &&
          rawData[prop] === undefined
        ) {
          continue;
        }
        const dbCol = this.meta.propToDb.get(prop)!;
        mergePatch[dbCol] = this.meta.columns[prop].toDb(rawData[prop]);
      }

      if (
        this.meta.timestamps?.updatedAt &&
        rawData[this.meta.timestamps.updatedAt] === undefined
      ) {
        const upProp = this.meta.timestamps.updatedAt;
        const upCol = this.meta.columns[upProp];
        mergePatch[this.meta.propToDb.get(upProp)!] = upCol.toDb(
          makeTimestampValue(upCol, new Date()),
        );
      }

      if (options?.where && !options.where(existingRow, mergePatch as DbRow)) {
        return 'ignored';
      }

      if (Object.keys(mergePatch).length > 0) {
        await execDb.update(this.meta.table, conflictFilter, mergePatch, mappedOptions);
      }
      return 'updated';
    };

    if (
      (this.db as any).currentLeaseId !== null &&
      (this.db as any).currentLeaseId !== undefined
    ) {
      return run(this.db);
    }
    return this.db.transaction((tx) => run(tx));
  }

  public async firstOrCreate(
    where: Partial<ModelAttributes<TM>>,
    defaults: Partial<ModelCreateInput<TM>> = {},
  ): Promise<InstanceType<TM>> {
    const outerDb = this.db;
    const run = async (execDb: WebDB): Promise<InstanceType<TM>> => {
      const repo = new Repository(execDb, this.ctor, this.models);
      const existing = await repo.where(where).first();
      if (existing) return existing as InstanceType<TM>;
      return repo.create({
        ...(defaults as Record<string, any>),
        ...(where as Record<string, any>),
      } as ModelCreateInput<TM>);
    };

    if (
      (outerDb as any).currentLeaseId !== null &&
      (outerDb as any).currentLeaseId !== undefined
    ) {
      return run(outerDb);
    }
    const result = await outerDb.transaction((tx) => run(tx));
    getInternalState(result).db = outerDb;
    return result;
  }

  public async updateOrCreate<TWhere extends Partial<ModelAttributes<TM>>>(
    where: TWhere,
    values: Omit<
      ModelCreateInput<TM>,
      keyof TWhere & keyof ModelCreateInput<TM>
    > &
      ModelUpdateInput<TM>,
  ): Promise<InstanceType<TM>> {
    const outerDb = this.db;
    const run = async (execDb: WebDB): Promise<InstanceType<TM>> => {
      const repo = new Repository(execDb, this.ctor, this.models);
      const existing = await repo.where(where).first();
      if (existing) {
        await (existing as InstanceType<TM>).update(values as any);
        return existing as InstanceType<TM>;
      }
      return repo.create({
        ...(where as Record<string, any>),
        ...(values as Record<string, any>),
      } as ModelCreateInput<TM>);
    };

    if (
      (outerDb as any).currentLeaseId !== null &&
      (outerDb as any).currentLeaseId !== undefined
    ) {
      return run(outerDb);
    }
    const result = await outerDb.transaction((tx) => run(tx));
    getInternalState(result).db = outerDb;
    return result;
  }

  public async deleteById(
    pk: PrimaryKeyValue<TM['columns']>,
    options?: DmlOptions,
  ): Promise<boolean> {
    if (this.meta.hooks?.beforeDelete || this.meta.hooks?.afterDelete) {
      const found = await this.find(pk);
      if (!found) return false;
      return found.delete(options);
    }
    const qb = this.query();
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
    } else {
      if (
        pk === null ||
        typeof pk !== 'object' ||
        pk instanceof Date ||
        pk instanceof Uint8Array
      ) {
        throw new InvalidModelConfigurationError(
          `Model "${this.meta.name}" has a composite primary key; pass an object with keys: ${this.meta.pkProps.join(', ')}`,
        );
      }
      for (const pkProp of this.meta.pkProps) {
        qb.where(pkProp as ColumnKey<TM>, '=', (pk as Record<string, any>)[pkProp]);
      }
    }
    const count = await qb.delete(options);
    return count > 0;
  }

  /**
   * Hydrates a raw `DbRow` into a DB-bound model instance.
   */
  public hydrate(row: DbRow): InstanceType<TM> {
    return hydrateModelInstance(
      this.ctor,
      row,
      this.db,
      this.models,
      true,
      getDefaultOrmRuntime(),
    );
  }

  /**
   * Returns a strictly typed relation handle for `instance` using this ORM's model registry.
   */
  public relation<
    TInst extends InstanceType<TM>,
    K extends RelationKeys<TInst>,
  >(
    instance: TInst,
    relationName: K,
  ): StrictRelationHandle<TInst, K, TModels> {
    const state = getInternalState(instance);
    if (!state.db) {
      state.db = this.db;
    }
    if (!state.models) {
      state.models = this.models;
    }
    if (!state.runtime) {
      state.runtime = getDefaultOrmRuntime();
    }
    return (instance as any)[relationName]() as StrictRelationHandle<
      TInst,
      K,
      TModels
    >;
  }
}

export type OrmRepositories<TModels extends ModelsRegistry> = {
  readonly [K in keyof TModels]: Repository<TModels[K], TModels>;
};

export type Orm<TModels extends ModelsRegistry> = OrmRepositories<TModels> & {
  readonly db: WebDB;
  readonly models: TModels;
  transaction<T>(
    callback: (txOrm: Orm<TModels>) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>;
  syncSchema(options?: SyncSchemaOptions): Promise<void>;
};

function buildOrmHandle<TModels extends ModelsRegistry>(
  db: WebDB,
  models: TModels,
): Orm<TModels> {
  const orm: Record<string, any> = {
    db,
    models,
    transaction<T>(
      callback: (txOrm: Orm<TModels>) => Promise<T>,
      options?: TransactionOptions,
    ): Promise<T> {
      return db.transaction((tx) => callback(buildOrmHandle(tx, models)), options);
    },
    syncSchema(options?: SyncSchemaOptions): Promise<void> {
      return syncOrmSchema(db, models, options);
    },
  };

  for (const [key, ctor] of Object.entries(models)) {
    if (
      key === 'db' ||
      key === 'models' ||
      key === 'transaction' ||
      key === 'syncSchema'
    ) {
      throw new InvalidModelConfigurationError(
        `Model registry key "${key}" conflicts with reserved ORM property "${key}"`,
      );
    }
    getModelMetadata(ctor);
    orm[key] = new Repository(db, ctor, models);
  }

  return orm as Orm<TModels>;
}

/**
 * Creates a typed ORM instance bound to a `WebDB` database (or transaction).
 * Statically verifies that every registered Model's declared properties match its `columns`.
 */
export function createOrm<TModels extends ModelsRegistry>(
  db: WebDB,
  models: ValidatedModelsMap<TModels>,
): Orm<TModels> {
  return buildOrmHandle(db, models as unknown as TModels);
}
