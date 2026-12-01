import type {
  ColumnDefinition,
  IndexOptions,
  WebDB,
} from '@ahmadmoussawi/webdb';
import {
  getAllRelationDescriptors,
  getDbColumnName,
  getModelMetadata,
} from './metadata.js';
import type { BelongsToManyDescriptor } from './relations.js';
import type { ModelConstructor, ModelsRegistry } from './types.js';

export interface OrmTableDefinition {
  readonly table: string;
  readonly columns: ColumnDefinition[];
}

export interface OrmIndexDefinition {
  readonly table: string;
  readonly columns: string[];
  readonly options: IndexOptions;
}

export interface SyncSchemaOptions {
  /** Create secondary & unique indexes defined on models (default: `true`). */
  readonly createIndexes?: boolean;
  /** Create pivot tables inferred from `belongsToMany` relations (default: `true`). */
  readonly createPivotTables?: boolean;
}

const MAX_WEBDB_IDENTIFIER_LENGTH = 64;

function capIdentifier(name: string, maxLen: number = MAX_WEBDB_IDENTIFIER_LENGTH): string {
  if (name.length <= maxLen) return name;
  let hash = 2166136261;
  for (let i = 0; i < name.length; i++) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const suffix = `_${(hash >>> 0).toString(36)}`;
  return `${name.slice(0, maxLen - suffix.length)}${suffix}`;
}

/**
 * Converts a Model class's `static readonly columns` into a WebDB `createTable` definition.
 * Useful standalone or inside `@ahmadmoussawi/webdb/migrations`.
 */
export function toTableDefinition(ctor: ModelConstructor): OrmTableDefinition {
  const meta = getModelMetadata(ctor);
  const columns: ColumnDefinition[] = meta.propNames.map((prop) =>
    meta.columns[prop].toColumnDefinition(prop),
  );
  return {
    table: meta.table,
    columns,
  };
}

/**
 * Extracts secondary & unique index definitions from a Model class
 * (`.unique()`, `.indexed()`, and `static readonly indexes`).
 */
export function toIndexDefinitions(
  ctor: ModelConstructor,
): OrmIndexDefinition[] {
  const meta = getModelMetadata(ctor);
  const byColsKey = new Map<string, OrmIndexDefinition>();

  const pushIndex = (
    dbCols: string[],
    unique: boolean,
    name?: string,
  ): void => {
    const key = dbCols.join(',');
    const existing = byColsKey.get(key);
    const defaultName = capIdentifier(`idx_${meta.table}_${dbCols.join('_')}`);
    if (existing) {
      const mergedUnique = Boolean(existing.options.unique || unique);
      const mergedName = name
        ? capIdentifier(name)
        : (existing.options.name ?? defaultName);
      byColsKey.set(key, {
        table: meta.table,
        columns: dbCols,
        options: {
          unique: mergedUnique,
          name: mergedName,
        },
      });
      return;
    }
    byColsKey.set(key, {
      table: meta.table,
      columns: dbCols,
      options: {
        unique,
        name: capIdentifier(name ?? defaultName),
      },
    });
  };

  for (const prop of meta.propNames) {
    const builder = meta.columns[prop];
    // WebDB automatically builds a primary key B+Tree index for single-column PKs
    if (builder.config.primaryKey && meta.pkProps.length === 1) {
      continue;
    }
    if (builder.config.unique || builder.config.indexed) {
      const dbCol = getDbColumnName(meta, prop);
      pushIndex([dbCol], builder.config.unique);
    }
  }

  for (const idx of meta.indexes) {
    const dbCols = idx.columns.map((c) => getDbColumnName(meta, c));
    if (dbCols.length > 0) {
      pushIndex(dbCols, Boolean(idx.unique), idx.name);
    }
  }

  return Array.from(byColsKey.values());
}

/**
 * Derives pivot table definitions from `belongsToMany` relations across registered models.
 * Merges `pivotColumns` across bidirectional descriptors regardless of registration order.
 */
export function toPivotTableDefinitions(
  models: ModelsRegistry,
): { tables: OrmTableDefinition[]; indexes: OrmIndexDefinition[] } {
  const tablesByName = new Map<string, OrmTableDefinition>();
  const seenColsByTable = new Map<string, Set<string>>();
  const indexesByTable = new Map<string, OrmIndexDefinition>();

  for (const ctor of Object.values(models)) {
    const parentMeta = getModelMetadata(ctor);
    const relations = getAllRelationDescriptors(ctor);
    for (const desc of relations.values()) {
      if (desc.kind !== 'belongsToMany') continue;
      const btm = desc as BelongsToManyDescriptor<any, any>;
      const targetMeta = getModelMetadata(btm.target());
      const localCol = parentMeta.columns[btm.localKey];
      const relatedCol = targetMeta.columns[btm.relatedKey];
      if (!localCol || !relatedCol) continue;

      let tableDef = tablesByName.get(btm.pivotTable);
      let seenCols = seenColsByTable.get(btm.pivotTable);

      if (!tableDef || !seenCols) {
        const cols: ColumnDefinition[] = [
          {
            name: btm.foreignPivotKey,
            type: localCol.config.dbType,
            notNull: true,
            indexed: true,
          },
          {
            name: btm.relatedPivotKey,
            type: relatedCol.config.dbType,
            notNull: true,
            indexed: true,
          },
        ];
        seenCols = new Set(cols.map((c) => c.name.toLowerCase()));
        tableDef = {
          table: btm.pivotTable,
          columns: cols,
        };
        tablesByName.set(btm.pivotTable, tableDef);
        seenColsByTable.set(btm.pivotTable, seenCols);

        indexesByTable.set(btm.pivotTable, {
          table: btm.pivotTable,
          columns: [btm.foreignPivotKey, btm.relatedPivotKey],
          options: {
            unique: true,
            name: capIdentifier(
              `idx_${btm.pivotTable}_${btm.foreignPivotKey}_${btm.relatedPivotKey}`,
            ),
          },
        });
      }

      if (btm.pivotColumns) {
        for (const [prop, builder] of Object.entries(
          btm.pivotColumns as Record<string, any>,
        )) {
          const def = builder.toColumnDefinition(prop) as ColumnDefinition;
          const lower = def.name.toLowerCase();
          if (!seenCols.has(lower)) {
            seenCols.add(lower);
            tableDef.columns.push(def);
          }
        }
      }
    }
  }

  return {
    tables: Array.from(tablesByName.values()),
    indexes: Array.from(indexesByTable.values()),
  };
}

/**
 * Idempotently creates tables and indexes for all registered ORM models (and pivot tables).
 */
export async function syncOrmSchema(
  db: WebDB,
  models: ModelsRegistry,
  options: SyncSchemaOptions = {},
): Promise<void> {
  const createIndexes = options.createIndexes ?? true;
  const createPivotTables = options.createPivotTables ?? true;

  for (const ctor of Object.values(models)) {
    const tableDef = toTableDefinition(ctor);
    await db.createTableIfNotExists(tableDef.table, tableDef.columns);

    if (createIndexes) {
      for (const idx of toIndexDefinitions(ctor)) {
        await db.createIndexIfNotExists(idx.table, idx.columns, idx.options);
      }
    }
  }

  if (createPivotTables) {
    const pivots = toPivotTableDefinitions(models);
    for (const tableDef of pivots.tables) {
      await db.createTableIfNotExists(tableDef.table, tableDef.columns);
    }
    if (createIndexes) {
      for (const idx of pivots.indexes) {
        await db.createIndexIfNotExists(idx.table, idx.columns, idx.options);
      }
    }
  }
}
