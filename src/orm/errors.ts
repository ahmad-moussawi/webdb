/**
 * Base error class for all `@ahmadmoussawi/webdb/orm` errors.
 */
export class OrmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrmError';
  }
}

/**
 * Thrown by `findOrFail`, `firstOrFail`, and `refresh` when a matching model record does not exist.
 */
export class ModelNotFoundError extends OrmError {
  public readonly modelName: string;
  public readonly criteria?: unknown;

  constructor(modelName: string, criteria?: unknown) {
    const suffix =
      criteria !== undefined ? ` matching ${JSON.stringify(criteria)}` : '';
    super(`Model "${modelName}" not found${suffix}`);
    this.name = 'ModelNotFoundError';
    this.modelName = modelName;
    this.criteria = criteria;
  }
}

/**
 * Thrown when referencing or loading a relation that is not defined on the model class.
 */
export class RelationNotFoundError extends OrmError {
  public readonly modelName: string;
  public readonly relationName: string;

  constructor(modelName: string, relationName: string) {
    super(`Relation "${relationName}" is not defined on model "${modelName}"`);
    this.name = 'RelationNotFoundError';
    this.modelName = modelName;
    this.relationName = relationName;
  }
}

/**
 * Thrown when a model class has missing or invalid static configuration (table, columns, keys, etc.).
 */
export class InvalidModelConfigurationError extends OrmError {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidModelConfigurationError';
  }
}
