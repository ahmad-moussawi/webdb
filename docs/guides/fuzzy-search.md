# Fuzzy & Typo-Tolerant Search

WebDB includes an optional **browser-native fuzzy search extension** available via the `@ahmadmoussawi/webdb/search` subpath export.

- **Zero Bundle Impact**: Zero bytes added to core WebDB unless explicitly imported.
- **Zero External Dependencies**: Powered entirely by modern browser primitives (`Intl.Segmenter` for word segmentation, Unicode normalization for accent stripping, and bounded Damerau-Levenshtein distance).
- **Two Flexible Layers**:
  - **High-Level `SearchIndex`**: Automated multi-field weighting, typo-tolerance thresholds, prefix matching, snippets, and highlights.
  - **Low-Level UDFs & Expressions**: Pure functions, VDBE opcodes, and query builder helpers (`fuzzyMatch`, `multiFuzzyScore`, `highlightExpr`, `snippetExpr`) for custom SQL-like pipelines.

---

## Choosing the Right Search Method

WebDB gives you multiple search strategies depending on your performance requirements, data volume, and UI needs. Use this decision matrix to pick the right one:

| Method | Best For | Typical Use Case | Typo Tolerant? | Performance |
| :--- | :--- | :--- | :--- | :--- |
| **`createSearchIndex(db, ...)`** | Full-featured UI search | Multi-field search bars, instant search with auto-highlighting and snippets | ✅ Yes (edit distance + prefixes) | ⚡⚡ High (vectorized) |
| **Native Opcode (`.where('col', 'fuzzy', q)`)** | Ultra-fast boolean filter | Filtering large tables (10,000+ rows) directly in C/Wasm bytecode without scoring | ✅ Yes (1–2 edits) | ⚡⚡⚡ Maximum (native C/Wasm) |
| **Search UDFs (`fuzzy_score`, `search_score`)** | Custom SQL queries | Integrating fuzzy ranking with complex joins, groupings, or custom math | ✅ Yes | ⚡⚡ High (vectorized) |
| **BM25 Search (`algorithm: 'bm25'`)** | Long-form documents | Blog posts, documentation, articles where term frequency (TF-IDF) matters | ✅ Optional (`fuzzy`, `prefix`) | ⚡⚡⚡ High (inverted index + cached) |
| **Persisted FTS (`createFtsIndex` / `persisted: true`)** | Pre-indexed snapshots & offline PWAs | Large or overflow-heavy corpora exported in `.webdb` snapshots and hydrated read-only | ✅ Optional (`fuzzy`, `prefix`) | ⚡⚡⚡ Maximum (lazy SSTable blocks) |
| **N-Gram Similarity (`ngram_similarity`)** | Substrings & unspaced text | SKUs, serial numbers, partial codes, or CJK text (Chinese, Japanese) | ✅ Yes (n-gram overlap) | ⚡⚡ High (vectorized) |
| **`searchInMemory(items, ...)`** | Non-database arrays | Client-side dropdowns, command palettes (`Cmd+K`), navigation menus | ✅ Yes | ⚡⚡ High (in-memory) |

---

## Quickstart: High-Level `SearchIndex`

The `SearchIndex` class provides an out-of-the-box search engine that coordinates field weighting, ranking, and highlighting across multiple columns.

```ts
import { WebDB, WasmEngine, IdbStorage } from '@ahmadmoussawi/webdb';
import { createSearchIndex } from '@ahmadmoussawi/webdb/search';

const db = await WebDB.open({
  engine: new WasmEngine(),
  storage: new IdbStorage('docs_app'),
});

// 1. Create a search index for your table
const searchIndex = createSearchIndex(db, {
  table: 'articles',
  fields: [
    { name: 'title', weight: 10, highlight: true },
    { name: 'tags', weight: 5 },
    { name: 'body', weight: 1, snippet: true },
  ],
  idField: 'id',
});

// 2. Search with typo tolerance & prefix matching
const result = await searchIndex.search('relatinal databaes', {
  limit: 10,
  filter: (qb) => qb.where('category', '=', 'Guides'),
});

console.log(`Found ${result.total} results in ${result.durationMs.toFixed(1)}ms:`);

for (const hit of result.hits) {
  console.log(`[Score: ${hit.score}] #${hit.id}`);
  console.log('Title (Highlighted):', hit.highlights.title);
  console.log('Body (Snippet):', hit.snippets.body);
  console.log('Original Row:', hit.row);
}
```

### Reactive Search with Live Queries

`SearchIndex.buildQuery()` returns WebDB's standard `QueryBuilder`, allowing you to bind live queries that update automatically as the user types:

```ts
import { useLiveQuery } from '@ahmadmoussawi/webdb/react'; // or /vue, /angular

function SearchComponent({ query, category }) {
  const { data: results } = useLiveQuery(
    () =>
      searchIndex.buildQuery(query, {
        limit: 20,
        filter: (qb) => (category ? qb.where('category', '=', category) : qb),
      }),
    [query, category],
    { db }
  );

  return (
    <ul>
      {results?.map((row) => (
        <li key={row.id}>
          <span dangerouslySetInnerHTML={{ __html: row._search_hl_title || row.title }} />
          <p dangerouslySetInnerHTML={{ __html: row._search_snip_body || row.body }} />
        </li>
      ))}
    </ul>
  );
}
```

### Storage Architecture: Zero-Shadow Default vs. Opt-In Persisted FTS Shadow Tables

WebDB supports both zero-overhead querying and opt-in persisted full-text shadow tables depending on which mode you choose:

- **Default `SearchIndex` (fuzzy) & in-memory `BM25Index`** create **zero shadow tables** (0 bytes extra disk footprint). Fuzzy mode queries your table directly; BM25 mode caches an in-memory inverted index incrementally synced via `db.subscribe()`.
- **Opt-in Persisted FTS (`createFtsIndex` or `persisted: true`)** creates **one hidden system shadow table** per index (`_webdb_fts_<name>`, flagged with `TableFlag.SYSTEM` so `db.listTables()` and `db.getTableNames()` hide it by default). It stores sorted front-coded binary term-posting blocks plus an incremental delta log updated atomically inside `db.onBeforeCommit()`, preserved across `exportBinary()`, `importBinary()`, and `compact()`, and hydrated on `readOnly` snapshots with lazy block loading.

| Property | Default `SearchIndex` (Fuzzy) | Cached `BM25Index` (In-Memory) | Persisted `FtsIndex` (System Shadow Table) |
| :--- | :--- | :--- | :--- |
| **Storage Footprint** | **0 bytes extra** (queries table directly) | **0 bytes on disk** (inverted map in JS memory) | **1 system table** (`_webdb_fts_<name>`, compact binary blocks) |
| **Data Sync & Consistency** | Always in sync (direct scan) | Incrementally synced via `db.subscribe()` | **ACID atomic** via `db.onBeforeCommit()` / `onCommit()` |
| **Write Overhead** | None | In-memory update on commit | Single delta-log row append (auto-compacted at threshold) |
| **Cold Snapshot Startup** | Instant (no index to load) | Rebuilds on first query | **Lazy** (`META` + `DOCS` + deltas; term blocks loaded on demand) |
| **Read-Only Snapshots** | ✅ Works | ✅ Works | ✅ Works (zero writes; lazy block reads) |
| **Reactivity & Filters** | Native `buildQuery()` + `useLiveQuery` | PK-only pre-filter via `options.filter` | PK-only pre-filter + chunked top-K hydration |

When you call `searchIndex.search(query)` or `searchIndex.buildQuery(query)` in the default fuzzy mode:
1. It queries your **existing table directly** (`table: 'articles'`).
2. It dynamically compiles vectorized relevance scoring (`multiFuzzyScore`), hit highlighting (`highlightExpr`), and contextual snippets (`snippetExpr`) into the query's projection and `WHERE` filter.
3. If your query includes standard filters (e.g. `.where('user_id', '=', currentUserId)` or `.where('published', '=', true)`), WebDB uses your table's existing B+Tree index to prune candidate rows first, executing search scoring only on the matching slice.

---

## Low-Level Search UDFs & Custom Queries

If you prefer building your own queries using WebDB's expression builder, you can register and invoke the search UDFs directly in `.select()`, `.where()`, and `.orderBy()`.

### 1. Register Search UDFs

Call `registerFuzzySearch(db)` once after opening your database:

```ts
import { WebDB, WasmEngine, IdbStorage } from '@ahmadmoussawi/webdb';
import { registerFuzzySearch } from '@ahmadmoussawi/webdb/search';

const db = await WebDB.open({
  engine: new WasmEngine(),
  storage: new IdbStorage('my_app'),
});
registerFuzzySearch(db);
```

### 2. Available Functions Reference

Calling `registerFuzzySearch(db)` registers the following UDFs into WebDB's query engine. All functions are vectorized with power-of-two batching (128 rows per chunk) for fast multi-row evaluation.

#### Matching & Relevance Scoring Functions

| Function & Signature | Return Type | When to Use | Example Expression |
| :--- | :--- | :--- | :--- |
| **`fuzzy(col, query, [fuzzy=1], [prefix=1])`** | `INT32` (1 or 0) | **Boolean Filtering**: Check whether a text column matches any token in the search query with optional typo tolerance and prefix matching. | `"fuzzy(title, 'databse') = 1"` |
| **`fuzzy_score(col, query, [weight=1], [fuzzy=1], [prefix=1])`** | `FLOAT64` | **Single-Field Ranking**: Compute a weighted relevance score for a single column. Exact matches score highest (3), followed by prefix matches (2) and typos (1). | `"fuzzy_score(name, 'alex', 10) as rank"` |
| **`search_score(query, configJson, ...cols)`** | `FLOAT64` | **Multi-Field Weighted Ranking**: Compute an aggregate relevance score across multiple columns using a JSON configuration specifying field weights. | `"search_score('engine', '{\"weights\":[10,1]}', title, body)"` |
| **`bm25_score(query, configJson, ...cols)`** | `FLOAT64` | **Document Search**: Probabilistic BM25 ranking across multiple columns for long-form articles, documentation, or notes. | `"bm25_score('database', '{}', title, body)"` |
| **`ngram_similarity(col, query, [n=3])`** | `FLOAT64` (0.0–1.0) | **Substring & Code Matching**: Calculate character n-gram overlap (Sørensen-Dice) for fuzzy substring searches, SKUs, or CJK text. | `"ngram_similarity(sku, 'A1B2') > 0.6"` |

#### UI Presentation & Text Utilities

| Function & Signature | Return Type | When to Use | Example Expression |
| :--- | :--- | :--- | :--- |
| **`highlight(text, query, [fuzzy=1], [prefix=1], [tag='mark'], [class=''], [analyzerKey=''])`** | `TEXT` (HTML) | **Hit Highlighting**: Wraps matched or typo-matched words with `<mark>` tags (or custom HTML tags/classes) for UI display. | `"highlight(title, 'sql') as highlighted_title"` |
| **`snippet(text, query, [fuzzy=1], [prefix=1], [size=140], [tag='mark'], [class=''], [ellipsis='…'], [analyzerKey=''])`** | `TEXT` (HTML) | **Contextual Snippets**: Extracts a bounded character window (default 140 chars) around the first match with an ellipsis (`…`). | `"snippet(body, 'index', 1, 1, 120) as snippet_html"` |
| **`word_count(text)`** | `INT32` | **Text Metrics**: Counts the number of words in a text column (useful for article length or reading time). | `"word_count(content) as total_words"` |
| **`normalize_text(text)`** | `TEXT` | **Text Cleaning**: Strips all Unicode combining marks (`\p{Mn}` — Latin accents, Arabic harakat, Hebrew niqqud, etc.), recomposes to NFC, and lowercases text. | `"normalize_text(city) = 'munchen'"` |

---

### 3. Expression Helpers in Queries

Rather than writing raw SQL strings, you can use the type-safe expression helpers (`fuzzyMatch`, `multiFuzzyScore`, `highlightExpr`, `snippetExpr`) directly with `db.from(...)`:

```ts
import {
  fuzzyMatch,
  multiFuzzyScore,
  highlightExpr,
  snippetExpr,
} from '@ahmadmoussawi/webdb/search';

const q = 'storge engine';

const score = multiFuzzyScore(
  [
    { name: 'title', weight: 10 },
    { name: 'body', weight: 1 },
  ],
  q
);

const rows = await db
  .from('articles')
  .select([
    'id',
    'title',
    highlightExpr('title', q).as('title_html'),
    snippetExpr('body', q, { size: 120 }).as('snippet_html'),
    score.as('score'),
  ])
  .where(score.gt(0))
  .where('published', '=', true)
  .orderBy('score', 'desc')
  .limit(20)
  .toArray();
```

### 4. Simple Boolean Filtering

To check whether a single column matches a query with typo tolerance:

```ts
const results = await db
  .from('products')
  .where(fuzzyMatch('name', userSearchInput))
  .toArray();
```

---

## BM25 Probabilistic Ranking

WebDB includes full support for **BM25 (Best Matching 25)**, the industry standard probabilistic relevance ranking model featuring Robertson-Spärck Jones inverse document frequency (IDF) and document length normalization.

### When to Use BM25 vs. Fuzzy Scoring
- **Use Fuzzy Scoring (`fuzzy_score` / `SearchIndex`)** for short-to-medium text fields where user typos and prefix completions are common (e.g. names, product titles, addresses, tags).
- **Use BM25 (`BM25Index` / `bm25_score`)** for long-form text (articles, documentation, support tickets, comments) where term frequency matters and rare words should score higher than common stop words.

### 1. In-Memory Inverted `BM25Index`

`BM25Index` uses an inverted posting-list map (`Map<term, Map<docIdx, weightedTf>>`) with lazy sorted vocabulary caches for prefix and fuzzy matching, plus incremental CRUD methods (`addDocument`, `updateDocument`, `removeDocument`, `hasDocument`, `clear`):

```ts
import { searchInMemory, BM25Index } from '@ahmadmoussawi/webdb/search';

// Using searchInMemory with algorithm: 'bm25'
const results = searchInMemory(articles, 'relational engine', {
  fields: [
    { name: 'title', weight: 10, highlight: true },
    { name: 'body', weight: 1, snippet: true },
  ],
  algorithm: 'bm25',
  bm25: { k1: 1.2, b: 0.75 },
});

// Or using BM25Index directly with incremental maintenance:
const index = new BM25Index({
  fields: [{ name: 'title', weight: 10 }, { name: 'body', weight: 1 }],
  idField: 'id',
  fuzzy: true,
  prefix: true,
});
index.addDocuments(articles);
index.updateDocument({ id: 1, title: 'Updated title', body: 'Updated body' });
index.removeDocument(2);

const hits = index.search('high performance storage', { limit: 10, offset: 0 });
```

### Query Matching Semantics (`matchAll`, `combineWith`, `minShouldMatch`)

`BM25Index`, `FtsIndex`, `SearchIndex`, `searchInMemory`, `scoreRow`, `multiFuzzyScore`, and `bm25Score` share consistent boolean term-matching options:

- **`matchAll?: boolean`**: When `true`, every **unique** query token must match (after normalization and stop-word filtering).
- **`combineWith?: 'AND' | 'OR'`**: Boolean term combination mode. Defaults to `'OR'` for BM25/FTS (`BM25Index`, `FtsIndex`, `bm25Score`, `SearchIndex` with `algorithm: 'bm25'` or `persisted: true`, and `searchInMemory` with `algorithm: 'bm25'`) and `'AND'` for fuzzy scoring (`SearchIndex` in fuzzy mode, `searchInMemory` in fuzzy mode, `scoreRow`, and `multiFuzzyScore`).
- **`minShouldMatch?: number | string`**: Minimum number of unique query tokens required to match (results are clamped to `[1, uniqueTermCount]`):
  - Positive integer `>= 1` (e.g. `2`): exact minimum count.
  - Decimal `0 < n < 1` (e.g. `0.75`): fraction of unique terms (`floor(total * n)`).
  - Negative integer `<= -1` (e.g. `-1`): `total + n` (allow up to `|n|` missing terms).
  - Negative decimal `-1 < n < 0` (e.g. `-0.25`): `total - floor(total * |n|)`.
  - Percentage string (e.g. `'75%'`, `'-25%'`): percentage of unique terms.

**Precedence:** Per-query options cleanly override index-level defaults (even across different aliases, e.g. passing `{ combineWith: 'OR' }` overrides an index configured with `minShouldMatch: 3`). Within a single options object, precedence is `minShouldMatch` > `combineWith` > `matchAll`. Duplicate query tokens are deduplicated for match-count checks while preserving additive relevance scoring.

```ts
// Require all 4 terms on a multi-word BM25 or persisted FTS query:
const exactAll = await fts.search('relational storage engine wal', { combineWith: 'AND' });

// Require at least 3 of 4 terms (75%):
const most = index.search('relational storage engine wal', { minShouldMatch: '75%' });

// Persist default AND semantics inside a .webdb snapshot (zero-config on read-only open):
const ftsAnd = await createFtsIndex(db, {
  name: 'articles_and',
  table: 'articles',
  fields: ['title', 'body'],
  combineWith: 'AND',
});
```

### 2. Cached Table-Level BM25 with `SearchIndex`

In non-persisted BM25 mode, `SearchIndex` builds the inverted `BM25Index` once and keeps it incrementally synchronized via `db.subscribe()`. Call `invalidateCache()` to force a rebuild or `destroy()` / `close()` to detach listeners when you're done:

```ts
const searchIndex = createSearchIndex(db, {
  table: 'articles',
  fields: ['title', 'body'],
  algorithm: 'bm25',
});

const results = await searchIndex.search('database storage');
// Subsequent searches reuse the cached inverted index without rescanning the table.
searchIndex.destroy();
```

---

## Persisted FTS Inside `.webdb` Snapshots (`FtsIndex`)

For pre-indexed `.webdb` snapshots (such as build-time generated content hydrated offline in a PWA), use `createFtsIndex` / `openFtsIndex` — or pass `persisted: true` to `createSearchIndex`.

Each persisted index stores its metadata, document directory, front-coded vocabulary, sorted binary term-posting blocks, and incremental delta log in a single hidden system shadow table (`_webdb_fts_<name>`, flagged with `TableFlag.SYSTEM`). Because it uses regular WebDB pages, it is automatically preserved across `exportBinary()`, `importBinary()`, and `compact()` without changing the `.webdb` binary format.

### Creating, Exporting & Opening Read-Only

```ts
import {
  createFtsIndex,
  openFtsIndex,
  listFtsIndexes,
  dropFtsIndex,
} from '@ahmadmoussawi/webdb/search';

// Build-time / writable DB
const fts = await createFtsIndex(db, {
  name: 'articles_fts',
  table: 'articles',
  fields: [
    { name: 'title', weight: 10, highlight: true },
    { name: 'body', weight: 1, snippet: true },
  ],
  fuzzy: true,
  prefix: true,
  autoOptimizeThreshold: 256, // compact delta log atomically inside tx
});

const snapshot = await db.exportBinary();

// Client-side read-only snapshot (zero writes, lazy block loading)
const roFts = await openFtsIndex(roDb, 'articles_fts');
const res = await roFts.search('relational database', { limit: 10 });
```

### Maintenance & Introspection

```ts
const all = await listFtsIndexes(db);
const info = await fts.stats(); // { totalDocuments, averageDocumentLength, totalTerms, blockCount, deltaCount, cachedBlocks }

await fts.optimize(); // merge delta log into compact term blocks without rescanning source table
await fts.rebuild();  // rebuild index completely from source table
fts.close();          // detach hooks and clear in-memory caches (keeps persisted data)
await fts.drop();     // drop backing shadow table and detach hooks (or dropFtsIndex(db, 'articles_fts'))
```

### Using Persisted FTS via `SearchIndex`

Setting `persisted: true` (or `{ name, autoSync, autoOptimizeThreshold, blockTargetBytes }`) on `createSearchIndex` automatically opens an existing shadow table on read-only snapshots or creates one on writable databases, and defaults `algorithm` to `'bm25'`:

```ts
const searchIndex = createSearchIndex(db, {
  table: 'articles',
  fields: [
    { name: 'title', weight: 10, highlight: true },
    { name: 'body', weight: 1, snippet: true },
  ],
  persisted: true,
});

const results = await searchIndex.search('database storage');
const backingFts = await searchIndex.getFtsIndex();
searchIndex.destroy();
```

---

## N-Grams & N-Gram Similarity

Extract character and word n-grams (bigrams, trigrams) and compute the Sørensen-Dice similarity coefficient (0.0 to 1.0):

### When to Use N-Grams
- **Partial / Substring matching**: Searching for substrings inside unsegmented strings or SKUs (e.g. `ABC-1234-XYZ`).
- **CJK Languages**: Chinese, Japanese, and Korean text where whitespace word boundaries don't exist.
- **DNA / Code / Identifiers**: Arbitrary tokens without standard language dictionaries.

```ts
import {
  ngrams,
  wordNgrams,
  ngramSimilarity,
  ngramSimilarityExpr,
} from '@ahmadmoussawi/webdb/search';

// Character n-grams (trigrams)
ngrams('webdb', 3); // ['web', 'ebd', 'bdb']
ngrams('cat', 3, { pad: true }); // ['^^c', '^ca', 'cat', 'at$', 't$$']

// Word n-grams (bigrams for phrase search)
wordNgrams('WebDB is a fast browser database', 2);
// ['webdb is', 'is a', 'a fast', 'fast browser', 'browser database']

// Sørensen-Dice similarity (0.0 to 1.0)
ngramSimilarity('relational', 'relatinal', 2); // 0.82
ngramSimilarity('database', 'database');       // 1.00
ngramSimilarity('apple', 'banana');           // 0.00

// In queries:
const rows = await db.from('articles')
  .select([
    'id',
    ngramSimilarityExpr('title', 'getting started').as('sim_score'),
  ])
  .where(ngramSimilarityExpr('title', 'getting started').gt(0.5))
  .toArray();
```

---

## In-Memory Searching

You can use `@ahmadmoussawi/webdb/search` to rank and highlight pre-loaded JavaScript arrays (such as dropdown items, command palettes, or local settings) without touching the database:

### When to Use In-Memory Search
- Searching client-state arrays (e.g., options in a `Select` component).
- Application command menus (`Cmd+K` palettes).
- Navigation hierarchies or local breadcrumbs.

```ts
import { searchInMemory } from '@ahmadmoussawi/webdb/search';

const items = [
  { id: 1, title: 'Open Settings', description: 'Configure preferences and themes' },
  { id: 2, title: 'Export Snapshot', description: 'Download binary backup of database' },
  { id: 3, title: 'Manage Users', description: 'Create and edit accounts' },
];

const results = searchInMemory(items, 'setings', {
  fields: [
    { name: 'title', weight: 10, highlight: true },
    { name: 'description', weight: 1, snippet: true },
  ],
  idField: 'id',
  limit: 5,
});

console.log(results.hits[0].highlights.title); // "Open <mark>Settings</mark>"
```

---

## Unicode Normalization, Arabic Folding & Custom Analyzers

`normalizeText()` decomposes strings with NFD, strips all Unicode non-spacing combining marks (`\p{Mn}` — covering Latin accents, Arabic *harakat* and NFD-decomposed hamzas, Hebrew *niqqud*, Devanagari marks, etc.), recomposes with NFC (preserving Hangul/CJK), and lowercases. Highlighting and snippets keep original diacritics intact inside `<mark>...</mark>`.

### Arabic Preset & Stop Words

Pass `analyzer: 'arabic'` (or `{ preset: 'arabic', stopWords: true, arabic: { ... } }`) to `SearchIndex`, `BM25Index`, `createFtsIndex`, `searchInMemory`, `highlight`, or `snippet` to enable configurable folding for tatweel (`ـ`), Alif variants (`ٱ آ أ إ`), Ta Marbuta (`ة`/`ه`), Alef Maksura (`ى`/`ي`), and Persian `ک`/`ی`:

```ts
import { createFtsIndex, normalizeArabic } from '@ahmadmoussawi/webdb/search';

normalizeArabic('المناجاة الشعبانية في رمضــــان'); // "المناجاه الشعبانيه في رمضان"

// Built-in preset and stop-word config are serialized in ROW_ID_META inside .webdb snapshots,
// so read-only openFtsIndex(roDb, 'library_ar') works with zero client configuration.
const fts = await createFtsIndex(db, {
  name: 'library_ar',
  table: 'articles',
  fields: [
    { name: 'title', weight: 5, highlight: true },
    { name: 'body', weight: 1, snippet: true },
  ],
  analyzer: {
    preset: 'arabic',
    stopWords: true,
    arabic: {
      stripTatweel: true,
      foldAlef: true,
      foldTaMarbuta: true,
      foldAlefMaksura: true,
      foldPersianVariants: true,
    },
  },
});
```

### Custom `normalize` & `tokenize` Hooks

Provide custom `normalize` / `tokenize` functions for stemming, domain-specific folding, or custom word boundaries across `SearchIndex`, `BM25Index`, `FtsIndex`, `searchInMemory`, `highlight`, and `snippet`:

```ts
const searchIndex = createSearchIndex(db, {
  table: 'articles',
  fields: [{ name: 'title', highlight: true }, 'body'],
  normalize: (text) => text.toLowerCase().replace(/[^a-z0-9\s]/g, '').trim(),
  tokenize: (text) =>
    text.split(/\s+/).filter(Boolean).map((w) => (w.length > 4 && w.endsWith('ing') ? w.slice(0, -3) : w)),
});
```

> When using `FtsIndex` with custom JS `normalize` / `tokenize` functions (which cannot be serialized into `.webdb` binary metadata), pass the same hooks to `openFtsIndex(roDb, name, { normalize, tokenize })`.

---

## Standalone Text Primitives

All underlying text and distance utilities are exported as pure functions:

```ts
import {
  normalizeText,
  tokenize,
  damerauLevenshtein,
  withinEdits,
  matchWord,
  highlight,
  snippet,
  wordCount,
} from '@ahmadmoussawi/webdb/search';

// Diacritic stripping & lowercasing
normalizeText('Café Münchën'); // "cafe munchen"

// Native Intl.Segmenter word tokenization
tokenize('WebDB: ultra-fast relational engine'); // ['webdb', 'ultra', 'fast', 'relational', 'engine']

// Damerau-Levenshtein distance (handles character transpositions)
damerauLevenshtein('tehs', 'thes'); // 1
damerauLevenshtein('wierd', 'weird'); // 1
withinEdits('indexeddb', 'indexddb', 1); // true

// Match evaluation: 3 = exact, 2 = prefix, 1 = typo, 0 = none
matchWord('database', 'database'); // 3
matchWord('database', 'data');     // 2 (prefix)
matchWord('database', 'databaes'); // 1 (typo)

// Safe HTML highlighting
highlight('WebDB is fast', 'fats'); // "WebDB is <mark>fast</mark>"

// Contextual snippets
snippet('Long text with keywords here...', 'keywords', { size: 40 });
// "…text with <mark>keywords</mark> here…"
```

---

## Native C/Wasm Opcodes & UDF Batching

For maximum performance, WebDB provides two acceleration mechanisms:

### 1. Native VDBE Search Opcodes (`OP_STR_FUZZY_MATCH` & `OP_STR_LEVENSHTEIN`)

WebDB core includes native bytecode opcodes in the VDBE engine (`OP_STR_FUZZY_MATCH` `0x44` and `OP_STR_LEVENSHTEIN` `0x45`). They run entirely in linear memory / C / WebAssembly without crossing the JS-WASM boundary for each row.

You can trigger them directly in query filters and expressions:

```ts
import { col, fn } from '@ahmadmoussawi/webdb';

// Native 'fuzzy' operator in where clause
const products = await db.from('products')
  .where('name', 'fuzzy', 'iphne') // Typo-tolerant match for "iPhone"
  .toArray();

// Or using expressions:
const matches = await db.from('products')
  .where("fuzzy(name, 'pixl')")
  .toArray();

// Computing Levenshtein distance in projection:
const scored = await db.from('products')
  .select([
    'id',
    'name',
    fn.levenshtein(col('name'), 'Apple iPhone').as('dist'),
  ])
  .toArray();
```

### 2. Vectorized UDF Batching (`db.registerBatchedFunction`)

To eliminate the overhead of per-row JS function calls when running complex user-defined functions or custom tokenizers, WebDB supports **UDF Batching**:

```ts
// Register a vectorized UDF that receives an entire batch of rows at once:
db.registerBatchedFunction('custom_ranker', (argsBatch) => {
  // argsBatch is an array of argument tuples, e.g. [[row1_val, ...], [row2_val, ...]]
  // Called once per chunk (up to 128 rows, aligned to power of 2) instead of 128 separate JS calls:
  return argsBatch.map(([text, query]) => computeScore(text, query));
}, { returnType: DataType.FLOAT64 });

const results = await db.from('articles')
  .select(['id', "custom_ranker(body, 'search term') as rank"])
  .where('custom_ranker(body, "search term") > 0')
  .toArray();
```

All search UDFs registered by `registerFuzzySearch(db)` automatically support vectorized `batchCall`.

---

## Performance & Optimization Tips

1. **Pre-filter with Indexed Columns**: Because fuzzy scoring runs on candidate rows, apply indexed equality or range filters first:
   ```ts
   db.from('messages')
     .where('channel_id', '=', activeChannelId) // Uses B+Tree index
     .where(score.gt(0))                        // Scans only this channel's messages
   ```
2. **Debounce User Input**: When binding search to user input in `<input>` elements, debounce queries by 100ms–200ms to avoid scoring on every keystroke.
3. **Control Snippet Size**: Keep snippet sizes around 100–160 characters for optimal rendering speed and clean UI presentation.
