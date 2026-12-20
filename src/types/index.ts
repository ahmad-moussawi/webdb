export enum DataType {
  NULL = 0,
  INT32 = 1,
  INT64 = 2,
  FLOAT64 = 3,
  TEXT = 4,
  BLOB = 5,
  UUID = 6,
  ULID = 7,
}

export enum ColumnFlag {
  NONE = 0,
  PRIMARY_KEY = 0x01,
  NOT_NULL = 0x02,
  INDEXED = 0x04,
  AUTO_INC = 0x08,
}

export enum TableFlag {
  NONE = 0,
  ACTIVE = 0x01,
  SYSTEM = 0x02,
}

export enum IndexFlag {
  NONE = 0,
  UNIQUE = 0x01,
  PRIMARY = 0x02,
  SPATIAL_VECTOR = 0x04,
}

export enum OpCode {
  // Cursor / Scan
  OP_HALT = 0x00,
  OP_OPEN_CURSOR = 0x01,
  OP_REWIND = 0x02,
  OP_NEXT_ROW = 0x03,
  OP_COLUMN_INT = 0x04,
  OP_COLUMN_FLOAT = 0x05,
  OP_COLUMN_TEXT = 0x06,
  OP_COLUMN_BLOB = 0x07,
  OP_LAST = 0x08,
  OP_PREV_ROW = 0x09,
  OP_COLUMN_UUID = 0x0a,
  OP_COLUMN_ULID = 0x0b,
  OP_OPEN_INDEX = 0x0c,
  OP_INDEX_SEEK_EQ = 0x0d,
  OP_INDEX_SEEK_GE = 0x0e,
  OP_INDEX_NEXT = 0x0f,

  // Logic / Control
  OP_IS_NULL = 0x10,
  OP_IS_NOT_NULL = 0x11,
  OP_EQ = 0x12,
  OP_NE = 0x13,
  OP_GT = 0x14,
  OP_GE = 0x15,
  OP_LT = 0x16,
  OP_LE = 0x17,
  OP_JUMP = 0x18,
  OP_STR_LIKE = 0x19,
  OP_STR_NOT_LIKE = 0x1a,
  OP_STR_CONTAINS = 0x1b,
  OP_STR_STARTS_WITH = 0x1c,
  OP_STR_ENDS_WITH = 0x1d,
  OP_LOAD_BLOB = 0x1e,
  OP_IN = 0x1f,

  // Data / Output
  OP_LOAD_INT = 0x20,
  OP_LOAD_FLOAT = 0x21,
  OP_LOAD_TEXT = 0x22,
  OP_LOAD_NULL = 0x23,
  OP_EMIT_ROW = 0x24,
  OP_RESULT_ROW = 0x25,
  OP_OFFSET = 0x26,
  OP_LIMIT = 0x27,
  OP_CALL_UDF = 0x28,
  OP_STR_LOWER = 0x29,
  OP_STR_UPPER = 0x2a,
  OP_STR_LENGTH = 0x2b,
  OP_STR_SUBSTR = 0x2c,
  OP_STR_TRIM = 0x2d,
  OP_MATH_ABS = 0x2e,
  OP_MATH_ROUND = 0x2f,

  // Sorter (ORDER BY)
  OP_SORTER_OPEN = 0x30,
  OP_SORTER_INSERT = 0x31,
  OP_SORTER_SORT = 0x32,
  OP_SORTER_NEXT = 0x33,

  // Math Functions
  OP_MATH_FLOOR = 0x34,
  OP_MATH_CEIL = 0x35,

  // Binary Arithmetic (3VL)
  OP_ADD = 0x36,
  OP_SUB = 0x37,
  OP_MUL = 0x38,
  OP_DIV = 0x39,
  OP_MOD = 0x3a,

  // Subquery Framing
  OP_ENTER_SUBQUERY = 0x3b,
  OP_RETURN_SUBQUERY = 0x3c,

  // Multi-Arg Functions
  OP_STR_CONCAT = 0x3d,
  OP_COALESCE = 0x3e,
  OP_COPY = 0x3f,

  // Agg (GROUP BY)
  OP_AGG_INIT = 0x40,
  OP_AGG_STEP = 0x41,
  OP_AGG_NEXT = 0x42,
  OP_AGG_FINAL = 0x43,

  // Fast Native Search
  OP_STR_FUZZY_MATCH = 0x44,
  OP_STR_LEVENSHTEIN = 0x45,
  OP_LOAD_INT64 = 0x46,

  // Register Null Checks
  OP_REG_IS_NULL = 0x48,
  OP_REG_IS_NOT_NULL = 0x49,

  // DML Mutation
  OP_DELETE_ROW = 0x50,
  OP_UPDATE_FIELD = 0x51,
  OP_INSERT_ROW = 0x52,
}

export enum VmStatus {
  RUNNING = 0,
  DONE = 1,
  PAGE_FAULT = 2,
  BUFFER_FULL = 3,
  ERROR = 4,
  TIMEOUT = 5,
  ARENA_EXHAUSTED = 6,
  INVALID_BYTECODE = 7,
}

export type DataTypeString =
  | 'INT32' | 'INT64' | 'FLOAT64' | 'TEXT' | 'BLOB' | 'UUID' | 'ULID'
  | 'int32' | 'int64' | 'float64' | 'text' | 'blob' | 'uuid' | 'ulid';

export interface ColumnDefinition {
  name: string;
  type: DataTypeString | DataType;
  primaryKey?: boolean;
  notNull?: boolean;
  autoInc?: boolean;
  autoIncrement?: boolean;
  indexed?: boolean;
  flags?: {
    primaryKey?: boolean;
    notNull?: boolean;
    autoInc?: boolean;
    autoIncrement?: boolean;
    indexed?: boolean;
  };
}

export interface ColumnMeta {
  type: DataType;
  flags: number;
  colOffset: number; // Offset within the fixed slice
  name: string;
}

export interface TableDescriptor {
  tableId: number;
  columnCount: number;
  rootPageId: number;
  colCatalogPageId: number;
  name: string;
  flags: number;
  rowCountEstimate: number;
  autoIncNext: bigint;
  tailPageId?: number;
  pkRootPageId?: number;
  pkColumnCount?: number;
  pkFlags?: number;
  pkColumnIndices?: number[];
  pkTailPageId?: number;
}

export interface IndexDescriptor {
  indexId: number;
  tableId: number;
  rootPageId: number;
  columnCount: number;
  flags: number;
  columnIndices: number[];
  colDirections: number[];
  name: string;
  tailPageId?: number;
}

export interface CatalogPageHeader {
  pageType: number;
  flags: number;
  colCountInPage: number;
  tableId: number;
  startColIndex: number;
  nextColCatalogPageId: number;
  pageChecksum: number;
}

export type JoinType = 'inner' | 'left';

export interface TableMeta {
  tableId: number;
  columnCount: number;
  rootPageId: number;
  colCatalogPageId: number;
  name: string;
  flags: number;
  rowCountEstimate: number;
  autoIncNext: bigint;
  tailPageId?: number;
  pkRootPageId?: number;
  pkTailPageId?: number;
  columns: ColumnMeta[];
  primaryKey?: string[];
  indexes?: IndexDescriptor[];
  schemaVersion?: number;

  hasColumn(columnName: string): boolean;
  getColumn(columnName: string): ColumnMeta | undefined;
  hasIndex(indexNameOrColumns: string | string[]): boolean;
  getIndex(indexNameOrColumns: string | string[]): IndexDescriptor | undefined;
}

export function attachTableMetaHelpers<
  T extends {
    columns: ColumnMeta[];
    indexes?: IndexDescriptor[];
  },
>(
  meta: T,
): T & {
  hasColumn(columnName: string): boolean;
  getColumn(columnName: string): ColumnMeta | undefined;
  hasIndex(indexNameOrColumns: string | string[]): boolean;
  getIndex(indexNameOrColumns: string | string[]): IndexDescriptor | undefined;
} {
  const m = meta as any;
  m.hasColumn = function (columnName: string): boolean {
    const target = columnName.toLowerCase();
    return this.columns.some((c: ColumnMeta) => c.name.toLowerCase() === target);
  };
  m.getColumn = function (columnName: string): ColumnMeta | undefined {
    const target = columnName.toLowerCase();
    return this.columns.find((c: ColumnMeta) => c.name.toLowerCase() === target);
  };
  m.hasIndex = function (indexNameOrColumns: string | string[]): boolean {
    return this.getIndex(indexNameOrColumns) !== undefined;
  };
  m.getIndex = function (
    indexNameOrColumns: string | string[],
  ): IndexDescriptor | undefined {
    const indexes: IndexDescriptor[] = this.indexes ?? [];
    if (typeof indexNameOrColumns === 'string') {
      const target = indexNameOrColumns.toLowerCase();
      const byName = indexes.find((idx) => idx.name.toLowerCase() === target);
      if (byName) return byName;
      return indexes.find((idx) => {
        if (idx.columnCount === 1) {
          const col = this.columns[idx.columnIndices[0]];
          return col && col.name.toLowerCase() === target;
        }
        return false;
      });
    }
    const targetCols = indexNameOrColumns.map((c) => c.toLowerCase());
    return indexes.find((idx) => {
      if (idx.columnCount !== targetCols.length) return false;
      for (let i = 0; i < idx.columnCount; i++) {
        const col = this.columns[idx.columnIndices[i]];
        if (!col || col.name.toLowerCase() !== targetCols[i]) return false;
      }
      return true;
    });
  };
  return m;
}

export function hasColumn(meta: TableMeta, columnName: string): boolean {
  if (typeof meta.hasColumn === 'function') {
    return meta.hasColumn(columnName);
  }
  const target = columnName.toLowerCase();
  return meta.columns.some((c) => c.name.toLowerCase() === target);
}

export function getColumn(
  meta: TableMeta,
  columnName: string,
): ColumnMeta | undefined {
  if (typeof meta.getColumn === 'function') {
    return meta.getColumn(columnName);
  }
  const target = columnName.toLowerCase();
  return meta.columns.find((c) => c.name.toLowerCase() === target);
}

export function hasIndex(
  meta: TableMeta,
  indexNameOrColumns: string | string[],
): boolean {
  if (typeof meta.hasIndex === 'function') {
    return meta.hasIndex(indexNameOrColumns);
  }
  return getIndex(meta, indexNameOrColumns) !== undefined;
}

export function getIndex(
  meta: TableMeta,
  indexNameOrColumns: string | string[],
): IndexDescriptor | undefined {
  if (typeof meta.getIndex === 'function') {
    return meta.getIndex(indexNameOrColumns);
  }
  const indexes: IndexDescriptor[] = meta.indexes ?? [];
  if (typeof indexNameOrColumns === 'string') {
    const target = indexNameOrColumns.toLowerCase();
    const byName = indexes.find((idx) => idx.name.toLowerCase() === target);
    if (byName) return byName;
    return indexes.find((idx) => {
      if (idx.columnCount === 1) {
        const col = meta.columns[idx.columnIndices[0]];
        return col && col.name.toLowerCase() === target;
      }
      return false;
    });
  }
  const targetCols = indexNameOrColumns.map((c) => c.toLowerCase());
  return indexes.find((idx) => {
    if (idx.columnCount !== targetCols.length) return false;
    for (let i = 0; i < idx.columnCount; i++) {
      const col = meta.columns[idx.columnIndices[i]];
      if (!col || col.name.toLowerCase() !== targetCols[i]) return false;
    }
    return true;
  });
}

// Backward-compat alias
export type TableColumnMeta = ColumnMeta;

export type DbValue = number | bigint | string | Uint8Array | null;
export type DbRow = Record<string, DbValue>;

// Error Taxonomy
export class RowSizeLimitExceededError extends Error {
  constructor(sizeOrMessage: number | string, limit: number = 3800) {
    if (typeof sizeOrMessage === 'string') {
      super(sizeOrMessage);
    } else {
      super(`Row size (${sizeOrMessage} bytes) exceeds maximum limit of ${limit} bytes`);
    }
    this.name = 'RowSizeLimitExceededError';
  }
}

export class IndexKeySizeExceededError extends Error {
  constructor(
    public readonly indexName: string,
    public readonly actualBytes: number,
    public readonly maxBytes: number = 1024,
  ) {
    super(
      `Index key for '${indexName}' (${actualBytes} bytes) exceeds maximum index key limit of ${maxBytes} bytes.`,
    );
    this.name = 'IndexKeySizeExceededError';
  }
}

export class NotNullConstraintError extends Error {
  constructor(columnName: string, tableName?: string) {
    super(`NOT NULL constraint failed: ${tableName ? tableName + '.' : ''}${columnName}`);
    this.name = 'NotNullConstraintError';
  }
}

export interface IndexOptions {
  unique?: boolean;
  name?: string;
}

export interface CreateTableOptions {
  system?: boolean;
}

export interface ListTablesOptions {
  includeSystem?: boolean;
}

export interface TransactionOptions {
  origin?: 'local' | 'remote' | string;
  meta?: Record<string, any>;
}

export interface DmlOptions extends TransactionOptions {
  limit?: number;
}

export interface UpsertOptions extends TransactionOptions {
  conflictTarget?: string | string[];
  mode?: 'merge' | 'replace' | 'ignore';
  where?: (existingRow: DbRow, incomingRow: DbRow) => boolean;
}

export interface MutationRecord {
  table: string;
  op: 'insert' | 'update' | 'delete';
  pk: DbValue | DbValue[] | Record<string, DbValue>;
  oldRow?: DbRow;
  newRow?: DbRow;
  changedColumns?: string[];
}

export interface Changeset {
  txId: number;
  origin: string;
  meta?: Record<string, any>;
  changeCounter: number;
  schemaVersion: number;
  tables: string[];
  changes: MutationRecord[];
  coalesced(): MutationRecord[];
}

export interface TableChangeEvent {
  tables: string[];
  origin: string;
  meta?: Record<string, any>;
  changeCounter: number;
  schemaVersion: number;
  crossTab: boolean;
  changeset?: Changeset;
}

export interface SyncState {
  changeCounter: number;
  schemaVersion: number;
}

export interface CompactOptions {
  /** Analyze fragmentation and compute compacted size without mutating the database. */
  dryRun?: boolean;
  /** Number of rows per insertMany batch when rebuilding tables (default: 500). */
  batchSize?: number;
  /** Skip rewriting storage and return compacted: false if pagesReclaimed < minReclaimPages. */
  minReclaimPages?: number;
}

export interface CompactResult {
  compacted: boolean;
  dryRun: boolean;
  pagesBefore: number;
  pagesAfter: number;
  bytesBefore: number;
  bytesAfter: number;
  pagesReclaimed: number;
  bytesReclaimed: number;
  freePagesBefore: number;
  unreferencedPagesBefore: number;
  fragmentedBytesBefore: number;
  tablesCompacted: number;
  indexesRebuilt: number;
  rowsCopied: number;
}

export type BeforeCommitHook = (
  changeset: Changeset,
  tx: any,
) => Promise<void> | void;

export type CommitHook = (changeset: Changeset) => void;

export type TableSubscriptionCallback = (event: TableChangeEvent) => void;

export type AlterTableOperation =
  | { type: 'renameTable'; newName: string }
  | { type: 'renameColumn'; from: string; to: string }
  | { type: 'addColumn'; column: ColumnDefinition; defaultValue?: DbValue }
  | { type: 'addColumnIfNotExists'; column: ColumnDefinition; defaultValue?: DbValue }
  | { type: 'dropColumn'; column: string }
  | { type: 'dropColumnIfExists'; column: string };

export class IdentifierTooLongError extends Error {
  constructor(identifier: string, limit: number = 64) {
    super(
      `Identifier "${identifier}" (${identifier.length} characters) exceeds maximum limit of ${limit} characters`,
    );
    this.name = 'IdentifierTooLongError';
  }
}

export class ColumnAlreadyExistsError extends Error {
  constructor(columnName: string, tableName?: string) {
    super(
      tableName
        ? `Column "${columnName}" already exists on table "${tableName}"`
        : `Column "${columnName}" already exists`,
    );
    this.name = 'ColumnAlreadyExistsError';
  }
}

export class CannotDropColumnError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CannotDropColumnError';
  }
}

export class ColumnNotFoundError extends Error {
  constructor(columnName: string, tableName?: string) {
    super(
      tableName
        ? `Column "${columnName}" not found on table "${tableName}"`
        : `Column "${columnName}" not found`,
    );
    this.name = 'ColumnNotFoundError';
  }
}

export class TableNotFoundError extends Error {
  constructor(tableName: string) {
    super(`Table not found: "${tableName}"`);
    this.name = 'TableNotFoundError';
  }
}

export class TableAlreadyExistsError extends Error {
  constructor(tableName: string) {
    super(`Table already exists: "${tableName}"`);
    this.name = 'TableAlreadyExistsError';
  }
}

export class IndexNotFoundError extends Error {
  constructor(indexName: string) {
    super(`Index not found: "${indexName}"`);
    this.name = 'IndexNotFoundError';
  }
}

export class IndexAlreadyExistsError extends Error {
  constructor(indexName: string) {
    super(`Index already exists: "${indexName}"`);
    this.name = 'IndexAlreadyExistsError';
  }
}

export class UniqueConstraintViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UniqueConstraintViolationError';
  }
}

export class CorruptPageError extends Error {
  constructor(public pageId: number, public storedChecksum: number | string, public computedChecksum?: number | string) {
    super(
      `Corrupted page detected (pageId: ${pageId}): stored checksum ${storedChecksum}${
        computedChecksum !== undefined ? `, computed checksum ${computedChecksum}` : ''
      }`
    );
    this.name = 'CorruptPageError';
  }
}

export class TooManyColumnsError extends Error {
  constructor(columnCount: number, limit: number = 256) {
    super(`Too many columns: ${columnCount} exceeds maximum limit of ${limit} columns`);
    this.name = 'TooManyColumnsError';
  }
}

export class TooManyTablesError extends Error {
  constructor(tableCount: number, limit: number = 16) {
    super(`Too many tables: ${tableCount} exceeds maximum limit of ${limit} tables on Page 1`);
    this.name = 'TooManyTablesError';
  }
}

export class TooManyIndexesError extends Error {
  constructor(indexCount: number, limit: number = 8) {
    super(`Too many indexes: ${indexCount} exceeds maximum limit of ${limit} indexes on Page 1`);
    this.name = 'TooManyIndexesError';
  }
}

export class UnsupportedFormatVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedFormatVersionError';
  }
}

export class InvalidDatabaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidDatabaseError';
  }
}

export class QueryArenaExhaustedError extends Error {
  constructor(message: string = 'Transient query arena exhausted') {
    super(message);
    this.name = 'QueryArenaExhaustedError';
  }
}

export class TooManyCursorsError extends Error {
  constructor(cursorCount: number, limit: number = 16) {
    super(`Too many cursors: ${cursorCount} exceeds maximum limit of ${limit} cursors`);
    this.name = 'TooManyCursorsError';
  }
}

export class TooManyRegistersError extends Error {
  constructor(registerCount: number, limit: number = 64) {
    super(`Too many registers: ${registerCount} exceeds maximum limit of ${limit} registers`);
    this.name = 'TooManyRegistersError';
  }
}

export class SubqueryNestingTooDeepError extends Error {
  constructor(depth: number, limit: number = 7) {
    super(`Subquery nesting depth ${depth} exceeds maximum limit of ${limit}`);
    this.name = 'SubqueryNestingTooDeepError';
  }
}

export class QueryTimeoutError extends Error {
  constructor(message: string = 'Query execution exceeded maximum cycle limit (TIMEOUT)') {
    super(message);
    this.name = 'QueryTimeoutError';
  }
}

export class InvalidBytecodeError extends Error {
  constructor(message: string = 'Malformed bytecode execution halted (INVALID_BYTECODE)') {
    super(message);
    this.name = 'InvalidBytecodeError';
  }
}

export class QueryExecutionStalledError extends Error {
  constructor(message: string = 'Bytecode VM execution stalled without forward progress') {
    super(message);
    this.name = 'QueryExecutionStalledError';
  }
}

export class TooManyOrderByColumnsError extends Error {
  constructor(count: number, limit: number = 8) {
    super(`Too many order by columns: ${count} exceeds maximum limit of ${limit}`);
    this.name = 'TooManyOrderByColumnsError';
  }
}

export class TooManyGroupByColumnsError extends Error {
  constructor(count: number, limit: number = 8) {
    super(`Too many group by columns: ${count} exceeds maximum limit of ${limit}`);
    this.name = 'TooManyGroupByColumnsError';
  }
}

export class UnknownFunctionError extends Error {
  constructor(funcName: string) {
    super(`Function "${funcName}" is neither a native built-in function nor a registered UDF`);
    this.name = 'UnknownFunctionError';
  }
}

export class AggregateNotAllowedInWhereError extends Error {
  constructor(funcName: string) {
    super(`Aggregate function "${funcName}" cannot be used in WHERE clause`);
    this.name = 'AggregateNotAllowedInWhereError';
  }
}

export class CorruptWalHeaderError extends Error {
  constructor(message: string = 'Corrupted WAL file header detected') {
    super(message);
    this.name = 'CorruptWalHeaderError';
  }
}

export class CorruptWalFrameError extends Error {
  constructor(message: string = 'Corrupted WAL frame detected') {
    super(message);
    this.name = 'CorruptWalFrameError';
  }
}

export * from '../shared/vm_context.js';
export * from '../shared/page_provider.js';
