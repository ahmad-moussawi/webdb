import {
  DataType,
  type ColumnDefinition,
  type DataTypeString,
  type DbValue,
} from '@ahmadmoussawi/webdb';
import { InvalidModelConfigurationError, OrmError } from './errors.js';

export interface ColumnFlagsMeta {
  readonly nullable: boolean;
  readonly hasDefault: boolean;
  readonly autoInc: boolean;
  readonly primaryKey: boolean;
  readonly readonly: boolean;
  readonly hidden: boolean;
}

export interface ColumnCodec<TValue, TDb extends DbValue> {
  toDb(value: TValue): TDb;
  fromDb(raw: TDb): TValue;
}

export interface ColumnRuntimeConfig<TValue, TDb extends DbValue> {
  readonly dbType: DataType;
  readonly columnName?: string;
  readonly primaryKey: boolean;
  readonly autoInc: boolean;
  readonly notNull: boolean;
  readonly nullable: boolean;
  readonly unique: boolean;
  readonly indexed: boolean;
  readonly hidden: boolean;
  readonly readonly: boolean;
  readonly hasDefault: boolean;
  readonly isDate?: boolean;
  readonly defaultValue?: TValue | (() => TValue);
  readonly toDbFn: (value: TValue) => TDb;
  readonly fromDbFn: (raw: DbValue) => TValue;
}

// ============================================================================
// ULID Generator (zero dependencies, Crockford Base32, monotonic within same ms)
// ============================================================================

const CROCKFORD_B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let lastUlidTime = -1;
const lastUlidRandom = new Uint8Array(10);

function fillRandomBytes(target: Uint8Array): void {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(target);
    return;
  }
  for (let i = 0; i < target.length; i++) {
    target[i] = Math.floor(Math.random() * 256);
  }
}

/**
 * Generates a 26-character, lexicographically sortable Crockford Base32 ULID.
 */
export function generateUlid(timestampMs: number = Date.now()): string {
  const time = Math.max(0, Math.floor(timestampMs));
  const rand = new Uint8Array(10);

  if (time === lastUlidTime) {
    rand.set(lastUlidRandom);
    // Increment 80-bit big-endian random buffer by 1 for monotonicity
    for (let i = 9; i >= 0; i--) {
      if (rand[i] < 255) {
        rand[i] += 1;
        break;
      }
      rand[i] = 0;
    }
  } else {
    fillRandomBytes(rand);
    lastUlidTime = time;
  }
  lastUlidRandom.set(rand);

  // Encode 48-bit timestamp into 10 base32 chars
  let timeChars = '';
  let t = time;
  for (let i = 9; i >= 0; i--) {
    const mod = t % 32;
    timeChars = CROCKFORD_B32[mod] + timeChars;
    t = Math.floor(t / 32);
  }

  // Encode 80-bit randomness (10 bytes = 16 * 5-bit groups) into 16 base32 chars
  let randChars = '';
  let buffer = 0;
  let bitsLeft = 0;
  for (let i = 0; i < 10; i++) {
    buffer = (buffer << 8) | rand[i];
    bitsLeft += 8;
    while (bitsLeft >= 5) {
      bitsLeft -= 5;
      randChars += CROCKFORD_B32[(buffer >> bitsLeft) & 31];
    }
  }

  return timeChars + randChars;
}

function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  fillRandomBytes(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex: string[] = [];
  for (let i = 0; i < 16; i++) {
    hex.push(bytes[i].toString(16).padStart(2, '0'));
  }
  return `${hex.slice(0, 4).join('')}-${hex.slice(4, 6).join('')}-${hex.slice(6, 8).join('')}-${hex.slice(8, 10).join('')}-${hex.slice(10, 16).join('')}`;
}

export function resolveDataType(type: DataType | DataTypeString): DataType {
  if (typeof type === 'number') {
    return type;
  }
  switch (type.toUpperCase()) {
    case 'INT32':
      return DataType.INT32;
    case 'INT64':
      return DataType.INT64;
    case 'FLOAT64':
      return DataType.FLOAT64;
    case 'TEXT':
      return DataType.TEXT;
    case 'BLOB':
      return DataType.BLOB;
    case 'UUID':
      return DataType.UUID;
    case 'ULID':
      return DataType.ULID;
    default:
      throw new InvalidModelConfigurationError(`Unsupported WebDB DataType "${String(type)}"`);
  }
}

// ============================================================================
// ColumnBuilder
// ============================================================================

export class ColumnBuilder<
  TValue,
  TDb extends DbValue = DbValue,
  TMeta extends ColumnFlagsMeta = {
    nullable: false;
    hasDefault: false;
    autoInc: false;
    primaryKey: false;
    readonly: false;
    hidden: false;
  },
> {
  /** Phantom type carriers used exclusively for compile-time inference. */
  declare readonly _value: TValue;
  declare readonly _db: TDb;
  declare readonly _meta: TMeta;

  public readonly config: ColumnRuntimeConfig<TValue, TDb>;

  constructor(config: ColumnRuntimeConfig<TValue, TDb>) {
    this.config = config;
  }

  private clone<
    NextValue = TValue,
    NextMeta extends ColumnFlagsMeta = TMeta,
  >(
    patch: Partial<ColumnRuntimeConfig<NextValue, TDb>>,
  ): ColumnBuilder<NextValue, TDb, NextMeta> {
    const Ctor = this.constructor as new (
      cfg: ColumnRuntimeConfig<NextValue, TDb>,
    ) => ColumnBuilder<NextValue, TDb, NextMeta>;
    return new Ctor({
      ...(this.config as unknown as ColumnRuntimeConfig<NextValue, TDb>),
      ...patch,
    });
  }

  /** Marks this column as part of the table's primary key (implies NOT NULL). */
  public primaryKey(): ColumnBuilder<
    Exclude<TValue, null>,
    TDb,
    Omit<TMeta, 'primaryKey' | 'nullable'> & { primaryKey: true; nullable: false }
  > {
    return this.clone<
      Exclude<TValue, null>,
      Omit<TMeta, 'primaryKey' | 'nullable'> & { primaryKey: true; nullable: false }
    >({
      primaryKey: true,
      notNull: true,
      nullable: false,
    });
  }

  /** Marks this integer primary key as auto-incrementing (optional on insert). */
  public autoInc(): ColumnBuilder<
    TValue,
    TDb,
    Omit<TMeta, 'autoInc'> & { autoInc: true }
  > {
    if (
      this.config.dbType !== DataType.INT32 &&
      this.config.dbType !== DataType.INT64
    ) {
      throw new InvalidModelConfigurationError(
        '.autoInc() is only supported on INT32 and INT64 columns',
      );
    }
    return this.clone<TValue, Omit<TMeta, 'autoInc'> & { autoInc: true }>({
      autoInc: true,
    });
  }

  /** Enforces NOT NULL at the WebDB storage level. */
  public notNull(): ColumnBuilder<
    Exclude<TValue, null>,
    TDb,
    Omit<TMeta, 'nullable'> & { nullable: false }
  > {
    return this.clone<
      Exclude<TValue, null>,
      Omit<TMeta, 'nullable'> & { nullable: false }
    >({
      notNull: true,
      nullable: false,
    });
  }

  /** Marks this column as nullable (`T | null`) and optional on insert. */
  public nullable(): ColumnBuilder<
    TValue | null,
    TDb,
    Omit<TMeta, 'nullable'> & { nullable: true }
  > {
    return this.clone<
      TValue | null,
      Omit<TMeta, 'nullable'> & { nullable: true }
    >({
      nullable: true,
      notNull: false,
    });
  }

  /** Supplies a static value or factory function used when omitted on insert. */
  public default(
    valueOrFactory: TValue | (() => TValue),
  ): ColumnBuilder<
    TValue,
    TDb,
    Omit<TMeta, 'hasDefault'> & { hasDefault: true }
  > {
    return this.clone<
      TValue,
      Omit<TMeta, 'hasDefault'> & { hasDefault: true }
    >({
      hasDefault: true,
      defaultValue: valueOrFactory,
    });
  }

  /** Adds a unique index constraint on this column when schema is synced. */
  public unique(): this {
    return this.clone({ unique: true, indexed: true }) as this;
  }

  /** Adds a secondary B+Tree index on this column when schema is synced. */
  public indexed(): this {
    return this.clone({ indexed: true }) as this;
  }

  /** Maps this TypeScript property to a different underlying DB column name (e.g. `created_at`). */
  public column(dbColumnName: string): this {
    return this.clone({ columnName: dbColumnName }) as this;
  }

  /** Excludes this property from `toJSON()` and `InferSerialized<C>`. */
  public hidden(): ColumnBuilder<
    TValue,
    TDb,
    Omit<TMeta, 'hidden'> & { hidden: true }
  > {
    return this.clone<TValue, Omit<TMeta, 'hidden'> & { hidden: true }>({
      hidden: true,
    });
  }

  /** Prevents this property from appearing in `update()` patches. */
  public readonly(): ColumnBuilder<
    TValue,
    TDb,
    Omit<TMeta, 'readonly'> & { readonly: true }
  > {
    return this.clone<TValue, Omit<TMeta, 'readonly'> & { readonly: true }>({
      readonly: true,
    });
  }

  /** Generates a random UUID v4 default when omitted on insert. */
  public autoUuid(): ColumnBuilder<
    TValue,
    TDb,
    Omit<TMeta, 'hasDefault'> & { hasDefault: true }
  > {
    if (
      this.config.dbType !== DataType.UUID &&
      this.config.dbType !== DataType.TEXT
    ) {
      throw new InvalidModelConfigurationError(
        '.autoUuid() is only supported on UUID or TEXT columns',
      );
    }
    return this.default((() => generateUuid()) as unknown as TValue);
  }

  /** Generates a monotonic ULID default when omitted on insert. */
  public autoUlid(): ColumnBuilder<
    TValue,
    TDb,
    Omit<TMeta, 'hasDefault'> & { hasDefault: true }
  > {
    if (
      this.config.dbType !== DataType.ULID &&
      this.config.dbType !== DataType.TEXT
    ) {
      throw new InvalidModelConfigurationError(
        '.autoUlid() is only supported on ULID or TEXT columns',
      );
    }
    return this.default((() => generateUlid()) as unknown as TValue);
  }

  /** Converts a model attribute value into its WebDB primitive `DbValue`. */
  public toDb(value: TValue | null | undefined): DbValue {
    if (value === null || value === undefined) {
      return null;
    }
    return this.config.toDbFn(value);
  }

  /** Converts a raw WebDB `DbValue` into the typed model attribute value. */
  public fromDb(raw: DbValue | undefined): TValue {
    if (raw === null || raw === undefined) {
      return null as unknown as TValue;
    }
    return this.config.fromDbFn(raw);
  }

  /** Produces a WebDB `ColumnDefinition` for `createTable` / migrations. */
  public toColumnDefinition(propName: string): ColumnDefinition {
    return {
      name: this.config.columnName ?? propName,
      type: this.config.dbType,
      primaryKey: this.config.primaryKey,
      notNull: this.config.notNull,
      autoInc: this.config.autoInc,
      indexed: this.config.indexed,
    };
  }
}

/**
 * Timestamp column builder with an optional `.asIsoString()` mode for TEXT ISO storage.
 */
export class TimestampColumnBuilder<
  TValue = Date,
  TDb extends DbValue = bigint,
  TMeta extends ColumnFlagsMeta = {
    nullable: false;
    hasDefault: false;
    autoInc: false;
    primaryKey: false;
    readonly: false;
    hidden: false;
  },
> extends ColumnBuilder<TValue, TDb, TMeta> {
  public override primaryKey(): TimestampColumnBuilder<
    Exclude<TValue, null>,
    TDb,
    Omit<TMeta, 'primaryKey' | 'nullable'> & { primaryKey: true; nullable: false }
  > {
    return super.primaryKey() as unknown as TimestampColumnBuilder<
      Exclude<TValue, null>,
      TDb,
      Omit<TMeta, 'primaryKey' | 'nullable'> & { primaryKey: true; nullable: false }
    >;
  }

  public override notNull(): TimestampColumnBuilder<
    Exclude<TValue, null>,
    TDb,
    Omit<TMeta, 'nullable'> & { nullable: false }
  > {
    return super.notNull() as unknown as TimestampColumnBuilder<
      Exclude<TValue, null>,
      TDb,
      Omit<TMeta, 'nullable'> & { nullable: false }
    >;
  }

  public override nullable(): TimestampColumnBuilder<
    TValue | null,
    TDb,
    Omit<TMeta, 'nullable'> & { nullable: true }
  > {
    return super.nullable() as unknown as TimestampColumnBuilder<
      TValue | null,
      TDb,
      Omit<TMeta, 'nullable'> & { nullable: true }
    >;
  }

  public override default(
    valueOrFactory: TValue | (() => TValue),
  ): TimestampColumnBuilder<
    TValue,
    TDb,
    Omit<TMeta, 'hasDefault'> & { hasDefault: true }
  > {
    return super.default(valueOrFactory) as unknown as TimestampColumnBuilder<
      TValue,
      TDb,
      Omit<TMeta, 'hasDefault'> & { hasDefault: true }
    >;
  }

  public override hidden(): TimestampColumnBuilder<
    TValue,
    TDb,
    Omit<TMeta, 'hidden'> & { hidden: true }
  > {
    return super.hidden() as unknown as TimestampColumnBuilder<
      TValue,
      TDb,
      Omit<TMeta, 'hidden'> & { hidden: true }
    >;
  }

  public override readonly(): TimestampColumnBuilder<
    TValue,
    TDb,
    Omit<TMeta, 'readonly'> & { readonly: true }
  > {
    return super.readonly() as unknown as TimestampColumnBuilder<
      TValue,
      TDb,
      Omit<TMeta, 'readonly'> & { readonly: true }
    >;
  }

  /** Stores timestamps as ISO-8601 strings in a `TEXT` column instead of `INT64` epoch milliseconds. */
  public asIsoString(): ColumnBuilder<TValue, string, TMeta> {
    return new ColumnBuilder<TValue, string, TMeta>({
      ...(this.config as unknown as ColumnRuntimeConfig<TValue, string>),
      dbType: DataType.TEXT,
      isDate: true,
      toDbFn: (val: TValue) => {
        if (val instanceof Date) return val.toISOString();
        const parsed = new Date(val as unknown as string | number);
        if (Number.isNaN(parsed.getTime())) {
          throw new OrmError(`Invalid Date value "${String(val)}"`);
        }
        return parsed.toISOString();
      },
      fromDbFn: (raw: DbValue) => {
        if (raw instanceof Date) return raw as unknown as TValue;
        if (typeof raw === 'bigint' || typeof raw === 'number') {
          return new Date(Number(raw)) as unknown as TValue;
        }
        return new Date(String(raw)) as unknown as TValue;
      },
    });
  }
}

export type AnyColumnBuilder = ColumnBuilder<any, any, any>;
export type ColumnMap = Record<string, AnyColumnBuilder>;

// ============================================================================
// Column Factories (`col`)
// ============================================================================

function makeBaseConfig<TValue, TDb extends DbValue>(
  dbType: DataType,
  toDbFn: (value: TValue) => TDb,
  fromDbFn: (raw: DbValue) => TValue,
): ColumnRuntimeConfig<TValue, TDb> {
  return {
    dbType,
    primaryKey: false,
    autoInc: false,
    notNull: false,
    nullable: false,
    unique: false,
    indexed: false,
    hidden: false,
    readonly: false,
    hasDefault: false,
    toDbFn,
    fromDbFn,
  };
}

export const col = {
  /** 32-bit signed integer (`number`). */
  int32(): ColumnBuilder<number, number> {
    return new ColumnBuilder(
      makeBaseConfig<number, number>(
        DataType.INT32,
        (v) => Math.trunc(Number(v)),
        (r) => Number(r),
      ),
    );
  },

  /** 64-bit signed integer (`bigint`). Coerces `number` auto-inc values from WebDB back to `bigint`. */
  int64(): ColumnBuilder<bigint, bigint> {
    return new ColumnBuilder(
      makeBaseConfig<bigint, bigint>(
        DataType.INT64,
        (v) => {
          if (typeof v === 'bigint') return v;
          if (typeof v === 'string') return BigInt(v);
          return BigInt(Math.trunc(Number(v)));
        },
        (r) => (typeof r === 'bigint' ? r : BigInt(r as number | string)),
      ),
    );
  },

  /** 64-bit IEEE 754 floating-point number (`number`). */
  float64(): ColumnBuilder<number, number> {
    return new ColumnBuilder(
      makeBaseConfig<number, number>(
        DataType.FLOAT64,
        (v) => Number(v),
        (r) => Number(r),
      ),
    );
  },

  /** Variable-length UTF-8 string (`string`). */
  text(): ColumnBuilder<string, string> {
    return new ColumnBuilder(
      makeBaseConfig<string, string>(
        DataType.TEXT,
        (v) => String(v),
        (r) => String(r),
      ),
    );
  },

  /** Raw binary byte buffer (`Uint8Array`). */
  blob(): ColumnBuilder<Uint8Array, Uint8Array> {
    return new ColumnBuilder(
      makeBaseConfig<Uint8Array, Uint8Array>(
        DataType.BLOB,
        (v) => (v instanceof Uint8Array ? v : new Uint8Array(v)),
        (r) =>
          r instanceof Uint8Array
            ? r
            : new Uint8Array(r as unknown as ArrayBufferLike),
      ),
    );
  },

  /** 16-byte packed UUID string (`string`). */
  uuid(): ColumnBuilder<string, string> {
    return new ColumnBuilder(
      makeBaseConfig<string, string>(
        DataType.UUID,
        (v) => String(v),
        (r) => String(r),
      ),
    );
  },

  /** 16-byte packed sortable ULID string (`string`). */
  ulid(): ColumnBuilder<string, string> {
    return new ColumnBuilder(
      makeBaseConfig<string, string>(
        DataType.ULID,
        (v) => String(v),
        (r) => String(r),
      ),
    );
  },

  /** Boolean stored as `INT32` (`1` / `0`). */
  boolean(): ColumnBuilder<boolean, number> {
    return new ColumnBuilder(
      makeBaseConfig<boolean, number>(
        DataType.INT32,
        (v) => (v ? 1 : 0),
        (r) => r === 1 || r === 1n || r === '1' || r === 'true',
      ),
    );
  },

  /** `Date` stored as `INT64` epoch milliseconds (or `TEXT` ISO-8601 via `.asIsoString()`). */
  timestamp(): TimestampColumnBuilder<Date, bigint> {
    return new TimestampColumnBuilder({
      ...makeBaseConfig<Date, bigint>(
        DataType.INT64,
        (v) => {
          const d =
            v instanceof Date
              ? v
              : typeof v === 'bigint'
                ? new Date(Number(v))
                : new Date(v as unknown as string | number);
          if (Number.isNaN(d.getTime())) {
            throw new OrmError(`Invalid timestamp value "${String(v)}"`);
          }
          return BigInt(d.getTime());
        },
        (r) => {
          if (r instanceof Date) return r;
          if (typeof r === 'string') return new Date(r);
          return new Date(Number(r));
        },
      ),
      isDate: true,
    });
  },

  /** Alias for `col.timestamp()`. */
  date(): TimestampColumnBuilder<Date, bigint> {
    return col.timestamp();
  },

  /** JSON-serialized typed object/array stored in a `TEXT` column. */
  json<T>(): ColumnBuilder<T, string> {
    return new ColumnBuilder(
      makeBaseConfig<T, string>(
        DataType.TEXT,
        (v) => JSON.stringify(v),
        (r) => (typeof r === 'string' ? (JSON.parse(r) as T) : (r as unknown as T)),
      ),
    );
  },

  /** Constrained string or numeric enum stored as `TEXT` or `INT32` with runtime validation. */
  enum<const T extends readonly (string | number)[]>(
    values: T,
  ): ColumnBuilder<T[number], T[number] & (string | number)> {
    if (!Array.isArray(values) || values.length === 0) {
      throw new InvalidModelConfigurationError(
        'col.enum() requires a non-empty readonly array of allowed values',
      );
    }
    const allStrings = values.every((v) => typeof v === 'string');
    const allNumbers = values.every((v) => typeof v === 'number');
    if (!allStrings && !allNumbers) {
      throw new InvalidModelConfigurationError(
        'col.enum() values must be either all strings or all numbers',
      );
    }
    const allowed = new Set<string | number>(values);
    const allInts = allNumbers && values.every((v) => Number.isInteger(v as number));
    const dbType = allNumbers
      ? allInts
        ? DataType.INT32
        : DataType.FLOAT64
      : DataType.TEXT;
    return new ColumnBuilder<T[number], T[number] & (string | number)>(
      makeBaseConfig(
        dbType,
        (v) => {
          if (!allowed.has(v)) {
            throw new OrmError(
              `Invalid enum value "${String(v)}". Expected one of: ${values.join(', ')}`,
            );
          }
          return v as T[number] & (string | number);
        },
        (r) => {
          const val = (allNumbers ? Number(r) : String(r)) as T[number];
          if (!allowed.has(val)) {
            throw new OrmError(
              `Corrupt enum value "${String(r)}" read from storage. Expected one of: ${values.join(', ')}`,
            );
          }
          return val;
        },
      ),
    );
  },

  /** Custom bidirectional codec mapped onto any native WebDB storage type. */
  custom<TModel, TDb extends DbValue>(
    dbType: DataType | DataTypeString,
    codec: ColumnCodec<TModel, TDb>,
  ): ColumnBuilder<TModel, TDb> {
    return new ColumnBuilder(
      makeBaseConfig<TModel, TDb>(
        resolveDataType(dbType),
        (v) => codec.toDb(v),
        (r) => codec.fromDb(r as TDb),
      ),
    );
  },
};

// ============================================================================
// Type Inference Utilities
// ============================================================================

type Simplify<T> = { [K in keyof T]: T[K] } & {};

export type InferColumnValue<C extends AnyColumnBuilder> = C['_value'];

export type InferAttributes<C extends ColumnMap> = Simplify<{
  [K in keyof C]: C[K]['_value'];
}>;

export type ReadonlyColumnKeys<C extends ColumnMap> = {
  [K in keyof C]: C[K]['_meta']['readonly'] extends true ? K : never;
}[keyof C];

export type MutableColumnKeys<C extends ColumnMap> = Exclude<
  keyof C,
  ReadonlyColumnKeys<C>
>;

export type InferModelInstanceAttributes<C extends ColumnMap> = {
  [K in MutableColumnKeys<C>]: C[K]['_value'];
} & {
  readonly [K in ReadonlyColumnKeys<C>]: C[K]['_value'];
};

type IsOptionalOnInsert<
  C extends AnyColumnBuilder,
  K extends PropertyKey,
  AutoManaged extends PropertyKey,
> = K extends AutoManaged
  ? true
  : C['_meta']['autoInc'] extends true
    ? true
    : C['_meta']['hasDefault'] extends true
      ? true
      : C['_meta']['nullable'] extends true
        ? true
        : false;

export type OptionalInsertKeys<
  C extends ColumnMap,
  AutoManaged extends PropertyKey = never,
> = {
  [K in keyof C]: IsOptionalOnInsert<C[K], K, AutoManaged> extends true ? K : never;
}[keyof C];

export type RequiredInsertKeys<
  C extends ColumnMap,
  AutoManaged extends PropertyKey = never,
> = Exclude<keyof C, OptionalInsertKeys<C, AutoManaged>>;

export type InferInsert<
  C extends ColumnMap,
  AutoManaged extends PropertyKey = never,
> = Simplify<
  {
    [K in RequiredInsertKeys<C, AutoManaged>]: C[K]['_value'];
  } & {
    [K in OptionalInsertKeys<C, AutoManaged>]?: C[K]['_value'];
  }
>;

export type UpdatableKeys<C extends ColumnMap> = {
  [K in keyof C]: C[K]['_meta']['readonly'] extends true ? never : K;
}[keyof C];

export type InferUpdate<C extends ColumnMap> = Simplify<{
  [K in UpdatableKeys<C>]?: C[K]['_value'];
}>;

export type VisibleKeys<C extends ColumnMap> = {
  [K in keyof C]: C[K]['_meta']['hidden'] extends true ? never : K;
}[keyof C];

export type InferSerialized<C extends ColumnMap> = Simplify<{
  [K in VisibleKeys<C>]: C[K]['_value'];
}>;

export type PrimaryKeyKeys<C extends ColumnMap> = {
  [K in keyof C]: C[K]['_meta']['primaryKey'] extends true ? K : never;
}[keyof C];

type IsUnion<T, U = T> = T extends any ? ([U] extends [T] ? false : true) : never;

export type PrimaryKeyValue<C extends ColumnMap> = [PrimaryKeyKeys<C>] extends [never]
  ? DbValue
  : IsUnion<PrimaryKeyKeys<C>> extends true
    ? { [K in PrimaryKeyKeys<C>]: C[K]['_value'] }
    : C[PrimaryKeyKeys<C> & keyof C]['_value'];
