/**
 * @file Persisted Full-Text Search (FtsIndex) stored inside WebDB shadow tables
 * (`_webdb_fts_<name>`, flagged with `TableFlag.SYSTEM`).
 *
 * Uses sorted front-coded binary term-posting blocks (SSTables) for lazy
 * block-level reads on cold `.webdb` snapshots plus an ACID incremental delta log
 * maintained atomically via `onBeforeCommit` / `onCommit` / `subscribe`.
 */

import type {
  Changeset,
  DataType,
  DbRow,
  DbValue,
  QueryBuilder,
  TableChangeEvent,
  WebDB,
} from '@ahmadmoussawi/webdb';
import {
  KIND_BLOCK,
  KIND_DELTA,
  KIND_DOCS,
  KIND_META,
  KIND_VOCAB,
  ROW_ID_BLOCK_BASE,
  ROW_ID_DELTA_BASE,
  ROW_ID_DOCS,
  ROW_ID_META,
  ROW_ID_VOCAB,
  decodeBlock,
  decodeDelta,
  decodeDocs,
  decodeMeta,
  decodeVocab,
  encodeBlock,
  encodeDelta,
  encodeDocs,
  encodeMeta,
  encodeVocab,
  type FtsBlockDirEntry,
  type FtsDeltaOp,
  type FtsDocRecord,
  type FtsMetaConfig,
  type FtsMetaRecord,
  type FtsTermPosting,
} from './fts_codec.ts';
import {
  bm25MaxEditDistance,
  collectFuzzyTerms,
  collectPrefixTerms,
  deduplicateQueryTerms,
  encodeDocIdKey,
  hasQueryMatchOption,
  highlight,
  normalizeFieldConfigs,
  normalizeIdValue,
  resolveAnalyzer,
  resolveRequiredTermCount,
  snippet,
  type AnalyzerConfig,
  type AnalyzerOption,
  type QueryCombineMode,
  type QueryMatchOptions,
  type ResolvedAnalyzer,
  type SearchFieldConfig,
  type SearchHit,
  type SearchResult,
  type SerializedAnalyzerConfig,
  type TextNormalizer,
  type TextTokenizer,
} from './primitives.ts';

export const FTS_SHADOW_TABLE_PREFIX = '_webdb_fts_';
const DEFAULT_BLOCK_TARGET_BYTES = 16384;
const DEFAULT_AUTO_OPTIMIZE_THRESHOLD = 256;
const MAX_TABLE_NAME_LEN = 64;
const MAX_MULTI_POINT_UNROLL = 64;
const MAX_MULTI_POINT_BYTES = 2048;

export interface FtsIndexConfig<T = Record<string, unknown>> extends QueryMatchOptions {
  name: string;
  table: string;
  fields: (string | SearchFieldConfig)[];
  idField?: string;
  k1?: number;
  b?: number;
  locale?: string;
  analyzer?: AnalyzerOption;
  normalize?: TextNormalizer;
  tokenize?: TextTokenizer;
  fuzzy?: boolean;
  prefix?: boolean;
  highlightTag?: string;
  highlightClass?: string;
  snippetLength?: number;
  snippetEllipsis?: string;
  blockTargetBytes?: number;
  autoSync?: boolean;
  autoOptimizeThreshold?: number;
  ifNotExists?: boolean;
}

export interface FtsOpenOptions extends QueryMatchOptions {
  autoSync?: boolean;
  autoOptimizeThreshold?: number;
  blockTargetBytes?: number;
  locale?: string;
  analyzer?: AnalyzerOption;
  normalize?: TextNormalizer;
  tokenize?: TextTokenizer;
  highlightTag?: string;
  highlightClass?: string;
  snippetLength?: number;
  snippetEllipsis?: string;
}

export interface FtsSearchOptions extends QueryMatchOptions {
  limit?: number;
  offset?: number;
  threshold?: number;
  fuzzy?: boolean;
  prefix?: boolean;
  columns?: string[];
  filter?: (qb: QueryBuilder) => QueryBuilder;
}

export interface FtsIndexInfo extends QueryMatchOptions {
  name: string;
  table: string;
  shadowTable: string;
  idField: string;
  fields: SearchFieldConfig[];
  totalDocuments: number;
  averageDocumentLength: number;
  totalTerms: number;
  blockCount: number;
  k1: number;
  b: number;
  locale: string;
  fuzzy: boolean;
  prefix?: boolean;
  analyzer?: SerializedAnalyzerConfig;
}

export interface FtsIndexStats {
  name: string;
  table: string;
  shadowTable: string;
  totalDocuments: number;
  averageDocumentLength: number;
  totalTerms: number;
  blockCount: number;
  deltaCount: number;
  cachedBlocks: number;
}

interface BuiltSnapshot {
  meta: FtsMetaRecord;
  metaBytes: Uint8Array;
  docsBytes: Uint8Array;
  vocabBytes: Uint8Array;
  blocks: Array<{ blockId: number; bytes: Uint8Array }>;
  baseDocs: Map<number, { pk: DbValue; pkKey: string; docLen: number }>;
  basePkToId: Map<string, number>;
  vocabTerms: string[];
  vocabByLen: Map<number, string[]>;
  decodedBlocks: Map<number, Map<string, Array<[docId: number, weightedTf: number]>>>;
}

type PendingCommit =
  | {
      txId: number;
      mode: 'delta';
      deltaId: number;
      ops: FtsDeltaOp[];
    }
  | {
      txId: number;
      mode: 'optimized';
      snapshot: BuiltSnapshot;
      schemaVersion: number;
    };

// Internal registry ensuring at most one active write-sync hook per (db, shadowTable)
interface WriterSlot {
  active: FtsIndex<any> | null;
  handles: Set<FtsIndex<any>>;
}
const activeWriters = new WeakMap<WebDB, Map<string, WriterSlot>>();

// Private handoff map so FtsIndex's public constructor never exposes BuiltSnapshot in .d.ts
const pendingInitialSnapshots = new WeakMap<FtsMetaRecord, BuiltSnapshot>();

function getOrCreateWriterSlot(db: WebDB, shadowTableLower: string): WriterSlot {
  let dbMap = activeWriters.get(db);
  if (!dbMap) {
    dbMap = new Map<string, WriterSlot>();
    activeWriters.set(db, dbMap);
  }
  let slot = dbMap.get(shadowTableLower);
  if (!slot) {
    slot = { active: null, handles: new Set() };
    dbMap.set(shadowTableLower, slot);
  }
  return slot;
}

/**
 * Validates an FTS index name and returns its backing `TableFlag.SYSTEM` shadow table name.
 */
export function getFtsShadowTableName(name: string): string {
  if (!name || typeof name !== 'string') {
    throw new Error('FTS index name must be a non-empty string');
  }
  if (!/^[a-zA-Z0-9_]+$/.test(name)) {
    throw new Error(
      `Invalid FTS index name "${name}": only ASCII letters, digits, and underscores are allowed`
    );
  }
  const shadow = `${FTS_SHADOW_TABLE_PREFIX}${name}`;
  if (shadow.length > MAX_TABLE_NAME_LEN) {
    throw new Error(
      `FTS index name "${name}" is too long: shadow table "${shadow}" exceeds ${MAX_TABLE_NAME_LEN} characters`
    );
  }
  return shadow;
}

function setSafeProp(obj: Record<string, any>, key: string, value: any): void {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    obj[key] = value;
  }
}

function chunkIdValues(values: DbValue[]): DbValue[][] {
  const chunks: DbValue[][] = [];
  let current: DbValue[] = [];
  let approxBytes = 0;

  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null || v === undefined) continue;
    const itemBytes =
      typeof v === 'string'
        ? v.length * 3 + 16
        : v instanceof Uint8Array
          ? v.byteLength + 16
          : 16;

    if (
      current.length > 0 &&
      (current.length >= MAX_MULTI_POINT_UNROLL || approxBytes + itemBytes > MAX_MULTI_POINT_BYTES)
    ) {
      chunks.push(current);
      current = [];
      approxBytes = 0;
    }

    current.push(v);
    approxBytes += itemBytes;
  }

  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function buildVocabByLen(terms: readonly string[]): Map<number, string[]> {
  const byLen = new Map<number, string[]>();
  for (let i = 0; i < terms.length; i++) {
    const t = terms[i];
    const len = t.length;
    let bucket = byLen.get(len);
    if (!bucket) {
      bucket = [];
      byLen.set(len, bucket);
    }
    bucket.push(t);
  }
  return byLen;
}

function findBlockIdForTerm(
  blockDir: readonly FtsBlockDirEntry[],
  term: string
): number {
  let lo = 0;
  let hi = blockDir.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const entry = blockDir[mid];
    if (term < entry.firstTerm) {
      hi = mid - 1;
    } else if (term > entry.lastTerm) {
      lo = mid + 1;
    } else {
      return entry.blockId;
    }
  }
  return -1;
}

function findBlockIdsForPrefix(
  blockDir: readonly FtsBlockDirEntry[],
  prefix: string
): number[] {
  if (!prefix || blockDir.length === 0) return [];
  // Binary search first block whose lastTerm >= prefix
  let lo = 0;
  let hi = blockDir.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (blockDir[mid].lastTerm < prefix) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const result: number[] = [];
  for (let i = lo; i < blockDir.length; i++) {
    const entry = blockDir[i];
    if (entry.firstTerm > prefix && !entry.firstTerm.startsWith(prefix)) {
      break;
    }
    result.push(entry.blockId);
  }
  return result;
}

function analyzeRowTerms(
  row: Record<string, any>,
  fields: readonly SearchFieldConfig[],
  analyzer: ResolvedAnalyzer
): { docLen: number; terms: Map<string, number> } {
  const terms = new Map<string, number>();
  let docLen = 0;
  for (let f = 0; f < fields.length; f++) {
    const field = fields[f];
    const w = field.weight ?? 1;
    const tokens = analyzer.tokenize(row[field.name]);
    docLen += tokens.length * w;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      terms.set(t, (terms.get(t) ?? 0) + w);
    }
  }
  return { docLen, terms };
}

function estimateTermPostingEntryBytes(entry: FtsTermPosting): number {
  return entry.term.length * 2 + 8 + entry.postings.length * 6;
}

function buildSnapshotFromCorpus(
  config: FtsMetaConfig,
  liveDocs: Array<{ pk: DbValue; pkKey: string; docLen: number; terms: Map<string, number> }>,
  blockTargetBytes: number,
  schemaVersion: number
): BuiltSnapshot {
  const docRecords: FtsDocRecord[] = [];
  const baseDocs = new Map<number, { pk: DbValue; pkKey: string; docLen: number }>();
  const basePkToId = new Map<string, number>();
  const postingsMap = new Map<string, Array<[docId: number, weightedTf: number]>>();

  let totalLength = 0;
  let nextInternalId = 1;

  for (let i = 0; i < liveDocs.length; i++) {
    const doc = liveDocs[i];
    const internalId = nextInternalId++;
    docRecords.push({ internalId, pk: doc.pk, docLen: doc.docLen });
    baseDocs.set(internalId, { pk: doc.pk, pkKey: doc.pkKey, docLen: doc.docLen });
    basePkToId.set(doc.pkKey, internalId);
    totalLength += doc.docLen;

    for (const [term, wtf] of doc.terms) {
      let arr = postingsMap.get(term);
      if (!arr) {
        arr = [];
        postingsMap.set(term, arr);
      }
      arr.push([internalId, wtf]);
    }
  }

  return finalizeSnapshot(
    config,
    docRecords,
    baseDocs,
    basePkToId,
    postingsMap,
    totalLength,
    nextInternalId,
    blockTargetBytes,
    schemaVersion
  );
}

function finalizeSnapshot(
  config: FtsMetaConfig,
  docRecords: FtsDocRecord[],
  baseDocs: Map<number, { pk: DbValue; pkKey: string; docLen: number }>,
  basePkToId: Map<string, number>,
  postingsMap: Map<string, Array<[docId: number, weightedTf: number]>>,
  totalLength: number,
  nextInternalId: number,
  blockTargetBytes: number,
  schemaVersion: number
): BuiltSnapshot {
  const sortedTerms = Array.from(postingsMap.keys()).sort();
  const blockDir: FtsBlockDirEntry[] = [];
  const blocks: Array<{ blockId: number; bytes: Uint8Array }> = [];
  const decodedBlocks = new Map<number, Map<string, Array<[docId: number, weightedTf: number]>>>();

  const targetBytes = Math.max(1024, blockTargetBytes);
  let currentEntries: FtsTermPosting[] = [];
  let currentBytes = 0;
  let blockIdx = 0;

  const flushBlock = () => {
    if (currentEntries.length === 0) return;
    const blockId = ROW_ID_BLOCK_BASE + blockIdx++;
    const bytes = encodeBlock(currentEntries);
    blockDir.push({
      blockId,
      firstTerm: currentEntries[0].term,
      lastTerm: currentEntries[currentEntries.length - 1].term,
      termCount: currentEntries.length,
    });
    blocks.push({ blockId, bytes });
    const decoded = new Map<string, Array<[docId: number, weightedTf: number]>>();
    for (let i = 0; i < currentEntries.length; i++) {
      decoded.set(currentEntries[i].term, currentEntries[i].postings);
    }
    decodedBlocks.set(blockId, decoded);
    currentEntries = [];
    currentBytes = 0;
  };

  for (let i = 0; i < sortedTerms.length; i++) {
    const term = sortedTerms[i];
    const postings = postingsMap.get(term)!;
    const entry: FtsTermPosting = { term, postings };
    const est = estimateTermPostingEntryBytes(entry);
    if (currentEntries.length > 0 && currentBytes + est > targetBytes) {
      flushBlock();
    }
    currentEntries.push(entry);
    currentBytes += est;
  }
  flushBlock();

  const meta: FtsMetaRecord = {
    config,
    totalDocs: docRecords.length,
    totalLength,
    nextInternalId,
    blockCount: blocks.length,
    totalTerms: sortedTerms.length,
    schemaVersion,
    blockDir,
  };

  return {
    meta,
    metaBytes: encodeMeta(meta),
    docsBytes: encodeDocs(docRecords),
    vocabBytes: encodeVocab(sortedTerms),
    blocks,
    baseDocs,
    basePkToId,
    vocabTerms: sortedTerms,
    vocabByLen: buildVocabByLen(sortedTerms),
    decodedBlocks,
  };
}

function asUint8Array(val: unknown): Uint8Array {
  if (val instanceof Uint8Array) return val;
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (ArrayBuffer.isView(val)) {
    return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  }
  throw new Error('Corrupt FTS shadow table: expected BLOB column');
}

function isDbReadOnly(db: WebDB): boolean {
  return Boolean((db as any)?.vfs?.readOnly);
}

/**
 * Persisted inverted full-text index backed by a `TableFlag.SYSTEM` shadow table
 * inside the WebDB database image.
 */
export class FtsIndex<T extends Record<string, unknown> = Record<string, unknown>> {
  readonly db: WebDB;
  readonly name: string;
  readonly table: string;
  readonly shadowTable: string;
  readonly idField: string;
  readonly fields: SearchFieldConfig[];
  readonly k1: number;
  readonly b: number;
  readonly locale: string;
  readonly fuzzy: boolean;
  readonly prefix?: boolean;
  readonly matchAll?: boolean;
  readonly combineWith?: QueryCombineMode;
  readonly minShouldMatch?: number | string;

  private idColType?: DataType;
  private readonly analyzer: ResolvedAnalyzer;
  private persistedMatchConfig: QueryMatchOptions;
  private readonly matchDefaults: QueryMatchOptions;
  private readonly highlightTag?: string;
  private readonly highlightClass?: string;
  private readonly snippetLength: number;
  private readonly snippetEllipsis?: string;
  private readonly blockTargetBytes: number;
  private readonly autoSync: boolean;
  private readonly autoOptimizeThreshold: number;
  private readonly indexedFieldNames: Set<string>;

  // In-memory state (lazy-loaded on first query or mutation)
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private loadedSchemaVersion = -1;
  private loadedChangeCounter = -1;
  private stateGen = 0;
  private meta: FtsMetaRecord | null = null;
  private baseDocs = new Map<number, { pk: DbValue; pkKey: string; docLen: number }>();
  private basePkToId = new Map<string, number>();
  private baseTotalDocs = 0;
  private baseTotalLength = 0;
  private baseNextInternalId = 1;
  private blockCache = new Map<number, Map<string, Array<[docId: number, weightedTf: number]>>>();

  // Lazy vocabulary cache (only loaded on fuzzy queries or optimize)
  private vocabTerms: string[] | null = null;
  private vocabByLen: Map<number, string[]> | null = null;

  // Incremental delta overlay
  private tombstonedBaseIds = new Set<number>();
  private tombstonedBaseLength = 0;
  private deltaDocs = new Map<number, { pk: DbValue; pkKey: string; docLen: number; terms: Map<string, number> }>();
  private deltaPkToId = new Map<string, number>();
  private deltaPostings = new Map<string, Map<number, number>>();
  private deltaTotalLength = 0;
  private deltaCount = 0;
  private lastDeltaId = ROW_ID_DELTA_BASE - 1;
  private nextDeltaInternalId = 1;
  private deltaVocabDirty = true;
  private deltaSortedTerms: string[] = [];
  private deltaTermsByLen = new Map<number, string[]>();

  // Lifecycle & hooks
  private pendingCommit: PendingCommit | null = null;
  private lastAppliedTxId = -1;
  private selfShadowWriteDepth = 0;
  private unsubBeforeCommit: (() => void) | null = null;
  private unsubCommit: (() => void) | null = null;
  private unsubSubscribe: (() => void) | null = null;
  private destroyed = false;

  constructor(db: WebDB, meta: FtsMetaRecord, options?: FtsOpenOptions) {
    this.db = db;
    this.name = meta.config.name;
    this.table = meta.config.table;
    this.shadowTable = getFtsShadowTableName(this.name);
    this.idField = meta.config.idField;
    this.idColType = meta.config.idColType;
    this.fields = normalizeFieldConfigs(meta.config.fields);
    this.k1 = meta.config.k1;
    this.b = meta.config.b;
    this.fuzzy = meta.config.fuzzy;
    this.prefix = meta.config.prefix;

    this.persistedMatchConfig = {
      matchAll: meta.config.matchAll,
      combineWith: meta.config.combineWith,
      minShouldMatch: meta.config.minShouldMatch,
    };
    const matchSource: QueryMatchOptions = hasQueryMatchOption(options)
      ? options!
      : meta.config;
    this.matchAll = matchSource.matchAll;
    this.combineWith = matchSource.combineWith;
    this.minShouldMatch = matchSource.minShouldMatch;
    this.matchDefaults = {
      matchAll: this.matchAll,
      combineWith: this.combineWith,
      minShouldMatch: this.minShouldMatch,
    };

    const mergedAnalyzer: AnalyzerOption | SerializedAnalyzerConfig | undefined =
      options?.analyzer ?? meta.config.analyzer;
    const rawAnalyzerObj =
      mergedAnalyzer && typeof mergedAnalyzer === 'object'
        ? (mergedAnalyzer as AnalyzerConfig)
        : undefined;
    const effectiveLocale =
      options?.locale ||
      (options?.analyzer
        ? rawAnalyzerObj?.locale ||
          (options.analyzer === 'arabic' || rawAnalyzerObj?.preset === 'arabic' ? 'ar' : 'en')
        : rawAnalyzerObj?.locale || meta.config.locale);
    this.analyzer = resolveAnalyzer({
      analyzer: mergedAnalyzer,
      normalize: options?.normalize,
      tokenize: options?.tokenize,
      locale: effectiveLocale,
    });
    this.locale = this.analyzer.locale;

    this.highlightTag = options?.highlightTag;
    this.highlightClass = options?.highlightClass;
    this.snippetLength = options?.snippetLength ?? 140;
    this.snippetEllipsis = options?.snippetEllipsis;
    this.blockTargetBytes = options?.blockTargetBytes ?? DEFAULT_BLOCK_TARGET_BYTES;
    this.autoSync = options?.autoSync ?? true;
    this.autoOptimizeThreshold =
      options?.autoOptimizeThreshold ?? DEFAULT_AUTO_OPTIMIZE_THRESHOLD;
    this.indexedFieldNames = new Set(this.fields.map((f) => f.name.toLowerCase()));

    const initialSnapshot = pendingInitialSnapshots.get(meta);
    if (initialSnapshot) {
      pendingInitialSnapshots.delete(meta);
      this._applySnapshot(
        initialSnapshot,
        meta.schemaVersion,
        this.db.getSyncState().changeCounter
      );
    }

    this._attachHooks();
  }

  private _attachWriteHooks(): void {
    if (this.destroyed || this.unsubBeforeCommit) return;
    if (isDbReadOnly(this.db)) return;
    this.unsubBeforeCommit = this.db.onBeforeCommit((cs, tx) =>
      this._handleBeforeCommit(cs, tx)
    );
    this.unsubCommit = this.db.onCommit((cs) => this._handleCommit(cs));
  }

  private _detachWriteHooks(): void {
    if (this.unsubBeforeCommit) {
      this.unsubBeforeCommit();
      this.unsubBeforeCommit = null;
    }
    if (this.unsubCommit) {
      this.unsubCommit();
      this.unsubCommit = null;
    }
  }

  private _attachHooks(): void {
    if (this.destroyed) return;
    const readOnly = isDbReadOnly(this.db);

    if (this.autoSync && !readOnly) {
      const slot = getOrCreateWriterSlot(this.db, this.shadowTable.toLowerCase());
      slot.handles.add(this);
      if (slot.active === null) {
        slot.active = this;
        this._attachWriteHooks();
      }
    }

    this.unsubSubscribe = this.db.subscribe(
      [this.table, this.shadowTable],
      (event) => this._handleTableEvent(event)
    );
  }

  private _releaseWriterSlot(): void {
    const dbMap = activeWriters.get(this.db);
    if (!dbMap) return;
    const key = this.shadowTable.toLowerCase();
    const slot = dbMap.get(key);
    if (!slot) return;
    slot.handles.delete(this);
    if (slot.active === this) {
      slot.active = null;
      // Promote next live autoSync handle to become the active writer
      for (const candidate of slot.handles) {
        if (!candidate.destroyed && candidate.autoSync && !isDbReadOnly(candidate.db)) {
          slot.active = candidate;
          candidate._attachWriteHooks();
          break;
        }
      }
    }
    if (slot.handles.size === 0) {
      dbMap.delete(key);
    }
  }

  private _handleTableEvent(event: TableChangeEvent): void {
    if (this.destroyed) return;
    if (event.crossTab || event.origin === 'import' || event.origin === 'compact') {
      this._resetMemoryState();
      return;
    }
    const shadowLower = this.shadowTable.toLowerCase();
    const touchedShadow = event.tables.some((t) => t.toLowerCase() === shadowLower);
    if (
      touchedShadow &&
      this.selfShadowWriteDepth === 0 &&
      event.changeset?.txId !== this.lastAppliedTxId
    ) {
      this._resetMemoryState();
    }
  }

  private _resetMemoryState(): void {
    this.stateGen += 1;
    this.loaded = false;
    this.loadPromise = null;
    this.loadedSchemaVersion = -1;
    this.loadedChangeCounter = -1;
    this.meta = null;
    this.baseDocs.clear();
    this.basePkToId.clear();
    this.baseTotalDocs = 0;
    this.baseTotalLength = 0;
    this.baseNextInternalId = 1;
    this.blockCache.clear();
    this.vocabTerms = null;
    this.vocabByLen = null;
    this.tombstonedBaseIds.clear();
    this.tombstonedBaseLength = 0;
    this.deltaDocs.clear();
    this.deltaPkToId.clear();
    this.deltaPostings.clear();
    this.deltaTotalLength = 0;
    this.deltaCount = 0;
    this.lastDeltaId = ROW_ID_DELTA_BASE - 1;
    this.nextDeltaInternalId = 1;
    this.deltaVocabDirty = true;
    this.deltaSortedTerms = [];
    this.deltaTermsByLen.clear();
    this.pendingCommit = null;
  }

  private _applySnapshot(
    snapshot: BuiltSnapshot,
    schemaVersion: number,
    changeCounter: number
  ): void {
    this.stateGen += 1;
    this.meta = snapshot.meta;
    if (snapshot.meta.config.idColType !== undefined) {
      this.idColType = snapshot.meta.config.idColType;
    }
    this.baseDocs = new Map(snapshot.baseDocs);
    this.basePkToId = new Map(snapshot.basePkToId);
    this.baseTotalDocs = snapshot.meta.totalDocs;
    this.baseTotalLength = snapshot.meta.totalLength;
    this.baseNextInternalId = snapshot.meta.nextInternalId;
    this.blockCache = new Map(snapshot.decodedBlocks);
    this.vocabTerms = [...snapshot.vocabTerms];
    this.vocabByLen = new Map(snapshot.vocabByLen);

    this.tombstonedBaseIds.clear();
    this.tombstonedBaseLength = 0;
    this.deltaDocs.clear();
    this.deltaPkToId.clear();
    this.deltaPostings.clear();
    this.deltaTotalLength = 0;
    this.deltaCount = 0;
    this.lastDeltaId = ROW_ID_DELTA_BASE - 1;
    this.nextDeltaInternalId = snapshot.meta.nextInternalId;
    this.deltaVocabDirty = true;
    this.deltaSortedTerms = [];
    this.deltaTermsByLen.clear();

    this.loaded = true;
    this.loadPromise = null;
    this.loadedSchemaVersion = schemaVersion;
    this.loadedChangeCounter = changeCounter;
  }

  private _applyDeltaOp(op: FtsDeltaOp): void {
    const normPk = normalizeIdValue(op.pk, this.idColType);
    const pkKey = encodeDocIdKey(normPk);

    // Tombstone base doc if present
    const baseId = this.basePkToId.get(pkKey);
    if (baseId !== undefined && !this.tombstonedBaseIds.has(baseId)) {
      const baseDoc = this.baseDocs.get(baseId);
      if (baseDoc) {
        this.tombstonedBaseIds.add(baseId);
        this.tombstonedBaseLength += baseDoc.docLen;
      }
    }

    // Remove previous delta doc for same PK if present
    const prevDeltaId = this.deltaPkToId.get(pkKey);
    if (prevDeltaId !== undefined) {
      const prevDoc = this.deltaDocs.get(prevDeltaId);
      if (prevDoc) {
        for (const term of prevDoc.terms.keys()) {
          const map = this.deltaPostings.get(term);
          if (map) {
            map.delete(prevDeltaId);
            if (map.size === 0) {
              this.deltaPostings.delete(term);
              this.deltaVocabDirty = true;
            }
          }
        }
        this.deltaTotalLength = Math.max(0, this.deltaTotalLength - prevDoc.docLen);
        this.deltaDocs.delete(prevDeltaId);
      }
      this.deltaPkToId.delete(pkKey);
    }

    if (op.op === 'upsert') {
      const deltaId = this.nextDeltaInternalId++;
      const terms = new Map<string, number>();
      for (let i = 0; i < op.terms.length; i++) {
        const [term, wtf] = op.terms[i];
        terms.set(term, wtf);
        let map = this.deltaPostings.get(term);
        if (!map) {
          map = new Map<number, number>();
          this.deltaPostings.set(term, map);
          this.deltaVocabDirty = true;
        }
        map.set(deltaId, wtf);
      }
      this.deltaDocs.set(deltaId, { pk: normPk, pkKey, docLen: op.docLen, terms });
      this.deltaPkToId.set(pkKey, deltaId);
      this.deltaTotalLength += op.docLen;
    }
  }

  private _collectDeltaOpsFromChangeset(cs: Changeset): FtsDeltaOp[] {
    const tableLower = this.table.toLowerCase();
    const relevant = cs.changes.filter((m) => m.table.toLowerCase() === tableLower);
    if (relevant.length === 0) return [];

    const idFieldLower = this.idField.toLowerCase();
    const ops: FtsDeltaOp[] = [];

    for (let i = 0; i < relevant.length; i++) {
      const rec = relevant[i];
      if (rec.op === 'insert') {
        const row = rec.newRow;
        if (!row) continue;
        const pk = normalizeIdValue(row[this.idField], this.idColType);
        if (pk === null || pk === undefined) continue;
        const { docLen, terms } = analyzeRowTerms(row, this.fields, this.analyzer);
        ops.push({
          op: 'upsert',
          pk,
          docLen,
          terms: Array.from(terms.entries()),
        });
      } else if (rec.op === 'delete') {
        const row = rec.oldRow;
        const rawPk = row ? row[this.idField] : (Array.isArray(rec.pk) ? null : (rec.pk as DbValue));
        const pk = normalizeIdValue(rawPk, this.idColType);
        if (pk === null || pk === undefined || (typeof pk === 'object' && !(pk instanceof Uint8Array))) {
          continue;
        }
        ops.push({ op: 'delete', pk });
      } else if (rec.op === 'update') {
        const oldRow = rec.oldRow;
        const newRow = rec.newRow;
        if (!newRow) continue;

        const changedCols = rec.changedColumns;
        const touchesIndexedOrId =
          !changedCols ||
          changedCols.some((c) => {
            const lower = c.toLowerCase();
            return lower === idFieldLower || this.indexedFieldNames.has(lower);
          });
        if (!touchesIndexedOrId) continue;

        const oldPk = oldRow ? normalizeIdValue(oldRow[this.idField], this.idColType) : null;
        const newPk = normalizeIdValue(newRow[this.idField], this.idColType);

        if (
          oldPk !== null &&
          oldPk !== undefined &&
          (newPk === null ||
            newPk === undefined ||
            encodeDocIdKey(oldPk) !== encodeDocIdKey(newPk))
        ) {
          ops.push({ op: 'delete', pk: oldPk });
        }

        if (newPk !== null && newPk !== undefined) {
          const { docLen, terms } = analyzeRowTerms(newRow, this.fields, this.analyzer);
          ops.push({
            op: 'upsert',
            pk: newPk,
            docLen,
            terms: Array.from(terms.entries()),
          });
        }
      }
    }

    return ops;
  }

  private async _handleBeforeCommit(cs: Changeset, tx: WebDB): Promise<void> {
    if (this.destroyed || !this.autoSync) return;
    // Discard any stale pendingCommit from a previously rolled-back transaction
    this.pendingCommit = null;

    const ops = this._collectDeltaOpsFromChangeset(cs);
    if (ops.length === 0) return;

    const syncState = tx.getSyncState();
    // Always verify shadow table exists after schema changes (e.g. external dropFtsIndex)
    if (!this.loaded || syncState.schemaVersion !== this.loadedSchemaVersion) {
      if (!(await tx.hasTable(this.shadowTable))) {
        this.close();
        return;
      }
      this._resetMemoryState();
      await this._loadInternal(tx);
    } else if (syncState.changeCounter !== this.loadedChangeCounter) {
      // Check whether another tab/handle modified deltas or compacted/rebuilt the shadow table
      const latestRows = (await tx
        .from(this.shadowTable)
        .where('id', '>=', ROW_ID_DELTA_BASE)
        .orderBy('id', 'desc')
        .limit(1)
        .toArray()) as DbRow[];
      const maxId = latestRows.length > 0 ? Number(latestRows[0].id) : ROW_ID_DELTA_BASE - 1;
      if (
        (this.deltaCount > 0 && latestRows.length === 0) ||
        maxId > this.lastDeltaId
      ) {
        this._resetMemoryState();
        await this._loadInternal(tx);
      }
    }

    const nextDeltaId = this.lastDeltaId + 1;
    const shouldOptimize =
      this.autoOptimizeThreshold > 0 &&
      this.deltaCount + 1 >= this.autoOptimizeThreshold;

    if (shouldOptimize) {
      const snapshot = await this._buildMergedSnapshot(tx, ops, syncState.schemaVersion);
      await this._writeSnapshot(tx, snapshot);
      this.pendingCommit = {
        txId: cs.txId,
        mode: 'optimized',
        snapshot,
        schemaVersion: syncState.schemaVersion,
      };
    } else {
      await tx.insert(this.shadowTable, {
        id: nextDeltaId,
        kind: KIND_DELTA,
        data: encodeDelta(ops),
      });
      this.pendingCommit = {
        txId: cs.txId,
        mode: 'delta',
        deltaId: nextDeltaId,
        ops,
      };
    }
  }

  private _handleCommit(cs: Changeset): void {
    if (this.destroyed) return;
    const pending = this.pendingCommit;
    this.pendingCommit = null;
    if (!pending || pending.txId !== cs.txId) return;
    this.lastAppliedTxId = cs.txId;
    const newCounter = this.db.getSyncState().changeCounter;

    if (pending.mode === 'optimized') {
      this._applySnapshot(pending.snapshot, pending.schemaVersion, newCounter);
    } else {
      if (this.loaded) {
        this.stateGen += 1;
        for (let i = 0; i < pending.ops.length; i++) {
          this._applyDeltaOp(pending.ops[i]);
        }
        this.deltaCount += 1;
        this.lastDeltaId = pending.deltaId;
        this.loadedChangeCounter = newCounter;
      }
    }
  }

  private async _ensureLoaded(dbOrTx: WebDB): Promise<void> {
    if (this.loaded) return;
    if (dbOrTx === this.db) {
      if (!this.loadPromise) {
        this.loadPromise = this._loadInternal(dbOrTx).finally(() => {
          this.loadPromise = null;
        });
      }
      return this.loadPromise;
    }
    return this._loadInternal(dbOrTx);
  }

  private async _loadInternal(dbOrTx: WebDB): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const startGen = this.stateGen;
      const syncState = dbOrTx.getSyncState();
      const startCounter = syncState.changeCounter;
      const startSchema = syncState.schemaVersion;

      const headerRows = (await dbOrTx
        .from(this.shadowTable)
        .where('id', 'in', [ROW_ID_META, ROW_ID_DOCS])
        .toArray()) as DbRow[];

      let metaRow: DbRow | undefined;
      let docsRow: DbRow | undefined;
      for (let i = 0; i < headerRows.length; i++) {
        const r = headerRows[i];
        if (Number(r.id) === ROW_ID_META) metaRow = r;
        else if (Number(r.id) === ROW_ID_DOCS) docsRow = r;
      }

      if (!metaRow || !docsRow) {
        throw new Error(
          `FTS index "${this.name}" shadow table "${this.shadowTable}" is missing metadata rows`
        );
      }

      const meta = decodeMeta(asUint8Array(metaRow.data));
      const docRecords = decodeDocs(asUint8Array(docsRow.data));

      const deltaRows = (await dbOrTx
        .from(this.shadowTable)
        .where('id', '>=', ROW_ID_DELTA_BASE)
        .orderBy('id', 'asc')
        .toArray()) as DbRow[];

      // Abort & retry if a concurrent commit/optimize invalidated state mid-load
      if (dbOrTx === this.db) {
        const endSync = dbOrTx.getSyncState();
        if (
          this.stateGen !== startGen ||
          endSync.changeCounter !== startCounter ||
          endSync.schemaVersion !== startSchema
        ) {
          continue;
        }
      }

      if (this.idColType === undefined && meta.config.idColType !== undefined) {
        this.idColType = meta.config.idColType;
      } else if (this.idColType === undefined) {
        try {
          const tableMeta = await dbOrTx.getTable(meta.config.table);
          this.idColType = tableMeta.getColumn(meta.config.idField)?.type;
        } catch {
          // Leave undefined if source table metadata unavailable
        }
      }

      const baseDocs = new Map<number, { pk: DbValue; pkKey: string; docLen: number }>();
      const basePkToId = new Map<string, number>();
      for (let i = 0; i < docRecords.length; i++) {
        const d = docRecords[i];
        const normPk = normalizeIdValue(d.pk, this.idColType);
        const pkKey = encodeDocIdKey(normPk);
        baseDocs.set(d.internalId, { pk: normPk, pkKey, docLen: d.docLen });
        basePkToId.set(pkKey, d.internalId);
      }

      // Atomically swap loaded state
      this.stateGen += 1;
      this.meta = meta;
      this.persistedMatchConfig = {
        matchAll: meta.config.matchAll,
        combineWith: meta.config.combineWith,
        minShouldMatch: meta.config.minShouldMatch,
      };
      this.baseDocs = baseDocs;
      this.basePkToId = basePkToId;
      this.baseTotalDocs = meta.totalDocs;
      this.baseTotalLength = meta.totalLength;
      this.baseNextInternalId = meta.nextInternalId;
      this.blockCache.clear();
      this.vocabTerms = null;
      this.vocabByLen = null;

      this.tombstonedBaseIds.clear();
      this.tombstonedBaseLength = 0;
      this.deltaDocs.clear();
      this.deltaPkToId.clear();
      this.deltaPostings.clear();
      this.deltaTotalLength = 0;
      this.deltaCount = 0;
      this.lastDeltaId = ROW_ID_DELTA_BASE - 1;
      this.nextDeltaInternalId = meta.nextInternalId;
      this.deltaVocabDirty = true;
      this.deltaSortedTerms = [];
      this.deltaTermsByLen.clear();

      for (let i = 0; i < deltaRows.length; i++) {
        const dr = deltaRows[i];
        const drId = Number(dr.id);
        if (drId > this.lastDeltaId) this.lastDeltaId = drId;
        const ops = decodeDelta(asUint8Array(dr.data));
        for (let j = 0; j < ops.length; j++) {
          this._applyDeltaOp(ops[j]);
        }
        this.deltaCount += 1;
      }

      this.loadedSchemaVersion = startSchema;
      this.loadedChangeCounter = startCounter;
      this.loaded = true;
      return;
    }

    throw new Error(`FTS index "${this.name}" could not obtain a consistent snapshot due to concurrent writes`);
  }

  private async _ensureVocabLoaded(dbOrTx: WebDB, expectedGen?: number): Promise<void> {
    if (this.vocabTerms && this.vocabByLen) return;
    const rows = (await dbOrTx
      .from(this.shadowTable)
      .where('id', '=', ROW_ID_VOCAB)
      .toArray()) as DbRow[];
    if (expectedGen !== undefined && this.stateGen !== expectedGen) return;
    if (rows.length === 0) {
      this.vocabTerms = [];
      this.vocabByLen = new Map();
      return;
    }
    const terms = decodeVocab(asUint8Array(rows[0].data));
    this.vocabTerms = terms;
    this.vocabByLen = buildVocabByLen(terms);
  }

  private _ensureDeltaVocab(): void {
    if (!this.deltaVocabDirty) return;
    const terms = Array.from(this.deltaPostings.keys()).sort();
    this.deltaSortedTerms = terms;
    this.deltaTermsByLen = buildVocabByLen(terms);
    this.deltaVocabDirty = false;
  }

  private async _loadBlocks(
    dbOrTx: WebDB,
    blockIds: number[],
    expectedGen?: number
  ): Promise<void> {
    const missing: number[] = [];
    for (let i = 0; i < blockIds.length; i++) {
      const bid = blockIds[i];
      if (!this.blockCache.has(bid)) {
        missing.push(bid);
      }
    }
    if (missing.length === 0) return;

    const chunks = chunkIdValues(missing);
    for (let c = 0; c < chunks.length; c++) {
      const rows = (await dbOrTx
        .from(this.shadowTable)
        .where('id', 'in', chunks[c])
        .toArray()) as DbRow[];
      if (expectedGen !== undefined && this.stateGen !== expectedGen) return;
      for (let i = 0; i < rows.length; i++) {
        const bid = Number(rows[i].id);
        this.blockCache.set(bid, decodeBlock(asUint8Array(rows[i].data)));
      }
    }
  }

  private getActiveTotals(): { totalDocs: number; totalLength: number; avgdl: number } {
    const totalDocs = Math.max(
      0,
      this.baseTotalDocs - this.tombstonedBaseIds.size + this.deltaDocs.size
    );
    const totalLength = Math.max(
      0,
      this.baseTotalLength - this.tombstonedBaseLength + this.deltaTotalLength
    );
    const avgdl = totalDocs > 0 ? totalLength / totalDocs : 0;
    return { totalDocs, totalLength, avgdl };
  }

  private _estimateTotalTerms(): number {
    if (this.baseTotalDocs === 0) {
      return this.deltaPostings.size;
    }
    if (this.deltaCount === 0) {
      return this.meta?.totalTerms ?? 0;
    }
    if (this.vocabTerms) {
      let count = this.vocabTerms.length;
      const baseSet = new Set(this.vocabTerms);
      for (const term of this.deltaPostings.keys()) {
        if (!baseSet.has(term)) count++;
      }
      return count;
    }
    return Math.max(this.meta?.totalTerms ?? 0, this.deltaPostings.size);
  }

  private async _buildMergedSnapshot(
    dbOrTx: WebDB,
    extraOps: FtsDeltaOp[],
    schemaVersion: number
  ): Promise<BuiltSnapshot> {
    await this._ensureLoaded(dbOrTx);
    const allBlockIds = (this.meta?.blockDir ?? []).map((e) => e.blockId);
    await this._loadBlocks(dbOrTx, allBlockIds);

    // Clone tombstone/delta state so extraOps are applied speculatively without mutating memory
    const tombstoned = new Set<number>(this.tombstonedBaseIds);
    const deltaDocs = new Map<number, { pk: DbValue; pkKey: string; docLen: number; terms: Map<string, number> }>();
    const deltaPkToId = new Map<string, number>(this.deltaPkToId);
    for (const [id, doc] of this.deltaDocs) {
      deltaDocs.set(id, { ...doc, terms: new Map(doc.terms) });
    }
    let nextTempDeltaId = this.nextDeltaInternalId;

    for (let i = 0; i < extraOps.length; i++) {
      const op = extraOps[i];
      const normPk = normalizeIdValue(op.pk, this.idColType);
      const pkKey = encodeDocIdKey(normPk);
      const baseId = this.basePkToId.get(pkKey);
      if (baseId !== undefined) {
        tombstoned.add(baseId);
      }
      const prevDeltaId = deltaPkToId.get(pkKey);
      if (prevDeltaId !== undefined) {
        deltaDocs.delete(prevDeltaId);
        deltaPkToId.delete(pkKey);
      }
      if (op.op === 'upsert') {
        const dId = nextTempDeltaId++;
        const terms = new Map<string, number>(op.terms);
        deltaDocs.set(dId, { pk: normPk, pkKey, docLen: op.docLen, terms });
        deltaPkToId.set(pkKey, dId);
      }
    }

    // Re-assign dense internal IDs 1..liveCount
    const oldToNewId = new Map<number, number>();
    const docRecords: FtsDocRecord[] = [];
    const newBaseDocs = new Map<number, { pk: DbValue; pkKey: string; docLen: number }>();
    const newBasePkToId = new Map<string, number>();
    let totalLength = 0;
    let nextId = 1;

    for (const [oldId, doc] of this.baseDocs) {
      if (tombstoned.has(oldId)) continue;
      const newId = nextId++;
      oldToNewId.set(oldId, newId);
      docRecords.push({ internalId: newId, pk: doc.pk, docLen: doc.docLen });
      newBaseDocs.set(newId, { pk: doc.pk, pkKey: doc.pkKey, docLen: doc.docLen });
      newBasePkToId.set(doc.pkKey, newId);
      totalLength += doc.docLen;
    }

    const postingsMap = new Map<string, Array<[docId: number, weightedTf: number]>>();

    // Stream base block postings remapped to dense IDs (no re-tokenization!)
    for (let i = 0; i < allBlockIds.length; i++) {
      const block = this.blockCache.get(allBlockIds[i]);
      if (!block) continue;
      for (const [term, postings] of block) {
        let dest: Array<[docId: number, weightedTf: number]> | undefined;
        for (let j = 0; j < postings.length; j++) {
          const [oldId, wtf] = postings[j];
          const newId = oldToNewId.get(oldId);
          if (newId === undefined) continue;
          if (!dest) {
            dest = postingsMap.get(term);
            if (!dest) {
              dest = [];
              postingsMap.set(term, dest);
            }
          }
          dest.push([newId, wtf]);
        }
      }
    }

    // Append live delta docs after base docs (IDs strictly ascending)
    for (const doc of deltaDocs.values()) {
      const newId = nextId++;
      docRecords.push({ internalId: newId, pk: doc.pk, docLen: doc.docLen });
      newBaseDocs.set(newId, { pk: doc.pk, pkKey: doc.pkKey, docLen: doc.docLen });
      newBasePkToId.set(doc.pkKey, newId);
      totalLength += doc.docLen;

      for (const [term, wtf] of doc.terms) {
        let dest = postingsMap.get(term);
        if (!dest) {
          dest = [];
          postingsMap.set(term, dest);
        }
        dest.push([newId, wtf]);
      }
    }

    for (const postings of postingsMap.values()) {
      if (postings.length > 1) {
        postings.sort((a, b) => a[0] - b[0]);
      }
    }

    const config: FtsMetaConfig = {
      name: this.name,
      table: this.table,
      idField: this.idField,
      idColType: this.idColType,
      fields: this.fields,
      k1: this.k1,
      b: this.b,
      locale: this.locale,
      fuzzy: this.fuzzy,
      prefix: this.prefix,
      matchAll: this.persistedMatchConfig.matchAll,
      combineWith: this.persistedMatchConfig.combineWith,
      minShouldMatch: this.persistedMatchConfig.minShouldMatch,
      analyzer: this.analyzer.serialized,
    };

    return finalizeSnapshot(
      config,
      docRecords,
      newBaseDocs,
      newBasePkToId,
      postingsMap,
      totalLength,
      nextId,
      this.blockTargetBytes,
      schemaVersion
    );
  }

  private async _writeSnapshot(tx: WebDB, snapshot: BuiltSnapshot): Promise<void> {
    const upsertHeaderRow = async (id: number, kind: number, data: Uint8Array) => {
      const updated = await tx.update(this.shadowTable, id, { kind, data });
      if (updated === 0) {
        await tx.insert(this.shadowTable, { id, kind, data });
      }
    };

    await upsertHeaderRow(ROW_ID_META, KIND_META, snapshot.metaBytes);
    await upsertHeaderRow(ROW_ID_DOCS, KIND_DOCS, snapshot.docsBytes);
    await upsertHeaderRow(ROW_ID_VOCAB, KIND_VOCAB, snapshot.vocabBytes);

    await tx.executeDelete(this.shadowTable, [
      { type: 'cmp', colName: 'id', op: '>=', value: ROW_ID_BLOCK_BASE },
    ]);

    if (snapshot.blocks.length > 0) {
      const blockRows: DbRow[] = snapshot.blocks.map((b) => ({
        id: b.blockId,
        kind: KIND_BLOCK,
        data: b.bytes,
      }));
      await tx.insertMany(this.shadowTable, blockRows);
    }
  }

  private async _checkSchemaFreshness(): Promise<void> {
    const syncState = this.db.getSyncState();
    if (this.loaded && syncState.schemaVersion !== this.loadedSchemaVersion) {
      const exists = await this.db.hasTable(this.shadowTable);
      if (!exists) {
        this._resetMemoryState();
        throw new Error(`FTS index "${this.name}" shadow table "${this.shadowTable}" no longer exists`);
      }
      this._resetMemoryState();
    }
  }

  /**
   * Executes a BM25 full-text query against the persisted inverted index,
   * lazily loading only the matching term blocks and hydrating only the top-K rows.
   */
  async search(queryString: string, options?: FtsSearchOptions): Promise<SearchResult<T>> {
    if (this.destroyed) {
      throw new Error(`FtsIndex "${this.name}" is closed`);
    }
    const start = performance.now();
    const q = queryString.trim();
    if (!q) {
      return {
        hits: [],
        total: 0,
        query: queryString,
        durationMs: performance.now() - start,
      };
    }

    const queryTokens = this.analyzer.tokenize(q);
    if (queryTokens.length === 0) {
      return {
        hits: [],
        total: 0,
        query: queryString,
        durationMs: performance.now() - start,
      };
    }

    const uniqueTerms = deduplicateQueryTerms(queryTokens);
    const requiredMatches = resolveRequiredTermCount(
      uniqueTerms.length,
      options,
      this.matchDefaults,
      'OR'
    );
    const isAnd = requiredMatches === uniqueTerms.length;

    for (let attempt = 0; attempt < 3; attempt++) {
      await this._checkSchemaFreshness();
      await this._ensureLoaded(this.db);

      const searchGen = this.stateGen;
      const { totalDocs, avgdl } = this.getActiveTotals();
      if (totalDocs === 0) {
        return {
          hits: [],
          total: 0,
          query: queryString,
          durationMs: performance.now() - start,
        };
      }

      const useFuzzy = options?.fuzzy ?? this.fuzzy;
      const usePrefix = options?.prefix ?? this.prefix ?? useFuzzy;
      const threshold = options?.threshold ?? 0;
      const blockDir = this.meta?.blockDir ?? [];

      if (useFuzzy) {
        await this._ensureVocabLoaded(this.db, searchGen);
        if (this.stateGen !== searchGen) continue;
      }
      if (usePrefix || useFuzzy) {
        this._ensureDeltaVocab();
      }

      // 1. Discover matching terms & required base block IDs
      const requiredBlockIds = new Set<number>();
      const tokenPlans: Array<{
        qt: string;
        count: number;
        exactBlockId: number;
        prefixTerms: string[];
        fuzzyTerms: string[];
        prefixBlockIds: number[];
        termBlockMap: Map<string, number>;
      }> = [];

      for (let qi = 0; qi < uniqueTerms.length; qi++) {
        const { term: qt, count } = uniqueTerms[qi];
        const exactBlockId = findBlockIdForTerm(blockDir, qt);
        if (isAnd && !usePrefix && !useFuzzy && exactBlockId === -1 && !this.deltaPostings.has(qt)) {
          // Exact-only AND short-circuit: missing term eliminates all docs before loading any blocks
          return {
            hits: [],
            total: 0,
            query: queryString,
            durationMs: performance.now() - start,
          };
        }
        if (exactBlockId !== -1) requiredBlockIds.add(exactBlockId);

        const prefixTerms: string[] = [];
        const prefixBlockIds: number[] = [];
        const matchedSet = useFuzzy ? new Set<string>([qt]) : null;
        const termBlockMap = new Map<string, number>();

        if (usePrefix) {
          const bIds = findBlockIdsForPrefix(blockDir, qt);
          for (let i = 0; i < bIds.length; i++) {
            prefixBlockIds.push(bIds[i]);
            requiredBlockIds.add(bIds[i]);
          }
          const deltaMatches = collectPrefixTerms(this.deltaSortedTerms, qt, true);
          for (let i = 0; i < deltaMatches.length; i++) {
            prefixTerms.push(deltaMatches[i]);
            if (matchedSet) matchedSet.add(deltaMatches[i]);
          }
        }

        const fuzzyTerms: string[] = [];
        if (useFuzzy) {
          const maxDist = bm25MaxEditDistance(qt);
          if (maxDist > 0) {
            const baseFuzzy = this.vocabByLen
              ? collectFuzzyTerms(this.vocabByLen, qt, maxDist, matchedSet!)
              : [];
            for (let i = 0; i < baseFuzzy.length; i++) {
              const ft = baseFuzzy[i];
              if (usePrefix && ft.startsWith(qt)) continue;
              const bid = findBlockIdForTerm(blockDir, ft);
              if (bid !== -1) {
                requiredBlockIds.add(bid);
                termBlockMap.set(ft, bid);
                fuzzyTerms.push(ft);
              }
            }
            const deltaFuzzy = collectFuzzyTerms(
              this.deltaTermsByLen,
              qt,
              maxDist,
              matchedSet!
            );
            for (let i = 0; i < deltaFuzzy.length; i++) {
              const ft = deltaFuzzy[i];
              if (!termBlockMap.has(ft)) {
                fuzzyTerms.push(ft);
              }
            }
          }
        }

        tokenPlans.push({
          qt,
          count,
          exactBlockId,
          prefixTerms,
          fuzzyTerms,
          prefixBlockIds,
          termBlockMap,
        });
      }

      // 2. Lazy batch-load only the missing blocks via multi-point PK seek
      await this._loadBlocks(this.db, Array.from(requiredBlockIds), searchGen);
      if (this.stateGen !== searchGen) continue;

      // 3. Score matching internal doc IDs across live base postings + delta overlay
      const k1 = this.k1;
      const b = this.b;
      const normAvgdl = avgdl || 1;
      const docScores = new Map<number, number>();
      const docMatchCounts = !isAnd && requiredMatches > 1 ? new Map<number, number>() : null;

      const getDocLength = (docId: number): number => {
        const baseDoc = this.baseDocs.get(docId);
        if (baseDoc) return baseDoc.docLen;
        const deltaDoc = this.deltaDocs.get(docId);
        return deltaDoc ? deltaDoc.docLen : 0;
      };

      const getDocPk = (docId: number): { pk: DbValue; pkKey: string } | null => {
        const baseDoc = this.baseDocs.get(docId);
        if (baseDoc) return { pk: baseDoc.pk, pkKey: baseDoc.pkKey };
        const deltaDoc = this.deltaDocs.get(docId);
        if (deltaDoc) return { pk: deltaDoc.pk, pkKey: deltaDoc.pkKey };
        return null;
      };

      for (let qi = 0; qi < tokenPlans.length; qi++) {
        const plan = tokenPlans[qi];
        const qt = plan.qt;
        const count = plan.count;
        const restrictTo = isAnd && qi > 0 ? docScores : null;
        const docTf = new Map<number, number>();
        let exactDf = 0;

        if (plan.exactBlockId !== -1) {
          const block = this.blockCache.get(plan.exactBlockId);
          const basePostings = block?.get(qt);
          if (basePostings) {
            for (let i = 0; i < basePostings.length; i++) {
              const [docId, wtf] = basePostings[i];
              if (this.tombstonedBaseIds.has(docId)) continue;
              exactDf++;
              if (restrictTo && !restrictTo.has(docId)) continue;
              docTf.set(docId, (docTf.get(docId) ?? 0) + wtf);
            }
          }
        }

        const exactDelta = this.deltaPostings.get(qt);
        if (exactDelta) {
          for (const [docId, wtf] of exactDelta) {
            exactDf++;
            if (restrictTo && !restrictTo.has(docId)) continue;
            docTf.set(docId, (docTf.get(docId) ?? 0) + wtf);
          }
        }

        if (usePrefix) {
          for (let bi = 0; bi < plan.prefixBlockIds.length; bi++) {
            const block = this.blockCache.get(plan.prefixBlockIds[bi]);
            if (!block) continue;
            for (const [term, postings] of block) {
              if (term === qt || !term.startsWith(qt)) continue;
              for (let i = 0; i < postings.length; i++) {
                const [docId, wtf] = postings[i];
                if (this.tombstonedBaseIds.has(docId)) continue;
                if (restrictTo && !restrictTo.has(docId)) continue;
                docTf.set(docId, (docTf.get(docId) ?? 0) + wtf * 0.7);
              }
            }
          }
          for (let pi = 0; pi < plan.prefixTerms.length; pi++) {
            const dPostings = this.deltaPostings.get(plan.prefixTerms[pi]);
            if (!dPostings) continue;
            for (const [docId, wtf] of dPostings) {
              if (restrictTo && !restrictTo.has(docId)) continue;
              docTf.set(docId, (docTf.get(docId) ?? 0) + wtf * 0.7);
            }
          }
        }

        if (useFuzzy) {
          for (let fi = 0; fi < plan.fuzzyTerms.length; fi++) {
            const ft = plan.fuzzyTerms[fi];
            const bid = plan.termBlockMap.get(ft);
            if (bid !== undefined) {
              const block = this.blockCache.get(bid);
              const postings = block?.get(ft);
              if (postings) {
                for (let i = 0; i < postings.length; i++) {
                  const [docId, wtf] = postings[i];
                  if (this.tombstonedBaseIds.has(docId)) continue;
                  if (restrictTo && !restrictTo.has(docId)) continue;
                  docTf.set(docId, (docTf.get(docId) ?? 0) + wtf * 0.5);
                }
              }
            }
            const dPostings = this.deltaPostings.get(ft);
            if (dPostings) {
              for (const [docId, wtf] of dPostings) {
                if (restrictTo && !restrictTo.has(docId)) continue;
                docTf.set(docId, (docTf.get(docId) ?? 0) + wtf * 0.5);
              }
            }
          }
        }

        if (docTf.size === 0) {
          if (isAnd) {
            docScores.clear();
            break;
          }
          continue;
        }
        const idfVal = Math.log(1 + Math.max(0, totalDocs - exactDf + 0.5) / (exactDf + 0.5));

        if (isAnd) {
          if (qi === 0) {
            for (const [docId, tf] of docTf) {
              if (tf <= 0) continue;
              const docLen = getDocLength(docId);
              const denom = tf + k1 * (1 - b + b * (docLen / normAvgdl));
              const contrib = idfVal * ((tf * (k1 + 1)) / denom);
              docScores.set(docId, contrib * count);
            }
          } else {
            for (const [docId, prevScore] of docScores) {
              const tf = docTf.get(docId);
              if (!tf || tf <= 0) {
                docScores.delete(docId);
                continue;
              }
              const docLen = getDocLength(docId);
              const denom = tf + k1 * (1 - b + b * (docLen / normAvgdl));
              const contrib = idfVal * ((tf * (k1 + 1)) / denom);
              docScores.set(docId, prevScore + contrib * count);
            }
          }
          if (docScores.size === 0) {
            break;
          }
        } else {
          const remainingAfter = tokenPlans.length - 1 - qi;
          for (const [docId, tf] of docTf) {
            if (tf <= 0) continue;
            if (docMatchCounts) {
              const prevCount = docMatchCounts.get(docId) ?? 0;
              if (prevCount + 1 + remainingAfter < requiredMatches) continue;
              docMatchCounts.set(docId, prevCount + 1);
            }
            const docLen = getDocLength(docId);
            const denom = tf + k1 * (1 - b + b * (docLen / normAvgdl));
            const contrib = idfVal * ((tf * (k1 + 1)) / denom);
            docScores.set(docId, (docScores.get(docId) ?? 0) + contrib * count);
          }
        }
      }

      let candidates: Array<{ docId: number; pk: DbValue; pkKey: string; score: number }> = [];
      for (const [docId, score] of docScores) {
        if (score <= threshold) continue;
        if (docMatchCounts && (docMatchCounts.get(docId) ?? 0) < requiredMatches) continue;
        const pkInfo = getDocPk(docId);
        if (!pkInfo) continue;
        candidates.push({ docId, pk: pkInfo.pk, pkKey: pkInfo.pkKey, score });
      }

      candidates.sort((a, b) => b.score - a.score || a.docId - b.docId);

      // 4. Apply optional relational filter BEFORE pagination so `total` is exact
      if (options?.filter && candidates.length > 0) {
        const allowedRows = (await options
          .filter(this.db.from(this.table).select([this.idField]))
          .toArray()) as DbRow[];
        const allowedKeys = new Set<string>();
        for (let i = 0; i < allowedRows.length; i++) {
          allowedKeys.add(
            encodeDocIdKey(normalizeIdValue(allowedRows[i][this.idField], this.idColType))
          );
        }
        candidates = candidates.filter((c) => allowedKeys.has(c.pkKey));
      }

      const total = candidates.length;
      const offset = Math.max(0, options?.offset ?? 0);
      const page =
        options?.limit !== undefined
          ? candidates.slice(offset, offset + Math.max(0, options.limit))
          : candidates.slice(offset);

      if (page.length === 0) {
        return {
          hits: [],
          total,
          query: queryString,
          durationMs: performance.now() - start,
        };
      }

      // 5. Hydrate ONLY top-K rows from the source table via chunked multi-point PK seeks
      const pkChunks = chunkIdValues(page.map((p) => p.pk));
      const requestedCols = options?.columns;
      let selectCols: string[] | null = null;
      if (requestedCols) {
        const colSet = new Set<string>([this.idField, ...requestedCols]);
        for (let i = 0; i < this.fields.length; i++) {
          const f = this.fields[i];
          if (f.highlight || f.snippet) {
            colSet.add(f.name);
          }
        }
        selectCols = Array.from(colSet);
      }

      const rowMap = new Map<string, DbRow>();
      for (let c = 0; c < pkChunks.length; c++) {
        let qb = this.db.from(this.table).where(this.idField, 'in', pkChunks[c]);
        if (selectCols) {
          qb = qb.select(selectCols);
        }
        const fetched = (await qb.toArray()) as DbRow[];
        for (let i = 0; i < fetched.length; i++) {
          const row = fetched[i];
          const normKey = encodeDocIdKey(
            normalizeIdValue(row[this.idField], this.idColType)
          );
          rowMap.set(normKey, row);
        }
      }

      // 6. Compute highlights & snippets ONLY for returned hits
      const hlPrefix = usePrefix || useFuzzy;
      const hits: SearchHit<T>[] = [];
      for (let i = 0; i < page.length; i++) {
        const cand = page[i];
        const fullRow = rowMap.get(cand.pkKey);
        if (!fullRow) continue;

        const highlights: Record<string, string> = {};
        const snippets: Record<string, string> = {};
        for (let fi = 0; fi < this.fields.length; fi++) {
          const f = this.fields[fi];
          const val = fullRow[f.name];
          if (f.highlight) {
            highlights[f.name] = highlight(val, q, {
              analyzer: this.analyzer,
              fuzzy: useFuzzy,
              prefix: hlPrefix,
              tag: this.highlightTag,
              className: this.highlightClass,
            });
          }
          if (f.snippet) {
            const size =
              typeof f.snippet === 'object'
                ? (f.snippet.size ?? this.snippetLength)
                : this.snippetLength;
            snippets[f.name] = snippet(val, q, {
              analyzer: this.analyzer,
              fuzzy: useFuzzy,
              prefix: hlPrefix,
              size,
              tag: this.highlightTag,
              className: this.highlightClass,
              ellipsis: this.snippetEllipsis,
            });
          }
        }

        let outRow: Record<string, any> = fullRow;
        if (requestedCols) {
          const trimmed: Record<string, any> = {};
          if (!requestedCols.includes(this.idField)) {
            setSafeProp(trimmed, this.idField, fullRow[this.idField]);
          }
          for (let ci = 0; ci < requestedCols.length; ci++) {
            const colName = requestedCols[ci];
            setSafeProp(trimmed, colName, fullRow[colName]);
          }
          outRow = trimmed;
        }

        hits.push({
          id: cand.pk,
          score: cand.score,
          row: outRow as T,
          highlights,
          snippets,
        });
      }

      return {
        hits,
        total,
        query: queryString,
        durationMs: performance.now() - start,
      };
    }

    throw new Error(`FTS index "${this.name}" search could not complete due to concurrent updates`);
  }

  /**
   * Re-scans the source table and atomically replaces the persisted FTS snapshot.
   */
  async rebuild(): Promise<void> {
    if (this.destroyed) {
      throw new Error(`Cannot rebuild destroyed FtsIndex "${this.name}"`);
    }
    const cols = Array.from(new Set([this.idField, ...this.fields.map((f) => f.name)]));
    let builtSnapshot!: BuiltSnapshot;
    let builtSchemaVersion = 0;
    let builtChangeCounter = 0;
    this.selfShadowWriteDepth += 1;
    try {
      await this.db.transaction(async (tx) => {
        const rows = (await tx.from(this.table).select(cols).toArray()) as DbRow[];
        const liveDocs: Array<{ pk: DbValue; pkKey: string; docLen: number; terms: Map<string, number> }> = [];
        const seenPk = new Set<string>();
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const pk = normalizeIdValue(row[this.idField], this.idColType);
          if (pk === null || pk === undefined) continue;
          const pkKey = encodeDocIdKey(pk);
          if (seenPk.has(pkKey)) continue;
          seenPk.add(pkKey);
          const { docLen, terms } = analyzeRowTerms(row, this.fields, this.analyzer);
          liveDocs.push({ pk, pkKey, docLen, terms });
        }

        const config: FtsMetaConfig = {
          name: this.name,
          table: this.table,
          idField: this.idField,
          idColType: this.idColType,
          fields: this.fields,
          k1: this.k1,
          b: this.b,
          locale: this.locale,
          fuzzy: this.fuzzy,
          prefix: this.prefix,
          matchAll: this.persistedMatchConfig.matchAll,
          combineWith: this.persistedMatchConfig.combineWith,
          minShouldMatch: this.persistedMatchConfig.minShouldMatch,
          analyzer: this.analyzer.serialized,
        };
        builtSchemaVersion = tx.getSyncState().schemaVersion;
        builtSnapshot = buildSnapshotFromCorpus(
          config,
          liveDocs,
          this.blockTargetBytes,
          builtSchemaVersion
        );
        await this._writeSnapshot(tx, builtSnapshot);
      });
      builtChangeCounter = this.db.getSyncState().changeCounter;
    } finally {
      this.selfShadowWriteDepth -= 1;
    }
    this._applySnapshot(builtSnapshot, builtSchemaVersion, builtChangeCounter);
  }

  /**
   * Merges all base blocks and pending delta entries into fresh compact blocks
   * without re-reading or re-tokenizing the source table.
   */
  async optimize(): Promise<void> {
    if (this.destroyed) {
      throw new Error(`Cannot optimize destroyed FtsIndex "${this.name}"`);
    }
    let builtSnapshot!: BuiltSnapshot;
    let builtSchemaVersion = 0;
    let builtChangeCounter = 0;
    this.selfShadowWriteDepth += 1;
    try {
      await this.db.transaction(async (tx) => {
        builtSchemaVersion = tx.getSyncState().schemaVersion;
        builtSnapshot = await this._buildMergedSnapshot(tx, [], builtSchemaVersion);
        await this._writeSnapshot(tx, builtSnapshot);
      });
      builtChangeCounter = this.db.getSyncState().changeCounter;
    } finally {
      this.selfShadowWriteDepth -= 1;
    }
    this._applySnapshot(builtSnapshot, builtSchemaVersion, builtChangeCounter);
  }

  /**
   * Returns statistics about the persisted index and its in-memory caches.
   */
  async stats(): Promise<FtsIndexStats> {
    if (this.destroyed) {
      throw new Error(`FtsIndex "${this.name}" is closed`);
    }
    await this._checkSchemaFreshness();
    await this._ensureLoaded(this.db);
    const { totalDocs, avgdl } = this.getActiveTotals();
    return {
      name: this.name,
      table: this.table,
      shadowTable: this.shadowTable,
      totalDocuments: totalDocs,
      averageDocumentLength: avgdl,
      totalTerms: this._estimateTotalTerms(),
      blockCount: this.meta?.blockCount ?? 0,
      deltaCount: this.deltaCount,
      cachedBlocks: this.blockCache.size,
    };
  }

  /**
   * Detaches all hooks and clears in-memory caches without dropping the persisted shadow table.
   */
  close(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this._detachWriteHooks();
    if (this.unsubSubscribe) {
      this.unsubSubscribe();
      this.unsubSubscribe = null;
    }
    this._releaseWriterSlot();
    this._resetMemoryState();
  }

  destroy(): void {
    this.close();
  }

  /**
   * Drops the backing `TableFlag.SYSTEM` shadow table, then detaches hooks.
   */
  async drop(): Promise<boolean> {
    const dropped = await this.db.dropTableIfExists(this.shadowTable);
    this.close();
    return dropped;
  }
}

/**
 * Creates a persisted inverted FTS index for a table, builds its initial sorted
 * binary blocks from existing rows, and attaches incremental ACID sync hooks.
 */
export async function createFtsIndex<T extends Record<string, unknown> = Record<string, unknown>>(
  db: WebDB,
  config: FtsIndexConfig<T>
): Promise<FtsIndex<T>> {
  const shadowTable = getFtsShadowTableName(config.name);
  const fields = normalizeFieldConfigs(config.fields);
  if (fields.length === 0) {
    throw new Error(`FTS index "${config.name}" must specify at least one field`);
  }

  const alreadyExists = await db.hasTable(shadowTable);
  if (alreadyExists) {
    if (config.ifNotExists) {
      return openFtsIndex<T>(db, config.name, {
        autoSync: config.autoSync,
        autoOptimizeThreshold: config.autoOptimizeThreshold,
        blockTargetBytes: config.blockTargetBytes,
        locale: config.locale,
        analyzer: config.analyzer,
        normalize: config.normalize,
        tokenize: config.tokenize,
        matchAll: config.matchAll,
        combineWith: config.combineWith,
        minShouldMatch: config.minShouldMatch,
        highlightTag: config.highlightTag,
        highlightClass: config.highlightClass,
        snippetLength: config.snippetLength,
        snippetEllipsis: config.snippetEllipsis,
      });
    }
    throw new Error(`FTS index "${config.name}" already exists`);
  }

  const tableMeta = await db.getTable(config.table);
  const idField = config.idField ?? tableMeta.primaryKey?.[0] ?? 'id';
  const idColMeta = tableMeta.getColumn(idField);
  if (!idColMeta) {
    throw new Error(`ID column "${idField}" not found on table "${config.table}"`);
  }
  for (let i = 0; i < fields.length; i++) {
    if (!tableMeta.hasColumn(fields[i].name)) {
      throw new Error(`Column "${fields[i].name}" not found on table "${config.table}"`);
    }
  }

  const analyzer = resolveAnalyzer({
    analyzer: config.analyzer,
    normalize: config.normalize,
    tokenize: config.tokenize,
    locale: config.locale,
  });

  const metaConfig: FtsMetaConfig = {
    name: config.name,
    table: tableMeta.name,
    idField,
    idColType: idColMeta.type,
    fields,
    k1: config.k1 ?? 1.2,
    b: config.b ?? 0.75,
    locale: analyzer.locale,
    fuzzy: config.fuzzy ?? false,
    prefix: config.prefix,
    matchAll: config.matchAll,
    combineWith: config.combineWith,
    minShouldMatch: config.minShouldMatch,
    analyzer: analyzer.serialized,
  };
  const blockTargetBytes = config.blockTargetBytes ?? DEFAULT_BLOCK_TARGET_BYTES;
  const selectCols = Array.from(new Set([idField, ...fields.map((f) => f.name)]));

  let builtSnapshot!: BuiltSnapshot;
  await db.transaction(async (tx) => {
    const rows = (await tx.from(tableMeta.name).select(selectCols).toArray()) as DbRow[];
    const liveDocs: Array<{ pk: DbValue; pkKey: string; docLen: number; terms: Map<string, number> }> = [];
    const seenPk = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const pk = normalizeIdValue(row[idField], idColMeta.type);
      if (pk === null || pk === undefined) continue;
      const pkKey = encodeDocIdKey(pk);
      if (seenPk.has(pkKey)) continue;
      seenPk.add(pkKey);
      const { docLen, terms } = analyzeRowTerms(row, fields, analyzer);
      liveDocs.push({ pk, pkKey, docLen, terms });
    }

    await tx.createTable(
      shadowTable,
      [
        { name: 'id', type: 'INT32', primaryKey: true },
        { name: 'kind', type: 'INT32', notNull: true },
        { name: 'data', type: 'BLOB', notNull: true },
      ],
      { system: true }
    );

    const schemaVersion = tx.getSyncState().schemaVersion;
    builtSnapshot = buildSnapshotFromCorpus(
      metaConfig,
      liveDocs,
      blockTargetBytes,
      schemaVersion
    );

    const initialRows: DbRow[] = [
      { id: ROW_ID_META, kind: KIND_META, data: builtSnapshot.metaBytes },
      { id: ROW_ID_DOCS, kind: KIND_DOCS, data: builtSnapshot.docsBytes },
      { id: ROW_ID_VOCAB, kind: KIND_VOCAB, data: builtSnapshot.vocabBytes },
      ...builtSnapshot.blocks.map((b) => ({
        id: b.blockId,
        kind: KIND_BLOCK,
        data: b.bytes,
      })),
    ];
    await tx.insertMany(shadowTable, initialRows);
  });

  pendingInitialSnapshots.set(builtSnapshot.meta, builtSnapshot);
  return new FtsIndex<T>(db, builtSnapshot.meta, {
    autoSync: config.autoSync,
    autoOptimizeThreshold: config.autoOptimizeThreshold,
    blockTargetBytes,
    locale: analyzer.locale,
    analyzer: config.analyzer,
    normalize: config.normalize,
    tokenize: config.tokenize,
    matchAll: config.matchAll,
    combineWith: config.combineWith,
    minShouldMatch: config.minShouldMatch,
    highlightTag: config.highlightTag,
    highlightClass: config.highlightClass,
    snippetLength: config.snippetLength,
    snippetEllipsis: config.snippetEllipsis,
  });
}

/**
 * Opens an existing persisted FTS index by name (or by source table name).
 * Performs zero writes so it works directly on `readOnly: true` hydrated snapshots.
 */
export async function openFtsIndex<T extends Record<string, unknown> = Record<string, unknown>>(
  db: WebDB,
  nameOrOptions: string | { name?: string; table?: string },
  options?: FtsOpenOptions
): Promise<FtsIndex<T>> {
  let targetName: string | undefined;
  if (typeof nameOrOptions === 'string') {
    targetName = nameOrOptions;
  } else if (nameOrOptions.name) {
    targetName = nameOrOptions.name;
  } else if (nameOrOptions.table) {
    const targetTableLower = nameOrOptions.table.toLowerCase();
    const all = await listFtsIndexes(db);
    const found = all.find((info) => info.table.toLowerCase() === targetTableLower);
    if (!found) {
      throw new Error(`No persisted FTS index found for table "${nameOrOptions.table}"`);
    }
    targetName = found.name;
  }

  if (!targetName) {
    throw new Error('openFtsIndex requires an index name or { table } selector');
  }

  const shadowTable = getFtsShadowTableName(targetName);
  const exists = await db.hasTable(shadowTable);
  if (!exists) {
    throw new Error(`FTS index "${targetName}" does not exist`);
  }

  const rows = (await db
    .from(shadowTable)
    .where('id', '=', ROW_ID_META)
    .toArray()) as DbRow[];
  if (rows.length === 0) {
    throw new Error(`FTS index "${targetName}" is missing metadata row`);
  }

  const meta = decodeMeta(asUint8Array(rows[0].data));
  return new FtsIndex<T>(db, meta, options);
}

/**
 * Drops a persisted FTS index's backing shadow table. Returns true if it existed.
 */
export async function dropFtsIndex(db: WebDB, name: string): Promise<boolean> {
  const shadowTable = getFtsShadowTableName(name);
  return db.dropTableIfExists(shadowTable);
}

/**
 * Lists all persisted FTS indexes stored inside the database.
 */
export async function listFtsIndexes(db: WebDB): Promise<FtsIndexInfo[]> {
  const tableNames = await db.getTableNames({ includeSystem: true });
  const infos: FtsIndexInfo[] = [];

  for (let i = 0; i < tableNames.length; i++) {
    const tableName = tableNames[i];
    if (!tableName.startsWith(FTS_SHADOW_TABLE_PREFIX)) continue;

    const rows = (await db
      .from(tableName)
      .where('id', '=', ROW_ID_META)
      .toArray()) as DbRow[];
    if (rows.length === 0) continue;

    try {
      const meta = decodeMeta(asUint8Array(rows[0].data));
      infos.push({
        name: meta.config.name,
        table: meta.config.table,
        shadowTable: tableName,
        idField: meta.config.idField,
        fields: meta.config.fields,
        totalDocuments: meta.totalDocs,
        averageDocumentLength: meta.totalDocs > 0 ? meta.totalLength / meta.totalDocs : 0,
        totalTerms: meta.totalTerms,
        blockCount: meta.blockCount,
        k1: meta.config.k1,
        b: meta.config.b,
        locale: meta.config.locale,
        fuzzy: meta.config.fuzzy,
        prefix: meta.config.prefix,
        matchAll: meta.config.matchAll,
        combineWith: meta.config.combineWith,
        minShouldMatch: meta.config.minShouldMatch,
        analyzer: meta.config.analyzer,
      });
    } catch {
      // Skip malformed non-WFTS tables sharing prefix
    }
  }

  return infos;
}
