import { describe, it, expect } from 'vitest';
import {
  ByteReader,
  ByteWriter,
  FTS_FORMAT_VERSION,
  FTS_MAGIC,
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
} from '../src/search/fts_codec.js';

describe('FTS binary codec (fts_codec.ts)', () => {
  it('round-trips varuint boundaries and rejects invalid inputs', () => {
    const values = [
      0,
      1,
      127,
      128,
      16383,
      16384,
      0x7fffffff,
      0x100000000,
      Number.MAX_SAFE_INTEGER,
    ];
    const writer = new ByteWriter();
    for (const v of values) writer.writeVarUint(v);
    const reader = new ByteReader(writer.toUint8Array());
    for (const v of values) expect(reader.readVarUint()).toBe(v);
    expect(reader.remaining).toBe(0);

    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => new ByteWriter().writeVarUint(bad)).toThrow(RangeError);
    }
  });

  it('round-trips all DbValue PK types including boolean and defensive Uint8Array copy', () => {
    const blob = new Uint8Array([0, 127, 128, 255]);
    const values: any[] = [
      null,
      0,
      -2147483648,
      2147483647,
      3.141592653589793,
      Number.MAX_SAFE_INTEGER,
      -999999999999999999999n,
      999999999999999999999n,
      '',
      'héllo 世界 🌍',
      new Uint8Array(0),
      blob,
      true,
      false,
    ];

    const writer = new ByteWriter();
    for (const v of values) writer.writeDbValue(v);
    const encoded = writer.toUint8Array();
    const reader = new ByteReader(encoded);
    const decoded = values.map(() => reader.readDbValue());

    expect(decoded).toEqual(values);
    // Verify Uint8Array is defensively copied (mutating encoded buffer does not mutate decoded)
    encoded.fill(0);
    expect(decoded[11]).toEqual(new Uint8Array([0, 127, 128, 255]));
  });

  it('round-trips UTF-8 front-coding with ASCII, diacritics, Arabic, CJK, and emoji', () => {
    const terms = [
      'alpha',
      'alpine',
      'café',
      'naïve',
      'العربية',
      'كتاب',
      '数据库',
      '检索',
      '🔥fire',
      '🚀rocket',
    ].sort();

    // Vocab
    const vBytes = encodeVocab(terms);
    expect(decodeVocab(vBytes)).toEqual(terms);

    // Block with integer & float weightedTf boundaries
    const entries = terms.map((term, i) => ({
      term,
      postings: [
        [1, 0],
        [2, 1],
        [5, 0x3fffffff],
        [10 + i, 0x40000000],
        [20 + i, 0.5],
        [30 + i, 1.75],
      ] as Array<[number, number]>,
    }));
    const bBytes = encodeBlock(entries);
    const decodedBlock = decodeBlock(bBytes);
    expect(decodedBlock.size).toBe(terms.length);
    for (const e of entries) {
      expect(decodedBlock.get(e.term)).toEqual(e.postings);
    }

    // Delta with f64 docLen and mixed terms
    const ops = [
      {
        op: 'upsert' as const,
        pk: 42n,
        docLen: 12.3456789012345,
        terms: terms.map((t, i) => [t, i % 2 === 0 ? 0.5 : i * 2] as [string, number]),
      },
      {
        op: 'delete' as const,
        pk: 'old-slug',
      },
    ];
    const dBytes = encodeDelta(ops);
    const decodedOps = decodeDelta(dBytes);
    expect(decodedOps).toEqual(ops);
  });

  it('preserves f64 docLen precision in encodeDocs/decodeDocs', () => {
    const docs = [
      { internalId: 5, pk: 'five', docLen: 0.3 + 0.3 + 0.3 },
      { internalId: 1, pk: 1, docLen: 16777217.5 },
    ];
    const decoded = decodeDocs(encodeDocs(docs));
    expect(decoded[0].internalId).toBe(1);
    expect(decoded[0].docLen).toBe(16777217.5);
    expect(decoded[1].internalId).toBe(5);
    expect(decoded[1].docLen).toBe(0.3 + 0.3 + 0.3);
  });

  it('rejects corrupt payloads, huge counts, unsorted postings, and bad headers without OOM', () => {
    // Bad magic
    expect(() => decodeMeta(new Uint8Array([0, 0, 0, 0, 1, 0]))).toThrow(/magic/i);

    // Unsupported version
    const badVer = new Uint8Array([...FTS_MAGIC, FTS_FORMAT_VERSION + 1, 0]);
    expect(() => decodeMeta(badVer)).toThrow(/version/i);

    // Malicious huge count in decodeDocs/decodeVocab/decodeBlock/decodeDelta (no OOM)
    const hugeVarint = new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f]);
    expect(() => decodeDocs(hugeVarint)).toThrow(/count|remaining/i);
    expect(() => decodeVocab(hugeVarint)).toThrow(/count|remaining/i);
    expect(() => decodeBlock(hugeVarint)).toThrow(/count|remaining/i);
    expect(() => decodeDelta(hugeVarint)).toThrow(/count|remaining/i);

    // Huge blockCount in decodeMeta
    const validMetaBytes = encodeMeta({
      config: { name: 'm', table: 't', idField: 'id', fields: [{ name: 'a' }], k1: 1.2, b: 0.75, locale: 'en', fuzzy: false },
      totalDocs: 0,
      totalLength: 0,
      nextInternalId: 1,
      blockCount: 0,
      totalTerms: 0,
      schemaVersion: 1,
      blockDir: [],
    });
    const tamperedMeta = validMetaBytes.slice();
    // Corrupt blockCount at end-8 (u32 LE)
    const dv = new DataView(tamperedMeta.buffer, tamperedMeta.byteOffset, tamperedMeta.byteLength);
    dv.setUint32(tamperedMeta.byteLength - 12, 0xffffffff, true);
    expect(() => decodeMeta(tamperedMeta)).toThrow(/count|remaining/i);

    // Truncated buffers
    expect(() => decodeMeta(validMetaBytes.subarray(0, validMetaBytes.byteLength - 2))).toThrow(/EOF/i);
    const validDocs = encodeDocs([{ internalId: 1, pk: 1, docLen: 5 }]);
    expect(() => decodeDocs(validDocs.subarray(0, validDocs.byteLength - 1))).toThrow(/EOF/i);

    // Invalid bigint string
    const badBig = new ByteWriter();
    badBig.writeU8(3);
    badBig.writeString('not-a-bigint');
    expect(() => new ByteReader(badBig.toUint8Array()).readDbValue()).toThrow(/bigint/i);

    // Unknown PK tag
    expect(() => new ByteReader(new Uint8Array([99])).readDbValue()).toThrow(/unknown PK tag/i);

    // Unknown op code in delta
    const badOp = new ByteWriter();
    badOp.writeVarUint(1);
    badOp.writeU8(9);
    badOp.writeU8(0); // padding so assertCount(opCount, 2) passes
    expect(() => decodeDelta(badOp.toUint8Array())).toThrow(/op code/i);

    // Unknown tf tag in delta
    const badTf = new ByteWriter();
    badTf.writeVarUint(1);
    badTf.writeU8(1);
    badTf.writeDbValue(1);
    badTf.writeF64(1);
    badTf.writeVarUint(1);
    badTf.writeVarUint(0);
    badTf.writeVarUint(1);
    badTf.writeU8(97);
    badTf.writeU8(9);
    expect(() => decodeDelta(badTf.toUint8Array())).toThrow(/tf tag/i);

    // shared > prevBytes.length in front-coding
    const badShared = new ByteWriter();
    badShared.writeVarUint(1);
    badShared.writeVarUint(5); // shared=5 with empty prevBytes
    badShared.writeVarUint(0);
    expect(() => decodeVocab(badShared.toUint8Array())).toThrow(/shared prefix/i);

    // >8 continuation bytes in varuint
    const tooLongVarint = new Uint8Array([0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80]);
    expect(() => new ByteReader(tooLongVarint).readVarUint()).toThrow(/varuint/i);

    // Unsorted docId in encodeBlock
    expect(() =>
      encodeBlock([{ term: 'a', postings: [[5, 1], [3, 1]] }])
    ).toThrow(RangeError);
  });
});
