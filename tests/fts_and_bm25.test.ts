import { describe, it, expect, vi, afterEach } from 'vitest';
import { WebDB, DataType, TableFlag } from '@ahmadmoussawi/webdb';
import {
  BM25Index,
  FtsIndex,
  FTS_SHADOW_TABLE_PREFIX,
  SearchIndex,
  createFtsIndex,
  createSearchIndex,
  dropFtsIndex,
  getFtsShadowTableName,
  listFtsIndexes,
  openFtsIndex,
} from '@ahmadmoussawi/webdb/search';
import { MemoryStorage } from '@ahmadmoussawi/webdb/storage/memory';
import { testEngine } from './helpers/test_engine.js';

const openDbs: WebDB[] = [];

async function openTestDb(
  name: string = `fts_test_${Math.random().toString(36).slice(2)}`,
  options?: { storage?: MemoryStorage; initialData?: Uint8Array; readOnly?: boolean; crossTabSync?: boolean }
): Promise<WebDB> {
  const storage = options?.storage ?? new MemoryStorage();
  if (options?.readOnly && options?.initialData) {
    // Hydrate into backing storage first, then reopen strictly readOnly (matches static read-only VFS)
    const loader = await WebDB.open({
      name,
      engine: testEngine(),
      storage,
      initialData: options.initialData,
      crossTabSync: false,
    });
    await loader.close();
    (storage as any).readOnly = true;
    const db = await WebDB.open({
      name,
      engine: testEngine(),
      storage,
      crossTabSync: options?.crossTabSync ?? false,
    });
    openDbs.push(db);
    return db;
  }
  if (options?.readOnly) {
    (storage as any).readOnly = true;
  }
  const db = await WebDB.open({
    name,
    engine: testEngine(),
    storage,
    initialData: options?.initialData,
    crossTabSync: options?.crossTabSync ?? false,
  });
  openDbs.push(db);
  return db;
}

afterEach(async () => {
  while (openDbs.length > 0) {
    const db = openDbs.pop()!;
    await db.close().catch(() => {});
  }
});

describe('System tables (TableFlag.SYSTEM)', () => {
  it('hides system tables from listTables/getTableNames by default and preserves them in export/compact', async () => {
    const db = await openTestDb();
    await db.createTable('docs', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
    ]);
    await db.createTable(
      '_sys_meta',
      [
        { name: 'k', type: 'TEXT', primaryKey: true },
        { name: 'v', type: 'TEXT' },
      ],
      { system: true }
    );
    await db.insert('docs', { id: 1, title: 'alpha' });
    await db.insert('_sys_meta', { k: 'ver', v: '1' });

    expect(await db.getTableNames()).toEqual(['docs']);
    expect((await db.listTables()).map((t) => t.name)).toEqual(['docs']);

    const allNames = await db.getTableNames({ includeSystem: true });
    expect(allNames).toContain('docs');
    expect(allNames).toContain('_sys_meta');

    const sysMeta = await db.getTable('_sys_meta');
    expect((sysMeta.flags & TableFlag.SYSTEM) !== 0).toBe(true);
    expect(await db.hasTable('_sys_meta')).toBe(true);

    // Compact preserves system table & its flag
    await db.compact();
    expect(await db.getTableNames()).toEqual(['docs']);
    expect(await db.getTableNames({ includeSystem: true })).toContain('_sys_meta');
    expect(await db.from('_sys_meta').toArray()).toEqual([{ k: 'ver', v: '1' }]);

    // Export / import preserves system table & flag
    const snapshot = await db.exportBinary();
    const db2 = await openTestDb(undefined, { initialData: snapshot });
    expect(await db2.getTableNames()).toEqual(['docs']);
    expect(await db2.getTableNames({ includeSystem: true })).toContain('_sys_meta');
    expect(await db2.from('_sys_meta').toArray()).toEqual([{ k: 'ver', v: '1' }]);
  });

  it('includes overflow catalog tables (>16 tables) when listing tables', async () => {
    const db = await openTestDb();
    for (let i = 0; i < 18; i++) {
      await db.createTable(`t_${i}`, [{ name: 'id', type: 'INT32', primaryKey: true }]);
    }
    await db.createTable('_sys_extra', [{ name: 'id', type: 'INT32', primaryKey: true }], { system: true });

    const visible = await db.getTableNames();
    expect(visible.length).toBe(18);
    expect(visible).not.toContain('_sys_extra');

    const withSys = await db.getTableNames({ includeSystem: true });
    expect(withSys.length).toBe(19);
    expect(withSys).toContain('_sys_extra');
  });
});

describe('Inverted-index BM25Index', () => {
  const sampleDocs = [
    { id: 1, title: 'Getting started with WebDB', body: 'WebDB is a fast relational browser database engine.' },
    { id: 2, title: 'Persistent storage with IndexedDB', body: 'IndexedDB stores pages reliably offline in every browser.' },
    { id: 3, title: 'OPFS high performance', body: 'Origin Private File System gives dedicated workers fast writes.' },
    { id: 4, title: 'Database indexing guide', body: 'B-tree indexes speed up range and point lookups.' },
  ];

  it('matches Robertson-Sparck Jones BM25 scoring formula and field weighting', () => {
    const bm25 = new BM25Index({
      fields: [
        { name: 'title', weight: 5, highlight: true },
        { name: 'body', weight: 1, snippet: true },
      ],
      idField: 'id',
      k1: 1.2,
      b: 0.75,
    });
    bm25.addDocuments(sampleDocs);

    const res = bm25.search('database');
    expect(res.total).toBe(2);
    // Title hit (weight 5) in doc 4 should outrank body hit (weight 1) in doc 1
    expect(res.hits[0].id).toBe(4);
    expect(res.hits[1].id).toBe(1);

    // Verify exact IDF & score parity with manual computation for doc 4
    const N = 4;
    const n = 2;
    const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
    expect(bm25.idf('database')).toBeCloseTo(idf, 10);
    expect(res.hits[0].score).toBeCloseTo(bm25.score(3, ['database']), 10);
    expect(res.hits[0].highlights.title).toContain('<mark>Database</mark>');
  });

  it('supports exact, prefix, and fuzzy (1-edit, 2-edit, transposition) with per-query overrides', () => {
    const bm25 = new BM25Index({
      fields: ['title', 'body'],
      idField: 'id',
      fuzzy: true,
    });
    bm25.addDocuments(sampleDocs);

    // Transposition (1 edit): "databaes" -> "database"
    const typo1 = bm25.search('databaes');
    expect(typo1.hits.map((h) => h.id)).toEqual(expect.arrayContaining([1, 4]));

    // 2 edits on long term: "realtinoal" -> "relational"
    const typo2 = bm25.search('realtinoal');
    expect(typo2.hits.map((h) => h.id)).toContain(1);

    // Prefix: "persis" -> "persistent"
    const pref = bm25.search('persis', { fuzzy: false, prefix: true });
    expect(pref.hits.map((h) => h.id)).toEqual([2]);

    // Override fuzzy=false disables fuzzy & prefix matching
    const exactOnly = bm25.search('databaes', { fuzzy: false });
    expect(exactOnly.total).toBe(0);
  });

  it('supports pagination (offset/limit) and threshold while reporting exact total', () => {
    const bm25 = new BM25Index({
      fields: ['title', 'body'],
      idField: 'id',
    });
    bm25.addDocuments(sampleDocs);

    const all = bm25.search('browser database fast');
    expect(all.total).toBe(4);

    const page = bm25.search('browser database fast', { offset: 1, limit: 1 });
    expect(page.total).toBe(4);
    expect(page.hits.length).toBe(1);
    expect(page.hits[0].id).toBe(all.hits[1].id);

    const thresh = bm25.search('browser database fast', { threshold: all.hits[0].score - 1e-9 });
    expect(thresh.total).toBe(1);
    expect(thresh.hits[0].id).toBe(all.hits[0].id);
  });

  it('supports incremental add/upsert, update, remove, hasDocument, and clear without double counting', () => {
    const bm25 = new BM25Index({
      fields: ['title', 'body'],
      idField: 'id',
    });
    bm25.addDocuments(sampleDocs);
    expect(bm25.totalDocuments).toBe(4);
    expect(bm25.hasDocument(2)).toBe(true);

    // Duplicate ID upsert replaces old entry and updates df/totalDocuments
    bm25.addDocument({ id: 2, title: 'Quantum computing', body: 'Qubits and entanglement' });
    expect(bm25.totalDocuments).toBe(4);
    expect(bm25.search('indexeddb').total).toBe(0);
    expect(bm25.search('quantum').hits.map((h) => h.id)).toEqual([2]);

    // updateDocument
    bm25.updateDocument({ id: 2, title: 'Rust WebAssembly', body: 'Systems programming' });
    expect(bm25.search('quantum').total).toBe(0);
    expect(bm25.search('webassembly').hits.map((h) => h.id)).toEqual([2]);

    // removeDocument
    expect(bm25.removeDocument(2)).toBe(true);
    expect(bm25.removeDocument(999)).toBe(false);
    expect(bm25.hasDocument(2)).toBe(false);
    expect(bm25.totalDocuments).toBe(3);
    expect(bm25.search('webassembly').total).toBe(0);

    // clear
    bm25.clear();
    expect(bm25.totalDocuments).toBe(0);
    expect(bm25.averageDocumentLength).toBe(0);
    expect(bm25.search('database').total).toBe(0);
  });

  it('distinguishes non-numeric ID types (string, bigint, Uint8Array) and handles empty/punctuation docs', () => {
    const bm25 = new BM25Index<any>({
      fields: ['text'],
      idField: 'id',
    });
    const blobId = new Uint8Array([1, 2, 3, 4]);
    bm25.addDocuments([
      { id: '1', text: 'string identifier alpha' },
      { id: 1, text: 'number identifier beta' },
      { id: 1n, text: 'bigint identifier gamma' },
      { id: blobId, text: 'blob identifier delta' },
      { id: 2, text: '   !!! ...   ' },
      { id: 3, text: null },
    ]);

    expect(bm25.totalDocuments).toBe(6);
    expect(bm25.search('alpha').hits[0].id).toBe('1');
    expect(bm25.search('beta').hits[0].id).toBe(1);
    expect(bm25.search('gamma').hits[0].id).toBe(1n);
    expect(bm25.search('delta').hits[0].id).toEqual(blobId);
    expect(bm25.removeDocument('1')).toBe(true);
    expect(bm25.hasDocument(1)).toBe(true);
    expect(bm25.hasDocument(1n)).toBe(true);
    expect(bm25.hasDocument(blobId)).toBe(true);
  });
});

describe('SearchIndex cached BM25 mode', () => {
  it('caches BM25Index across searches and incrementally syncs insert/update/delete/upsert/rollback', async () => {
    const db = await openTestDb();
    await db.createTable('articles', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
      { name: 'category', type: 'TEXT' },
    ]);
    await db.insertMany('articles', [
      { id: 1, title: 'WebDB Guide', body: 'Fast browser relational database', category: 'guide' },
      { id: 2, title: 'OPFS Engine', body: 'High throughput storage workers', category: 'storage' },
    ]);

    const idx = createSearchIndex(db, {
      table: 'articles',
      fields: [
        { name: 'title', weight: 5, highlight: true },
        { name: 'body', weight: 1, snippet: true },
      ],
      algorithm: 'bm25',
    });

    const buildSpy = vi.spyOn(idx, 'buildBM25Index');

    // First search builds cache once
    const r1 = await idx.search('database');
    expect(r1.hits.map((h) => h.id)).toEqual([1]);
    expect(buildSpy).toHaveBeenCalledTimes(1);

    // Second search reuses cached index (no rebuild!)
    const r2 = await idx.search('storage');
    expect(r2.hits.map((h) => h.id)).toEqual([2]);
    expect(buildSpy).toHaveBeenCalledTimes(1);

    // Insert syncs incrementally
    await db.insert('articles', { id: 3, title: 'SQLite Comparison', body: 'Comparing database engines', category: 'guide' });
    const r3 = await idx.search('sqlite');
    expect(r3.hits.map((h) => h.id)).toEqual([3]);
    expect(buildSpy).toHaveBeenCalledTimes(1);

    // Update indexed column syncs incrementally
    await db.update('articles', 3, { title: 'Postgres Comparison' });
    expect((await idx.search('sqlite')).total).toBe(0);
    expect((await idx.search('postgres')).hits.map((h) => h.id)).toEqual([3]);
    expect(buildSpy).toHaveBeenCalledTimes(1);

    // Update PK syncs incrementally
    await db.update('articles', 3, { id: 30 });
    expect((await idx.search('postgres')).hits.map((h) => h.id)).toEqual([30]);
    expect(buildSpy).toHaveBeenCalledTimes(1);

    // Upsert syncs incrementally
    await db.upsert('articles', { id: 30, title: 'DuckDB Analytics', body: 'OLAP engine' });
    expect((await idx.search('postgres')).total).toBe(0);
    expect((await idx.search('duckdb')).hits.map((h) => h.id)).toEqual([30]);

    // Delete syncs incrementally
    await db.delete('articles', 30);
    expect((await idx.search('duckdb')).total).toBe(0);
    expect(buildSpy).toHaveBeenCalledTimes(1);

    // Rolled-back transaction must NOT pollute cache
    await expect(
      db.transaction(async (tx) => {
        await tx.insert('articles', { id: 99, title: 'Ghost Document', body: 'Should rollback', category: 'guide' });
        throw new Error('abort');
      })
    ).rejects.toThrow('abort');
    expect((await idx.search('ghost')).total).toBe(0);

    // Relational filter + offset/limit without rebuild
    const filtered = await idx.search('database storage', {
      filter: (qb) => qb.where('category', '=', 'guide'),
      limit: 1,
      offset: 0,
    });
    expect(filtered.hits.map((h) => h.id)).toEqual([1]);
    expect(filtered.total).toBe(1);
    expect(buildSpy).toHaveBeenCalledTimes(1);

    // alterTable invalidates cache and triggers rebuild on next search
    await db.addColumn('articles', { name: 'views', type: 'INT32' });
    const afterAlter = await idx.search('database');
    expect(afterAlter.hits.map((h) => h.id)).toEqual([1]);
    expect(buildSpy).toHaveBeenCalledTimes(2);

    // compact invalidates cache and triggers rebuild on next search
    await db.compact();
    const afterCompact = await idx.search('storage');
    expect(afterCompact.hits.map((h) => h.id)).toEqual([2]);
    expect(buildSpy).toHaveBeenCalledTimes(3);

    // importBinary invalidates cache and triggers rebuild on next search
    const snap = await db.exportBinary();
    await db.importBinary(snap);
    const afterImport = await idx.search('database');
    expect(afterImport.hits.map((h) => h.id)).toEqual([1]);
    expect(buildSpy).toHaveBeenCalledTimes(4);

    // destroy detaches subscription cleanly
    idx.destroy();
    await db.insert('articles', { id: 100, title: 'After Destroy', body: 'new doc', category: 'guide' });
    const afterDestroy = await idx.search('destroy');
    expect(afterDestroy.hits.map((h) => h.id)).toEqual([100]);
    expect(buildSpy).toHaveBeenCalledTimes(5);
    idx.destroy();
  });
});

describe('Persisted FtsIndex', () => {
  it('supports createFtsIndex, openFtsIndex, listFtsIndexes, dropFtsIndex, and validation errors', async () => {
    const db = await openTestDb();
    await db.createTable('notes', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
    ]);

    // Validation errors
    await expect(
      createFtsIndex(db, { name: 'bad-name!', table: 'notes', fields: ['title'] })
    ).rejects.toThrow();
    await expect(
      createFtsIndex(db, { name: 'a'.repeat(60), table: 'notes', fields: ['title'] })
    ).rejects.toThrow();
    await expect(
      createFtsIndex(db, { name: 'missing_col', table: 'notes', fields: ['nope'] })
    ).rejects.toThrow();

    // Empty table creation succeeds
    const fts = await createFtsIndex(db, {
      name: 'notes_idx',
      table: 'notes',
      fields: [{ name: 'title', weight: 4, highlight: true }, { name: 'body', weight: 1, snippet: true }],
    });
    expect(fts.shadowTable).toBe(`${FTS_SHADOW_TABLE_PREFIX}notes_idx`);
    expect(await db.getTableNames()).toEqual(['notes']);
    expect(await db.getTableNames({ includeSystem: true })).toContain(fts.shadowTable);

    // Duplicate throws unless ifNotExists
    await expect(
      createFtsIndex(db, { name: 'notes_idx', table: 'notes', fields: ['title'] })
    ).rejects.toThrow(/already exists/i);
    const reopenedViaIfNotExists = await createFtsIndex(db, {
      name: 'notes_idx',
      table: 'notes',
      fields: ['title'],
      ifNotExists: true,
    });
    reopenedViaIfNotExists.close();

    // Empty search returns empty
    expect((await fts.search('anything')).total).toBe(0);

    // listFtsIndexes & openFtsIndex by table
    const list = await listFtsIndexes(db);
    expect(list.length).toBe(1);
    expect(list[0].name).toBe('notes_idx');
    expect(list[0].table).toBe('notes');

    const byTable = await openFtsIndex(db, { table: 'notes' });
    byTable.close();

    // Drop
    fts.close();
    expect(await dropFtsIndex(db, 'notes_idx')).toBe(true);
    expect(await dropFtsIndex(db, 'notes_idx')).toBe(false);
    expect(await listFtsIndexes(db)).toEqual([]);
  });

  it('hydrates read-only snapshots with lazy block loading and overflowed TEXT rows (4KB-48KB)', async () => {
    const buildDb = await openTestDb('fts_snapshot_builder');
    await buildDb.createTable('corpus', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
      { name: 'tag', type: 'TEXT' },
    ]);

    const rows: Array<{ id: number; title: string; body: string; tag: string }> = [];
    for (let i = 1; i <= 220; i++) {
      // Unique vocab per doc forces multiple sorted blocks with small blockTargetBytes
      const uniqueWord = `term${String(i).padStart(4, '0')}word`;
      const baseText = `Document ${i} discusses ${uniqueWord} and alpha topic${i % 15} system.`;
      const body =
        i % 10 === 0
          ? `${baseText} ${'padding '.repeat(i === 200 ? 6000 : 600)}needle${i}end`
          : `${baseText} ${'summary '.repeat(8)}vocab${i % 40}end`;
      rows.push({
        id: i,
        title: `Entry ${i} ${uniqueWord}`,
        body,
        tag: i % 2 === 0 ? 'even' : 'odd',
      });
    }
    await buildDb.insertMany('corpus', rows);

    const buildFts = await createFtsIndex(buildDb, {
      name: 'corpus_fts',
      table: 'corpus',
      fields: [
        { name: 'title', weight: 6, highlight: true },
        { name: 'body', weight: 1, snippet: true },
      ],
      blockTargetBytes: 2048,
      fuzzy: false,
    });
    const buildStats = await buildFts.stats();
    expect(buildStats.totalDocuments).toBe(220);
    expect(buildStats.blockCount).toBeGreaterThanOrEqual(4);

    // Export binary snapshot
    const snapshot = await buildDb.exportBinary();

    // Hydrate into a strictly readOnly WebDB
    const roDb = await openTestDb('fts_snapshot_reader', {
      initialData: snapshot,
      readOnly: true,
    });

    const roFts = await openFtsIndex<any>(roDb, 'corpus_fts');

    // Exact query on overflowed 48KB row loads only a small subset of blocks
    const exactRes = await roFts.search('term0200word');
    expect(exactRes.total).toBe(1);
    expect(exactRes.hits[0].id).toBe(200);
    expect(exactRes.hits[0].row.body.length).toBeGreaterThan(40000);
    expect(exactRes.hits[0].row.body).toContain('needle200end');
    expect(exactRes.hits[0].highlights.title).toContain('<mark>term0200word</mark>');
    expect(exactRes.hits[0].snippets.body).toContain('<mark>term0200word</mark>');

    const afterExactStats = await roFts.stats();
    expect(afterExactStats.cachedBlocks).toBeLessThan(afterExactStats.blockCount);

    // Prefix query works without writes
    const prefRes = await roFts.search('term012', { prefix: true });
    expect(prefRes.total).toBe(10); // term0120..term0129

    // Fuzzy query works on readOnly snapshot (lazy loads vocab)
    const fuzzyRes = await roFts.search('term0200wrod', { fuzzy: true });
    expect(fuzzyRes.hits.map((h) => h.id)).toContain(200);

    // Exact score parity with fresh in-memory BM25Index
    const memBm25 = new BM25Index<any>({
      fields: [
        { name: 'title', weight: 6 },
        { name: 'body', weight: 1 },
      ],
      idField: 'id',
    });
    memBm25.addDocuments(rows);
    const memExact = memBm25.search('term0200word');
    expect(exactRes.hits[0].score).toBeCloseTo(memExact.hits[0].score, 4);

    // Filtered search reports exact total
    const filtered = await roFts.search('topic0', {
      filter: (qb) => qb.where('tag', '=', 'even'),
      limit: 5,
    });
    expect(filtered.hits.every((h) => h.row.tag === 'even')).toBe(true);
    expect(filtered.hits.length).toBeLessThanOrEqual(5);

    // Columns projection preserves requested columns and highlights
    const proj = await roFts.search('term0050word', { columns: ['id', 'title'] });
    expect(proj.hits.length).toBe(1);
    expect(proj.hits[0].row.id).toBe(50);
    expect(proj.hits[0].row.body).toBeUndefined();
    expect(proj.hits[0].snippets.body).toContain('<mark>term0050word</mark>');

    roFts.close();
    buildFts.close();
  });

  it('maintains ACID incremental sync, skips non-indexed updates, handles rollback, optimize, autoOptimize, rebuild, and compact', async () => {
    const db = await openTestDb();
    await db.createTable('posts', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
      { name: 'likes', type: 'INT32' },
    ]);
    await db.insertMany('posts', [
      { id: 1, title: 'Alpha Post', body: 'Hello world', likes: 0 },
      { id: 2, title: 'Beta Post', body: 'Goodbye moon', likes: 0 },
    ]);

    const fts = await createFtsIndex(db, {
      name: 'posts_fts',
      table: 'posts',
      fields: [
        { name: 'title', weight: 3 },
        { name: 'body', weight: 1 },
      ],
      autoOptimizeThreshold: 4,
    });

    // Insert appends 1 delta
    await db.insert('posts', { id: 3, title: 'Gamma Post', body: 'Solar eclipse', likes: 0 });
    expect((await fts.stats()).deltaCount).toBe(1);
    expect((await fts.search('eclipse')).hits.map((h) => h.id)).toEqual([3]);

    // Updating non-indexed column skips writing a delta row!
    await db.update('posts', 3, { likes: 42 });
    expect((await fts.stats()).deltaCount).toBe(1);

    // Updating indexed column appends delta #2
    await db.update('posts', 3, { title: 'Delta Post' });
    expect((await fts.stats()).deltaCount).toBe(2);
    expect((await fts.search('gamma')).total).toBe(0);
    expect((await fts.search('delta')).hits.map((h) => h.id)).toEqual([3]);

    // Rolled-back transaction must leave BOTH shadow table and in-memory state unchanged
    await expect(
      db.transaction(async (tx) => {
        await tx.insert('posts', { id: 99, title: 'Rollback Post', body: 'Invisible phantom', likes: 0 });
        throw new Error('force rollback');
      })
    ).rejects.toThrow('force rollback');
    expect((await fts.stats()).deltaCount).toBe(2);
    expect((await fts.search('phantom')).total).toBe(0);

    // PK change appends delta #3
    await db.update('posts', 3, { id: 30 });
    expect((await fts.stats()).deltaCount).toBe(3);
    expect((await fts.search('delta')).hits.map((h) => h.id)).toEqual([30]);

    // 4th delta hits autoOptimizeThreshold=4 -> atomically merges into base blocks & clears deltas!
    await db.delete('posts', 1);
    const afterAutoOpt = await fts.stats();
    expect(afterAutoOpt.deltaCount).toBe(0);
    expect(afterAutoOpt.totalDocuments).toBe(2);
    expect((await fts.search('alpha')).total).toBe(0);
    expect((await fts.search('delta')).hits.map((h) => h.id)).toEqual([30]);

    // Manual optimize() after another insert clears delta without reading source table
    await db.insert('posts', { id: 40, title: 'Epsilon Post', body: 'Cosmic dust', likes: 0 });
    expect((await fts.stats()).deltaCount).toBe(1);
    const fromSpy = vi.spyOn(db, 'from');
    await fts.optimize();
    expect((await fts.stats()).deltaCount).toBe(0);
    // Verify optimize only touched the shadow table, never the source table
    expect(fromSpy.mock.calls.every((args) => args[0] === fts.shadowTable)).toBe(true);
    fromSpy.mockRestore();

    // rebuild() refreshes completely from source table
    await db.insert('posts', { id: 50, title: 'Zeta Post', body: 'Nebula lights', likes: 0 });
    await fts.rebuild();
    expect((await fts.stats()).deltaCount).toBe(0);
    expect((await fts.stats()).totalDocuments).toBe(4);
    expect((await fts.search('nebula')).hits.map((h) => h.id)).toEqual([50]);

    // compact() preserves the FTS index intact
    await db.compact();
    expect((await fts.search('cosmic')).hits.map((h) => h.id)).toEqual([40]);

    fts.close();
  });

  it('supports TEXT, INT64, and UUID primary keys', async () => {
    const db = await openTestDb();

    // TEXT PK
    await db.createTable('t_text', [
      { name: 'id', type: 'TEXT', primaryKey: true },
      { name: 'title', type: 'TEXT' },
    ]);
    await db.insertMany('t_text', [
      { id: 'doc-a', title: 'First text key' },
      { id: 'doc-b', title: 'Second text key' },
    ]);
    const ftsText = await createFtsIndex(db, { name: 'fts_text_pk', table: 't_text', fields: ['title'] });
    expect((await ftsText.search('first')).hits[0].id).toBe('doc-a');
    await db.update('t_text', 'doc-a', { title: 'Updated text key' });
    expect((await ftsText.search('updated')).hits[0].id).toBe('doc-a');
    ftsText.close();

    // INT64 PK
    await db.createTable('t_i64', [
      { name: 'id', type: 'INT64', primaryKey: true },
      { name: 'title', type: 'TEXT' },
    ]);
    await db.insertMany('t_i64', [
      { id: 9007199254740993n, title: 'Big integer document' },
      { id: 9007199254740995n, title: 'Another integer document' },
    ]);
    const ftsI64 = await createFtsIndex(db, { name: 'fts_i64_pk', table: 't_i64', fields: ['title'] });
    expect((await ftsI64.search('big')).hits[0].id).toBe(9007199254740993n);
    ftsI64.close();

    // UUID PK (Uint8Array)
    await db.createTable('t_uuid', [
      { name: 'id', type: DataType.UUID, primaryKey: true },
      { name: 'title', type: 'TEXT' },
    ]);
    const u1 = '550e8400-e29b-41d4-a716-446655440000';
    const u2 = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
    await db.insertMany('t_uuid', [
      { id: u1, title: 'Alpha uuid entry' },
      { id: u2, title: 'Beta uuid entry' },
    ]);
    const ftsUuid = await createFtsIndex(db, { name: 'fts_uuid_pk', table: 't_uuid', fields: ['title'] });
    const uuidRes = await ftsUuid.search('alpha');
    expect(uuidRes.hits.length).toBe(1);
    expect(uuidRes.hits[0].row.id).toBe(u1);
    ftsUuid.close();
  });

  it('keeps two handles on the same DB coherent when one updates via FtsIndex', async () => {
    const db = await openTestDb();
    await db.createTable('items', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'name', type: 'TEXT' },
    ]);
    await db.insert('items', { id: 1, name: 'apple pie' });

    const h1 = await createFtsIndex(db, { name: 'items_fts', table: 'items', fields: ['name'] });
    const h2 = await openFtsIndex(db, 'items_fts', { autoSync: false });

    expect((await h1.search('apple')).total).toBe(1);
    expect((await h2.search('apple')).total).toBe(1);

    await db.insert('items', { id: 2, name: 'banana bread' });
    // h1 wrote the delta, h2's subscribe saw shadowTable changed with different txId and invalidated!
    expect((await h1.search('banana')).hits.map((h) => h.id)).toEqual([2]);
    expect((await h2.search('banana')).hits.map((h) => h.id)).toEqual([2]);

    h1.close();
    h2.close();
  });

  it('integrates persisted: true inside SearchIndex for both writable DB and read-only snapshots', async () => {
    const db = await openTestDb();
    await db.createTable('docs', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
    ]);
    await db.insertMany('docs', [
      { id: 1, title: 'WebDB Overview', body: 'Lightweight relational engine for browsers' },
      { id: 2, title: 'Full Text Search', body: 'Inverted BM25 index inside snapshots' },
    ]);

    const idx = createSearchIndex(db, {
      table: 'docs',
      fields: [
        { name: 'title', weight: 5, highlight: true },
        { name: 'body', weight: 1, snippet: true },
      ],
      algorithm: 'bm25',
      persisted: true,
    });

    const r1 = await idx.search('snapshots');
    expect(r1.hits.map((h) => h.id)).toEqual([2]);
    expect(r1.hits[0].snippets.body).toContain('<mark>snapshots</mark>');

    // Incremental sync via SearchIndex's backing FtsIndex
    await db.insert('docs', { id: 3, title: 'Offline PWA', body: 'Hydrate binary snapshots instantly' });
    const r2 = await idx.search('offline');
    expect(r2.hits.map((h) => h.id)).toEqual([3]);

    const snap = await db.exportBinary();
    const roDb = await openTestDb(undefined, { initialData: snap, readOnly: true });
    const roIdx = createSearchIndex(roDb, {
      table: 'docs',
      fields: [
        { name: 'title', weight: 5, highlight: true },
        { name: 'body', weight: 1, snippet: true },
      ],
      algorithm: 'bm25',
      persisted: true,
    });

    const roRes = await roIdx.search('snapshots');
    // Doc 3 is shorter than Doc 2 so BM25 length normalization ranks 3 before 2
    expect(roRes.hits.map((h) => h.id)).toEqual([3, 2]);
    expect(roRes.hits[0].score).toBeGreaterThan(roRes.hits[1].score);
    expect(await roIdx.getFtsIndex()).toBeInstanceOf(FtsIndex);

    roIdx.destroy();
    idx.destroy();
  });

  it('exposes getFtsShadowTableName helper', () => {
    expect(getFtsShadowTableName('my_idx_1')).toBe('_webdb_fts_my_idx_1');
  });

  it('supports full CRUD, listTables, getTable, hasTable, dropTable, and FTS on overflow catalog tables (>16)', async () => {
    const db = await openTestDb();
    for (let i = 0; i < 18; i++) {
      await db.createTable(`tbl_${i}`, [
        { name: 'id', type: 'INT32', primaryKey: true },
        { name: 'title', type: 'TEXT' },
      ]);
    }
    await db.insert('tbl_17', { id: 1, title: 'overflow catalog entry' });
    const fts = await createFtsIndex(db, { name: 'ov_idx', table: 'tbl_17', fields: ['title'] });

    const visibleMetas = await db.listTables();
    expect(visibleMetas.length).toBe(18);
    expect(visibleMetas.some((m) => m.name === 'tbl_17')).toBe(true);
    expect(visibleMetas.some((m) => m.name === fts.shadowTable)).toBe(false);

    const allMetas = await db.listTables({ includeSystem: true });
    expect(allMetas.some((m) => m.name === fts.shadowTable)).toBe(true);

    expect(await db.hasTable('tbl_17')).toBe(true);
    expect(await db.hasTable(fts.shadowTable)).toBe(true);
    expect((await fts.search('overflow')).hits.map((h) => h.id)).toEqual([1]);

    // Reopen from snapshot and verify uncached overflow lookup works
    const snap = await db.exportBinary();
    const db2 = await openTestDb(undefined, { initialData: snap });
    expect(await db2.hasTable('tbl_17')).toBe(true);
    expect(await db2.hasTable(fts.shadowTable)).toBe(true);
    expect((await db2.listTables()).length).toBe(18);
    const fts2 = await openFtsIndex(db2, 'ov_idx');
    expect((await fts2.search('overflow')).hits.map((h) => h.id)).toEqual([1]);
    expect(await fts2.drop()).toBe(true);
    expect(await db2.hasTable(fts.shadowTable)).toBe(false);
    expect(await db2.dropTableIfExists('tbl_17')).toBe(true);
    expect(await db2.hasTable('tbl_17')).toBe(false);
    fts.close();
  });

  it('normalizes createTableIfNotExists on read-only DB', async () => {
    const db = await openTestDb();
    await db.createTable('existing', [{ name: 'id', type: 'INT32', primaryKey: true }]);
    const snap = await db.exportBinary();
    const roDb = await openTestDb(undefined, { initialData: snap, readOnly: true });

    const meta = await roDb.createTableIfNotExists('existing', [{ name: 'id', type: 'INT32', primaryKey: true }]);
    expect(meta.name).toBe('existing');
    await expect(
      roDb.createTableIfNotExists('missing', [{ name: 'id', type: 'INT32', primaryKey: true }])
    ).rejects.toThrow();
  });

  it('maintains parity across BM25Index.search, BM25Index.score, and FtsIndex (prefix/fuzzy combos, duplicate terms, base+delta overlap, fractional weights)', async () => {
    const docs = [
      { id: 1, title: 'database engine', body: 'relational storage system alpha' },
      { id: 2, title: 'data pipeline', body: 'streaming indexing system beta' },
      { id: 3, title: 'databaes typo', body: 'persistent wal durability gamma' },
      { id: 4, title: 'cache layer', body: 'fast lookup buffer delta' },
    ];

    const combos: Array<{ fuzzy: boolean; prefix: boolean }> = [
      { fuzzy: false, prefix: false },
      { fuzzy: false, prefix: true },
      { fuzzy: true, prefix: false },
      { fuzzy: true, prefix: true },
    ];

    for (const combo of combos) {
      const bm = new BM25Index<any>({
        fields: [
          { name: 'title', weight: 1.5 },
          { name: 'body', weight: 0.5 },
        ],
        idField: 'id',
        fuzzy: combo.fuzzy,
        prefix: combo.prefix,
      });
      bm.addDocuments(docs);

      const db = await openTestDb();
      await db.createTable('p', [
        { name: 'id', type: 'INT32', primaryKey: true },
        { name: 'title', type: 'TEXT' },
        { name: 'body', type: 'TEXT' },
      ]);
      // Base: docs 1,2,3 ; Delta: delete 2, update 1, insert 4, insert 5
      await db.insertMany('p', docs.slice(0, 3));
      const fts = await createFtsIndex(db, {
        name: 'p_idx',
        table: 'p',
        fields: [
          { name: 'title', weight: 1.5 },
          { name: 'body', weight: 0.5 },
        ],
        fuzzy: combo.fuzzy,
        prefix: combo.prefix,
      });
      await db.insert('p', docs[3]);
      await db.delete('p', 2);
      await db.insert('p', docs[1]); // re-insert doc 2 via delta

      const queries = ['data', 'database', 'database database', 'databaes', 'systm'];
      for (const q of queries) {
        const bmRes = bm.search(q);
        const ftsRes = await fts.search(q);
        expect(ftsRes.total).toBe(bmRes.total);
        expect(ftsRes.hits.map((h) => h.id)).toEqual(bmRes.hits.map((h) => h.id));
        for (let i = 0; i < bmRes.hits.length; i++) {
          expect(ftsRes.hits[i].score).toBeCloseTo(bmRes.hits[i].score, 8);
        }
        // Check score() parity for doc 0 ("database engine")
        if (!q.includes(' ')) {
          const directScore = bm.score(0, [q]);
          const foundHit = bmRes.hits.find((h) => h.id === 1);
          expect(directScore).toBeCloseTo(foundHit ? foundHit.score : 0, 8);
        }
      }
      fts.close();
    }
  });

  it('handles BM25Index edge IDs (0, empty string, fresh Uint8Array) and reuses slots under churn', () => {
    const bm = new BM25Index<any>({ fields: ['t'], idField: 'id' });
    bm.addDocument({ id: 0, t: 'zero id doc' });
    bm.addDocument({ id: '', t: 'empty string id doc' });
    bm.addDocument({ id: new Uint8Array([9, 8, 7]), t: 'bytes id doc' });

    expect(bm.hasDocument(0)).toBe(true);
    expect(bm.hasDocument('')).toBe(true);
    expect(bm.hasDocument(new Uint8Array([9, 8, 7]))).toBe(true);
    expect(bm.search('zero').hits[0].id).toBe(0);
    expect(bm.search('empty').hits[0].id).toBe('');
    expect(bm.removeDocument(new Uint8Array([9, 8, 7]))).toBe(true);

    // High churn should reuse slots instead of growing unboundedly
    for (let i = 10; i < 110; i++) {
      bm.addDocument({ id: i, t: `doc ${i}` });
      bm.removeDocument(i);
    }
    expect((bm as any).docs.length).toBeLessThan(10);
  });

  it('normalizes INT64 autoInc/number PKs, uppercase UUID/Uint8Array UUID, and BLOB PKs', async () => {
    const db = await openTestDb();

    // INT64 with autoInc + JS number insert
    await db.createTable('i64_auto', [
      { name: 'id', type: 'INT64', primaryKey: true, autoInc: true },
      { name: 'title', type: 'TEXT' },
    ]);
    const ftsI64 = await createFtsIndex(db, { name: 'i64_auto_idx', table: 'i64_auto', fields: ['title'] });
    await db.insert('i64_auto', { title: 'autoinc alpha' });
    await db.insert('i64_auto', { id: 50 as any, title: 'number beta' });

    const rAlpha = await ftsI64.search('alpha');
    expect(rAlpha.total).toBe(1);
    expect(rAlpha.hits.length).toBe(1);
    const rBeta = await ftsI64.search('beta');
    expect(rBeta.total).toBe(1);
    expect(rBeta.hits.length).toBe(1);
    await db.delete('i64_auto', 50n);
    expect((await ftsI64.search('beta')).total).toBe(0);
    ftsI64.close();

    // Uppercase UUID string
    await db.createTable('u_case', [
      { name: 'id', type: DataType.UUID, primaryKey: true },
      { name: 'title', type: 'TEXT' },
    ]);
    const ftsUuid = await createFtsIndex(db, { name: 'u_case_idx', table: 'u_case', fields: ['title'] });
    const upperUuid = '550E8400-E29B-41D4-A716-446655440000';
    await db.insert('u_case', { id: upperUuid, title: 'uppercase uuid doc' });
    const uRes = await ftsUuid.search('uppercase');
    expect(uRes.total).toBe(1);
    expect(uRes.hits.length).toBe(1);
    await db.delete('u_case', upperUuid.toLowerCase());
    expect((await ftsUuid.search('uppercase')).total).toBe(0);
    ftsUuid.close();

    // Actual BLOB (Uint8Array) PK
    await db.createTable('t_blob', [
      { name: 'id', type: DataType.BLOB, primaryKey: true },
      { name: 'title', type: 'TEXT' },
    ]);
    const b1 = new Uint8Array([10, 20, 30, 40]);
    const ftsBlob = await createFtsIndex(db, { name: 'blob_idx', table: 't_blob', fields: ['title'] });
    await db.insert('t_blob', { id: b1, title: 'binary blob key' });
    const bRes = await ftsBlob.search('binary');
    expect(bRes.total).toBe(1);
    expect(bRes.hits.length).toBe(1);
    expect(bRes.hits[0].id).toEqual(b1);
    await db.delete('t_blob', new Uint8Array([10, 20, 30, 40]));
    expect((await ftsBlob.search('binary')).total).toBe(0);
    ftsBlob.close();
  });

  it('handles non-PK idField updates including setting idField to null', async () => {
    const db = await openTestDb();
    await db.createTable('pages', [
      { name: 'pk', type: 'INT32', primaryKey: true },
      { name: 'slug', type: 'TEXT' },
      { name: 'title', type: 'TEXT' },
    ]);
    const fts = await createFtsIndex(db, {
      name: 'pages_slug',
      table: 'pages',
      idField: 'slug',
      fields: ['title'],
    });

    await db.insert('pages', { pk: 1, slug: 'home', title: 'Welcome Home' });
    await db.insert('pages', { pk: 2, slug: null, title: 'No Slug Page' });
    expect((await fts.search('welcome')).hits.map((h) => h.id)).toEqual(['home']);
    expect((await fts.search('slug')).total).toBe(0);

    await db.update('pages', 1, { slug: 'landing' });
    expect((await fts.search('welcome')).hits.map((h) => h.id)).toEqual(['landing']);

    await db.update('pages', 1, { slug: null });
    expect((await fts.search('welcome')).total).toBe(0);
    fts.close();
  });

  it('supports two autoSync: true handles on the same DB with handoff on close()', async () => {
    const db = await openTestDb();
    await db.createTable('multi', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'text', type: 'TEXT' },
    ]);
    const h1 = await createFtsIndex(db, { name: 'multi_idx', table: 'multi', fields: ['text'] });
    const h2 = await openFtsIndex(db, 'multi_idx'); // default autoSync: true!

    await db.insert('multi', { id: 1, text: 'first write' });
    expect((await h1.search('first')).hits.map((h) => h.id)).toEqual([1]);
    expect((await h2.search('first')).hits.map((h) => h.id)).toEqual([1]);

    // Close h1 -> h2 should automatically take over active writer role
    h1.close();
    await db.insert('multi', { id: 2, text: 'second write' });
    expect((await h2.search('second')).hits.map((h) => h.id)).toEqual([2]);
    h2.close();
  });

  it('handles rollback on autoOptimize, nested savepoints, multi-mutation tx, and external dropFtsIndex', async () => {
    const db = await openTestDb();
    await db.createTable('tx_docs', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
    ]);
    await db.insert('tx_docs', { id: 1, title: 'seed' });

    const fts = await createFtsIndex(db, {
      name: 'tx_fts',
      table: 'tx_docs',
      fields: ['title'],
      autoOptimizeThreshold: 2,
    });

    // Delta #1 succeeds
    await db.insert('tx_docs', { id: 2, title: 'committed' });
    expect((await fts.stats()).deltaCount).toBe(1);

    // Next write triggers autoOptimizeThreshold=2, but a second onBeforeCommit throws -> full rollback!
    let shouldFail = true;
    const unsub = db.onBeforeCommit(() => {
      if (shouldFail) throw new Error('second hook abort');
    });
    await expect(db.insert('tx_docs', { id: 3, title: 'aborted' })).rejects.toThrow('second hook abort');
    shouldFail = false;
    unsub();

    expect((await fts.stats()).deltaCount).toBe(1);
    expect((await fts.search('aborted')).total).toBe(0);
    expect((await fts.search('committed')).hits.map((h) => h.id)).toEqual([2]);

    // Nested savepoint rollback
    await db.transaction(async (tx) => {
      await tx.insert('tx_docs', { id: 4, title: 'outer keeps' });
      await tx.transaction(async (nested) => {
        await nested.insert('tx_docs', { id: 5, title: 'inner drops' });
        throw new Error('inner rollback');
      }).catch(() => {});
    });
    expect((await fts.search('outer')).hits.map((h) => h.id)).toEqual([4]);
    expect((await fts.search('inner')).total).toBe(0);

    // Multi-mutation single transaction: insert+update, insert+delete, delete+reinsert, PK swap
    await db.transaction(async (tx) => {
      await tx.insert('tx_docs', { id: 10, title: 'temp' });
      await tx.update('tx_docs', 10, { title: 'renamed' });
      await tx.insert('tx_docs', { id: 11, title: 'vanish' });
      await tx.delete('tx_docs', 11);
      await tx.delete('tx_docs', 1);
      await tx.insert('tx_docs', { id: 1, title: 'reborn' });
    });
    expect((await fts.search('temp')).total).toBe(0);
    expect((await fts.search('renamed')).hits.map((h) => h.id)).toEqual([10]);
    expect((await fts.search('vanish')).total).toBe(0);
    expect((await fts.search('reborn')).hits.map((h) => h.id)).toEqual([1]);

    // External dropFtsIndex while handle stays open -> source writes MUST still succeed
    await dropFtsIndex(db, 'tx_fts');
    await db.insert('tx_docs', { id: 20, title: 'still writable' });
    expect((await db.from('tx_docs').where('id', '=', 20).toArray()).length).toBe(1);
    await expect(fts.search('writable')).rejects.toThrow(/closed/i);
  });

  it('guards closed handles, readOnly drop, autoSync:false, non-ASCII multi-block, pagination, and concurrent search/write', async () => {
    const db = await openTestDb();
    await db.createTable('intl_docs', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'text', type: 'TEXT' },
    ]);
    await db.insertMany('intl_docs', [
      { id: 1, text: 'Café München résumé' },
      { id: 2, text: 'العربية لغة جميلة' },
      { id: 3, text: '数据库 全文检索 引擎' },
      { id: 4, text: '🚀rocket 🔥fire launch' },
    ]);
    const fts = await createFtsIndex(db, {
      name: 'intl_fts',
      table: 'intl_docs',
      fields: ['text'],
      autoSync: false,
      blockTargetBytes: 1024,
    });
    expect((await fts.search('cafe')).hits.map((h) => h.id)).toEqual([1]);
    expect((await fts.search('数据库')).hits.map((h) => h.id)).toEqual([3]);
    expect((await fts.search('rocket', { prefix: true })).hits.map((h) => h.id)).toEqual([4]);
    expect((await fts.search('   !!!   ')).total).toBe(0);
    expect((await fts.search('cafe', { limit: 0 })).hits.length).toBe(0);
    expect((await fts.search('cafe', { offset: 10 })).hits.length).toBe(0);

    // autoSync: false skips new inserts until rebuild()
    await db.insert('intl_docs', { id: 5, text: 'unindexed new entry' });
    expect((await fts.search('unindexed')).total).toBe(0);
    await fts.rebuild();
    expect((await fts.search('unindexed')).hits.map((h) => h.id)).toEqual([5]);

    // stats() reflects live terms
    expect((await fts.stats()).totalTerms).toBeGreaterThan(0);

    // Concurrent search() + insert()/optimize()
    const ops = [
      fts.search('cafe'),
      db.insert('intl_docs', { id: 6, text: 'concurrent entry' }),
      fts.optimize(),
      fts.search('rocket'),
    ];
    await Promise.all(ops);

    // drop() on readOnly DB throws without closing handle
    const snap = await db.exportBinary();
    const roDb = await openTestDb(undefined, { initialData: snap, readOnly: true });
    const roFts = await openFtsIndex(roDb, 'intl_fts');
    await expect(roFts.drop()).rejects.toThrow();
    expect((await roFts.search('cafe')).total).toBe(1);
    roFts.close();

    // Closed handle throws on search/stats/rebuild/optimize
    fts.close();
    await expect(fts.search('cafe')).rejects.toThrow(/closed/i);
    await expect(fts.stats()).rejects.toThrow(/closed/i);
    await expect(fts.rebuild()).rejects.toThrow(/closed|destroyed/i);
    await expect(fts.optimize()).rejects.toThrow(/closed|destroyed/i);
  });

  it('honors SearchIndex columns, persisted default bm25, DDL refresh, and destroy race', async () => {
    const db = await openTestDb();
    await db.createTable('srch', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
    ]);
    await db.insertMany('srch', [
      { id: 1, title: 'Hello World', body: 'Searchable content one' },
      { id: 2, title: 'Goodbye World', body: 'Searchable content two' },
    ]);

    // Cached BM25 columns projection
    const cachedIdx = createSearchIndex(db, {
      table: 'srch',
      fields: ['title', 'body'],
      algorithm: 'bm25',
    });
    const proj = await cachedIdx.search('hello', { columns: ['title'] });
    expect(proj.hits.length).toBe(1);
    expect(proj.hits[0].row.id).toBe(1);
    expect(proj.hits[0].row.title).toBe('Hello World');
    expect((proj.hits[0].row as any).body).toBeUndefined();

    // DDL refreshes tableColumns cleanly
    await db.addColumn('srch', { name: 'tag', type: 'TEXT' });
    await db.update('srch', 1, { tag: 'featured' });
    const afterAdd = await cachedIdx.search('hello');
    expect((afterAdd.hits[0].row as any).tag).toBe('featured');
    cachedIdx.destroy();

    // persisted: true defaults algorithm to 'bm25' without explicit algorithm option
    const pIdx = createSearchIndex(db, {
      table: 'srch',
      fields: ['title', 'body'],
      persisted: true,
    });
    const pRes = await pIdx.search('hello');
    expect(pRes.hits.map((h) => h.id)).toEqual([1]);
    expect(await db.hasTable('_webdb_fts_srch')).toBe(true);
    pIdx.destroy();

    // destroy() racing with in-flight getFtsIndex() closes the handle cleanly
    const raceIdx = createSearchIndex(db, {
      table: 'srch',
      fields: ['title'],
      persisted: true,
    });
    const pendingFts = raceIdx.getFtsIndex();
    raceIdx.destroy();
    const resolvedFts = await pendingFts;
    await expect(resolvedFts!.search('hello')).rejects.toThrow(/closed/i);
  });

  it('syncs FtsIndex across tabs with shared storage and BroadcastChannel', async () => {
    const sharedStorage = new MemoryStorage();
    const dbName = `fts_xtab_${Math.random().toString(36).slice(2)}`;
    const tab1 = await openTestDb(dbName, { storage: sharedStorage, crossTabSync: true });
    await tab1.createTable('notes', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'body', type: 'TEXT' },
    ]);
    await tab1.insert('notes', { id: 1, body: 'initial note' });
    const fts1 = await createFtsIndex(tab1, { name: 'xtab_fts', table: 'notes', fields: ['body'] });
    await tab1.checkpoint();

    const tab2 = await openTestDb(dbName, { storage: sharedStorage, crossTabSync: true });
    const fts2 = await openFtsIndex(tab2, 'xtab_fts');
    expect((await fts2.search('initial')).hits.map((h) => h.id)).toEqual([1]);

    const crossTabPromise = new Promise<void>((resolve) => {
      const unsub = tab2.subscribe('notes', (ev) => {
        if (ev.crossTab) {
          unsub();
          resolve();
        }
      });
    });

    await tab1.insert('notes', { id: 2, body: 'crosstab update' });
    await tab1.checkpoint();
    await crossTabPromise;
    expect((await fts2.search('crosstab')).hits.map((h) => h.id)).toEqual([2]);

    fts1.close();
    fts2.close();
  });
});
