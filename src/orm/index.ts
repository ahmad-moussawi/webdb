export {
  OrmError,
  ModelNotFoundError,
  RelationNotFoundError,
  InvalidModelConfigurationError,
} from './errors.js';

export {
  col,
  ColumnBuilder,
  TimestampColumnBuilder,
  generateUlid,
  resolveDataType,
  type ColumnFlagsMeta,
  type ColumnCodec,
  type ColumnRuntimeConfig,
  type AnyColumnBuilder,
  type ColumnMap,
  type InferColumnValue,
  type InferAttributes,
  type OptionalInsertKeys,
  type RequiredInsertKeys,
  type InferInsert,
  type UpdatableKeys,
  type InferUpdate,
  type VisibleKeys,
  type InferSerialized,
  type PrimaryKeyKeys,
  type PrimaryKeyValue,
  type ReadonlyColumnKeys,
  type MutableColumnKeys,
  type InferModelInstanceAttributes,
} from './columns.js';

export type {
  ModelIndexDefinition,
  TimestampsConfig,
  ModelHooks,
  ModelLike,
  ModelConstructor,
  ModelsRegistry,
  AutoManagedKeys,
  ModelAttributes,
  ModelCreateInput,
  ModelUpdateInput,
  ValidModelConstructor,
  ValidatedModelsMap,
  FindModelCtor,
  InstanceDataKeys,
  InstanceAttributes,
  WritableKeys,
  MutableInstanceDataKeys,
  MutableInstanceAttributes,
  InstanceColumnMap,
  ComparisonOperator,
  PaginationResult,
  PivotSyncResult,
  PivotToggleResult,
} from './types.js';

export {
  Model,
  defineModel,
  type DefineModelOptions,
  type DefinedTimestamps,
  type DefinedModelConstructor,
} from './model.js';

export {
  HasOne,
  HasMany,
  BelongsTo,
  BelongsToMany,
  type HasOneDescriptor,
  type HasManyDescriptor,
  type BelongsToDescriptor,
  type BelongsToManyDescriptor,
  type AnyRelationDescriptor,
  type AnyRelationHandle,
  type WithPivot,
  type PivotInput,
  type RelationKeys,
  type RelationReturn,
  type RelationTargetInstance,
  type ResolveTargetCtor,
  type RelationLoadOption,
  type WithSpec,
  type ApplyWith,
  type WithCountSpec,
  type ApplyWithCount,
  type ApplyEager,
  type RelationCreateInput,
} from './relations.js';

export {
  ModelQueryBuilder,
  type ScopeArgs,
  type ColumnKey,
  type ColumnValue,
} from './query_builder.js';

export {
  toTableDefinition,
  toIndexDefinitions,
  toPivotTableDefinitions,
  syncOrmSchema,
  type OrmTableDefinition,
  type OrmIndexDefinition,
  type SyncSchemaOptions,
} from './schema.js';

export {
  Repository,
  createOrm,
  type StrictRelationHandle,
  type OrmRepositories,
  type Orm,
} from './orm.js';
