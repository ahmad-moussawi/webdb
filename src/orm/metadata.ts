import type { DbRow, DbValue, WebDB } from '@ahmadmoussawi/webdb';
import { ColumnBuilder, type AnyColumnBuilder, type ColumnMap } from './columns.js';
import { InvalidModelConfigurationError, RelationNotFoundError } from './errors.js';
import type {
  ModelConstructor,
  ModelHooks,
  ModelIndexDefinition,
  ModelInternalState,
  ModelLike,
  ModelsRegistry,
  OrmRuntime,
  TimestampsConfig,
} from './types.js';

export interface ModelMetadata {
  readonly ctor: ModelConstructor;
  readonly name: string;
  readonly table: string;
  readonly columns: ColumnMap;
  readonly propNames: readonly string[];
  readonly propToDb: ReadonlyMap<string, string>;
  readonly dbToProp: ReadonlyMap<string, string>;
  readonly pkProps: readonly string[];
  readonly autoIncProp?: string;
  readonly hiddenProps: ReadonlySet<string>;
  readonly readonlyProps: ReadonlySet<string>;
  readonly timestamps?: TimestampsConfig;
  readonly softDeletes?: string;
  readonly indexes: readonly ModelIndexDefinition[];
  readonly hooks?: ModelHooks<any>;
}

const metadataCache = new WeakMap<object, ModelMetadata>();
const internalStateMap = new WeakMap<object, ModelInternalState>();
const relationDescriptorCache = new WeakMap<object, Map<string, any>>();

export function getInternalState(instance: object): ModelInternalState {
  let state = internalStateMap.get(instance);
  if (!state) {
    state = {
      db: null,
      models: null,
      runtime: null,
      exists: false,
      isProbe: false,
      original: {},
      changes: {},
      relations: {},
      counts: {},
    };
    internalStateMap.set(instance, state);
  }
  return state;
}

export function getModelMetadata(ctor: ModelConstructor): ModelMetadata {
  const cached = metadataCache.get(ctor);
  if (cached) return cached;

  const modelName = ctor.name || '(anonymous Model)';
  if (typeof ctor.table !== 'string' || ctor.table.trim() === '') {
    throw new InvalidModelConfigurationError(
      `Model "${modelName}" must define a non-empty static readonly table name`,
    );
  }
  if (!ctor.columns || typeof ctor.columns !== 'object') {
    throw new InvalidModelConfigurationError(
      `Model "${modelName}" must define a static readonly columns object`,
    );
  }

  const propNames = Object.keys(ctor.columns);
  if (propNames.length === 0) {
    throw new InvalidModelConfigurationError(
      `Model "${modelName}" must define at least one column in static readonly columns`,
    );
  }

  const propToDb = new Map<string, string>();
  const dbToProp = new Map<string, string>();
  const pkProps: string[] = [];
  const hiddenProps = new Set<string>();
  const readonlyProps = new Set<string>();
  let autoIncProp: string | undefined;

  for (const prop of propNames) {
    const colBuilder = ctor.columns[prop];
    if (!(colBuilder instanceof ColumnBuilder)) {
      throw new InvalidModelConfigurationError(
        `Model "${modelName}" column "${prop}" must be created via col.* builders`,
      );
    }
    const dbCol = colBuilder.config.columnName ?? prop;
    if (dbToProp.has(dbCol)) {
      throw new InvalidModelConfigurationError(
        `Model "${modelName}" has duplicate database column name "${dbCol}"`,
      );
    }
    propToDb.set(prop, dbCol);
    dbToProp.set(dbCol, prop);

    if (colBuilder.config.primaryKey) {
      pkProps.push(prop);
    }
    if (colBuilder.config.autoInc) {
      if (autoIncProp !== undefined) {
        throw new InvalidModelConfigurationError(
          `Model "${modelName}" cannot have multiple autoInc columns`,
        );
      }
      autoIncProp = prop;
    }
    if (colBuilder.config.hidden) {
      hiddenProps.add(prop);
    }
    if (colBuilder.config.readonly) {
      readonlyProps.add(prop);
    }
  }

  const timestamps = ctor.timestamps;
  if (timestamps) {
    if (timestamps.createdAt && !ctor.columns[timestamps.createdAt]) {
      throw new InvalidModelConfigurationError(
        `Model "${modelName}" timestamps.createdAt "${timestamps.createdAt}" does not exist in columns`,
      );
    }
    if (timestamps.updatedAt && !ctor.columns[timestamps.updatedAt]) {
      throw new InvalidModelConfigurationError(
        `Model "${modelName}" timestamps.updatedAt "${timestamps.updatedAt}" does not exist in columns`,
      );
    }
  }

  const softDeletes = ctor.softDeletes;
  if (softDeletes !== undefined && !ctor.columns[softDeletes]) {
    throw new InvalidModelConfigurationError(
      `Model "${modelName}" softDeletes "${softDeletes}" does not exist in columns`,
    );
  }

  const meta: ModelMetadata = {
    ctor,
    name: modelName,
    table: ctor.table,
    columns: ctor.columns,
    propNames,
    propToDb,
    dbToProp,
    pkProps,
    autoIncProp,
    hiddenProps,
    readonlyProps,
    timestamps,
    softDeletes,
    indexes: ctor.indexes ?? [],
    hooks: ctor.hooks,
  };

  metadataCache.set(ctor, meta);
  return meta;
}

export function getDbColumnName(meta: ModelMetadata, propOrDbCol: string): string {
  return meta.propToDb.get(propOrDbCol) ?? propOrDbCol;
}

export function getPropColumnBuilder(
  meta: ModelMetadata,
  propName: string,
): AnyColumnBuilder | undefined {
  return meta.columns[propName];
}

export function toDbFilterValue(
  meta: ModelMetadata,
  propName: string,
  value: any,
): DbValue {
  if (value === null || value === undefined) {
    return null;
  }
  const builder = meta.columns[propName];
  if (!builder) {
    return value as DbValue;
  }
  return builder.toDb(value);
}

export function rowToAttributes(meta: ModelMetadata, row: DbRow): Record<string, any> {
  const attrs: Record<string, any> = {};
  for (const prop of meta.propNames) {
    const dbCol = meta.propToDb.get(prop)!;
    const raw = row[dbCol];
    attrs[prop] = meta.columns[prop].fromDb(raw);
  }
  return attrs;
}

export function hydrateModelInstance<TInst extends ModelLike>(
  ctor: ModelConstructor<TInst, any>,
  row: DbRow,
  db: WebDB | null,
  models: ModelsRegistry | null,
  exists: boolean = true,
  runtime: OrmRuntime | null = null,
): TInst {
  const meta = getModelMetadata(ctor);
  const instance = Object.create(ctor.prototype) as TInst;
  const attrs = rowToAttributes(meta, row);
  const original: Record<string, any> = {};
  for (const prop of meta.propNames) {
    const val = attrs[prop];
    (instance as any)[prop] = val;
    original[prop] = cloneAttributeValue(val);
  }
  const state = getInternalState(instance);
  state.db = db;
  state.models = models;
  state.runtime = runtime;
  state.exists = exists;
  state.original = original;
  state.changes = {};
  state.relations = {};
  state.counts = {};
  return instance;
}

function isPlainObject(val: unknown): val is Record<string, any> {
  if (val === null || typeof val !== 'object') return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

export function cloneAttributeValue<T>(val: T): T {
  if (val instanceof Date) {
    return new Date(val.getTime()) as unknown as T;
  }
  if (val instanceof Uint8Array) {
    return new Uint8Array(val) as unknown as T;
  }
  if (val instanceof Set) {
    return new Set(Array.from(val, (v) => cloneAttributeValue(v))) as unknown as T;
  }
  if (val instanceof Map) {
    return new Map(
      Array.from(val.entries(), ([k, v]) => [
        cloneAttributeValue(k),
        cloneAttributeValue(v),
      ]),
    ) as unknown as T;
  }
  if (typeof URL !== 'undefined' && val instanceof URL) {
    return new URL(val.href) as unknown as T;
  }
  if (Array.isArray(val)) {
    return val.map((item) => cloneAttributeValue(item)) as unknown as T;
  }
  if (isPlainObject(val)) {
    const copy: Record<string, any> = {};
    for (const [k, v] of Object.entries(val)) {
      copy[k] = cloneAttributeValue(v);
    }
    return copy as T;
  }
  return val;
}

export function valuesEqual(
  a: unknown,
  b: unknown,
  colBuilder?: AnyColumnBuilder,
): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || a === undefined || b === undefined) {
    return a === b;
  }
  if (a instanceof Date && b instanceof Date) {
    return a.getTime() === b.getTime();
  }
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  if (typeof URL !== 'undefined' && a instanceof URL && b instanceof URL) {
    return a.href === b.href;
  }
  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) return false;
    for (const item of a) {
      if (!b.has(item)) return false;
    }
    return true;
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a.entries()) {
      if (!b.has(k) || !valuesEqual(v, b.get(k))) return false;
    }
    return true;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!valuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    for (const k of keysA) {
      if (
        !Object.prototype.hasOwnProperty.call(b, k) ||
        !valuesEqual(a[k], b[k])
      ) {
        return false;
      }
    }
    return true;
  }
  if (colBuilder && typeof a === 'object' && typeof b === 'object') {
    try {
      return valuesEqual(colBuilder.toDb(a), colBuilder.toDb(b));
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Normalizes keys across INT32/INT64/UUID/TEXT/Date so Map lookups match
 * reliably (e.g. `1` and `1n` normalize identically as integer keys).
 */
export function toComparableKey(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'bigint') return `i:${value.toString()}`;
  if (typeof value === 'number') {
    return Number.isInteger(value) ? `i:${value}` : `f:${value}`;
  }
  if (typeof value === 'string') return `s:${value}`;
  if (typeof value === 'boolean') return `b:${value ? 1 : 0}`;
  if (value instanceof Date) return `d:${value.getTime()}`;
  if (value instanceof Uint8Array) {
    return `u8:${Array.from(value).join(',')}`;
  }
  return `j:${JSON.stringify(value)}`;
}

export function buildPrimaryKeyFilter(
  meta: ModelMetadata,
  instanceOrRecord: Record<string, any>,
): Record<string, DbValue> {
  if (meta.pkProps.length === 0) {
    throw new InvalidModelConfigurationError(
      `Model "${meta.name}" must define at least one primaryKey column for instance update/delete/refresh`,
    );
  }
  const filter: Record<string, DbValue> = {};
  for (const pkProp of meta.pkProps) {
    const dbCol = meta.propToDb.get(pkProp)!;
    const raw = instanceOrRecord[pkProp];
    if (raw === null || raw === undefined) {
      throw new InvalidModelConfigurationError(
        `Model "${meta.name}" primary key "${pkProp}" is null or undefined`,
      );
    }
    filter[dbCol] = meta.columns[pkProp].toDb(raw);
  }
  return filter;
}

export function getPrimaryKeyValue(
  meta: ModelMetadata,
  instance: Record<string, any>,
): DbValue | Record<string, DbValue> {
  if (meta.pkProps.length === 0) {
    throw new InvalidModelConfigurationError(
      `Model "${meta.name}" does not define a primaryKey column`,
    );
  }
  if (meta.pkProps.length === 1) {
    const prop = meta.pkProps[0];
    return meta.columns[prop].toDb(instance[prop]);
  }
  const out: Record<string, DbValue> = {};
  for (const prop of meta.pkProps) {
    out[prop] = meta.columns[prop].toDb(instance[prop]);
  }
  return out;
}

export function getRelationDescriptor<TDesc = any>(
  ctor: ModelConstructor,
  relationName: string,
): TDesc {
  let cache = relationDescriptorCache.get(ctor);
  if (!cache) {
    cache = new Map();
    relationDescriptorCache.set(ctor, cache);
  }
  const cached = cache.get(relationName);
  if (cached) return cached as TDesc;

  const probe = Object.create(ctor.prototype) as Record<string, any>;
  const state = getInternalState(probe);
  state.isProbe = true;

  const fn = probe[relationName];
  if (typeof fn !== 'function') {
    throw new RelationNotFoundError(ctor.name || '(Model)', relationName);
  }
  const handle = fn.call(probe);
  if (!handle || typeof handle !== 'object' || !('$descriptor' in handle)) {
    throw new RelationNotFoundError(ctor.name || '(Model)', relationName);
  }
  cache.set(relationName, handle.$descriptor);
  return handle.$descriptor as TDesc;
}

export function getAllRelationDescriptors(
  ctor: ModelConstructor,
): Map<string, any> {
  const result = new Map<string, any>();
  if (Array.isArray(ctor.relationNames)) {
    for (const relName of ctor.relationNames) {
      result.set(relName, getRelationDescriptor(ctor, relName));
    }
    return result;
  }

  let proto: any = ctor.prototype;
  while (proto && proto !== Object.prototype) {
    // Stop once we reach the Model base prototype so none of its internal/lifecycle methods are probed
    if (
      Object.prototype.hasOwnProperty.call(proto, 'hasMany') &&
      Object.prototype.hasOwnProperty.call(proto, 'save')
    ) {
      break;
    }
    for (const key of Object.getOwnPropertyNames(proto)) {
      if (key === 'constructor') continue;
      const desc = Object.getOwnPropertyDescriptor(proto, key);
      if (!desc || typeof desc.value !== 'function') continue;
      if (desc.value.constructor?.name === 'AsyncFunction') continue;
      if (desc.value.length > 0) continue;
      if (result.has(key)) continue;
      try {
        const probe = Object.create(ctor.prototype) as Record<string, any>;
        getInternalState(probe).isProbe = true;
        const handle = desc.value.call(probe);
        if (handle && typeof handle === 'object' && typeof handle.then === 'function') {
          Promise.resolve(handle).catch(() => {});
          continue;
        }
        if (handle && typeof handle === 'object' && '$descriptor' in handle) {
          result.set(key, handle.$descriptor);
        }
      } catch {
        // Ignore regular instance methods that aren't relation definitions
      }
    }
    proto = Object.getPrototypeOf(proto);
  }
  return result;
}
