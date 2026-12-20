/**
 * @file Browser-native fuzzy & typo-tolerant search extension for WebDB.
 * Zero external dependencies: utilizes modern browser Intl.Segmenter, Unicode normalization,
 * Damerau-Levenshtein distance, inverted-index BM25, and persisted FTS shadow tables.
 */

import {
  DataType,
  ExpressionBuilder,
  col,
  fn,
  type QueryBuilder,
  type TableChangeEvent,
  type WebDB,
} from '@ahmadmoussawi/webdb';

export {
  normalizeText,
  normalizeArabic,
  ARABIC_STOP_WORDS,
  ENGLISH_STOP_WORDS,
  createAnalyzer,
  resolveAnalyzer,
  resolveRequiredTermCount,
  tokenize,
  ngrams,
  wordNgrams,
  ngramSimilarity,
  damerauLevenshtein,
  withinEdits,
  defaultMaxDistance,
  matchWord,
  bestMatch,
  escapeHtml,
  highlight,
  snippet,
  wordCount,
  scoreRow,
  type ArabicNormalizeOptions,
  type TextNormalizer,
  type TextTokenizer,
  type AnalyzerPreset,
  type AnalyzerConfig,
  type AnalyzerOption,
  type AnalyzerHooks,
  type SerializedAnalyzerConfig,
  type ResolvedAnalyzer,
  type QueryCombineMode,
  type QueryMatchOptions,
  type MatchKind,
  type MatchOptions,
  type HighlightOptions,
  type SnippetOptions,
  type ScoreOptions,
  type SearchFieldConfig,
  type SearchHit,
  type SearchResult,
} from './primitives.ts';

export {
  BM25Index,
  bm25Score,
  computeBM25ScoreRow,
  type BM25ConfigPayload,
  type BM25IndexConfig,
  type BM25SearchOptions,
  type MultiScoreField,
} from './bm25.ts';

export {
  FtsIndex,
  FTS_SHADOW_TABLE_PREFIX,
  getFtsShadowTableName,
  createFtsIndex,
  openFtsIndex,
  dropFtsIndex,
  listFtsIndexes,
  type FtsIndexConfig,
  type FtsOpenOptions,
  type FtsSearchOptions,
  type FtsIndexInfo,
  type FtsIndexStats,
} from './fts.ts';

import {
  encodeDocIdKey,
  hasCustomAnalyzerOptions,
  hasQueryMatchOption,
  highlight,
  normalizeFieldConfigs,
  normalizeIdValue,
  normalizeText,
  resolveAnalyzer,
  scoreRow,
  snippet,
  wordCount,
  ngramSimilarity,
  type AnalyzerConfig,
  type AnalyzerHooks,
  type AnalyzerOption,
  type QueryCombineMode,
  type QueryMatchOptions,
  type ResolvedAnalyzer,
  type ScoreOptions,
  type SearchFieldConfig,
  type SearchHit,
  type SearchResult,
  type TextNormalizer,
  type TextTokenizer,
} from './primitives.ts';
import { BM25Index, computeBM25ScoreRow, type MultiScoreField } from './bm25.ts';
import {
  createFtsIndex,
  getFtsShadowTableName,
  openFtsIndex,
  type FtsIndex,
} from './fts.ts';

// ============================================================================
// 1. Per-DB Analyzer Registry & Low-Level UDF Registration
// ============================================================================

const dbAnalyzers = new WeakMap<WebDB, Map<string, AnalyzerHooks>>();
let nextAnalyzerId = 1;

function registerDbAnalyzer(db: WebDB, hooks: AnalyzerHooks): string {
  let map = dbAnalyzers.get(db);
  if (!map) {
    map = new Map<string, AnalyzerHooks>();
    dbAnalyzers.set(db, map);
  }
  const id = `__an_${nextAnalyzerId++}`;
  map.set(id, hooks);
  return id;
}

function unregisterDbAnalyzer(db: WebDB, id: string | null): void {
  if (!id) return;
  dbAnalyzers.get(db)?.delete(id);
}

function lookupDbAnalyzerHooks(
  db: WebDB,
  analyzerKey: unknown
): AnalyzerHooks | undefined {
  if (!analyzerKey) return undefined;
  if (typeof analyzerKey === 'string') {
    const registered = dbAnalyzers.get(db)?.get(analyzerKey);
    if (registered) return registered;
    if (analyzerKey === 'arabic' || analyzerKey === 'default') {
      return { analyzer: analyzerKey };
    }
    try {
      const parsed = JSON.parse(analyzerKey);
      if (parsed && typeof parsed === 'object') {
        return {
          analyzer: parsed,
          locale: typeof parsed.locale === 'string' && parsed.locale ? parsed.locale : undefined,
        };
      }
    } catch {
      return undefined;
    }
  }
  if (typeof analyzerKey === 'object') {
    const obj = analyzerKey as Record<string, any>;
    return {
      analyzer: obj as AnalyzerOption,
      locale: typeof obj.locale === 'string' && obj.locale ? obj.locale : undefined,
    };
  }
  return undefined;
}

function serializeAnalyzerKeyArg(
  analyzer?: AnalyzerOption,
  analyzerId?: string | null,
  locale?: string
): string {
  if (analyzerId) return analyzerId;
  if (!analyzer && !locale) return '';
  const resolved = resolveAnalyzer({ analyzer, locale });
  return JSON.stringify({ ...resolved.serialized, locale: resolved.locale });
}

function registerBatchUdf(
  db: WebDB,
  name: string,
  returnType: DataType,
  call: (...args: any[]) => any
): void {
  db.registerFunction(name, {
    call,
    batchCall: (argsBatch: any[][]) => argsBatch.map((args) => call(...args)),
    returnType,
  });
}

/**
 * Registers WebDB search UDFs:
 * - `fuzzy(field, query, [fuzzy=1], [prefix=1])` -> 1 or 0
 * - `fuzzy_score(field, query, [weight=1], [fuzzy=1], [prefix=1])` -> number
 * - `search_score(query, configJson, ...fields)` -> number
 * - `relevance(title, body, tags, query, fuzzy)` -> number (demo compatibility)
 * - `highlight(text, query, [fuzzy=1], [prefix=1], [tag='mark'], [class=''], [analyzerKey=''])` -> string
 * - `snippet(text, query, [fuzzy=1], [prefix=1], [size=140], [tag='mark'], [class=''], [ellipsis='…'], [analyzerKey=''])` -> string
 * - `ngram_similarity(a, b, [n=3])` -> number
 * - `bm25_score(query, configJson, ...fields)` -> number
 * - `word_count(text)` -> number
 * - `normalize_text(text)` -> string
 */
export function registerFuzzySearch(db: WebDB): void {
  // 1. Single column boolean match
  registerBatchUdf(
    db,
    'fuzzy',
    DataType.INT32,
    (fieldVal: unknown, query: unknown, fuzzy?: unknown, prefix?: unknown) => {
      const q = String(query ?? '').trim();
      if (!q) return 0;
      const f = fuzzy === undefined ? true : Number(fuzzy) === 1;
      const p = prefix === undefined ? true : Number(prefix) === 1;
      const score = scoreRow([fieldVal], [1], q, { fuzzy: f, prefix: p, matchAll: true });
      return score > 0 ? 1 : 0;
    }
  );

  // 2. Single column score
  registerBatchUdf(
    db,
    'fuzzy_score',
    DataType.FLOAT64,
    (fieldVal: unknown, query: unknown, weight?: unknown, fuzzy?: unknown, prefix?: unknown) => {
      const q = String(query ?? '').trim();
      if (!q) return 0;
      const w = Number(weight) || 1;
      const f = fuzzy === undefined ? true : Number(fuzzy) === 1;
      const p = prefix === undefined ? true : Number(prefix) === 1;
      return scoreRow([fieldVal], [w], q, { fuzzy: f, prefix: p, matchAll: false });
    }
  );

  // 3. Multi-column search score
  registerBatchUdf(
    db,
    'search_score',
    DataType.FLOAT64,
    (query: unknown, configJson: unknown, ...fieldValues: unknown[]) => {
      const q = String(query ?? '').trim();
      if (!q) return 0;
      let config: any = {};
      try {
        config = typeof configJson === 'string' ? JSON.parse(configJson) : configJson ?? {};
      } catch {
        config = {};
      }
      const weights = Array.isArray(config.weights) ? config.weights : [];
      const fuzzy = config.fuzzy === undefined ? true : Number(config.fuzzy) === 1;
      const prefix = config.prefix === undefined ? true : Number(config.prefix) === 1;
      const matchAll =
        config.matchAll === undefined
          ? undefined
          : typeof config.matchAll === 'boolean'
            ? config.matchAll
            : Number(config.matchAll) === 1;
      const combineWith =
        typeof config.combineWith === 'string' ? (config.combineWith as QueryCombineMode) : undefined;
      const minShouldMatch =
        config.minShouldMatch === null
          ? 1
          : typeof config.minShouldMatch === 'number' || typeof config.minShouldMatch === 'string'
            ? config.minShouldMatch
            : undefined;
      const analyzerHooks = lookupDbAnalyzerHooks(db, config.analyzerId ?? config.analyzer);

      return scoreRow(fieldValues, weights, q, {
        ...analyzerHooks,
        locale: config.locale ?? analyzerHooks?.locale,
        fuzzy,
        prefix,
        matchAll,
        combineWith,
        minShouldMatch,
      });
    }
  );

  // 4. Highlight
  db.registerFunction('highlight', {
    call: (
      text: unknown,
      query: unknown,
      fuzzy?: unknown,
      prefix?: unknown,
      tag?: unknown,
      className?: unknown,
      analyzerKey?: unknown
    ) => {
      const f = fuzzy === undefined ? true : Number(fuzzy) === 1;
      const p = prefix === undefined ? true : Number(prefix) === 1;
      const t = tag ? String(tag) : undefined;
      const c = className ? String(className) : undefined;
      const analyzerHooks = lookupDbAnalyzerHooks(db, analyzerKey);
      return highlight(text, query, {
        ...analyzerHooks,
        fuzzy: f,
        prefix: p,
        tag: t,
        className: c,
      });
    },
    returnType: DataType.TEXT,
  });

  // 5. Snippet
  db.registerFunction('snippet', {
    call: (
      text: unknown,
      query: unknown,
      fuzzy?: unknown,
      prefix?: unknown,
      size?: unknown,
      tag?: unknown,
      className?: unknown,
      ellipsis?: unknown,
      analyzerKey?: unknown
    ) => {
      const f = fuzzy === undefined ? true : Number(fuzzy) === 1;
      const p = prefix === undefined ? true : Number(prefix) === 1;
      const s = Number(size) || 140;
      const t = tag ? String(tag) : undefined;
      const c = className ? String(className) : undefined;
      const el = ellipsis ? String(ellipsis) : undefined;
      const analyzerHooks = lookupDbAnalyzerHooks(db, analyzerKey);
      return snippet(text, query, {
        ...analyzerHooks,
        fuzzy: f,
        prefix: p,
        size: s,
        tag: t,
        className: c,
        ellipsis: el,
      });
    },
    returnType: DataType.TEXT,
  });

  // 6. Word count
  db.registerFunction('word_count', {
    call: (text: unknown) => wordCount(text),
    returnType: DataType.INT32,
  });

  // 7. Normalize text
  db.registerFunction('normalize_text', {
    call: (text: unknown) => normalizeText(text),
    returnType: DataType.TEXT,
  });

  // 8. Demo-compatible relevance(title, body, tags, query, fuzzy)
  db.registerFunction('relevance', {
    call: (
      title: unknown,
      body: unknown,
      tags: unknown,
      query: unknown,
      fuzzy: unknown
    ) => {
      const q = String(query ?? '').trim();
      if (!q) return 0;
      const f = Number(fuzzy) === 1;
      return scoreRow([title, tags, body], [10, 5, 1], q, {
        fuzzy: f,
        prefix: true,
        matchAll: true,
      });
    },
    returnType: DataType.FLOAT64,
  });

  // 9. N-gram similarity (0.0 to 1.0)
  registerBatchUdf(
    db,
    'ngram_similarity',
    DataType.FLOAT64,
    (valA: unknown, valB: unknown, n?: unknown) => {
      const numN = Number(n) || 3;
      return ngramSimilarity(String(valA ?? ''), String(valB ?? ''), numN);
    }
  );

  // 10. Multi-field BM25 relevance score
  registerBatchUdf(
    db,
    'bm25_score',
    DataType.FLOAT64,
    (query: unknown, configJson: unknown, ...fieldValues: unknown[]) => {
      let config: any = {};
      try {
        config = typeof configJson === 'string' ? JSON.parse(configJson) : configJson ?? {};
      } catch {
        config = {};
      }
      const analyzerHooks = lookupDbAnalyzerHooks(db, config.analyzerId ?? config.analyzer);
      if (analyzerHooks) {
        config = {
          ...config,
          analyzer: analyzerHooks.analyzer ?? config.analyzer,
          locale: config.locale ?? analyzerHooks.locale,
        };
        return computeBM25ScoreRow(query, config, fieldValues, analyzerHooks);
      }
      return computeBM25ScoreRow(query, config, fieldValues);
    }
  );
}

/** Wraps a literal value in an ExpressionBuilder node. */
export function lit(value: unknown): ExpressionBuilder {
  return new ExpressionBuilder({ type: 'literal', value } as any);
}

/** Creates an expression for checking if a field fuzzy-matches a query in WHERE. */
export function fuzzyMatch(
  field: string,
  query: string,
  options?: { fuzzy?: boolean; prefix?: boolean }
): ExpressionBuilder {
  const f = options?.fuzzy !== false ? 1 : 0;
  const p = options?.prefix !== false ? 1 : 0;
  return fn('fuzzy', col(field), lit(query), lit(f), lit(p)).eq(1);
}

/** Creates an expression calculating the relevance score for a single column. */
export function fuzzyScore(
  field: string,
  query: string,
  options?: { weight?: number; fuzzy?: boolean; prefix?: boolean }
): ExpressionBuilder {
  const w = options?.weight ?? 1;
  const f = options?.fuzzy !== false ? 1 : 0;
  const p = options?.prefix !== false ? 1 : 0;
  return fn('fuzzy_score', col(field), lit(query), lit(w), lit(f), lit(p));
}

/** Creates an expression calculating multi-field weighted search relevance. */
export function multiFuzzyScore(
  fields: (string | MultiScoreField)[],
  query: string,
  options?: {
    fuzzy?: boolean;
    prefix?: boolean;
    matchAll?: boolean;
    combineWith?: QueryCombineMode;
    minShouldMatch?: number | string;
    locale?: string;
    analyzer?: AnalyzerOption;
    analyzerId?: string;
  }
): ExpressionBuilder {
  const normFields = fields.map((f) =>
    typeof f === 'string' ? { name: f, weight: 1 } : { name: f.name, weight: f.weight ?? 1 }
  );
  const config: Record<string, unknown> = {
    weights: normFields.map((f) => f.weight),
    fuzzy: options?.fuzzy !== false ? 1 : 0,
    prefix: options?.prefix !== false ? 1 : 0,
  };
  if (options?.combineWith !== undefined) config.combineWith = options.combineWith;
  if (options?.minShouldMatch !== undefined) {
    config.minShouldMatch =
      typeof options.minShouldMatch === 'number' && !Number.isFinite(options.minShouldMatch)
        ? 1
        : options.minShouldMatch;
  }
  if (options?.matchAll !== undefined) {
    config.matchAll = options.matchAll ? 1 : 0;
  } else if (options?.combineWith === undefined && options?.minShouldMatch === undefined) {
    config.matchAll = 1;
  }
  if (options?.locale) config.locale = options.locale;
  if (options?.analyzerId) config.analyzerId = options.analyzerId;
  else if (options?.analyzer) {
    config.analyzer = resolveAnalyzer({
      analyzer: options.analyzer,
      locale: options.locale,
    }).serialized;
  }
  const cols = normFields.map((f) => col(f.name));
  return fn('search_score', lit(query), lit(JSON.stringify(config)), ...cols);
}

/** Creates an expression projecting highlighted text for a field. */
export function highlightExpr(
  field: string,
  query: string,
  options?: {
    fuzzy?: boolean;
    prefix?: boolean;
    tag?: string;
    className?: string;
    locale?: string;
    analyzer?: AnalyzerOption;
    analyzerId?: string;
  }
): ExpressionBuilder {
  const f = options?.fuzzy !== false ? 1 : 0;
  const p = options?.prefix !== false ? 1 : 0;
  const tag = options?.tag ?? 'mark';
  const className = options?.className ?? '';
  const analyzerKey = serializeAnalyzerKeyArg(options?.analyzer, options?.analyzerId, options?.locale);
  if (analyzerKey) {
    return fn('highlight', col(field), lit(query), lit(f), lit(p), lit(tag), lit(className), lit(analyzerKey));
  }
  return fn('highlight', col(field), lit(query), lit(f), lit(p), lit(tag), lit(className));
}

/** Creates an expression projecting a contextual snippet for a field. */
export function snippetExpr(
  field: string,
  query: string,
  options?: {
    fuzzy?: boolean;
    prefix?: boolean;
    size?: number;
    tag?: string;
    className?: string;
    ellipsis?: string;
    locale?: string;
    analyzer?: AnalyzerOption;
    analyzerId?: string;
  }
): ExpressionBuilder {
  const f = options?.fuzzy !== false ? 1 : 0;
  const p = options?.prefix !== false ? 1 : 0;
  const size = options?.size ?? 140;
  const tag = options?.tag ?? 'mark';
  const className = options?.className ?? '';
  const ellipsis = options?.ellipsis ?? '…';
  const analyzerKey = serializeAnalyzerKeyArg(options?.analyzer, options?.analyzerId, options?.locale);
  if (analyzerKey) {
    return fn(
      'snippet',
      col(field),
      lit(query),
      lit(f),
      lit(p),
      lit(size),
      lit(tag),
      lit(className),
      lit(ellipsis),
      lit(analyzerKey)
    );
  }
  return fn(
    'snippet',
    col(field),
    lit(query),
    lit(f),
    lit(p),
    lit(size),
    lit(tag),
    lit(className),
    lit(ellipsis)
  );
}

/** Creates an expression computing character n-gram Sorensen-Dice similarity (0.0 to 1.0). */
export function ngramSimilarityExpr(
  field: string,
  query: string,
  n: number = 3
): ExpressionBuilder {
  return fn('ngram_similarity', col(field), lit(query), lit(n));
}

// ============================================================================
// 2. High-Level SearchIndex Abstraction
// ============================================================================

export interface SearchIndexConfig<T = Record<string, unknown>> extends QueryMatchOptions {
  db: WebDB;
  table: string;
  fields: (string | SearchFieldConfig)[];
  idField?: string;
  algorithm?: 'fuzzy' | 'bm25';
  bm25?: {
    k1?: number;
    b?: number;
  };
  persisted?:
    | boolean
    | {
        name?: string;
        autoSync?: boolean;
        autoOptimizeThreshold?: number;
        blockTargetBytes?: number;
      };
  fuzzy?: boolean;
  prefix?: boolean;
  threshold?: number;
  highlightTag?: string;
  highlightClass?: string;
  snippetLength?: number;
  snippetEllipsis?: string;
  locale?: string;
  analyzer?: AnalyzerOption;
  normalize?: TextNormalizer;
  tokenize?: TextTokenizer;
}

export interface SearchQueryOptions extends QueryMatchOptions {
  limit?: number;
  offset?: number;
  threshold?: number;
  algorithm?: 'fuzzy' | 'bm25';
  fuzzy?: boolean;
  prefix?: boolean;
  columns?: string[];
  filter?: (qb: QueryBuilder) => QueryBuilder;
  emptyBehavior?: 'empty' | 'all';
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

/**
 * High-level search abstraction managing multi-column ranking, typo tolerance,
 * prefix matching, cached/incrementally-maintained BM25 indexing, optional
 * persisted FTS shadow tables, and automatic highlighting/snippets.
 */
export class SearchIndex<T extends Record<string, unknown> = Record<string, unknown>> {
  readonly db: WebDB;
  readonly table: string;
  readonly idField: string;
  readonly fields: SearchFieldConfig[];
  private tableColumns: string[] | null = null;
  private tableColumnsSchemaVersion = -1;
  private idColType?: DataType;
  private readonly config: SearchIndexConfig<T>;
  private readonly analyzer: ResolvedAnalyzer;
  private readonly analyzerHooks: AnalyzerHooks;
  private analyzerId: string | null = null;
  private serializedAnalyzerKey: string | null = null;

  // Cached in-memory BM25 state
  private cachedBM25: BM25Index<T> | null = null;
  private cachedSchemaVersion = -1;
  private cacheDirty = true;
  private cacheUnsubscribe: (() => void) | null = null;
  private cacheBuildPromise: Promise<BM25Index<T>> | null = null;
  private cacheMutationGen = 0;

  // Persisted FTS state (when config.persisted is truthy)
  private persistedFts: FtsIndex<T> | null = null;
  private persistedFtsPromise: Promise<FtsIndex<T>> | null = null;
  private isDestroyed = false;

  constructor(
    dbOrConfig: WebDB | SearchIndexConfig<T>,
    maybeConfig?: Omit<SearchIndexConfig<T>, 'db'>
  ) {
    const config: SearchIndexConfig<T> = maybeConfig
      ? { ...maybeConfig, db: dbOrConfig as WebDB }
      : (dbOrConfig as SearchIndexConfig<T>);

    this.config = config;
    this.db = config.db;
    this.table = config.table;
    this.idField = config.idField ?? 'id';
    this.fields = normalizeFieldConfigs(config.fields);

    const rawAnalyzerObj =
      config.analyzer && typeof config.analyzer === 'object'
        ? (config.analyzer as AnalyzerConfig)
        : undefined;
    this.analyzerHooks = {
      analyzer: config.analyzer,
      normalize: config.normalize ?? rawAnalyzerObj?.normalize,
      tokenize: config.tokenize ?? rawAnalyzerObj?.tokenize,
      locale: config.locale,
    };
    this.analyzer = resolveAnalyzer(this.analyzerHooks);
    if (this.analyzer.hasCustomNormalize || this.analyzer.hasCustomTokenize) {
      this.analyzerId = registerDbAnalyzer(this.db, {
        ...this.analyzerHooks,
        locale: this.analyzer.locale,
      });
    } else if (hasCustomAnalyzerOptions(this.analyzerHooks)) {
      this.serializedAnalyzerKey = JSON.stringify({
        ...this.analyzer.serialized,
        locale: this.analyzer.locale,
      });
    }

    registerFuzzySearch(this.db);
  }

  /**
   * Initializes table metadata to discover all underlying table columns for projection.
   */
  async init(): Promise<this> {
    const currentSchema = this.db.getSyncState().schemaVersion;
    if (!this.tableColumns || this.tableColumnsSchemaVersion !== currentSchema) {
      try {
        const meta = await this.db.getTable(this.table);
        this.tableColumns = meta.columns.map((c) => c.name);
        this.idColType = meta.getColumn(this.idField)?.type;
        this.tableColumnsSchemaVersion = currentSchema;
      } catch {
        this.tableColumns = [this.idField, ...this.fields.map((f) => f.name)];
      }
    }
    return this;
  }

  /**
   * Builds the WebDB QueryBuilder for a search query.
   * Useful for composing with `.live()`, custom `.where()`, `.limit()`, or inspecting `.toSQL()`.
   */
  buildQuery(queryString: string, options?: SearchQueryOptions): QueryBuilder {
    const q = queryString.trim();
    let qb = this.db.from(this.table);

    const emptyBehavior = options?.emptyBehavior ?? 'all';
    if (!q) {
      if (emptyBehavior === 'empty') {
        return qb.where(lit(1).eq(0));
      }
      if (options?.filter) {
        qb = options.filter(qb);
      }
      if (options?.limit !== undefined) {
        qb = qb.limit(options.limit);
      }
      if (options?.offset !== undefined) {
        qb = qb.offset(options.offset);
      }
      return qb.orderBy(this.idField, 'desc');
    }

    const fuzzy = options?.fuzzy ?? this.config.fuzzy ?? true;
    const prefix = options?.prefix ?? this.config.prefix ?? true;
    const activeMatchOpts: QueryMatchOptions = hasQueryMatchOption(options)
      ? {
          matchAll: options?.matchAll,
          combineWith: options?.combineWith,
          minShouldMatch: options?.minShouldMatch,
        }
      : hasQueryMatchOption(this.config)
        ? {
            matchAll: this.config.matchAll,
            combineWith: this.config.combineWith,
            minShouldMatch: this.config.minShouldMatch,
          }
        : { matchAll: true };
    const threshold = options?.threshold ?? this.config.threshold ?? 0;

    if (
      !this.analyzerId &&
      (this.analyzer.hasCustomNormalize || this.analyzer.hasCustomTokenize)
    ) {
      this.analyzerId = registerDbAnalyzer(this.db, {
        ...this.analyzerHooks,
        locale: this.analyzer.locale,
      });
    }
    const activeAnalyzerKey =
      this.analyzerId ?? this.serializedAnalyzerKey ?? undefined;
    const scoreExpr = multiFuzzyScore(this.fields, q, {
      fuzzy,
      prefix,
      ...activeMatchOpts,
      locale: this.analyzer.locale,
      analyzerId: activeAnalyzerKey,
    });

    const baseCols =
      options?.columns ?? this.tableColumns ?? [this.idField, ...this.fields.map((f) => f.name)];
    const selectItems: any[] = [...baseCols];
    if (!selectItems.includes(this.idField)) {
      selectItems.unshift(this.idField);
    }

    selectItems.push(scoreExpr.as('_search_score'));

    for (const f of this.fields) {
      if (f.highlight) {
        selectItems.push(
          highlightExpr(f.name, q, {
            fuzzy,
            prefix,
            tag: this.config.highlightTag,
            className: this.config.highlightClass,
            analyzerId: activeAnalyzerKey,
          }).as(`_search_hl_${f.name}`)
        );
      }
      if (f.snippet) {
        const size = typeof f.snippet === 'object' ? f.snippet.size : this.config.snippetLength;
        selectItems.push(
          snippetExpr(f.name, q, {
            fuzzy,
            prefix,
            size,
            tag: this.config.highlightTag,
            className: this.config.highlightClass,
            ellipsis: this.config.snippetEllipsis,
            analyzerId: activeAnalyzerKey,
          }).as(`_search_snip_${f.name}`)
        );
      }
    }

    qb = qb.select(selectItems);
    qb = qb.where(scoreExpr.gt(threshold));

    if (options?.filter) {
      qb = options.filter(qb);
    }

    qb = qb.orderBy('_search_score', 'desc');

    if (options?.limit !== undefined) {
      qb = qb.limit(options.limit);
    }
    if (options?.offset !== undefined) {
      qb = qb.offset(options.offset);
    }

    return qb;
  }

  /**
   * Builds an in-memory BM25 index from table rows (optionally pre-filtered).
   */
  async buildBM25Index(filter?: (qb: QueryBuilder) => QueryBuilder): Promise<BM25Index<T>> {
    await this.init();
    let qb = this.db.from(this.table);
    if (filter) qb = filter(qb);
    const rows = (await qb.toArray()) as T[];
    const bm25 = new BM25Index<T>({
      fields: this.fields,
      idField: this.idField,
      k1: this.config.bm25?.k1,
      b: this.config.bm25?.b,
      locale: this.analyzer.locale,
      analyzer: this.config.analyzer,
      normalize: this.analyzerHooks.normalize,
      tokenize: this.analyzerHooks.tokenize,
      fuzzy: this.config.fuzzy,
      prefix: this.config.prefix,
      matchAll: this.config.matchAll,
      combineWith: this.config.combineWith,
      minShouldMatch: this.config.minShouldMatch,
      highlightTag: this.config.highlightTag,
      highlightClass: this.config.highlightClass,
      snippetLength: this.config.snippetLength,
      snippetEllipsis: this.config.snippetEllipsis,
    });
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (this.idColType !== undefined && Object.hasOwn(r, this.idField)) {
        const normId = normalizeIdValue((r as any)[this.idField], this.idColType);
        bm25.addDocument({ ...r, [this.idField]: normId });
      } else {
        bm25.addDocument(r);
      }
    }
    return bm25;
  }

  private _ensureBM25Subscription(): void {
    if (this.cacheUnsubscribe) return;
    this.cacheUnsubscribe = this.db.subscribe(this.table, (event: TableChangeEvent) => {
      this.cacheMutationGen += 1;
      if (
        event.crossTab ||
        event.origin === 'import' ||
        event.origin === 'compact' ||
        !event.changeset
      ) {
        this.cacheDirty = true;
        return;
      }

      if (!this.cachedBM25 || this.cacheDirty) {
        this.cacheDirty = true;
        return;
      }

      if (event.schemaVersion !== this.cachedSchemaVersion) {
        this.cacheDirty = true;
        this.tableColumns = null;
        this.tableColumnsSchemaVersion = -1;
        return;
      }

      const tableLower = this.table.toLowerCase();
      const changes = event.changeset.changes;
      for (let i = 0; i < changes.length; i++) {
        const rec = changes[i];
        if (rec.table.toLowerCase() !== tableLower) continue;

        if (rec.op === 'insert' && rec.newRow) {
          const normId = normalizeIdValue(rec.newRow[this.idField], this.idColType);
          const row =
            this.idColType !== undefined && Object.hasOwn(rec.newRow, this.idField)
              ? ({ ...rec.newRow, [this.idField]: normId } as T)
              : (rec.newRow as T);
          this.cachedBM25.addDocument(row);
        } else if (rec.op === 'delete') {
          const rawOldId = rec.oldRow
            ? rec.oldRow[this.idField]
            : Array.isArray(rec.pk)
              ? null
              : rec.pk;
          const oldId = normalizeIdValue(rawOldId, this.idColType);
          if (oldId !== null && oldId !== undefined) {
            this.cachedBM25.removeDocument(oldId);
          } else {
            this.cacheDirty = true;
            return;
          }
        } else if (rec.op === 'update' && rec.newRow) {
          const oldId = rec.oldRow
            ? normalizeIdValue(rec.oldRow[this.idField], this.idColType)
            : null;
          const newId = normalizeIdValue(rec.newRow[this.idField], this.idColType);
          if (oldId === null && newId === null) {
            // Cannot safely deduplicate null-ID updates in place
            this.cacheDirty = true;
            return;
          }
          if (
            oldId !== null &&
            (newId === null || encodeDocIdKey(oldId) !== encodeDocIdKey(newId))
          ) {
            this.cachedBM25.removeDocument(oldId);
          }
          if (newId !== null) {
            const row =
              this.idColType !== undefined && Object.hasOwn(rec.newRow, this.idField)
                ? ({ ...rec.newRow, [this.idField]: newId } as T)
                : (rec.newRow as T);
            this.cachedBM25.updateDocument(row);
          }
        } else {
          this.cacheDirty = true;
          return;
        }
      }
    });
  }

  private async _ensureCachedBM25(): Promise<BM25Index<T>> {
    this._ensureBM25Subscription();

    const currentSchemaVersion = this.db.getSyncState().schemaVersion;
    if (
      this.cachedBM25 &&
      !this.cacheDirty &&
      this.cachedSchemaVersion === currentSchemaVersion
    ) {
      return this.cachedBM25;
    }

    if (this.cacheBuildPromise) {
      await this.cacheBuildPromise;
      if (
        this.cachedBM25 &&
        !this.cacheDirty &&
        this.cachedSchemaVersion === this.db.getSyncState().schemaVersion
      ) {
        return this.cachedBM25;
      }
    }

    const doBuild = async (): Promise<BM25Index<T>> => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const startGen = this.cacheMutationGen;
        const startSchema = this.db.getSyncState().schemaVersion;
        const built = await this.buildBM25Index();
        if (
          this.cacheMutationGen === startGen &&
          this.db.getSyncState().schemaVersion === startSchema
        ) {
          this.cachedBM25 = built;
          this.cachedSchemaVersion = startSchema;
          this.cacheDirty = false;
          return built;
        }
        // A mutation occurred while the scan was in flight; rebuild cleanly.
        this.cachedBM25 = built;
        this.cachedSchemaVersion = startSchema;
        this.cacheDirty = true;
      }
      // Keep cacheDirty = true if all retry attempts raced with concurrent writes
      this.cacheDirty = true;
      return this.cachedBM25!;
    };

    this.cacheBuildPromise = doBuild().finally(() => {
      this.cacheBuildPromise = null;
    });

    return this.cacheBuildPromise;
  }

  private _getPersistedIndexName(): string {
    const p = this.config.persisted;
    if (typeof p === 'object' && p.name) {
      return p.name;
    }
    return this.table.replace(/[^a-zA-Z0-9_]/g, '_');
  }

  /**
   * Returns the backing `FtsIndex` when `persisted` mode is enabled, or `null` otherwise.
   */
  async getFtsIndex(): Promise<FtsIndex<T> | null> {
    if (!this.config.persisted) return null;
    if (this.persistedFts) return this.persistedFts;
    if (this.persistedFtsPromise) return this.persistedFtsPromise;

    const p = this.config.persisted;
    const pOpts = typeof p === 'object' ? p : {};
    const name = this._getPersistedIndexName();
    const shadowTable = getFtsShadowTableName(name);

    const openOrCreate = async (): Promise<FtsIndex<T>> => {
      const exists = await this.db.hasTable(shadowTable);
      if (exists) {
        const matchOverrides: QueryMatchOptions = hasQueryMatchOption(this.config)
          ? {
              matchAll: this.config.matchAll,
              combineWith: this.config.combineWith,
              minShouldMatch: this.config.minShouldMatch,
            }
          : {};
        return openFtsIndex<T>(this.db, name, {
          autoSync: pOpts.autoSync,
          autoOptimizeThreshold: pOpts.autoOptimizeThreshold,
          blockTargetBytes: pOpts.blockTargetBytes,
          analyzer: this.config.analyzer,
          normalize: this.analyzerHooks.normalize,
          tokenize: this.analyzerHooks.tokenize,
          ...matchOverrides,
          highlightTag: this.config.highlightTag,
          highlightClass: this.config.highlightClass,
          snippetLength: this.config.snippetLength,
          snippetEllipsis: this.config.snippetEllipsis,
        });
      }
      return createFtsIndex<T>(this.db, {
        name,
        table: this.table,
        fields: this.fields,
        idField: this.idField,
        k1: this.config.bm25?.k1,
        b: this.config.bm25?.b,
        locale: this.analyzer.locale,
        analyzer: this.config.analyzer,
        normalize: this.analyzerHooks.normalize,
        tokenize: this.analyzerHooks.tokenize,
        fuzzy: this.config.fuzzy,
        prefix: this.config.prefix,
        matchAll: this.config.matchAll,
        combineWith: this.config.combineWith,
        minShouldMatch: this.config.minShouldMatch,
        highlightTag: this.config.highlightTag,
        highlightClass: this.config.highlightClass,
        snippetLength: this.config.snippetLength,
        snippetEllipsis: this.config.snippetEllipsis,
        autoSync: pOpts.autoSync,
        autoOptimizeThreshold: pOpts.autoOptimizeThreshold,
        blockTargetBytes: pOpts.blockTargetBytes,
      });
    };

    this.persistedFtsPromise = openOrCreate()
      .then((fts) => {
        if (this.isDestroyed) {
          fts.close();
          return fts;
        }
        this.persistedFts = fts;
        return fts;
      })
      .finally(() => {
        this.persistedFtsPromise = null;
      });

    return this.persistedFtsPromise;
  }

  /**
   * Invalidates the cached in-memory BM25 index so the next search rebuilds it.
   */
  invalidateCache(): void {
    this.cacheDirty = true;
    this.cachedBM25 = null;
    this.cachedSchemaVersion = -1;
    this.tableColumns = null;
    this.tableColumnsSchemaVersion = -1;
  }

  /**
   * Detaches all subscriptions/hooks and releases cached search indexes.
   */
  destroy(): void {
    this.isDestroyed = true;
    unregisterDbAnalyzer(this.db, this.analyzerId);
    this.analyzerId = null;
    if (this.cacheUnsubscribe) {
      this.cacheUnsubscribe();
      this.cacheUnsubscribe = null;
    }
    this.invalidateCache();
    if (this.persistedFts) {
      this.persistedFts.close();
      this.persistedFts = null;
    }
  }

  close(): void {
    this.destroy();
  }

  /**
   * Executes a fuzzy or BM25 search query against the table, returning ranked results with highlights.
   */
  async search(
    queryString: string,
    options?: SearchQueryOptions
  ): Promise<SearchResult<T>> {
    const start = performance.now();
    await this.init();

    const q = queryString.trim();
    if (!q && options?.emptyBehavior === 'empty') {
      return {
        hits: [],
        total: 0,
        query: queryString,
        durationMs: performance.now() - start,
      };
    }

    const algo =
      options?.algorithm ??
      this.config.algorithm ??
      (this.config.persisted ? 'bm25' : 'fuzzy');
    if (algo === 'bm25') {
      if (!q) {
        // emptyBehavior === 'all'
        const qb = this.buildQuery('', options);
        const rows = (await qb.toArray()) as Record<string, any>[];
        const hits: SearchHit<T>[] = rows.map((r) => ({
          id: Object.hasOwn(r, this.idField) ? r[this.idField] : undefined,
          score: 0,
          row: r as T,
          highlights: {},
          snippets: {},
        }));
        return {
          hits,
          total: hits.length,
          query: queryString,
          durationMs: performance.now() - start,
        };
      }

      if (this.config.persisted) {
        const fts = await this.getFtsIndex();
        return fts!.search(queryString, {
          limit: options?.limit,
          offset: options?.offset,
          threshold: options?.threshold ?? this.config.threshold,
          fuzzy: options?.fuzzy,
          prefix: options?.prefix,
          matchAll: options?.matchAll,
          combineWith: options?.combineWith,
          minShouldMatch: options?.minShouldMatch,
          columns: options?.columns,
          filter: options?.filter,
        });
      }

      const bm25 = await this._ensureCachedBM25();
      let allowedIdKeys: Set<string> | undefined;
      if (options?.filter) {
        const hasIdCol = this.tableColumns?.includes(this.idField) ?? false;
        if (!hasIdCol) {
          const filteredBm25 = await this.buildBM25Index(options.filter);
          return filteredBm25.search(queryString, {
            limit: options?.limit,
            offset: options?.offset,
            threshold: options?.threshold ?? this.config.threshold,
            fuzzy: options?.fuzzy,
            prefix: options?.prefix,
            matchAll: options?.matchAll,
            combineWith: options?.combineWith,
            minShouldMatch: options?.minShouldMatch,
          });
        }
        const idRows = (await options
          .filter(this.db.from(this.table).select([this.idField]))
          .toArray()) as Record<string, any>[];
        allowedIdKeys = new Set<string>();
        for (let i = 0; i < idRows.length; i++) {
          allowedIdKeys.add(
            encodeDocIdKey(normalizeIdValue(idRows[i][this.idField], this.idColType))
          );
        }
      }

      const bm25Result = bm25.search(queryString, {
        limit: options?.limit,
        offset: options?.offset,
        threshold: options?.threshold ?? this.config.threshold,
        fuzzy: options?.fuzzy,
        prefix: options?.prefix,
        matchAll: options?.matchAll,
        combineWith: options?.combineWith,
        minShouldMatch: options?.minShouldMatch,
        allowedIdKeys,
      });

      if (options?.columns) {
        const reqCols = options.columns;
        const trimmedHits = bm25Result.hits.map((h) => {
          const outRow: Record<string, any> = {};
          if (!reqCols.includes(this.idField)) {
            setSafeProp(outRow, this.idField, (h.row as any)[this.idField]);
          }
          for (let ci = 0; ci < reqCols.length; ci++) {
            const cName = reqCols[ci];
            setSafeProp(outRow, cName, (h.row as any)[cName]);
          }
          return { ...h, row: outRow as T };
        });
        return { ...bm25Result, hits: trimmedHits };
      }

      return bm25Result;
    }

    const qb = this.buildQuery(queryString, options);
    const rows = (await qb.toArray()) as Record<string, any>[];

    const hits: SearchHit<T>[] = rows.map((r) => {
      const id = Object.hasOwn(r, this.idField) ? r[this.idField] : undefined;
      const score = Number(r._search_score ?? 0);
      const highlights: Record<string, string> = {};
      const snippets: Record<string, string> = {};
      const cleanRow: Record<string, any> = {};

      for (const [k, v] of Object.entries(r)) {
        if (k.startsWith('_search_hl_')) {
          setSafeProp(highlights, k.slice('_search_hl_'.length), String(v ?? ''));
        } else if (k.startsWith('_search_snip_')) {
          setSafeProp(snippets, k.slice('_search_snip_'.length), String(v ?? ''));
        } else if (k === '_search_score') {
          // Internal score field
        } else {
          setSafeProp(cleanRow, k, v);
        }
      }

      return {
        id,
        score,
        row: cleanRow as T,
        highlights,
        snippets,
      };
    });

    const durationMs = performance.now() - start;
    return {
      hits,
      total: hits.length,
      query: queryString,
      durationMs,
    };
  }
}

/**
 * Creates and returns a new SearchIndex instance.
 */
export function createSearchIndex<T extends Record<string, unknown> = Record<string, unknown>>(
  db: WebDB,
  config: Omit<SearchIndexConfig<T>, 'db'>
): SearchIndex<T> {
  return new SearchIndex<T>({ ...config, db });
}

// ============================================================================
// 3. In-Memory Search Utility
// ============================================================================

export interface InMemorySearchOptions<T> extends ScoreOptions {
  fields: (
    | keyof T
    | {
        name: keyof T;
        weight?: number;
        highlight?: boolean;
        snippet?: boolean | { size?: number };
      }
  )[];
  algorithm?: 'fuzzy' | 'bm25';
  bm25?: {
    k1?: number;
    b?: number;
  };
  limit?: number;
  offset?: number;
  threshold?: number;
  tag?: string;
  className?: string;
  snippetLength?: number;
  snippetEllipsis?: string;
  idField?: keyof T;
}

/**
 * Searches an in-memory array of JavaScript objects without touching the database.
 * Supports both multi-field fuzzy typo-tolerant ranking and probabilistic BM25 ranking.
 */
export function searchInMemory<T extends Record<string, any>>(
  items: T[],
  queryString: string,
  options: InMemorySearchOptions<T>
): SearchResult<T> {
  const start = performance.now();
  const q = queryString.trim();

  if (!q) {
    return {
      hits: items.slice(0, options.limit).map((item) => ({
        id: options.idField ? item[options.idField] : undefined,
        score: 0,
        row: item,
        highlights: {},
        snippets: {},
      })),
      total: items.length,
      query: queryString,
      durationMs: performance.now() - start,
    };
  }

  const normFields = options.fields.map((f) =>
    typeof f === 'object' && 'name' in f
      ? {
          name: f.name as string,
          weight: f.weight ?? 1,
          highlight: f.highlight ?? false,
          snippet: f.snippet ?? false,
        }
      : {
          name: String(f),
          weight: 1,
          highlight: false,
          snippet: false,
        }
  );

  if (options.algorithm === 'bm25') {
    const bm25 = new BM25Index<T>({
      fields: normFields,
      idField: (options.idField as string) ?? 'id',
      k1: options.bm25?.k1,
      b: options.bm25?.b,
      locale: options.locale,
      analyzer: options.analyzer,
      normalize: options.normalize,
      tokenize: options.tokenize,
      fuzzy: options.fuzzy,
      prefix: options.prefix,
      highlightTag: options.tag,
      highlightClass: options.className,
      snippetLength: options.snippetLength,
      snippetEllipsis: options.snippetEllipsis,
    });
    bm25.addDocuments(items);
    return bm25.search(queryString, {
      limit: options.limit,
      offset: options.offset,
      threshold: options.threshold,
      fuzzy: options.fuzzy,
      prefix: options.prefix,
      matchAll: options.matchAll,
      combineWith: options.combineWith,
      minShouldMatch: options.minShouldMatch,
    });
  }

  const weights = normFields.map((f) => f.weight);
  const threshold = options.threshold ?? 0;
  const tag = options.tag ?? 'mark';
  const className = options.className;
  const size = options.snippetLength ?? 140;
  const ellipsis = options.snippetEllipsis ?? '…';

  const active = resolveAnalyzer(options);
  const scored: SearchHit<T>[] = [];

  for (const item of items) {
    const fieldValues = normFields.map((f) => item[f.name]);
    const score = scoreRow(fieldValues, weights, q, { ...options, analyzer: active });

    if (score > threshold) {
      const highlights: Record<string, string> = {};
      const snippets: Record<string, string> = {};

      for (const f of normFields) {
        if (f.highlight) {
          highlights[f.name] = highlight(item[f.name], q, { ...options, analyzer: active, tag, className });
        }
        if (f.snippet) {
          const s = typeof f.snippet === 'object' ? f.snippet.size ?? size : size;
          snippets[f.name] = snippet(item[f.name], q, {
            ...options,
            analyzer: active,
            tag,
            className,
            size: s,
            ellipsis,
          });
        }
      }

      scored.push({
        id: options.idField ? item[options.idField] : undefined,
        score,
        row: item,
        highlights,
        snippets,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);

  const offset = options.offset ?? 0;
  const limit = options.limit ?? scored.length;
  const paginated = scored.slice(offset, offset + limit);

  return {
    hits: paginated,
    total: scored.length,
    query: queryString,
    durationMs: performance.now() - start,
  };
}
