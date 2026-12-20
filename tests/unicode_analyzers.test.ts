import { describe, it, expect, afterEach } from 'vitest';
import { WebDB } from '@ahmadmoussawi/webdb';
import {
  ARABIC_STOP_WORDS,
  BM25Index,
  ENGLISH_STOP_WORDS,
  createAnalyzer,
  createFtsIndex,
  createSearchIndex,
  highlight,
  highlightExpr,
  listFtsIndexes,
  multiFuzzyScore,
  bm25Score,
  computeBM25ScoreRow,
  ngrams,
  ngramSimilarity,
  normalizeArabic,
  normalizeText,
  openFtsIndex,
  registerFuzzySearch,
  resolveAnalyzer,
  searchInMemory,
  snippet,
  snippetExpr,
  tokenize,
  wordNgrams,
} from '@ahmadmoussawi/webdb/search';
import { MemoryStorage } from '@ahmadmoussawi/webdb/storage/memory';
import { testEngine } from './helpers/test_engine.js';

const openDbs: WebDB[] = [];

async function openTestDb(
  options?: { initialData?: Uint8Array; readOnly?: boolean }
): Promise<WebDB> {
  const storage = new MemoryStorage();
  const name = `unicode_test_${Math.random().toString(36).slice(2)}`;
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
    const db = await WebDB.open({
      name,
      engine: testEngine(),
      storage,
      crossTabSync: false,
    });
    openDbs.push(db);
    return db;
  }
  const db = await WebDB.open({
    name,
    engine: testEngine(),
    storage,
    initialData: options?.initialData,
    crossTabSync: false,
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

describe('Unicode \\p{Mn} Normalization & Arabic Folding', () => {
  it('strips combining marks across scripts and preserves composed characters', () => {
    expect(normalizeText('بِسْمِ اللَّهِ')).toBe('بسم الله');
    expect(normalizeText('أعمال القرآن')).toBe('اعمال القران');
    expect(normalizeText('سؤال')).toBe('سوال');
    expect(normalizeText('رئيس')).toBe('رييس');
    expect(normalizeText('שָׁלוֹם')).toBe('שלום');
    expect(normalizeText('नमस्ते').length).toBeGreaterThan(0);
    expect(normalizeText('한국어')).toBe('한국어');
    expect(normalizeText('Café München')).toBe('cafe munchen');
    expect(normalizeText('Cafe\u0301')).toBe('cafe');
  });

  it('applies Arabic orthographic folding and honors individual option toggles', () => {
    expect(normalizeArabic('بِسْمِ ٱللَّهِ')).toBe('بسم الله');
    expect(normalizeArabic('المناجاة الشعبانية')).toBe('المناجاه الشعبانيه');
    expect(normalizeArabic('المناجاه الشعبانيه')).toBe('المناجاه الشعبانيه');
    expect(normalizeArabic('موسى')).toBe('موسي');
    expect(normalizeArabic('رمضــــان')).toBe('رمضان');
    expect(normalizeArabic('کتاب فارسی')).toBe('كتاب فارسي');

    expect(normalizeArabic('رمضــــان', { stripTatweel: false })).toBe('رمضــــان');
    expect(normalizeArabic('المناجاة', { foldTaMarbuta: false })).toBe('المناجاة');
    expect(normalizeArabic('موسى', { foldAlefMaksura: false })).toBe('موسى');
    expect(normalizeArabic('أعمال', { foldAlef: false })).toBe('أعمال');
    expect(normalizeArabic('إسلام', { foldAlef: false })).toBe('إسلام');
    expect(normalizeArabic('آخر', { foldAlef: false })).toBe('آخر');
    expect(normalizeArabic('ٱلله', { foldAlef: false })).toBe('ٱلله');
    expect(normalizeArabic(null)).toBe('');
    expect(normalizeArabic(undefined)).toBe('');
    expect(normalizeArabic('کتاب', { foldPersianVariants: false })).toBe('کتاب');
  });

  it('preserves original vocalized/non-Latin text inside <mark> for highlight() and snippet()', () => {
    expect(highlight('بِسْمِ اللَّهِ الرَّحْمَٰنِ', 'بسم الله')).toBe(
      '<mark>بِسْمِ</mark> <mark>اللَّهِ</mark> الرَّحْمَٰنِ'
    );
    expect(highlight('شهر رمضــــان المبارك', 'رمضان', { analyzer: 'arabic' })).toBe(
      'شهر <mark>رمضــــان</mark> المبارك'
    );
    expect(highlight('المناجاة الشعبانية', 'المناجاه', { analyzer: 'arabic' })).toBe(
      '<mark>المناجاة</mark> الشعبانية'
    );
    expect(highlight('שָׁלוֹם עוֹלָם', 'שלום')).toBe('<mark>שָׁלוֹם</mark> עוֹלָם');
    expect(highlight('Cafe\u0301 latte', 'cafe')).toBe('<mark>Cafe\u0301</mark> latte');

    const longBody = 'هذا نص طويل جداً يتحدث عن المناجاة الشعبانية في شهر رمضان المبارك مع الكثير من التفاصيل.';
    const snip = snippet(longBody, 'المناجاه', { analyzer: 'arabic', size: 40 });
    expect(snip).toContain('<mark>المناجاة</mark>');
  });

  it('supports built-in and custom stop-word filtering via createAnalyzer and tokenize()', () => {
    expect(ARABIC_STOP_WORDS.length).toBeGreaterThan(20);
    expect(ENGLISH_STOP_WORDS.length).toBeGreaterThan(20);

    const arAn = createAnalyzer({ preset: 'arabic', stopWords: true });
    expect(arAn.tokenize('في أعمال القرآن الكريم من الله')).toEqual([
      'اعمال',
      'القران',
      'الكريم',
      'الله',
    ]);

    const enAn = createAnalyzer({ preset: 'default', stopWords: true });
    expect(enAn.tokenize('The quick brown fox is in the forest')).toEqual([
      'quick',
      'brown',
      'fox',
      'forest',
    ]);

    const customStop = createAnalyzer({
      preset: 'arabic',
      stopWords: ['كريم', 'المبارك'],
    });
    expect(customStop.tokenize('شهر رمضان المبارك')).toEqual(['شهر', 'رمضان']);

    expect(tokenize('المناجاة في رمضان', { analyzer: { preset: 'arabic', stopWords: true } })).toEqual([
      'المناجاه',
      'رمضان',
    ]);
  });
});

describe('Analyzer Hooks Across All Search Modes', () => {
  const arabicDocs = [
    {
      id: 1,
      title: 'المناجاة الشعبانية',
      body: 'بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ — هذه مناجاة عظيمة في شهر رمضــــان المبارك.',
    },
    {
      id: 2,
      title: 'أعمال القرآن الكريم',
      body: 'أدعية مأثورة ومناجاة موسى في ليلة القدر.',
    },
    {
      id: 3,
      title: 'مقال طويل مع بيانات زائدة',
      body: `المناجاة الشعبانية ${'شرح مفصل وتاريخي '.repeat(500)}خاتمة.`,
    },
  ];

  // Simple stemmer stripping trailing 'ing' for custom hook tests
  const customNormalize = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim();
  const customTokenize = (s: string) =>
    s.split(/\s+/).filter(Boolean).map((w) => (w.length > 4 && w.endsWith('ing') ? w.slice(0, -3) : w));

  it('supports analyzer: "arabic" and custom normalize/tokenize in BM25Index & searchInMemory', () => {
    const bm = new BM25Index({
      fields: [
        { name: 'title', weight: 5, highlight: true },
        { name: 'body', weight: 1, snippet: true },
      ],
      idField: 'id',
      analyzer: { preset: 'arabic', stopWords: true },
    });
    bm.addDocuments(arabicDocs);

    const r1 = bm.search('المناجاه في رمضان');
    expect(r1.hits.map((h) => h.id)).toContain(1);
    expect(r1.hits[0].highlights.title).toContain('<mark>المناجاة</mark>');
    expect(r1.hits[0].snippets.body).toContain('<mark>رمضــــان</mark>');

    expect(bm.search('اعمال القران موسي').hits[0].id).toBe(2);

    const memFuzzy = searchInMemory(arabicDocs, 'اعمال القران', {
      fields: [{ name: 'title', weight: 5, highlight: true }, 'body'],
      idField: 'id',
      analyzer: 'arabic',
    });
    expect(memFuzzy.hits[0].id).toBe(2);

    const memBm25 = searchInMemory(
      [{ id: 1, title: 'Running fast', body: 'Jumping high' }],
      'runn jump',
      {
        fields: [{ name: 'title', highlight: true }, 'body'],
        idField: 'id',
        algorithm: 'bm25',
        normalize: customNormalize,
        tokenize: customTokenize,
      }
    );
    expect(memBm25.hits.map((h) => h.id)).toEqual([1]);
    expect(memBm25.hits[0].highlights.title).toContain('<mark>Running</mark>');
  });

  it('supports analyzer: "arabic" and custom hooks in SearchIndex (fuzzy UDF mode with overflowed Arabic row & cached BM25 mode)', async () => {
    const db = await openTestDb();
    await db.createTable('arabic_docs', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
    ]);
    await db.insertMany('arabic_docs', arabicDocs);

    // Fuzzy UDF mode (includes overflowed row #3 > 4 KB)
    const fuzzyIdx = createSearchIndex(db, {
      table: 'arabic_docs',
      fields: [
        { name: 'title', weight: 5, highlight: true },
        { name: 'body', weight: 1, snippet: true },
      ],
      analyzer: { preset: 'arabic', stopWords: true },
    });
    const fRes = await fuzzyIdx.search('المناجاه الشعبانيه');
    expect(fRes.hits.map((h) => h.id).sort()).toEqual([1, 3]);
    expect(fRes.hits.find((h) => h.id === 3)?.row.body).toContain('خاتمة.');
    expect(fRes.hits.find((h) => h.id === 1)?.highlights.title).toContain('<mark>المناجاة</mark>');
    fuzzyIdx.destroy();

    // Cached BM25 mode
    const bmIdx = createSearchIndex(db, {
      table: 'arabic_docs',
      fields: [{ name: 'title', weight: 5, highlight: true }, 'body'],
      algorithm: 'bm25',
      analyzer: { preset: 'arabic', stopWords: true },
    });
    expect((await bmIdx.search('بسم الله رمضان')).hits[0].id).toBe(1);
    expect((await bmIdx.search('اعمال القران')).hits[0].id).toBe(2);
    bmIdx.destroy();

    // Custom normalize/tokenize in SearchIndex fuzzy mode
    await db.createTable('en_docs', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
    ]);
    await db.insert('en_docs', { id: 1, title: 'Indexing engines rapidly' });
    const customIdx = createSearchIndex(db, {
      table: 'en_docs',
      fields: [{ name: 'title', highlight: true }],
      normalize: customNormalize,
      tokenize: customTokenize,
    });
    const cRes = await customIdx.search('index');
    expect(cRes.hits.map((h) => h.id)).toEqual([1]);
    expect(cRes.hits[0].highlights.title).toContain('<mark>Indexing</mark>');
    customIdx.destroy();
  });

  it('persists built-in Arabic analyzer & stop-words inside .webdb snapshots for zero-config read-only hydration', async () => {
    const db = await openTestDb();
    await db.createTable('library', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
    ]);
    await db.insertMany('library', arabicDocs);

    const fts = await createFtsIndex(db, {
      name: 'lib_ar',
      table: 'library',
      fields: [
        { name: 'title', weight: 5, highlight: true },
        { name: 'body', weight: 1, snippet: true },
      ],
      analyzer: { preset: 'arabic', stopWords: true },
    });
    // Stop-word "في" should not appear in indexed matches
    expect((await fts.search('في')).total).toBe(0);
    const snap = await db.exportBinary();
    fts.close();

    // Open read-only with ZERO analyzer options — must reconstruct preset + stopWords from ROW_ID_META!
    const roDb = await openTestDb({ initialData: snap, readOnly: true });
    const roFts = await openFtsIndex<any>(roDb, 'lib_ar');

    expect((await roFts.search('في')).total).toBe(0);
    const r1 = await roFts.search('بسم الله رمضان');
    expect(r1.hits.map((h) => h.id)).toEqual([1]);
    expect(r1.hits[0].snippets.body).toContain('<mark>بِسْمِ</mark>');
    expect(r1.hits[0].snippets.body).toContain('<mark>رمضــــان</mark>');

    const r2 = await roFts.search('المناجاه الشعبانيه');
    expect(r2.hits.map((h) => h.id).sort()).toEqual([1, 3]);
    expect(r2.hits.find((h) => h.id === 1)?.highlights.title).toContain('<mark>المناجاة</mark>');
    expect((await roFts.search('اعمال القران موسي')).hits[0].id).toBe(2);
    roFts.close();

    // Also verify SearchIndex persisted: true + analyzer: 'arabic'
    const pIdx = createSearchIndex(roDb, {
      table: 'library',
      fields: [{ name: 'title', weight: 5, highlight: true }, 'body'],
      persisted: { name: 'lib_ar' },
      analyzer: { preset: 'arabic', stopWords: true },
    });
    expect((await pIdx.search('اعمال القران')).hits[0].id).toBe(2);
    pIdx.destroy();

    // Custom JS normalize/tokenize on FtsIndex passed at open time
    await db.createTable('stemmed', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
    ]);
    await db.insert('stemmed', { id: 1, title: 'Building fast databases' });
    const stemFts = await createFtsIndex(db, {
      name: 'stem_idx',
      table: 'stemmed',
      fields: ['title'],
      normalize: customNormalize,
      tokenize: customTokenize,
    });
    const stemSnap = await db.exportBinary();
    stemFts.close();

    const roStemDb = await openTestDb({ initialData: stemSnap, readOnly: true });
    const roStemFts = await openFtsIndex(roStemDb, 'stem_idx', {
      normalize: customNormalize,
      tokenize: customTokenize,
    });
    expect((await roStemFts.search('build')).hits.map((h) => h.id)).toEqual([1]);
    roStemFts.close();
  });

  it('covers ZWNJ/ZWJ highlighting, XSS escaping, custom stemmer exact match, and stop-word edge cases', () => {
    // Persian ZWNJ & Devanagari ZWJ stay intact as single highlighted tokens
    expect(highlight('من می‌خواهم کتاب‌های خوب بخوانم', 'می‌خواهم', { analyzer: 'arabic' })).toBe(
      'من <mark>می‌خواهم</mark> کتاب‌های خوب بخوانم'
    );
    expect(highlight('كتاب‌های قدیمی', 'کتابهای', { analyzer: 'arabic' })).toBe(
      '<mark>كتاب‌های</mark> قدیمی'
    );
    expect(highlight('क्‍ष test', 'क्‍ष')).toBe('<mark>क्‍ष</mark> test');

    // XSS escaping inside highlighted vocalized Arabic
    expect(highlight('<script>بِسْمِ</script>', 'بسم')).toBe(
      '&lt;script&gt;<mark>بِسْمِ</mark>&lt;/script&gt;'
    );

    // Custom stemmer with fuzzy: false, prefix: false
    expect(
      highlight('Running fast', 'runn', {
        fuzzy: false,
        prefix: false,
        normalize: customNormalize,
        tokenize: customTokenize,
      })
    ).toBe('<mark>Running</mark> fast');

    // Fuzzy highlight does NOT highlight stop words
    expect(
      highlight('they are here', 'them', {
        fuzzy: true,
        analyzer: { preset: 'default', stopWords: true },
      })
    ).toBe('they are here');

    // Stop words: Set, empty [], empty Set, false, foldAlefMaksura: false, foldAlef: false
    const setAn = createAnalyzer({ preset: 'arabic', stopWords: new Set(['كريم', 'شهر']) });
    expect(setAn.tokenize('في شهر رمضان كريم')).toEqual(['في', 'رمضان']);

    const emptyArrAn = createAnalyzer({ preset: 'default', stopWords: [] });
    expect(emptyArrAn.serialized.stopWords).toBeUndefined();
    expect(emptyArrAn.tokenize('the quick')).toEqual(['the', 'quick']);

    const emptySetAn = createAnalyzer({ preset: 'default', stopWords: new Set() });
    expect(emptySetAn.serialized.stopWords).toBeUndefined();

    const falseStopAn = createAnalyzer({ preset: 'arabic', stopWords: false });
    expect(falseStopAn.tokenize('في رمضان')).toEqual(['في', 'رمضان']);

    const preserveMaksura = createAnalyzer({
      preset: 'arabic',
      arabic: { foldAlefMaksura: false },
      stopWords: true,
    });
    expect(preserveMaksura.tokenize('إلى على حتى رمضان')).toEqual(['رمضان']);

    const preserveAlef = createAnalyzer({
      preset: 'arabic',
      arabic: { foldAlef: false },
      stopWords: true,
    });
    expect(preserveAlef.tokenize('أو أن إن إذا أنت أنا رمضان')).toEqual(['رمضان']);

    // Stop-word-only query and stop-word-only doc (no NaN)
    const bm = new BM25Index({
      fields: ['body'],
      idField: 'id',
      analyzer: { preset: 'default', stopWords: true },
    });
    bm.addDocument({ id: 1, body: 'the and of in' });
    bm.addDocument({ id: 2, body: 'webdb search engine' });
    expect(bm.search('the and').total).toBe(0);
    const res = bm.search('webdb');
    expect(res.hits[0].id).toBe(2);
    expect(Number.isFinite(res.hits[0].score)).toBe(true);

    // ngrams / wordNgrams / ngramSimilarity with Arabic preset
    expect(wordNgrams('المناجاة الشعبانية في رمضان', 2, { analyzer: { preset: 'arabic', stopWords: true } })).toEqual([
      'المناجاه الشعبانيه',
      'الشعبانيه رمضان',
    ]);
    expect(ngrams('بِسْمِ', 2, { analyzer: 'arabic' })).toEqual(['بس', 'سم']);
    expect(ngramSimilarity('المناجاة', 'المناجاه', 2, { analyzer: 'arabic' })).toBe(1);
  });

  it('handles resolveAnalyzer precedence and defensive edge cases', () => {
    // Top-level overrides analyzer object
    const overridden = resolveAnalyzer({
      analyzer: {
        preset: 'arabic',
        locale: 'ar-EG',
        normalize: () => 'from-obj',
        tokenize: () => ['obj'],
      },
      locale: 'ar-LB',
      normalize: () => 'from-top',
      tokenize: () => ['top'],
    });
    expect(overridden.locale).toBe('ar-LB');
    expect(overridden.normalize('x')).toBe('from-top');
    expect(overridden.tokenize('x')).toEqual(['top']);

    // Invalid preset clamps to 'default', empty locale falls back
    const clamped = resolveAnalyzer({ analyzer: 'invalid' as any, locale: '' });
    expect(clamped.preset).toBe('default');
    expect(clamped.locale).toBe('en');

    // Defensive custom hooks returning null / untrimmed / non-string array entries
    const defensive = resolveAnalyzer({
      analyzer: {
        stopWords: ['skip'],
        normalize: (s) => (s === 'null' ? (null as any) : `  ${s.toLowerCase()}  `),
        tokenize: () => ['  skip  ', 123 as any, '', '  keep  '],
      },
    });
    expect(defensive.normalize('null')).toBe('');
    expect(defensive.tokenize('anything')).toEqual(['keep']);
  });

  it('preserves analyzer across FtsIndex rebuild, optimize, ifNotExists, sub-options, and SearchIndex persisted auto-open', async () => {
    const db = await openTestDb();
    await db.createTable('ar_life', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
    ]);
    await db.insertMany('ar_life', [
      { id: 1, title: 'المناجاة الشعبانية في رمضان' },
      { id: 2, title: 'أعمال القرآن' },
    ]);

    const fts = await createFtsIndex(db, {
      name: 'ar_life_idx',
      table: 'ar_life',
      fields: ['title'],
      locale: 'ar-LB',
      analyzer: {
        preset: 'arabic',
        locale: 'ar-EG',
        stopWords: true,
        arabic: { foldTaMarbuta: false },
      },
    });
    expect(fts.locale).toBe('ar-LB');

    // rebuild() MUST preserve analyzer metadata & arabic sub-options!
    await fts.rebuild();
    const infos = await listFtsIndexes(db);
    expect(infos[0].analyzer?.preset).toBe('arabic');
    expect(infos[0].analyzer?.stopWords).toBe(true);
    expect(infos[0].analyzer?.arabic?.foldTaMarbuta).toBe(false);

    // Incremental CRUD + optimize() with Arabic analyzer
    await db.insert('ar_life', { id: 3, title: 'رمضــــان المبارك' });
    await fts.optimize();
    expect((await fts.search('رمضان')).hits.map((h) => h.id).sort()).toEqual([1, 3]);

    // Export and reopen read-only: foldTaMarbuta: false MUST be preserved!
    const snap = await db.exportBinary();
    fts.close();
    const roDb = await openTestDb({ initialData: snap, readOnly: true });
    const roFts = await openFtsIndex(roDb, 'ar_life_idx');
    expect((await roFts.search('المناجاه')).total).toBe(0);
    expect((await roFts.search('المناجاة')).hits.map((h) => h.id)).toEqual([1]);
    expect((await roFts.search('في')).total).toBe(0);
    roFts.close();

    // SearchIndex persisted: true auto-opens existing Arabic index WITHOUT passing analyzer
    const autoSearch = createSearchIndex(roDb, {
      table: 'ar_life',
      fields: ['title'],
      persisted: { name: 'ar_life_idx' },
    });
    expect((await autoSearch.search('المناجاة')).hits.map((h) => h.id)).toEqual([1]);
    expect((await autoSearch.search('المناجاه')).total).toBe(0);
    autoSearch.destroy();

    // createFtsIndex(..., { ifNotExists: true }) MUST forward custom hooks
    await db.createTable('re_hooks', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
    ]);
    await db.insert('re_hooks', { id: 1, title: 'Building fast engines' });
    const first = await createFtsIndex(db, {
      name: 're_hooks_idx',
      table: 're_hooks',
      fields: ['title'],
      normalize: customNormalize,
      tokenize: customTokenize,
    });
    first.close();

    const reopened = await createFtsIndex(db, {
      name: 're_hooks_idx',
      table: 're_hooks',
      fields: ['title'],
      ifNotExists: true,
      normalize: customNormalize,
      tokenize: customTokenize,
    });
    expect((await reopened.search('build')).hits.map((h) => h.id)).toEqual([1]);
    reopened.close();
  });

  it('supports UDF expression helpers with Set stop words, concurrent SearchIndex analyzers, and analyzer.locale', async () => {
    const db = await openTestDb();
    registerFuzzySearch(db);
    await db.createTable('udf_ar', [
      { name: 'id', type: 'INT32', primaryKey: true },
      { name: 'title', type: 'TEXT' },
      { name: 'body', type: 'TEXT' },
    ]);
    await db.insertMany('udf_ar', [
      { id: 1, title: 'المناجاة في رمضان', body: 'شهر رمضــــان المبارك طويل جداً مع تفاصيل كثيرة' },
      { id: 2, title: 'أعمال القرآن', body: 'تفسير القرآن الكريم' },
    ]);

    const setAnalyzer = { preset: 'arabic' as const, stopWords: new Set(['في', 'شهر']) };
    const rows = await db
      .from('udf_ar')
      .select([
        'id',
        multiFuzzyScore(['title', 'body'], 'المناجاه في رمضان', { analyzer: setAnalyzer }).as('fscore'),
        bm25Score(['title', 'body'], 'المناجاه في رمضان', { analyzer: setAnalyzer }).as('bscore'),
        highlightExpr('title', 'المناجاه في', { analyzer: setAnalyzer }).as('hl'),
        snippetExpr('body', 'رمضان شهر', { analyzer: setAnalyzer, size: 30 }).as('snip'),
      ])
      .orderBy('id', 'asc')
      .toArray();

    expect(rows[0].fscore).toBeGreaterThan(0);
    expect(rows[0].bscore).toBeGreaterThan(0);
    expect(rows[0].hl).toBe('<mark>المناجاة</mark> في رمضان');
    expect(rows[0].snip).toContain('<mark>رمضــــان</mark>');
    expect(rows[1].fscore).toBe(0);

    // computeBM25ScoreRow precedence: analyzerHooks wins over config
    const scoreWithHook = computeBM25ScoreRow(
      'المناجاه',
      { weights: [1], locale: 'en', analyzer: 'default' },
      ['المناجاة'],
      { analyzer: 'arabic', locale: 'ar' }
    );
    expect(scoreWithHook).toBeGreaterThan(0);

    // Concurrent SearchIndex instances with different analyzers on the same DB do not collide
    const idxAr = createSearchIndex(db, {
      table: 'udf_ar',
      fields: [{ name: 'title', highlight: true }],
      analyzer: 'arabic',
    });
    const idxDef = createSearchIndex(db, {
      table: 'udf_ar',
      fields: [{ name: 'title', highlight: true }],
      analyzer: { locale: 'ja' },
    });
    const [resAr, resDef] = await Promise.all([
      idxAr.search('المناجاه'),
      idxDef.search('المناجاه', { fuzzy: false }),
    ]);
    expect(resAr.hits.map((h) => h.id)).toEqual([1]);
    expect(resDef.hits.length).toBe(0);
    idxAr.destroy();
    idxDef.destroy();
  });
});
