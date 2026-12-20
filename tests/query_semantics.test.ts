import { describe, it, expect, afterEach } from 'vitest';
import { WebDB } from '@ahmadmoussawi/webdb';
import {
  BM25Index,
  bm25Score,
  computeBM25ScoreRow,
  createFtsIndex,
  createSearchIndex,
  listFtsIndexes,
  multiFuzzyScore,
  openFtsIndex,
  registerFuzzySearch,
  resolveRequiredTermCount,
  scoreRow,
  searchInMemory,
  type QueryCombineMode,
} from '@ahmadmoussawi/webdb/search';
import { MemoryStorage } from '@ahmadmoussawi/webdb/storage/memory';
import { testEngine } from './helpers/test_engine.js';

const openDbs: WebDB[] = [];

async function openTestDb(
  options?: { initialData?: Uint8Array; readOnly?: boolean }
): Promise<WebDB> {
  const storage = new MemoryStorage();
  const name = `query_sem_${Math.random().toString(36).slice(2)}`;
  if (options?.readOnly && options?.initialData) {
    const loader = await WebDB.open({
      name,
      engine: testEngine(),
      storage,
      initialData: options.initialData,
      crossTabSync: false,
    });
    await loader.close();
    (storage as any).readOnly = true;
    const roDb = await WebDB.open({
      name,
      engine: testEngine(),
      storage,
      readOnly: true,
      crossTabSync: false,
    });
    openDbs.push(roDb);
    return roDb;
  }

  const db = await WebDB.open({
    name,
    engine: testEngine(),
    storage,
    initialData: options?.initialData,
    readOnly: options?.readOnly,
    crossTabSync: false,
  });
  openDbs.push(db);
  return db;
}

afterEach(async () => {
  while (openDbs.length > 0) {
    const db = openDbs.pop()!;
    try {
      await db.close();
    } catch {
      // Ignore already-closed test handles
    }
  }
});

describe('resolveRequiredTermCount', () => {
  it('handles integers, negative offsets, percentages, fractional ratios, and clamping', () => {
    expect(resolveRequiredTermCount(0)).toBe(0);
    expect(resolveRequiredTermCount(-2)).toBe(0);

    // Fallback modes
    expect(resolveRequiredTermCount(4, undefined, undefined, 'OR')).toBe(1);
    expect(resolveRequiredTermCount(4, undefined, undefined, 'AND')).toBe(4);

    // Positive integers & clamping
    expect(resolveRequiredTermCount(4, { minShouldMatch: 1 })).toBe(1);
    expect(resolveRequiredTermCount(4, { minShouldMatch: 2 })).toBe(2);
    expect(resolveRequiredTermCount(4, { minShouldMatch: 3.9 })).toBe(3);
    expect(resolveRequiredTermCount(4, { minShouldMatch: 10 })).toBe(4);

    // Negative integer offsets & clamping
    expect(resolveRequiredTermCount(4, { minShouldMatch: -1 })).toBe(3);
    expect(resolveRequiredTermCount(4, { minShouldMatch: -2 })).toBe(2);
    expect(resolveRequiredTermCount(4, { minShouldMatch: -10 })).toBe(1);
    expect(resolveRequiredTermCount(1, { minShouldMatch: -1 })).toBe(1);

    // Fractional ratios (0 < n < 1 and -1 < n < 0)
    expect(resolveRequiredTermCount(4, { minShouldMatch: 0.75 })).toBe(3);
    expect(resolveRequiredTermCount(3, { minShouldMatch: 0.75 })).toBe(2);
    expect(resolveRequiredTermCount(4, { minShouldMatch: 0.1 })).toBe(1);
    expect(resolveRequiredTermCount(4, { minShouldMatch: -0.25 })).toBe(3);
    expect(resolveRequiredTermCount(4, { minShouldMatch: -0.5 })).toBe(2);
    expect(resolveRequiredTermCount(4, { minShouldMatch: -0.99 })).toBe(1);

    // Percentage strings (positive & negative) & numeric strings
    expect(resolveRequiredTermCount(4, { minShouldMatch: '75%' })).toBe(3);
    expect(resolveRequiredTermCount(4, { minShouldMatch: '100%' })).toBe(4);
    expect(resolveRequiredTermCount(4, { minShouldMatch: '-25%' })).toBe(3);
    expect(resolveRequiredTermCount(4, { minShouldMatch: ' -50% ' })).toBe(2);
    expect(resolveRequiredTermCount(4, { minShouldMatch: '2' })).toBe(2);
    expect(resolveRequiredTermCount(4, { minShouldMatch: '-1' })).toBe(3);
    expect(resolveRequiredTermCount(4, { minShouldMatch: '0.75' })).toBe(3);
    expect(resolveRequiredTermCount(1, { minShouldMatch: '75%' })).toBe(1);

    // Floating-point precision edge case (e.g. 10 * 0.3 = 3, 3 * (100/3) etc.)
    expect(resolveRequiredTermCount(10, { minShouldMatch: 0.3 })).toBe(3);
    expect(resolveRequiredTermCount(5, { minShouldMatch: '60%' })).toBe(3);

    // Invalid / zero / NaN inputs fall back to 1
    expect(resolveRequiredTermCount(4, { minShouldMatch: 0 })).toBe(1);
    expect(resolveRequiredTermCount(4, { minShouldMatch: NaN })).toBe(1);
    expect(resolveRequiredTermCount(4, { minShouldMatch: Infinity })).toBe(1);
    expect(resolveRequiredTermCount(4, { minShouldMatch: -Infinity })).toBe(1);
    expect(resolveRequiredTermCount(4, { minShouldMatch: '' })).toBe(1);
    expect(resolveRequiredTermCount(4, { minShouldMatch: '0%' })).toBe(1);
    expect(resolveRequiredTermCount(4, { minShouldMatch: '-0%' })).toBe(1);
    expect(resolveRequiredTermCount(4, { minShouldMatch: '%' })).toBe(1);
    expect(resolveRequiredTermCount(4, { minShouldMatch: 'abc%' })).toBe(1);
    expect(resolveRequiredTermCount(4, { minShouldMatch: 'invalid' })).toBe(1);

    // Additional edge strings / numbers / clamping
    expect(resolveRequiredTermCount(4, { minShouldMatch: '150%' })).toBe(4);
    expect(resolveRequiredTermCount(4, { minShouldMatch: '-150%' })).toBe(1);
    expect(resolveRequiredTermCount(4, { minShouldMatch: '50 %' })).toBe(2);
    expect(resolveRequiredTermCount(4, { minShouldMatch: '+75%' })).toBe(3);
    expect(resolveRequiredTermCount(4, { minShouldMatch: -1.9 })).toBe(3);
    expect(resolveRequiredTermCount(3, { minShouldMatch: '-25%' })).toBe(3);

    // Non-finite / fractional uniqueTermCount guards
    expect(resolveRequiredTermCount(NaN, undefined, undefined, 'AND')).toBe(0);
    expect(resolveRequiredTermCount(NaN, { minShouldMatch: 2 })).toBe(0);
    expect(resolveRequiredTermCount(Infinity, { combineWith: 'AND' })).toBe(0);
    expect(resolveRequiredTermCount(3.7, { combineWith: 'AND' })).toBe(3);

    // Single-term queries always resolve to 1 across modes
    expect(resolveRequiredTermCount(1, { combineWith: 'OR' })).toBe(1);
    expect(resolveRequiredTermCount(1, { combineWith: 'AND' })).toBe(1);
    expect(resolveRequiredTermCount(1, { matchAll: true })).toBe(1);
    expect(resolveRequiredTermCount(1, { minShouldMatch: 5 })).toBe(1);
    expect(resolveRequiredTermCount(1, { minShouldMatch: -5 })).toBe(1);
    expect(resolveRequiredTermCount(1, { minShouldMatch: '1%' })).toBe(1);
  });

  it('enforces within-object precedence and clean per-query override of defaults', () => {
    // Within-object precedence: minShouldMatch > combineWith > matchAll
    expect(
      resolveRequiredTermCount(4, {
        minShouldMatch: 2,
        combineWith: 'AND',
        matchAll: true,
      })
    ).toBe(2);
    expect(
      resolveRequiredTermCount(4, {
        combineWith: 'OR',
        matchAll: true,
      })
    ).toBe(1);
    expect(
      resolveRequiredTermCount(4, {
        combineWith: ' and ' as QueryCombineMode,
        matchAll: false,
      })
    ).toBe(4);
    expect(resolveRequiredTermCount(4, { matchAll: true })).toBe(4);
    expect(resolveRequiredTermCount(4, { matchAll: false })).toBe(1);

    // Invalid combineWith or explicit undefined preserves valid defaults
    expect(
      resolveRequiredTermCount(4, { combineWith: 'XOR' as QueryCombineMode }, { combineWith: 'AND' }, 'OR')
    ).toBe(4);
    expect(
      resolveRequiredTermCount(4, { combineWith: '' as QueryCombineMode }, { minShouldMatch: 3 }, 'OR')
    ).toBe(3);
    expect(
      resolveRequiredTermCount(4, { combineWith: null as unknown as QueryCombineMode }, { combineWith: 'AND' }, 'OR')
    ).toBe(4);
    expect(
      resolveRequiredTermCount(4, { minShouldMatch: undefined }, { minShouldMatch: 2 }, 'OR')
    ).toBe(2);

    // Per-query override across different option aliases completely overrides defaults
    expect(
      resolveRequiredTermCount(
        4,
        { combineWith: 'OR' },
        { minShouldMatch: 3, matchAll: true },
        'AND'
      )
    ).toBe(1);
    expect(
      resolveRequiredTermCount(
        4,
        { matchAll: false },
        { minShouldMatch: 3, combineWith: 'AND' },
        'AND'
      )
    ).toBe(1);
    expect(
      resolveRequiredTermCount(
        4,
        { minShouldMatch: 2 },
        { combineWith: 'AND' },
        'OR'
      )
    ).toBe(2);

    // Defaults apply when per-query options omit match keys
    expect(
      resolveRequiredTermCount(4, {}, { minShouldMatch: '75%' }, 'OR')
    ).toBe(3);
    expect(
      resolveRequiredTermCount(4, undefined, { combineWith: 'AND' }, 'OR')
    ).toBe(4);
  });
});

describe('BM25Index query semantics', () => {
  const docs = [
    { id: 1, title: 'alpha', body: 'beta gamma delta' },
    { id: 2, title: 'alpha', body: 'beta gamma' },
    { id: 3, title: 'alpha', body: 'beta' },
    { id: 4, title: 'alpha', body: 'only alpha' },
    { id: 5, title: 'epsilon', body: 'zeta eta theta' },
  ];

  it('supports default OR, matchAll, combineWith, and minShouldMatch specs', () => {
    const bm = new BM25Index({ fields: ['title', 'body'], idField: 'id' });
    bm.addDocuments(docs);

    const q = 'alpha beta gamma delta';
    // Default is OR
    expect(bm.search(q).hits.map((h) => h.id)).toEqual([1, 2, 3, 4]);
    expect(bm.search(q, { combineWith: 'OR' }).hits.map((h) => h.id)).toEqual([1, 2, 3, 4]);

    // AND modes
    expect(bm.search(q, { matchAll: true }).hits.map((h) => h.id)).toEqual([1]);
    expect(bm.search(q, { combineWith: 'AND' }).hits.map((h) => h.id)).toEqual([1]);

    // minShouldMatch variations
    expect(bm.search(q, { minShouldMatch: 2 }).hits.map((h) => h.id)).toEqual([1, 2, 3]);
    expect(bm.search(q, { minShouldMatch: 3 }).hits.map((h) => h.id)).toEqual([1, 2]);
    expect(bm.search(q, { minShouldMatch: -1 }).hits.map((h) => h.id)).toEqual([1, 2]);
    expect(bm.search(q, { minShouldMatch: '75%' }).hits.map((h) => h.id)).toEqual([1, 2]);
    expect(bm.search(q, { minShouldMatch: '-25%' }).hits.map((h) => h.id)).toEqual([1, 2]);
    expect(bm.search(q, { minShouldMatch: 0.75 }).hits.map((h) => h.id)).toEqual([1, 2]);

    // Missing term under AND returns empty
    expect(bm.search('alpha nonexistent', { combineWith: 'AND' }).total).toBe(0);
    // Missing term under OR still returns matches for present terms
    expect(bm.search('alpha nonexistent', { combineWith: 'OR' }).total).toBe(4);
  });

  it('deduplicates repeated query tokens for matching count while preserving additive score', () => {
    const bm = new BM25Index({ fields: ['title', 'body'], idField: 'id' });
    bm.addDocuments(docs);

    // "alpha alpha beta" has only 2 unique terms; doc 4 only has "alpha"
    // BM25 length normalization ranks shorter docs higher: 3 (len 2) > 2 (len 3) > 1 (len 4)
    expect(bm.search('alpha alpha beta', { minShouldMatch: 2 }).hits.map((h) => h.id)).toEqual([3, 2, 1]);
    expect(bm.search('alpha alpha beta', { matchAll: true }).hits.map((h) => h.id)).toEqual([3, 2, 1]);

    // Single unique term repeated ("alpha alpha") still adds alpha's contribution twice
    const single = bm.search('alpha', { combineWith: 'AND' });
    const doubled = bm.search('alpha alpha', { combineWith: 'AND' });
    expect(doubled.hits.map((h) => h.id)).toEqual(single.hits.map((h) => h.id));
    for (let i = 0; i < single.hits.length; i++) {
      expect(doubled.hits[i].score).toBeCloseTo(single.hits[i].score * 2, 8);
    }

    // Direct score() parity with search()
    const searchRes = bm.search('alpha alpha beta', { matchAll: true });
    for (let i = 0; i < docs.length; i++) {
      const s = bm.score(i, ['alpha', 'alpha', 'beta'], { matchAll: true });
      const found = searchRes.hits.find((h) => h.id === docs[i].id);
      expect(s).toBeCloseTo(found ? found.score : 0, 8);
    }
  });

  it('handles stop words with matchAll, prefix/fuzzy AND & minShouldMatch, allowedIdKeys, pagination, and overrides', () => {
    const arBm = new BM25Index({
      fields: ['title', 'body'],
      idField: 'id',
      analyzer: { preset: 'arabic', stopWords: true },
    });
    arBm.addDocuments([
      { id: 1, title: 'شجرة النبوة', body: 'وموضع الرسالة' },
      { id: 2, title: 'شجرة', body: 'نخيل' },
    ]);
    // Stop word "في" is removed before unique-term counting so matchAll still matches doc 1
    expect(arBm.search('شجره في النبوه', { matchAll: true }).hits.map((h) => h.id)).toEqual([1]);

    // Fuzzy + prefix with AND / minShouldMatch (including 0-match on second term)
    const fuzzyBm = new BM25Index({
      fields: ['title', 'body'],
      idField: 'id',
      fuzzy: true,
      prefix: true,
      combineWith: 'AND',
    });
    fuzzyBm.addDocuments([
      { id: 1, title: 'database engine', body: 'relational storage' },
      { id: 2, title: 'database', body: 'document collection' },
      { id: 3, title: 'storage', body: 'persistent wal' },
    ]);

    // Config default is AND
    expect(fuzzyBm.search('databaes storag').hits.map((h) => h.id)).toEqual([1]);
    // Second term matches nothing -> AND returns empty (must clear docScores from first term)
    expect(fuzzyBm.search('databaes zzzzzzz').total).toBe(0);
    // Per-query override to OR overrides config combineWith: 'AND'
    // BM25 length normalization ranks doc 2 (len 3) above doc 1 (len 4)
    expect(fuzzyBm.search('databaes zzzzzzz', { matchAll: false }).hits.map((h) => h.id)).toEqual([2, 1]);
    expect(fuzzyBm.search('databaes storag', { combineWith: 'OR' }).total).toBe(3);
    // minShouldMatch with prefix + fuzzy
    expect(fuzzyBm.search('data stor wal', { minShouldMatch: 2 }).hits.map((h) => h.id).sort()).toEqual([1, 3]);

    // allowedIdKeys + AND + pagination + threshold
    const plainBm = new BM25Index({ fields: ['title', 'body'], idField: 'id' });
    plainBm.addDocuments(docs);
    const allowed = new Set(['n:1', 'n:2']);
    expect(
      plainBm.search('alpha beta', { combineWith: 'AND', allowedIdKeys: allowed }).hits.map((h) => h.id)
    ).toEqual([2, 1]);
    const page = plainBm.search('alpha beta', { minShouldMatch: 2, offset: 1, limit: 1 });
    expect(page.total).toBe(3);
    expect(page.hits.map((h) => h.id)).toEqual([2]);
    const allMin2 = plainBm.search('alpha beta', { minShouldMatch: 2 });
    const thresh = plainBm.search('alpha beta', {
      minShouldMatch: 2,
      threshold: allMin2.hits[0].score - 1e-9,
    });
    expect(thresh.total).toBe(1);
    expect(thresh.hits[0].id).toBe(allMin2.hits[0].id);

    // Exact-only AND fast path where every term exists individually but intersection is empty
    expect(plainBm.search('alpha epsilon', { combineWith: 'AND' }).total).toBe(0);

    // Reachability pruning when qualifying doc misses the FIRST query term (qi === 0)
    const reachBm = new BM25Index({ fields: ['body'], idField: 'id' });
    reachBm.addDocuments([
      { id: 1, body: 'bterm cterm dterm' },
      { id: 2, body: 'aterm bterm' },
    ]);
    expect(reachBm.search('aterm bterm cterm dterm', { minShouldMatch: 3 }).hits.map((h) => h.id)).toEqual([1]);

    // allowedIdKeys on fuzzy/prefix path (AND, minShouldMatch, and empty set)
    expect(
      fuzzyBm.search('data stor wal', {
        minShouldMatch: 2,
        allowedIdKeys: new Set(['n:1', 'n:2']),
      }).hits.map((h) => h.id)
    ).toEqual([1]);
    expect(
      fuzzyBm.search('databaes storag', {
        combineWith: 'AND',
        allowedIdKeys: new Set(['n:2', 'n:3']),
      }).total
    ).toBe(0);
    expect(
      fuzzyBm.search('databaes storag', {
        combineWith: 'OR',
        allowedIdKeys: new Set(),
      }).total
    ).toBe(0);

    // BM25Index.score() with minShouldMatch, OR, fuzzy/prefix, and index-level defaults
    expect(fuzzyBm.score(0, ['databaes', 'storag'])).toBeGreaterThan(0); // inherits combineWith: 'AND'
    expect(fuzzyBm.score(1, ['databaes', 'storag'])).toBe(0); // inherits combineWith: 'AND'
    expect(fuzzyBm.score(1, ['databaes', 'storag'], { combineWith: 'OR' })).toBeGreaterThan(0);
    expect(fuzzyBm.score(1, ['databaes', 'zzzzzzz', 'qqqqqqq'], { minShouldMatch: 2 })).toBe(0);
    expect(fuzzyBm.score(0, ['data', 'stor', 'zzzzzzz'], { minShouldMatch: 2 })).toBeGreaterThan(0);
  });
});

describe('FtsIndex query semantics & persistence', () => {
  it('maintains parity with BM25Index across OR/AND/minShouldMatch and all fuzzy/prefix combos with base+delta+tombstones', async () => {
    const docs = [
      { id: 1, title: 'database engine', body: 'relational storage system alpha' },
      { id: 2, title: 'data pipeline', body: 'streaming indexing system beta' },
      { id: 3, title: 'databaes typo', body: 'persistent wal durability gamma' },
      { id: 4, title: 'cache layer', body: 'fast lookup buffer delta' },
      { id: 5, title: 'database storage', body: 'relational cache lookup alpha' },
    ];

    const combos: Array<{ fuzzy: boolean; prefix: boolean }> = [
      { fuzzy: false, prefix: false },
      { fuzzy: false, prefix: true },
      { fuzzy: true, prefix: false },
      { fuzzy: true, prefix: true },
    ];

    const modeCases = [
      { combineWith: 'OR' as const },
      { combineWith: 'AND' as const },
      { minShouldMatch: 2 },
      { minShouldMatch: '75%' },
      { minShouldMatch: -1 },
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
      // Base: docs 1, 2, 3 ; Delta: insert 4, 5, delete 2, re-insert 2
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
      await db.insert('p', docs[4]);
      await db.delete('p', 2);
      await db.insert('p', docs[1]);

      const queries = [
        'database relational alpha',
        'data system zzzzzz',
        'databaes storage systm',
        'database database alpha',
      ];

      for (const mode of modeCases) {
        for (const q of queries) {
          const bmRes = bm.search(q, mode);
          const ftsRes = await fts.search(q, mode);
          expect(ftsRes.total).toBe(bmRes.total);
          expect(ftsRes.hits.map((h) => h.id)).toEqual(bmRes.hits.map((h) => h.id));
          for (let i = 0; i < bmRes.hits.length; i++) {
            expect(ftsRes.hits[i].score).toBeCloseTo(bmRes.hits[i].score, 8);
          }
        }
      }
      fts.close();
    }
  });

  it('persists combineWith/matchAll/minShouldMatch across read-only snapshots, optimize, rebuild, listFtsIndexes, and ifNotExists', async () => {
    const db = await openTestDb();
    await db.createTable('articles', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
    ]);
    await db.insertMany('articles', [
      { id: 1, title: 'alpha beta', body: 'gamma' },
      { id: 2, title: 'alpha', body: 'delta' },
      { id: 4, title: 'alpha beta', body: 'other' },
    ]);

    const fts = await createFtsIndex(db, {
      name: 'arts_and',
      table: 'articles',
      fields: ['title', 'body'],
      combineWith: 'AND',
      matchAll: true,
      minShouldMatch: 2,
    });

    // Verify listFtsIndexes exposes persisted defaults
    const infos = await listFtsIndexes(db);
    expect(infos[0].combineWith).toBe('AND');
    expect(infos[0].matchAll).toBe(true);
    expect(infos[0].minShouldMatch).toBe(2);

    // Trigger delta, optimize, and rebuild — doc 4 (2 of 3 terms) distinguishes minShouldMatch: 2 from AND
    await db.insert('articles', { id: 3, title: 'alpha beta gamma', body: 'extra' });
    await fts.optimize();
    expect((await fts.search('alpha beta gamma')).hits.map((h) => h.id).sort()).toEqual([1, 3, 4]);
    expect((await fts.search('alpha beta gamma', { combineWith: 'AND' })).hits.map((h) => h.id).sort()).toEqual([1, 3]);
    await fts.rebuild();
    expect((await fts.search('alpha beta gamma')).hits.map((h) => h.id).sort()).toEqual([1, 3, 4]);
    expect((await fts.search('alpha beta gamma', { combineWith: 'AND' })).hits.map((h) => h.id).sort()).toEqual([1, 3]);

    // ifNotExists forwards runtime open options without clobbering persisted ROW_ID_META
    const reopened = await createFtsIndex(db, {
      name: 'arts_and',
      table: 'articles',
      fields: ['title', 'body'],
      combineWith: 'OR',
      ifNotExists: true,
    });
    expect(reopened.combineWith).toBe('OR');
    expect((await reopened.search('alpha beta gamma')).total).toBe(4);
    await reopened.optimize();
    reopened.close();
    fts.close();

    // Snapshot & read-only hydration inherits persisted defaults (minShouldMatch: 2 beats AND/matchAll)
    const snap = await db.exportBinary();
    const roDb = await openTestDb({ initialData: snap, readOnly: true });
    const roFts = await openFtsIndex(roDb, 'arts_and');
    expect(roFts.combineWith).toBe('AND');
    expect(roFts.minShouldMatch).toBe(2);
    expect((await roFts.search('alpha beta gamma')).hits.map((h) => h.id).sort()).toEqual([1, 3, 4]);
    expect((await roFts.search('alpha beta gamma', { combineWith: 'AND' })).hits.map((h) => h.id).sort()).toEqual([1, 3]);
    expect((await roFts.search('alpha delta', { combineWith: 'OR' })).total).toBe(4);
    roFts.close();
  });

  it('does not clobber persisted ROW_ID_META when opened with runtime overrides across optimize, rebuild, and autoOptimize', async () => {
    const db = await openTestDb();
    await db.createTable('notes', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
    ]);
    await db.insertMany('notes', [
      { id: 1, title: 'alpha beta', body: 'one' },
      { id: 2, title: 'alpha', body: 'two' },
    ]);

    const creator = await createFtsIndex(db, {
      name: 'notes_and',
      table: 'notes',
      fields: ['title', 'body'],
      combineWith: 'AND',
      autoOptimizeThreshold: 2,
    });
    creator.close();

    // 1. openFtsIndex override + optimize + rebuild
    const h1 = await openFtsIndex(db, 'notes_and', { combineWith: 'OR', autoOptimizeThreshold: 2 });
    expect((await h1.search('alpha beta')).total).toBe(2);
    await h1.optimize();
    await h1.rebuild();
    expect((await listFtsIndexes(db))[0].combineWith).toBe('AND');
    h1.close();

    // 2. ifNotExists override + autoOptimize triggered via commits
    const h2 = await createFtsIndex(db, {
      name: 'notes_and',
      table: 'notes',
      fields: ['title', 'body'],
      combineWith: 'OR',
      ifNotExists: true,
      autoOptimizeThreshold: 2,
    });
    await db.insert('notes', { id: 3, title: 'beta only', body: 'three' });
    await db.insert('notes', { id: 4, title: 'alpha beta', body: 'four' });
    expect((await listFtsIndexes(db))[0].combineWith).toBe('AND');
    h2.close();

    // 3. SearchIndex persisted override + optimize
    const si = createSearchIndex(db, {
      table: 'notes',
      fields: ['title', 'body'],
      persisted: { name: 'notes_and' },
      combineWith: 'OR',
    });
    expect((await si.search('alpha beta')).total).toBe(4);
    const siFts = await si.getFtsIndex();
    await siFts!.optimize();
    si.destroy();

    // Fresh read-only snapshot must still persist combineWith: 'AND'
    const snap = await db.exportBinary();
    const roDb = await openTestDb({ initialData: snap, readOnly: true });
    const roFts = await openFtsIndex(roDb, 'notes_and');
    expect(roFts.combineWith).toBe('AND');
    expect((await roFts.search('alpha beta')).hits.map((h) => h.id).sort()).toEqual([1, 4]);
    roFts.close();
  });

  it('handles FtsIndex short-circuit edge cases, tombstones, deltas, filter, pagination, and reachability pruning', async () => {
    const db = await openTestDb();
    await db.createTable('corpus', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
      { name: 'tag', type: 'TEXT' },
    ]);
    const rows = [];
    for (let i = 1; i <= 120; i++) {
      rows.push({
        id: i,
        title: `doc${i} token${String(i).padStart(3, '0')}`,
        body:
          i === 2
            ? `commonword repeatedword alpha${String(i).padStart(3, '0')} beta${i} token002`
            : `commonword repeatedword alpha${String(i).padStart(3, '0')} beta${i}`,
        tag: i % 2 === 0 ? 'even' : 'odd',
      });
    }
    rows.push({
      id: 121,
      title: 'ephemeral',
      body: 'commonword onlytombstonedword',
      tag: 'odd',
    });
    await db.insertMany('corpus', rows);
    const fts = await createFtsIndex(db, {
      name: 'cold_and',
      table: 'corpus',
      fields: ['title', 'body'],
      blockTargetBytes: 1024,
      fuzzy: false,
      prefix: false,
    });
    fts.close();

    // 1. Cold exact-only AND short-circuit loads zero blocks
    const snap = await db.exportBinary();
    const roDb = await openTestDb({ initialData: snap, readOnly: true });
    const roFts = await openFtsIndex(roDb, 'cold_and');

    const res = await roFts.search('commonword zzzzzmissingterm', { combineWith: 'AND' });
    expect(res.total).toBe(0);
    expect(res.hits).toEqual([]);
    const st = await roFts.stats();
    expect(st.blockCount).toBeGreaterThan(1);
    expect(st.cachedBlocks).toBe(0);

    // 2. Missing exact term inside a block's [firstTerm, lastTerm] range loads block & clears docScores
    const inRange = await roFts.search('commonword alpha050mid', { combineWith: 'AND' });
    expect(inRange.total).toBe(0);
    expect((await roFts.stats()).cachedBlocks).toBeGreaterThan(0);

    // 3. Missing exact term with prefix: true or fuzzy: true must NOT short-circuit
    const prefRes = await roFts.search('commonword token00', { combineWith: 'AND', prefix: true });
    expect(prefRes.total).toBe(9);
    const fuzzyRes = await roFts.search('commonword commonwrod', { combineWith: 'AND', fuzzy: true });
    expect(fuzzyRes.total).toBe(121);

    // 4. filter + AND / minShouldMatch + offset / limit / threshold
    const filtered = await roFts.search('commonword token00', {
      combineWith: 'AND',
      prefix: true,
      filter: (qb) => qb.where('tag', '=', 'even'),
      offset: 1,
      limit: 2,
    });
    expect(filtered.total).toBe(4);
    expect(filtered.hits.length).toBe(2);
    const allFiltered = await roFts.search('commonword token00', {
      combineWith: 'AND',
      prefix: true,
      filter: (qb) => qb.where('tag', '=', 'even'),
    });
    const threshFiltered = await roFts.search('commonword token00', {
      combineWith: 'AND',
      prefix: true,
      filter: (qb) => qb.where('tag', '=', 'even'),
      threshold: allFiltered.hits[0].score - 1e-9,
    });
    expect(threshFiltered.total).toBe(1);
    expect(threshFiltered.hits[0].id).toBe(allFiltered.hits[0].id);
    roFts.close();

    // 5. Writable DB: tombstoned-only base term & delta-only term under AND
    const rwFts = await openFtsIndex(db, 'cold_and');
    await db.delete('corpus', 121);
    await db.insert('corpus', {
      id: 122,
      title: 'fresh',
      body: 'commonword freshdeltaword bterm cterm dterm',
      tag: 'even',
    });
    expect((await rwFts.search('commonword onlytombstonedword', { combineWith: 'AND' })).total).toBe(0);
    expect((await rwFts.search('commonword freshdeltaword', { combineWith: 'AND' })).hits.map((h) => h.id)).toEqual([122]);

    // 6. Reachability pruning when qualifying doc misses first query term (qi === 0)
    expect((await rwFts.search('atermmissing bterm cterm dterm', { minShouldMatch: 3 })).hits.map((h) => h.id)).toEqual([122]);
    rwFts.close();
  });

  it('handles the 4-word Arabic query with analyzer: "arabic" across OR, AND, and 75%', async () => {
    const db = await openTestDb();
    await db.createTable('texts', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
    ]);
    await db.insertMany('texts', [
      { id: 1, title: 'مناقب', body: 'شجرة النبوة وموضع الرسالة ومختلف الملائكة' },
      { id: 2, title: 'خطبة', body: 'أولاً شجرة النبوة وموضع الرسالة الكبرى' },
      { id: 3, title: 'فصل', body: 'شجرة النبوة وموضع العلم' },
      { id: 4, title: 'مقتطف', body: 'الرسالة الخالدة فقط' },
      { id: 5, title: 'مقال', body: 'نص آخر لا علاقة له بالموضوع' },
    ]);

    const fts = await createFtsIndex(db, {
      name: 'ar_texts',
      table: 'texts',
      fields: ['title', 'body'],
      analyzer: 'arabic',
    });

    const q = 'شجره النبوه وموضع الرساله';
    expect((await fts.search(q)).hits.map((h) => h.id)).toEqual(
      expect.arrayContaining([1, 2, 3, 4])
    );
    expect((await fts.search(q)).total).toBe(4);
    expect((await fts.search(q, { combineWith: 'AND' })).hits.map((h) => h.id).sort()).toEqual([1, 2]);
    expect((await fts.search(q, { minShouldMatch: '75%' })).hits.map((h) => h.id).sort()).toEqual([1, 2, 3]);
    fts.close();
  });
});

describe('SearchIndex, searchInMemory, scoreRow, and UDF helpers', () => {
  it('supports matchAll, combineWith, and minShouldMatch across SearchIndex modes', async () => {
    const db = await openTestDb();
    await db.createTable('items', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
      { name: 'cat', type: 'TEXT' },
    ]);
    await db.insertMany('items', [
      { id: 1, title: 'alpha beta gamma', body: 'delta', cat: 'a' },
      { id: 2, title: 'alpha beta', body: 'epsilon', cat: 'a' },
      { id: 3, title: 'alpha', body: 'omega', cat: 'b' },
    ]);

    // 1. Fuzzy mode (default AND) + config defaults overridden per-query in search() and buildQuery()
    const fuzzyIdx = createSearchIndex(db, {
      table: 'items',
      fields: ['title', 'body'],
    });
    expect((await fuzzyIdx.search('alpha beta gamma')).hits.map((h) => h.id)).toEqual([1]);
    expect((await fuzzyIdx.search('alpha beta gamma', { combineWith: 'OR' })).total).toBe(3);
    expect((await fuzzyIdx.search('alpha beta gamma', { minShouldMatch: 2 })).hits.map((h) => h.id)).toEqual([1, 2]);
    const built = await fuzzyIdx.buildQuery('alpha beta gamma', { minShouldMatch: 2 }).toArray();
    expect(built.map((r: any) => r.id)).toEqual([1, 2]);
    fuzzyIdx.destroy();

    const fuzzyOrDefault = createSearchIndex(db, {
      table: 'items',
      fields: ['title', 'body'],
      combineWith: 'OR',
    });
    expect((await fuzzyOrDefault.search('alpha beta gamma')).total).toBe(3);
    expect((await fuzzyOrDefault.search('alpha beta gamma', { combineWith: 'AND' })).hits.map((h) => h.id)).toEqual([1]);
    expect((await fuzzyOrDefault.buildQuery('alpha beta gamma', { minShouldMatch: 2 }).toArray()).map((r: any) => r.id)).toEqual([1, 2]);
    fuzzyOrDefault.destroy();

    // 2. Cached BM25 mode (default OR, config defaults, per-query override, relational filter + AND)
    const bm25Idx = createSearchIndex(db, {
      table: 'items',
      fields: ['title', 'body'],
      algorithm: 'bm25',
      minShouldMatch: 2,
    });
    expect((await bm25Idx.search('alpha beta gamma')).hits.map((h) => h.id)).toEqual([1, 2]);
    expect((await bm25Idx.search('alpha beta gamma', { combineWith: 'OR' })).total).toBe(3);
    expect(
      (
        await bm25Idx.search('alpha beta', {
          combineWith: 'AND',
          filter: (qb) => qb.where('cat', '=', 'a'),
        })
      ).hits.map((h) => h.id)
    ).toEqual([2, 1]);
    bm25Idx.destroy();

    // Cached BM25 !hasIdCol fallback path with filter + AND / minShouldMatch
    const noIdIdx = createSearchIndex(db, {
      table: 'items',
      fields: ['title', 'body'],
      idField: 'missing_id',
      algorithm: 'bm25',
    });
    expect(
      (
        await noIdIdx.search('alpha beta gamma', {
          combineWith: 'AND',
          filter: (qb) => qb.where('cat', '=', 'a'),
        })
      ).hits.length
    ).toBe(1);
    expect(
      (
        await noIdIdx.search('alpha beta gamma', {
          minShouldMatch: 2,
          filter: (qb) => qb.where('cat', '=', 'a'),
        })
      ).hits.length
    ).toBe(2);
    noIdIdx.destroy();

    // 3. Persisted FTS mode inheriting combineWith: 'AND' (and overriding without clobbering) on read-only snapshot
    const persistedIdx = createSearchIndex(db, {
      table: 'items',
      fields: ['title', 'body'],
      persisted: { name: 'items_persisted_and' },
      combineWith: 'AND',
    });
    expect((await persistedIdx.search('alpha beta gamma')).hits.map((h) => h.id)).toEqual([1]);
    persistedIdx.destroy();

    const snap = await db.exportBinary();
    const roDb = await openTestDb({ initialData: snap, readOnly: true });
    const roSearch = createSearchIndex(roDb, {
      table: 'items',
      fields: ['title', 'body'],
      persisted: { name: 'items_persisted_and' },
    });
    expect((await roSearch.search('alpha beta gamma')).hits.map((h) => h.id)).toEqual([1]);
    expect((await roSearch.search('alpha beta gamma', { combineWith: 'OR' })).total).toBe(3);
    roSearch.destroy();

    const roSearchOverride = createSearchIndex(roDb, {
      table: 'items',
      fields: ['title', 'body'],
      persisted: { name: 'items_persisted_and' },
      combineWith: 'OR',
    });
    expect((await roSearchOverride.search('alpha beta gamma')).total).toBe(3);
    expect((await listFtsIndexes(roDb))[0].combineWith).toBe('AND');
    roSearchOverride.destroy();
  });

  it('supports query semantics in searchInMemory, scoreRow, multiFuzzyScore, bm25Score, and computeBM25ScoreRow', async () => {
    const items = [
      { id: 1, title: 'alpha beta gamma', body: 'one' },
      { id: 2, title: 'alpha beta', body: 'two' },
      { id: 3, title: 'alpha', body: 'three' },
    ];

    // searchInMemory fuzzy
    expect(searchInMemory(items, 'alpha beta gamma', { fields: ['title'], idField: 'id' }).hits.map((h) => h.id)).toEqual([1]);
    expect(searchInMemory(items, 'alpha beta gamma', { fields: ['title'], idField: 'id', minShouldMatch: 2 }).hits.map((h) => h.id)).toEqual([1, 2]);
    expect(searchInMemory(items, 'alpha beta gamma', { fields: ['title'], idField: 'id', combineWith: 'OR' }).total).toBe(3);

    // searchInMemory BM25
    expect(searchInMemory(items, 'alpha beta gamma', { fields: ['title'], idField: 'id', algorithm: 'bm25' }).total).toBe(3);
    expect(searchInMemory(items, 'alpha beta gamma', { fields: ['title'], idField: 'id', algorithm: 'bm25', combineWith: 'AND' }).hits.map((h) => h.id)).toEqual([1]);
    expect(searchInMemory(items, 'alpha beta gamma', { fields: ['title'], idField: 'id', algorithm: 'bm25', minShouldMatch: '67%' }).hits.map((h) => h.id)).toEqual([1, 2]);

    // scoreRow deduplication + minShouldMatch
    expect(scoreRow(['alpha'], [1], 'alpha alpha beta', { minShouldMatch: 2 })).toBe(0);
    expect(scoreRow(['alpha'], [1], 'alpha alpha', { combineWith: 'AND' })).toBe(20);
    expect(scoreRow(['alpha'], [1], 'alpha beta gamma', { minShouldMatch: 1 })).toBe(10);

    // computeBM25ScoreRow directly (including fuzzy + AND / minShouldMatch / duplicate tokens / null)
    expect(
      computeBM25ScoreRow('alpha beta', { weights: [1], combineWith: 'AND', totalDocs: 10, avgdl: 2 }, ['alpha'])
    ).toBe(0);
    expect(
      computeBM25ScoreRow('alpha beta', { weights: [1], combineWith: 'OR', totalDocs: 10, avgdl: 2 }, ['alpha'])
    ).toBeGreaterThan(0);
    expect(
      computeBM25ScoreRow('alphabeta zzzzz', { weights: [1], fuzzy: true, combineWith: 'AND', totalDocs: 10, avgdl: 2 }, ['alphabetax'])
    ).toBe(0);
    expect(
      computeBM25ScoreRow('alpha alpha beta', { weights: [1], fuzzy: true, minShouldMatch: 2, totalDocs: 10, avgdl: 2 }, ['alpha'])
    ).toBe(0);
    expect(
      computeBM25ScoreRow('alpha beta', { weights: [1], combineWith: 'AND', minShouldMatch: null as any, totalDocs: 10, avgdl: 2 }, ['alpha'])
    ).toBeGreaterThan(0);

    // SQL UDFs: multiFuzzyScore (search_score) & bm25Score (bm25_score)
    const db = await openTestDb();
    registerFuzzySearch(db);
    await db.createTable('u', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
    ]);
    await db.insertMany('u', [
      { id: 1, title: 'alpha beta gamma' },
      { id: 2, title: 'alpha beta' },
      { id: 3, title: 'alpha' },
    ]);

    const rows = await db
      .from('u')
      .select([
        'id',
        multiFuzzyScore(['title'], 'alpha beta gamma', { minShouldMatch: 2 }).as('f_msm'),
        multiFuzzyScore(['title'], 'alpha beta gamma', { minShouldMatch: '67%' }).as('f_pct'),
        multiFuzzyScore(['title'], 'alpha beta gamma', { matchAll: false }).as('f_or'),
        multiFuzzyScore(['title'], 'alpha alpha beta', { minShouldMatch: 2 }).as('f_dup'),
        multiFuzzyScore(['title'], 'alpha beta gamma', { combineWith: 'AND', minShouldMatch: NaN }).as('f_nan'),
        multiFuzzyScore(['title'], 'alpha beta gamma', { combineWith: 'AND', minShouldMatch: Infinity }).as('f_inf'),
        bm25Score(['title'], 'alpha beta gamma', { combineWith: 'AND' }).as('b_and'),
        bm25Score(['title'], 'alpha beta gamma', { minShouldMatch: 2 }).as('b_msm'),
        bm25Score(['title'], 'alpha beta gamma', { combineWith: 'OR' }).as('b_or'),
        bm25Score(['title'], 'alpha beta gamma', { combineWith: 'AND', minShouldMatch: NaN }).as('b_nan'),
        bm25Score(['title'], 'alpha alpha beta', { fuzzy: true, minShouldMatch: 2 }).as('b_fdup'),
      ])
      .orderBy('id', 'asc')
      .toArray();

    expect(rows.map((r: any) => r.f_msm > 0)).toEqual([true, true, false]);
    expect(rows.map((r: any) => r.f_pct > 0)).toEqual([true, true, false]);
    expect(rows.map((r: any) => r.f_or > 0)).toEqual([true, true, true]);
    expect(rows.map((r: any) => r.f_dup > 0)).toEqual([true, true, false]);
    expect(rows.map((r: any) => r.f_nan > 0)).toEqual([true, true, true]);
    expect(rows.map((r: any) => r.f_inf > 0)).toEqual([true, true, true]);
    expect(rows.map((r: any) => r.b_and > 0)).toEqual([true, false, false]);
    expect(rows.map((r: any) => r.b_msm > 0)).toEqual([true, true, false]);
    expect(rows.map((r: any) => r.b_or > 0)).toEqual([true, true, true]);
    expect(rows.map((r: any) => r.b_nan > 0)).toEqual([true, true, true]);
    expect(rows.map((r: any) => r.b_fdup > 0)).toEqual([true, true, false]);
  });
});
