import type { DbValue, WebDB } from '@ahmadmoussawi/webdb';
import type {
  ColumnBuilder,
  ColumnMap,
  InferAttributes,
  InferInsert,
  InferUpdate,
} from './columns.js';

export interface ModelIndexDefinition {
  readonly columns: readonly string[];
  readonly unique?: boolean;
  readonly name?: string;
}

export interface TimestampsConfig {
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface ModelHooks<TInst = any> {
  readonly beforeCreate?: (model: TInst) => Promise<void> | void;
  readonly afterCreate?: (model: TInst) => Promise<void> | void;
  readonly beforeUpdate?: (model: TInst) => Promise<void> | void;
  readonly afterUpdate?: (model: TInst) => Promise<void> | void;
  readonly beforeDelete?: (model: TInst) => Promise<void> | void;
  readonly afterDelete?: (model: TInst) => Promise<void> | void;
  readonly beforeRestore?: (model: TInst) => Promise<void> | void;
  readonly afterRestore?: (model: TInst) => Promise<void> | void;
}

export interface ModelLike {
  readonly relations: Record<never, never>;
  readonly counts: Record<never, never>;
  save(): Promise<this>;
  delete(): Promise<boolean>;
  forceDelete(): Promise<boolean>;
  restore(): Promise<this>;
  refresh(): Promise<this>;
  isDirty(key?: any): boolean;
  getDirty(): Record<string, any>;
  getOriginal(key?: any): any;
  wasChanged(key?: any): boolean;
  fill(attributes: any): this;
  toObject(): Record<string, any>;
  toJSON(): Record<string, any>;
}

export interface ModelConstructor<
  TInst extends ModelLike = any,
  C extends ColumnMap = ColumnMap,
> {
  new (): TInst;
  readonly table: string;
  readonly columns: C;
  readonly indexes?: readonly ModelIndexDefinition[];
  readonly timestamps?: TimestampsConfig;
  readonly softDeletes?: string;
  readonly relationNames?: readonly string[];
  readonly scopes?: Record<string, (query: any, ...args: any[]) => any>;
  readonly hooks?: ModelHooks<TInst>;
}

export type ModelsRegistry = Record<string, ModelConstructor<any, any>>;

type LiteralKey<K> = string extends K
  ? never
  : K extends string
    ? K
    : never;

export type AutoManagedKeys<TM extends ModelConstructor> =
  | (Exclude<TM['timestamps'], undefined> extends { createdAt?: infer C }
      ? LiteralKey<C>
      : never)
  | (Exclude<TM['timestamps'], undefined> extends { updatedAt?: infer U }
      ? LiteralKey<U>
      : never)
  | LiteralKey<Exclude<TM['softDeletes'], undefined>>;

export type ModelAttributes<TM extends ModelConstructor> = InferAttributes<
  TM['columns']
>;

export type ModelCreateInput<TM extends ModelConstructor> = InferInsert<
  TM['columns'],
  AutoManagedKeys<TM>
>;

export type ModelUpdateInput<TM extends ModelConstructor> = InferUpdate<
  TM['columns']
>;

type ExactPropsMatch<Inst, Attr> = keyof Attr extends keyof Inst
  ? {
      [K in keyof Attr]: [Inst[K]] extends [Attr[K]]
        ? [Attr[K]] extends [Inst[K]]
          ? true
          : false
        : false;
    }[keyof Attr] extends true
    ? true
    : false
  : false;

/**
 * Compile-time verification that a Model subclass's declared properties
 * match all types defined in `static readonly columns` (bidirectional check).
 */
export type ValidModelConstructor<M> = M extends {
  new (): infer Inst extends ModelLike;
  readonly table: string;
  readonly columns: infer C extends ColumnMap;
}
  ? ExactPropsMatch<Inst, InferAttributes<C>> extends true
    ? M
    : never
  : never;

export type ValidatedModelsMap<TModels extends ModelsRegistry> = {
  [K in keyof TModels]: ValidModelConstructor<TModels[K]>;
};

export type InstanceDataKeys<TInst> = {
  [K in Exclude<keyof TInst, keyof ModelLike | 'pivot'>]: TInst[K] extends (
    ...args: any[]
  ) => any
    ? never
    : K;
}[Exclude<keyof TInst, keyof ModelLike | 'pivot'>] &
  string;

export type InstanceAttributes<TInst> = {
  [K in InstanceDataKeys<TInst>]: TInst[K];
};

type IfEquals<X, Y, A = X, B = never> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? A : B;

export type WritableKeys<T> = {
  [P in keyof T]-?: IfEquals<
    { [Q in P]: T[P] },
    { -readonly [Q in P]: T[P] },
    P
  >;
}[keyof T];

export type MutableInstanceDataKeys<TInst> = WritableKeys<
  Pick<TInst, InstanceDataKeys<TInst>>
>;

export type MutableInstanceAttributes<TInst> = {
  [K in MutableInstanceDataKeys<TInst>]: TInst[K];
};

export type InstanceColumnMap<TInst> = {
  [K in InstanceDataKeys<TInst>]: ColumnBuilder<TInst[K], any, any>;
};

export type FindModelCtorRaw<
  TModels extends ModelsRegistry,
  TInst,
> = {
  [K in keyof TModels]: TModels[K] extends abstract new (
    ...args: any[]
  ) => infer I
    ? [TInst] extends [I]
      ? [I] extends [TInst]
        ? TModels[K]
        : never
      : never
    : never;
}[keyof TModels];

export type FindModelCtor<
  TModels extends ModelsRegistry,
  TInst,
> = [FindModelCtorRaw<TModels, TInst>] extends [never]
  ? ModelConstructor<TInst & ModelLike, InstanceColumnMap<TInst>>
  : FindModelCtorRaw<TModels, TInst>;

export type ComparisonOperator =
  | '='
  | '!='
  | '<>'
  | '>'
  | '>='
  | '<'
  | '<='
  | 'like'
  | 'not like'
  | 'starts_with'
  | 'ends_with'
  | 'contains';

export interface PaginationResult<T> {
  readonly data: T[];
  readonly total: number;
  readonly page: number;
  readonly perPage: number;
  readonly lastPage: number;
  readonly hasMore: boolean;
}

export interface PivotSyncResult {
  readonly attached: DbValue[];
  readonly detached: DbValue[];
  readonly updated: DbValue[];
}

export interface PivotToggleResult {
  readonly attached: DbValue[];
  readonly detached: DbValue[];
}

export interface OrmRuntime {
  createQuery<
    TM extends ModelConstructor,
    TModels extends ModelsRegistry = ModelsRegistry,
  >(
    db: WebDB,
    ctor: TM,
    models: TModels | null,
  ): any;
  eagerLoadRelations(
    db: WebDB,
    models: ModelsRegistry | null,
    parentCtor: ModelConstructor,
    parents: ModelLike[],
    withSpec: Record<string, any>,
  ): Promise<void>;
}

export interface ModelInternalState {
  db: WebDB | null;
  models: ModelsRegistry | null;
  runtime: OrmRuntime | null;
  exists: boolean;
  isProbe: boolean;
  original: Record<string, any>;
  changes: Record<string, any>;
  relations: Record<string, any>;
  counts: Record<string, number>;
}
