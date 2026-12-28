import {
  WebDB,
  MemoryStorage,
  WasmEngine,
  JsEngine,
  PAGE_SIZE,
  type CompactOptions,
  type CompactResult,
} from '@ahmadmoussawi/webdb';
import {
  verifyDatabaseBuffer,
  type VerifyBufferOptions,
  type VerifyBufferReport,
  type VerifyPageTypeCount,
  type VerifyWalSummary,
} from '../../../src/cli/verify.js';
import {
  recoverDatabaseBuffer,
  buildRecoverySchemaTemplate,
  extractRecoverySchemaFromTables,
  parseRecoverySchemaJson,
  inspectDatabaseStructure,
  type RecoverOptions,
  type RecoveryColumnSchema,
  type RecoveryIndexSchema,
  type RecoveryReport,
  type RecoverySchemaMap,
  type RecoveryTableSchema,
  type StructuralCheckResult,
  type TableRecoverySummary,
} from '../../../src/cli/recover.js';
import { formatBytes } from '../../../src/cli/format.js';
import { decompressIfNeeded } from './binaryLoader';

export {
  verifyDatabaseBuffer,
  recoverDatabaseBuffer,
  buildRecoverySchemaTemplate,
  extractRecoverySchemaFromTables,
  parseRecoverySchemaJson,
  inspectDatabaseStructure,
  formatBytes,
  type VerifyBufferOptions,
  type VerifyBufferReport,
  type VerifyPageTypeCount,
  type VerifyWalSummary,
  type RecoverOptions,
  type RecoveryColumnSchema,
  type RecoveryIndexSchema,
  type RecoveryReport,
  type RecoverySchemaMap,
  type RecoveryTableSchema,
  type StructuralCheckResult,
  type TableRecoverySummary,
  type CompactOptions,
  type CompactResult,
};

export interface RawLoadedDbFile {
  bytes: Uint8Array;
  wasCompressed: boolean;
  compressedByteLength: number;
  fileName: string;
}

export interface LoadedWalFile {
  bytes: Uint8Array;
  fileName: string;
}

export interface VacuumAnalysisResult {
  analysis: CompactResult;
  preCheck: StructuralCheckResult;
  blockedByStructuralIssues: boolean;
}

/**
 * Reads a local database file (`.db`, `.webdb`, or `.webdb.gz`) without throwing on
 * corrupt headers or unaligned sizes so Verify and Recover can inspect damaged files.
 */
export async function readRawDbFile(file: File): Promise<RawLoadedDbFile> {
  const buf = await file.arrayBuffer();
  const rawBytes = new Uint8Array(buf);
  const { bytes, wasCompressed } = await decompressIfNeeded(rawBytes);
  return {
    bytes,
    wasCompressed,
    compressedByteLength: rawBytes.byteLength,
    fileName: file.name,
  };
}

/**
 * Reads an optional companion `.wal` file into a byte array.
 */
export async function readOptionalWalFile(file: File): Promise<LoadedWalFile> {
  const buf = await file.arrayBuffer();
  return {
    bytes: new Uint8Array(buf),
    fileName: file.name,
  };
}

/**
 * Exports the active Studio database and runs full checksum + structural verification.
 */
export async function verifyActiveDatabase(db: WebDB): Promise<VerifyBufferReport> {
  const bytes = await db.exportBinary();
  return verifyDatabaseBuffer(bytes);
}

/**
 * Runs a non-mutating structural safety check and dry-run compaction analysis on `db`.
 */
export async function analyzeVacuum(
  db: WebDB,
  options?: Pick<CompactOptions, 'batchSize' | 'minReclaimPages'>,
): Promise<VacuumAnalysisResult> {
  const bytes = await db.exportBinary();
  const preCheck = inspectDatabaseStructure(bytes, bytes.byteLength / PAGE_SIZE);
  const blockedByStructuralIssues =
    preCheck.errors.length > 0 || preCheck.duplicateIndexes.length > 0;
  const analysis = await db.compact({
    dryRun: true,
    batchSize: options?.batchSize ?? 500,
    minReclaimPages: options?.minReclaimPages,
  });
  return { analysis, preCheck, blockedByStructuralIssues };
}

/**
 * Runs in-place database compaction (vacuum) on `db`.
 */
export async function runVacuum(
  db: WebDB,
  options?: Pick<CompactOptions, 'batchSize' | 'minReclaimPages'>,
): Promise<CompactResult> {
  return db.compact({
    dryRun: false,
    batchSize: options?.batchSize ?? 500,
    minReclaimPages: options?.minReclaimPages,
  });
}

/**
 * Opens a healthy `.db`/`.webdb` snapshot in memory to extract its recovery schema map.
 */
export async function extractSchemaFromHealthyBuffer(
  rawBytes: Uint8Array,
  core: 'js' | 'wasm' = 'js',
): Promise<RecoverySchemaMap> {
  const tempDb = await WebDB.open({
    storage: new MemoryStorage(),
    engine: core === 'wasm' ? new WasmEngine() : new JsEngine(),
    initialData: rawBytes,
    crossTabSync: false,
  });
  try {
    const tables = await tempDb.listTables();
    return extractRecoverySchemaFromTables(tables);
  } finally {
    await tempDb.close();
  }
}

/**
 * Formats reclaimed percentage from a `CompactResult` safely.
 */
export function formatCompactReclaimPct(result: CompactResult): string {
  if (result.bytesBefore <= 0) return '0.0%';
  return `${((result.bytesReclaimed / result.bytesBefore) * 100).toFixed(1)}%`;
}
