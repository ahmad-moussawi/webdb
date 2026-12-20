/**
 * @file Zero-dependency binary codec for persisted WebDB FTS shadow tables.
 * Stores metadata, document directory, front-coded vocabulary, sorted term-posting
 * blocks (SSTables), and incremental delta-log entries as compact BLOB payloads.
 */

import type { DataType, DbValue } from '@ahmadmoussawi/webdb';
import type {
  QueryCombineMode,
  SearchFieldConfig,
  SerializedAnalyzerConfig,
} from './primitives.ts';

export const FTS_MAGIC = [0x57, 0x46, 0x54, 0x53] as const; // "WFTS"
export const FTS_FORMAT_VERSION = 1;

export const ROW_ID_META = 0;
export const ROW_ID_DOCS = 1;
export const ROW_ID_VOCAB = 2;
export const ROW_ID_BLOCK_BASE = 100;
export const ROW_ID_DELTA_BASE = 1_000_000;

export const KIND_META = 1;
export const KIND_DOCS = 2;
export const KIND_VOCAB = 3;
export const KIND_BLOCK = 4;
export const KIND_DELTA = 5;

export interface FtsBlockDirEntry {
  blockId: number;
  firstTerm: string;
  lastTerm: string;
  termCount: number;
}

export interface FtsMetaConfig {
  name: string;
  table: string;
  idField: string;
  idColType?: DataType;
  fields: SearchFieldConfig[];
  k1: number;
  b: number;
  locale: string;
  fuzzy: boolean;
  prefix?: boolean;
  matchAll?: boolean;
  combineWith?: QueryCombineMode;
  minShouldMatch?: number | string;
  analyzer?: SerializedAnalyzerConfig;
}

export interface FtsMetaRecord {
  config: FtsMetaConfig;
  totalDocs: number;
  totalLength: number;
  nextInternalId: number;
  blockCount: number;
  totalTerms: number;
  schemaVersion: number;
  blockDir: FtsBlockDirEntry[];
}

export interface FtsDocRecord {
  internalId: number;
  pk: DbValue;
  docLen: number;
}

export interface FtsTermPosting {
  term: string;
  postings: Array<[docId: number, weightedTf: number]>;
}

export type FtsDeltaOp =
  | {
      op: 'upsert';
      pk: DbValue;
      docLen: number;
      terms: Array<[term: string, weightedTf: number]>;
    }
  | {
      op: 'delete';
      pk: DbValue;
    };

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// ============================================================================
// Growable ByteWriter & Bounds-Checked ByteReader
// ============================================================================

export class ByteWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCapacity = 256) {
    this.buf = new Uint8Array(Math.max(16, initialCapacity));
    this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
  }

  get length(): number {
    return this.pos;
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
  }

  writeU8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  writeU16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, v, true);
    this.pos += 2;
  }

  writeI32(v: number): void {
    this.ensure(4);
    this.view.setInt32(this.pos, v, true);
    this.pos += 4;
  }

  writeU32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  writeF32(v: number): void {
    this.ensure(4);
    this.view.setFloat32(this.pos, v, true);
    this.pos += 4;
  }

  writeF64(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  writeBytes(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    this.ensure(bytes.byteLength);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.byteLength;
  }

  writeVarUint(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`Invalid varuint value: ${value}`);
    }
    let v = value;
    while (v >= 0x80) {
      this.writeU8((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    this.writeU8(v);
  }

  writeString(str: string): void {
    const bytes = textEncoder.encode(str);
    this.writeVarUint(bytes.byteLength);
    this.writeBytes(bytes);
  }

  writeDbValue(val: DbValue): void {
    if (val === null || val === undefined) {
      this.writeU8(0);
      return;
    }
    if (typeof val === 'number') {
      if (Number.isInteger(val) && val >= -2147483648 && val <= 2147483647) {
        this.writeU8(1);
        this.writeI32(val);
      } else {
        this.writeU8(2);
        this.writeF64(val);
      }
      return;
    }
    if (typeof val === 'bigint') {
      this.writeU8(3);
      this.writeString(val.toString(10));
      return;
    }
    if (typeof val === 'string') {
      this.writeU8(4);
      this.writeString(val);
      return;
    }
    if (val instanceof Uint8Array) {
      this.writeU8(5);
      this.writeVarUint(val.byteLength);
      this.writeBytes(val);
      return;
    }
    if (typeof val === 'boolean') {
      this.writeU8(6);
      this.writeU8(val ? 1 : 0);
      return;
    }
    throw new TypeError(`Unsupported FTS primary key type: ${typeof val}`);
  }

  toUint8Array(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

export class ByteReader {
  private readonly buf: Uint8Array;
  private readonly view: DataView;
  private pos = 0;

  constructor(bytes: Uint8Array) {
    this.buf = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.buf.byteLength - this.pos;
  }

  assertCount(count: number, minBytesPerItem: number = 1): void {
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      count * minBytesPerItem > this.remaining
    ) {
      throw new Error(
        `Corrupt FTS binary payload: count ${count} exceeds remaining ${this.remaining} bytes`
      );
    }
  }

  private ensure(len: number): void {
    if (len < 0 || this.pos + len > this.buf.byteLength) {
      throw new Error(`Corrupt FTS binary payload: unexpected EOF at offset ${this.pos} (need ${len} bytes, total ${this.buf.byteLength})`);
    }
  }

  readU8(): number {
    this.ensure(1);
    return this.buf[this.pos++];
  }

  readU16(): number {
    this.ensure(2);
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  readI32(): number {
    this.ensure(4);
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readU32(): number {
    this.ensure(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readF32(): number {
    this.ensure(4);
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readF64(): number {
    this.ensure(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  readBytes(len: number): Uint8Array {
    this.ensure(len);
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  readVarUint(): number {
    let result = 0;
    let multiplier = 1;
    for (let i = 0; i < 8; i++) {
      const byte = this.readU8();
      result += (byte & 0x7f) * multiplier;
      if ((byte & 0x80) === 0) {
        if (!Number.isSafeInteger(result)) {
          throw new Error('Corrupt FTS binary payload: varuint overflow');
        }
        return result;
      }
      multiplier *= 128;
    }
    throw new Error('Corrupt FTS binary payload: varuint too long');
  }

  readString(): string {
    const len = this.readVarUint();
    const bytes = this.readBytes(len);
    return textDecoder.decode(bytes);
  }

  readDbValue(): DbValue {
    const tag = this.readU8();
    switch (tag) {
      case 0:
        return null;
      case 1:
        return this.readI32();
      case 2:
        return this.readF64();
      case 3: {
        const str = this.readString();
        try {
          return BigInt(str);
        } catch {
          throw new Error(`Corrupt FTS binary payload: invalid bigint "${str}"`);
        }
      }
      case 4:
        return this.readString();
      case 5: {
        const len = this.readVarUint();
        return this.readBytes(len).slice();
      }
      case 6:
        return (this.readU8() !== 0) as unknown as DbValue;
      default:
        throw new Error(`Corrupt FTS binary payload: unknown PK tag ${tag}`);
    }
  }
}

// ============================================================================
// Front-Coded Sorted Term Helpers
// ============================================================================

function sharedPrefixLength(a: Uint8Array, b: Uint8Array): number {
  const max = Math.min(a.byteLength, b.byteLength);
  let i = 0;
  while (i < max && a[i] === b[i]) {
    i++;
  }
  return i;
}

function writeFrontCodedTerm(
  writer: ByteWriter,
  prevBytes: Uint8Array,
  currBytes: Uint8Array
): void {
  const shared = sharedPrefixLength(prevBytes, currBytes);
  writer.writeVarUint(shared);
  writer.writeVarUint(currBytes.byteLength - shared);
  writer.writeBytes(currBytes.subarray(shared));
}

function readFrontCodedTermBytes(
  reader: ByteReader,
  prevBytes: Uint8Array
): Uint8Array {
  const shared = reader.readVarUint();
  const suffixLen = reader.readVarUint();
  if (shared > prevBytes.byteLength) {
    throw new Error(
      `Corrupt FTS binary payload: front-code shared prefix ${shared} exceeds previous term length ${prevBytes.byteLength}`
    );
  }
  const suffix = reader.readBytes(suffixLen);
  const out = new Uint8Array(shared + suffixLen);
  if (shared > 0) {
    out.set(prevBytes.subarray(0, shared), 0);
  }
  if (suffixLen > 0) {
    out.set(suffix, shared);
  }
  return out;
}

function writeWeightedTf(writer: ByteWriter, weightedTf: number): void {
  if (
    Number.isInteger(weightedTf) &&
    weightedTf >= 0 &&
    weightedTf <= 0x3fffffff
  ) {
    writer.writeU8(0);
    writer.writeVarUint(weightedTf);
  } else {
    writer.writeU8(1);
    writer.writeF32(weightedTf);
  }
}

function readWeightedTf(reader: ByteReader): number {
  const tag = reader.readU8();
  if (tag === 0) return reader.readVarUint();
  if (tag === 1) return reader.readF32();
  throw new Error(`Corrupt FTS binary payload: unknown tf tag ${tag}`);
}

// ============================================================================
// Row Encoders & Decoders
// ============================================================================

/**
 * Encodes FTS index metadata and block directory (row id = 0).
 */
export function encodeMeta(meta: FtsMetaRecord): Uint8Array {
  const writer = new ByteWriter(512);
  for (let i = 0; i < FTS_MAGIC.length; i++) {
    writer.writeU8(FTS_MAGIC[i]);
  }
  writer.writeU16(FTS_FORMAT_VERSION);
  writer.writeString(JSON.stringify(meta.config));
  writer.writeU32(meta.totalDocs);
  writer.writeF64(meta.totalLength);
  writer.writeU32(meta.nextInternalId);
  writer.writeU32(meta.blockDir.length);
  writer.writeU32(meta.totalTerms);
  writer.writeU32(meta.schemaVersion);

  for (let i = 0; i < meta.blockDir.length; i++) {
    const entry = meta.blockDir[i];
    writer.writeU32(entry.blockId);
    writer.writeString(entry.firstTerm);
    writer.writeString(entry.lastTerm);
    writer.writeU32(entry.termCount);
  }

  return writer.toUint8Array();
}

/**
 * Decodes FTS index metadata and block directory (row id = 0).
 */
export function decodeMeta(bytes: Uint8Array): FtsMetaRecord {
  const reader = new ByteReader(bytes);
  for (let i = 0; i < FTS_MAGIC.length; i++) {
    if (reader.readU8() !== FTS_MAGIC[i]) {
      throw new Error('Corrupt FTS metadata: magic bytes mismatch');
    }
  }
  const version = reader.readU16();
  if (version !== FTS_FORMAT_VERSION) {
    throw new Error(`Unsupported FTS format version: ${version} (expected ${FTS_FORMAT_VERSION})`);
  }
  const config = JSON.parse(reader.readString()) as FtsMetaConfig;
  const totalDocs = reader.readU32();
  const totalLength = reader.readF64();
  const nextInternalId = reader.readU32();
  const blockCount = reader.readU32();
  const totalTerms = reader.readU32();
  const schemaVersion = reader.readU32();

  reader.assertCount(blockCount, 10);
  const blockDir: FtsBlockDirEntry[] = new Array(blockCount);
  for (let i = 0; i < blockCount; i++) {
    const blockId = reader.readU32();
    const firstTerm = reader.readString();
    const lastTerm = reader.readString();
    const termCount = reader.readU32();
    blockDir[i] = { blockId, firstTerm, lastTerm, termCount };
  }

  return {
    config,
    totalDocs,
    totalLength,
    nextInternalId,
    blockCount,
    totalTerms,
    schemaVersion,
    blockDir,
  };
}

/**
 * Encodes base document directory mapping internal doc IDs to source PKs and doc lengths (row id = 1).
 */
export function encodeDocs(docs: FtsDocRecord[]): Uint8Array {
  const sorted = [...docs].sort((a, b) => a.internalId - b.internalId);
  const writer = new ByteWriter(Math.max(64, sorted.length * 16));
  writer.writeVarUint(sorted.length);

  let prevId = 0;
  for (let i = 0; i < sorted.length; i++) {
    const doc = sorted[i];
    const delta = doc.internalId - prevId;
    writer.writeVarUint(delta);
    writer.writeDbValue(doc.pk);
    writer.writeF64(doc.docLen);
    prevId = doc.internalId;
  }

  return writer.toUint8Array();
}

/**
 * Decodes base document directory (row id = 1).
 */
export function decodeDocs(bytes: Uint8Array): FtsDocRecord[] {
  const reader = new ByteReader(bytes);
  const count = reader.readVarUint();
  reader.assertCount(count, 10);
  const docs: FtsDocRecord[] = new Array(count);

  let prevId = 0;
  for (let i = 0; i < count; i++) {
    const delta = reader.readVarUint();
    const internalId = prevId + delta;
    const pk = reader.readDbValue();
    const docLen = reader.readF64();
    docs[i] = { internalId, pk, docLen };
    prevId = internalId;
  }

  return docs;
}

/**
 * Encodes lexicographically sorted vocabulary using UTF-8 front-coding (row id = 2).
 */
export function encodeVocab(sortedTerms: string[]): Uint8Array {
  const writer = new ByteWriter(Math.max(64, sortedTerms.length * 6));
  writer.writeVarUint(sortedTerms.length);

  let prevBytes: Uint8Array = new Uint8Array(0);
  for (let i = 0; i < sortedTerms.length; i++) {
    const currBytes = textEncoder.encode(sortedTerms[i]);
    writeFrontCodedTerm(writer, prevBytes, currBytes);
    prevBytes = currBytes;
  }

  return writer.toUint8Array();
}

/**
 * Decodes front-coded sorted vocabulary (row id = 2).
 */
export function decodeVocab(bytes: Uint8Array): string[] {
  const reader = new ByteReader(bytes);
  const count = reader.readVarUint();
  reader.assertCount(count, 2);
  const terms: string[] = new Array(count);

  let prevBytes: Uint8Array = new Uint8Array(0);
  for (let i = 0; i < count; i++) {
    const currBytes = readFrontCodedTermBytes(reader, prevBytes);
    terms[i] = textDecoder.decode(currBytes);
    prevBytes = currBytes;
  }

  return terms;
}

/**
 * Encodes a sorted term-posting block (row id = ROW_ID_BLOCK_BASE + blockIdx).
 */
export function encodeBlock(entries: FtsTermPosting[]): Uint8Array {
  const writer = new ByteWriter(Math.max(128, entries.length * 16));
  writer.writeVarUint(entries.length);

  let prevBytes: Uint8Array = new Uint8Array(0);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const currBytes = textEncoder.encode(entry.term);
    writeFrontCodedTerm(writer, prevBytes, currBytes);
    prevBytes = currBytes;

    const postings = entry.postings;
    writer.writeVarUint(postings.length);

    let prevDocId = 0;
    for (let j = 0; j < postings.length; j++) {
      const [docId, weightedTf] = postings[j];
      const delta = docId - prevDocId;
      if (delta < 0) {
        throw new RangeError(`FTS block postings must be sorted by docId ascending (got ${docId} after ${prevDocId})`);
      }
      if (
        Number.isInteger(weightedTf) &&
        weightedTf >= 0 &&
        weightedTf <= 0x3fffffff
      ) {
        // Avoid 32-bit bitwise shift overflow when delta >= 2^30
        writer.writeVarUint(delta * 2);
        writer.writeVarUint(weightedTf);
      } else {
        writer.writeVarUint(delta * 2 + 1);
        writer.writeF32(weightedTf);
      }
      prevDocId = docId;
    }
  }

  return writer.toUint8Array();
}

/**
 * Decodes a sorted term-posting block into a Map<term, [docId, weightedTf][]>.
 */
export function decodeBlock(
  bytes: Uint8Array
): Map<string, Array<[docId: number, weightedTf: number]>> {
  const reader = new ByteReader(bytes);
  const termCount = reader.readVarUint();
  reader.assertCount(termCount, 3);
  const blockMap = new Map<string, Array<[docId: number, weightedTf: number]>>();

  let prevBytes: Uint8Array = new Uint8Array(0);
  for (let i = 0; i < termCount; i++) {
    const currBytes = readFrontCodedTermBytes(reader, prevBytes);
    const term = textDecoder.decode(currBytes);
    prevBytes = currBytes;

    const postingCount = reader.readVarUint();
    reader.assertCount(postingCount, 2);
    const postings: Array<[docId: number, weightedTf: number]> = new Array(postingCount);
    let prevDocId = 0;
    for (let j = 0; j < postingCount; j++) {
      const tag = reader.readVarUint();
      const isFloat = (tag % 2) === 1;
      const delta = Math.floor(tag / 2);
      const docId = prevDocId + delta;
      const weightedTf = isFloat ? reader.readF32() : reader.readVarUint();
      postings[j] = [docId, weightedTf];
      prevDocId = docId;
    }

    blockMap.set(term, postings);
  }

  return blockMap;
}

/**
 * Encodes an incremental delta-log batch (row id >= ROW_ID_DELTA_BASE).
 */
export function encodeDelta(ops: FtsDeltaOp[]): Uint8Array {
  const writer = new ByteWriter(Math.max(64, ops.length * 32));
  writer.writeVarUint(ops.length);

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.op === 'upsert') {
      writer.writeU8(1);
      writer.writeDbValue(op.pk);
      writer.writeF64(op.docLen);
      const sortedTerms = [...op.terms].sort((a, b) =>
        a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0
      );
      writer.writeVarUint(sortedTerms.length);
      let prevBytes: Uint8Array = new Uint8Array(0);
      for (let t = 0; t < sortedTerms.length; t++) {
        const [term, wtf] = sortedTerms[t];
        const currBytes = textEncoder.encode(term);
        writeFrontCodedTerm(writer, prevBytes, currBytes);
        writeWeightedTf(writer, wtf);
        prevBytes = currBytes;
      }
    } else {
      writer.writeU8(2);
      writer.writeDbValue(op.pk);
    }
  }

  return writer.toUint8Array();
}

/**
 * Decodes an incremental delta-log batch.
 */
export function decodeDelta(bytes: Uint8Array): FtsDeltaOp[] {
  const reader = new ByteReader(bytes);
  const opCount = reader.readVarUint();
  reader.assertCount(opCount, 2);
  const ops: FtsDeltaOp[] = new Array(opCount);

  for (let i = 0; i < opCount; i++) {
    const opCode = reader.readU8();
    if (opCode === 1) {
      const pk = reader.readDbValue();
      const docLen = reader.readF64();
      const termCount = reader.readVarUint();
      reader.assertCount(termCount, 4);
      const terms: Array<[term: string, weightedTf: number]> = new Array(termCount);
      let prevBytes: Uint8Array = new Uint8Array(0);
      for (let t = 0; t < termCount; t++) {
        const currBytes = readFrontCodedTermBytes(reader, prevBytes);
        const term = textDecoder.decode(currBytes);
        const wtf = readWeightedTf(reader);
        terms[t] = [term, wtf];
        prevBytes = currBytes;
      }
      ops[i] = { op: 'upsert', pk, docLen, terms };
    } else if (opCode === 2) {
      const pk = reader.readDbValue();
      ops[i] = { op: 'delete', pk };
    } else {
      throw new Error(`Corrupt FTS delta payload: unknown op code ${opCode}`);
    }
  }

  return ops;
}
