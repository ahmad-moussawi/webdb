/**
 * @file Inverted-index BM25 (Best Matching 25) probabilistic search engine
 * and SQL/query expression helpers.
 */

import {
  ExpressionBuilder,
  col,
  fn,
} from '@ahmadmoussawi/webdb';
import {
  bm25MaxEditDistance,
  collectFuzzyTerms,
  collectPrefixTerms,
  deduplicateQueryTerms,
  encodeDocIdKey,
  highlight,
  normalizeFieldConfigs,
  resolveAnalyzer,
  resolveRequiredTermCount,
  snippet,
  withinEdits,
  type AnalyzerHooks,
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

export interface MultiScoreField {
  name: string;
  weight?: number;
}

export interface BM25ConfigPayload extends QueryMatchOptions {
  k1?: number;
  b?: number;
  avgdl?: number;
  totalDocs?: number;
  weights?: number[];
  docFreqs?: Record<string, number>;
  fuzzy?: boolean;
  locale?: string;
  analyzer?: AnalyzerOption | SerializedAnalyzerConfig;
  analyzerId?: string;
}

/** Creates an expression computing multi-field BM25 relevance score. */
export function bm25Score(
  fields: (string | MultiScoreField)[],
  query: string,
  config?: BM25ConfigPayload
): ExpressionBuilder {
  const normFields = fields.map((f) =>
    typeof f === 'string' ? { name: f, weight: 1 } : { name: f.name, weight: f.weight ?? 1 }
  );
  const cfgPayload: BM25ConfigPayload = {
    weights: normFields.map((f) => f.weight),
    k1: config?.k1 ?? 1.2,
    b: config?.b ?? 0.75,
    avgdl: config?.avgdl,
    totalDocs: config?.totalDocs,
    docFreqs: config?.docFreqs,
    fuzzy: config?.fuzzy,
  };
  if (config?.matchAll !== undefined) cfgPayload.matchAll = config.matchAll;
  if (config?.combineWith !== undefined) cfgPayload.combineWith = config.combineWith;
  if (config?.minShouldMatch !== undefined) {
    cfgPayload.minShouldMatch =
      typeof config.minShouldMatch === 'number' && !Number.isFinite(config.minShouldMatch)
        ? 1
        : config.minShouldMatch;
  }
  if (config?.locale) cfgPayload.locale = config.locale;
  if (config?.analyzerId) cfgPayload.analyzerId = config.analyzerId;
  else if (config?.analyzer) {
    cfgPayload.analyzer = resolveAnalyzer({
      analyzer: config.analyzer,
      locale: config.locale,
    }).serialized;
  }
  const cols = normFields.map((f) => col(f.name));
  return fn(
    'bm25_score',
    new ExpressionBuilder({ type: 'literal', value: query } as any),
    new ExpressionBuilder({ type: 'literal', value: JSON.stringify(cfgPayload) } as any),
    ...cols
  );
}

/**
 * Computes BM25 score for a single row given pre-computed or estimated corpus parameters.
 */
export function computeBM25ScoreRow(
  query: unknown,
  configJson: unknown,
  fieldValues: unknown[],
  analyzerHooks?: AnalyzerHooks
): number {
  const q = String(query ?? '').trim();
  if (!q) return 0;

  let config: BM25ConfigPayload = {};
  try {
    config = typeof configJson === 'string' ? JSON.parse(configJson) : (configJson as any) ?? {};
  } catch {
    config = {};
  }

  const k1 = config.k1 ?? 1.2;
  const b = config.b ?? 0.75;
  const avgdl = config.avgdl && config.avgdl > 0 ? config.avgdl : 10;
  const totalDocs = config.totalDocs && config.totalDocs > 0 ? config.totalDocs : 100;
  const weights = Array.isArray(config.weights) ? config.weights : [];
  const docFreqs = config.docFreqs ?? {};
  const fuzzy = Boolean(config.fuzzy);

  const active = resolveAnalyzer({
    analyzer: analyzerHooks?.analyzer ?? config.analyzer,
    normalize: analyzerHooks?.normalize,
    tokenize: analyzerHooks?.tokenize,
    locale: analyzerHooks?.locale ?? config.locale,
  });
  const queryTokens = active.tokenize(q);
  if (queryTokens.length === 0) return 0;

  let docLen = 0;
  const fieldTokens: string[][] = [];
  for (let i = 0; i < fieldValues.length; i++) {
    const w = weights[i] ?? 1;
    const tokens = active.tokenize(fieldValues[i]);
    fieldTokens.push(tokens);
    docLen += tokens.length * w;
  }

  const matchConfig: QueryMatchOptions =
    (config as any).minShouldMatch === null
      ? { ...config, minShouldMatch: 1 }
      : config;
  return computeBM25TokensScore(
    queryTokens,
    fieldTokens,
    weights,
    docLen,
    avgdl,
    k1,
    b,
    fuzzy,
    (qt) => {
      const rawDf = Object.hasOwn(docFreqs, qt) ? docFreqs[qt] : undefined;
      const df =
        typeof rawDf === 'number' && Number.isFinite(rawDf) && rawDf >= 0
          ? rawDf
          : 1;
      return Math.log(1 + Math.max(0, totalDocs - df + 0.5) / (df + 0.5));
    },
    matchConfig
  );
}

function computeBM25TokensScore(
  queryTokens: string[],
  fieldTokens: string[][],
  weights: number[],
  docLen: number,
  avgdl: number,
  k1: number,
  b: number,
  fuzzy: boolean,
  getIdf: (qt: string) => number,
  matchOptions?: QueryMatchOptions
): number {
  const uniqueTerms = deduplicateQueryTerms(queryTokens);
  const requiredMatches = resolveRequiredTermCount(
    uniqueTerms.length,
    matchOptions,
    undefined,
    'OR'
  );
  const isAnd = requiredMatches === uniqueTerms.length;

  let totalScore = 0;
  let matchedCount = 0;
  for (let ti = 0; ti < uniqueTerms.length; ti++) {
    const { term: qt, count } = uniqueTerms[ti];
    let tf = 0;
    for (let i = 0; i < fieldTokens.length; i++) {
      const w = weights[i] ?? 1;
      const tokens = fieldTokens[i];
      for (const t of tokens) {
        if (t === qt) {
          tf += w;
        } else if (fuzzy) {
          if (t.startsWith(qt)) {
            tf += w * 0.7;
          } else if (withinEdits(t, qt, qt.length <= 4 ? 1 : 2)) {
            tf += w * 0.5;
          }
        }
      }
    }

    if (tf > 0) {
      const idfVal = getIdf(qt);
      const num = tf * (k1 + 1);
      const denom = tf + k1 * (1 - b + b * (docLen / avgdl));
      totalScore += idfVal * (num / denom) * count;
      matchedCount += 1;
    } else if (isAnd) {
      return 0;
    }
  }
  return matchedCount >= requiredMatches ? totalScore : 0;
}

// ============================================================================
// Inverted-Index BM25Index
// ============================================================================

export interface BM25IndexConfig<T = Record<string, unknown>> extends QueryMatchOptions {
  fields: (string | SearchFieldConfig)[];
  idField?: string;
  k1?: number; // default: 1.2
  b?: number;  // default: 0.75
  locale?: string;
  analyzer?: AnalyzerOption | SerializedAnalyzerConfig;
  normalize?: TextNormalizer;
  tokenize?: TextTokenizer;
  fuzzy?: boolean;
  prefix?: boolean;
  highlightTag?: string;
  highlightClass?: string;
  snippetLength?: number;
  snippetEllipsis?: string;
}

export interface BM25SearchOptions extends QueryMatchOptions {
  limit?: number;
  offset?: number;
  threshold?: number;
  fuzzy?: boolean;
  prefix?: boolean;
  allowedIdKeys?: ReadonlySet<string>;
}

interface BM25DocEntry<T> {
  id: any;
  idKey: string | null;
  row: T;
  length: number;
  termTfs: Map<string, number>;
}

/**
 * Standard BM25 corpus index backed by an inverted posting-list map,
 * computing Robertson-Spärck Jones IDF and document length normalization
 * with O(postings) exact lookups, lazy sorted vocabulary for prefix/fuzzy,
 * and incremental CRUD maintenance.
 */
export class BM25Index<T extends Record<string, unknown> = Record<string, unknown>> {
  readonly fields: SearchFieldConfig[];
  readonly idField: string;
  readonly k1: number;
  readonly b: number;
  readonly locale: string;
  readonly fuzzy: boolean;
  readonly prefix?: boolean;
  readonly matchAll?: boolean;
  readonly combineWith?: QueryCombineMode;
  readonly minShouldMatch?: number | string;
  readonly highlightTag?: string;
  readonly highlightClass?: string;
  readonly snippetLength: number;
  readonly snippetEllipsis?: string;

  private readonly analyzer: ResolvedAnalyzer;
  private readonly matchDefaults: QueryMatchOptions;
  private fieldWeights: number[];
  private docs: Array<BM25DocEntry<T> | null> = [];
  private freeDocSlots: number[] = [];
  private idToDocIdx = new Map<string, number>();
  private postings = new Map<string, Map<number, number>>();
  private activeDocCount: number = 0;
  private totalLength: number = 0;
  private avgdl: number = 0;

  private vocabDirty: boolean = true;
  private sortedTerms: string[] = [];
  private termsByLen = new Map<number, string[]>();

  constructor(config: BM25IndexConfig<T>) {
    this.analyzer = resolveAnalyzer({
      analyzer: config.analyzer,
      normalize: config.normalize,
      tokenize: config.tokenize,
      locale: config.locale,
    });
    this.idField = config.idField ?? 'id';
    this.k1 = config.k1 ?? 1.2;
    this.b = config.b ?? 0.75;
    this.locale = this.analyzer.locale;
    this.fuzzy = config.fuzzy ?? false;
    this.prefix = config.prefix;
    this.matchAll = config.matchAll;
    this.combineWith = config.combineWith;
    this.minShouldMatch = config.minShouldMatch;
    this.matchDefaults = {
      matchAll: this.matchAll,
      combineWith: this.combineWith,
      minShouldMatch: this.minShouldMatch,
    };
    this.highlightTag = config.highlightTag;
    this.highlightClass = config.highlightClass;
    this.snippetLength = config.snippetLength ?? 140;
    this.snippetEllipsis = config.snippetEllipsis;
    this.fields = normalizeFieldConfigs(config.fields);
    this.fieldWeights = this.fields.map((f) => f.weight ?? 1);
  }

  get totalDocuments(): number {
    return this.activeDocCount;
  }

  get averageDocumentLength(): number {
    return this.avgdl;
  }

  addDocuments(items: T[]): this {
    for (const item of items) {
      this.addDocument(item);
    }
    return this;
  }

  addDocument(row: T): this {
    const id = (row as any)[this.idField];
    const idKey = id !== undefined && id !== null ? encodeDocIdKey(id) : null;

    if (idKey !== null) {
      const existingIdx = this.idToDocIdx.get(idKey);
      if (existingIdx !== undefined) {
        this.removeDocAt(existingIdx);
      }
    }

    const termTfs = new Map<string, number>();
    let docLen = 0;

    for (let f = 0; f < this.fields.length; f++) {
      const fieldConfig = this.fields[f];
      const val = (row as any)[fieldConfig.name];
      const tokens = this.analyzer.tokenize(val);
      const w = this.fieldWeights[f];
      docLen += tokens.length * w;

      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        termTfs.set(t, (termTfs.get(t) ?? 0) + w);
      }
    }

    const entry: BM25DocEntry<T> = { id, idKey, row, length: docLen, termTfs };
    const docIdx =
      this.freeDocSlots.length > 0 ? this.freeDocSlots.pop()! : this.docs.length;
    if (docIdx === this.docs.length) {
      this.docs.push(entry);
    } else {
      this.docs[docIdx] = entry;
    }
    if (idKey !== null) {
      this.idToDocIdx.set(idKey, docIdx);
    }

    for (const [term, wtf] of termTfs) {
      let termPostings = this.postings.get(term);
      if (!termPostings) {
        termPostings = new Map<number, number>();
        this.postings.set(term, termPostings);
        this.vocabDirty = true;
      }
      termPostings.set(docIdx, wtf);
    }

    this.activeDocCount += 1;
    this.totalLength += docLen;
    this.avgdl = this.activeDocCount > 0 ? this.totalLength / this.activeDocCount : 0;
    return this;
  }

  updateDocument(row: T): this {
    return this.addDocument(row);
  }

  removeDocument(id: unknown): boolean {
    if (id === undefined || id === null) return false;
    const idKey = encodeDocIdKey(id);
    const docIdx = this.idToDocIdx.get(idKey);
    if (docIdx === undefined) return false;
    this.removeDocAt(docIdx);
    return true;
  }

  hasDocument(id: unknown): boolean {
    if (id === undefined || id === null) return false;
    return this.idToDocIdx.has(encodeDocIdKey(id));
  }

  clear(): void {
    this.docs = [];
    this.freeDocSlots = [];
    this.idToDocIdx.clear();
    this.postings.clear();
    this.activeDocCount = 0;
    this.totalLength = 0;
    this.avgdl = 0;
    this.sortedTerms = [];
    this.termsByLen.clear();
    this.vocabDirty = true;
  }

  private removeDocAt(docIdx: number): void {
    const entry = this.docs[docIdx];
    if (!entry) return;

    this.docs[docIdx] = null;
    this.freeDocSlots.push(docIdx);
    if (entry.idKey !== null) {
      this.idToDocIdx.delete(entry.idKey);
    }

    for (const term of entry.termTfs.keys()) {
      const termPostings = this.postings.get(term);
      if (termPostings) {
        termPostings.delete(docIdx);
        if (termPostings.size === 0) {
          this.postings.delete(term);
          this.vocabDirty = true;
        }
      }
    }

    this.activeDocCount -= 1;
    if (this.activeDocCount <= 0) {
      this.activeDocCount = 0;
      this.totalLength = 0;
      this.avgdl = 0;
    } else {
      this.totalLength = Math.max(0, this.totalLength - entry.length);
      this.avgdl = this.totalLength / this.activeDocCount;
    }
  }

  private ensureVocab(): void {
    if (!this.vocabDirty) return;
    const terms = Array.from(this.postings.keys());
    terms.sort();
    this.sortedTerms = terms;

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
    this.termsByLen = byLen;
    this.vocabDirty = false;
  }

  idf(term: string): number {
    const N = this.activeDocCount;
    const n = this.postings.get(term)?.size ?? 0;
    return Math.log(1 + Math.max(0, N - n + 0.5) / (n + 0.5));
  }

  score(docIdx: number, queryTerms: string[], options?: QueryMatchOptions): number {
    const d = this.docs[docIdx];
    if (!d || queryTerms.length === 0) return 0;

    const uniqueTerms = deduplicateQueryTerms(queryTerms);
    const requiredMatches = resolveRequiredTermCount(
      uniqueTerms.length,
      options,
      this.matchDefaults,
      'OR'
    );
    const isAnd = requiredMatches === uniqueTerms.length;

    const avgdl = this.avgdl || 1;
    const k1 = this.k1;
    const b = this.b;
    const dlNorm = k1 * (1 - b + b * (d.length / avgdl));
    const usePrefix = this.prefix ?? this.fuzzy;
    const useFuzzy = this.fuzzy;
    let totalScore = 0;
    let matchedCount = 0;

    for (let ti = 0; ti < uniqueTerms.length; ti++) {
      const { term: qt, count } = uniqueTerms[ti];
      let tf = d.termTfs.get(qt) ?? 0;
      if (usePrefix || useFuzzy) {
        const maxDist = useFuzzy ? bm25MaxEditDistance(qt) : 0;
        for (const [term, wtf] of d.termTfs) {
          if (term === qt) continue;
          if (usePrefix && term.startsWith(qt)) {
            tf += wtf * 0.7;
          } else if (useFuzzy && maxDist > 0 && withinEdits(term, qt, maxDist)) {
            tf += wtf * 0.5;
          }
        }
      }
      if (tf > 0) {
        const idfVal = this.idf(qt);
        totalScore += idfVal * ((tf * (k1 + 1)) / (tf + dlNorm)) * count;
        matchedCount += 1;
      } else if (isAnd) {
        return 0;
      }
    }

    return matchedCount >= requiredMatches ? totalScore : 0;
  }

  search(queryString: string, options?: BM25SearchOptions): SearchResult<T> {
    const start = performance.now();
    const q = queryString.trim();
    if (!q || this.activeDocCount === 0) {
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

    const useFuzzy = options?.fuzzy ?? this.fuzzy;
    const usePrefix = options?.prefix ?? this.prefix ?? useFuzzy;
    const threshold = options?.threshold ?? 0;
    const allowedIdKeys = options?.allowedIdKeys;
    const avgdl = this.avgdl || 1;
    const k1 = this.k1;
    const b = this.b;

    const docScores = new Map<number, number>();
    let docMatchCounts: Map<number, number> | null = null;

    if (isAnd && !usePrefix && !useFuzzy) {
      // Exact-only AND fast path: intersect rarest postings list first
      const termEntries: Array<{
        term: string;
        count: number;
        idf: number;
        postings: Map<number, number>;
      }> = [];

      for (let i = 0; i < uniqueTerms.length; i++) {
        const { term, count } = uniqueTerms[i];
        const termPostings = this.postings.get(term);
        if (!termPostings || termPostings.size === 0) {
          return {
            hits: [],
            total: 0,
            query: queryString,
            durationMs: performance.now() - start,
          };
        }
        termEntries.push({
          term,
          count,
          idf: this.idf(term),
          postings: termPostings,
        });
      }

      termEntries.sort((a, b) => a.postings.size - b.postings.size);

      const first = termEntries[0];
      for (const [docIdx, tf] of first.postings) {
        if (tf <= 0) continue;
        const d = this.docs[docIdx];
        if (!d) continue;
        if (allowedIdKeys !== undefined) {
          if (d.idKey === null || !allowedIdKeys.has(d.idKey)) continue;
        }
        const denom = tf + k1 * (1 - b + b * (d.length / avgdl));
        docScores.set(docIdx, first.idf * ((tf * (k1 + 1)) / denom) * first.count);
      }

      for (let i = 1; i < termEntries.length && docScores.size > 0; i++) {
        const entry = termEntries[i];
        const entryPostings = entry.postings;
        for (const [docIdx, prevScore] of docScores) {
          const tf = entryPostings.get(docIdx);
          if (!tf || tf <= 0) {
            docScores.delete(docIdx);
            continue;
          }
          const d = this.docs[docIdx]!;
          const denom = tf + k1 * (1 - b + b * (d.length / avgdl));
          const contrib = entry.idf * ((tf * (k1 + 1)) / denom);
          docScores.set(docIdx, prevScore + contrib * entry.count);
        }
      }
    } else {
      if (usePrefix || useFuzzy) {
        this.ensureVocab();
      }

      if (!isAnd && requiredMatches > 1) {
        docMatchCounts = new Map<number, number>();
      }

      for (let qi = 0; qi < uniqueTerms.length; qi++) {
        const { term: qt, count } = uniqueTerms[qi];
        const idfVal = this.idf(qt);
        const restrictTo = isAnd && qi > 0 ? docScores : null;
        const docTf = new Map<number, number>();
        const matchedTerms =
          useFuzzy ? new Set<string>([qt]) : null;

        // 1. Exact postings
        const exactPostings = this.postings.get(qt);
        if (exactPostings) {
          for (const [docIdx, wtf] of exactPostings) {
            if (restrictTo && !restrictTo.has(docIdx)) continue;
            docTf.set(docIdx, (docTf.get(docIdx) ?? 0) + wtf);
          }
        }

        // 2. Prefix postings
        if (usePrefix) {
          const prefixTerms = collectPrefixTerms(this.sortedTerms, qt, true);
          for (let pi = 0; pi < prefixTerms.length; pi++) {
            const pTerm = prefixTerms[pi];
            if (matchedTerms) matchedTerms.add(pTerm);
            const pPostings = this.postings.get(pTerm);
            if (!pPostings) continue;
            for (const [docIdx, wtf] of pPostings) {
              if (restrictTo && !restrictTo.has(docIdx)) continue;
              docTf.set(docIdx, (docTf.get(docIdx) ?? 0) + wtf * 0.7);
            }
          }
        }

        // 3. Fuzzy postings
        if (useFuzzy) {
          const maxDist = bm25MaxEditDistance(qt);
          if (maxDist > 0) {
            const fuzzyTerms = collectFuzzyTerms(
              this.termsByLen,
              qt,
              maxDist,
              matchedTerms!
            );
            for (let fi = 0; fi < fuzzyTerms.length; fi++) {
              const fPostings = this.postings.get(fuzzyTerms[fi]);
              if (!fPostings) continue;
              for (const [docIdx, wtf] of fPostings) {
                if (restrictTo && !restrictTo.has(docIdx)) continue;
                docTf.set(docIdx, (docTf.get(docIdx) ?? 0) + wtf * 0.5);
              }
            }
          }
        }

        // 4. Accumulate BM25 scores for matching docs
        if (isAnd) {
          if (docTf.size === 0) {
            docScores.clear();
            break;
          }
          if (qi === 0) {
            for (const [docIdx, tf] of docTf) {
              if (tf <= 0) continue;
              const d = this.docs[docIdx];
              if (!d) continue;
              if (allowedIdKeys !== undefined) {
                if (d.idKey === null || !allowedIdKeys.has(d.idKey)) continue;
              }
              const denom = tf + k1 * (1 - b + b * (d.length / avgdl));
              const contrib = idfVal * ((tf * (k1 + 1)) / denom);
              docScores.set(docIdx, contrib * count);
            }
          } else {
            for (const [docIdx, prevScore] of docScores) {
              const tf = docTf.get(docIdx);
              if (!tf || tf <= 0) {
                docScores.delete(docIdx);
                continue;
              }
              const d = this.docs[docIdx]!;
              const denom = tf + k1 * (1 - b + b * (d.length / avgdl));
              const contrib = idfVal * ((tf * (k1 + 1)) / denom);
              docScores.set(docIdx, prevScore + contrib * count);
            }
          }
          if (docScores.size === 0) {
            break;
          }
        } else {
          const remainingAfter = uniqueTerms.length - 1 - qi;
          for (const [docIdx, tf] of docTf) {
            if (tf <= 0) continue;
            if (docMatchCounts) {
              const prevCount = docMatchCounts.get(docIdx) ?? 0;
              if (prevCount + 1 + remainingAfter < requiredMatches) continue;
            }
            const d = this.docs[docIdx];
            if (!d) continue;
            if (allowedIdKeys !== undefined) {
              if (d.idKey === null || !allowedIdKeys.has(d.idKey)) continue;
            }
            const denom = tf + k1 * (1 - b + b * (d.length / avgdl));
            const contrib = idfVal * ((tf * (k1 + 1)) / denom);
            docScores.set(docIdx, (docScores.get(docIdx) ?? 0) + contrib * count);
            if (docMatchCounts) {
              docMatchCounts.set(docIdx, (docMatchCounts.get(docIdx) ?? 0) + 1);
            }
          }
        }
      }
    }

    const candidates: Array<{ docIdx: number; score: number }> = [];
    for (const [docIdx, s] of docScores) {
      if (s > threshold && (!docMatchCounts || (docMatchCounts.get(docIdx) ?? 0) >= requiredMatches)) {
        candidates.push({ docIdx, score: s });
      }
    }

    candidates.sort((a, b) => b.score - a.score || a.docIdx - b.docIdx);
    const total = candidates.length;
    const offset = Math.max(0, options?.offset ?? 0);
    const page =
      options?.limit !== undefined
        ? candidates.slice(offset, offset + Math.max(0, options.limit))
        : candidates.slice(offset);

    const hlPrefix = usePrefix || useFuzzy;
    const hits: SearchHit<T>[] = page.map(({ docIdx, score }) => {
      const d = this.docs[docIdx]!;
      const highlights: Record<string, string> = {};
      const snippets: Record<string, string> = {};
      for (const f of this.fields) {
        const val = (d.row as any)[f.name];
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
          const size = typeof f.snippet === 'object' ? (f.snippet.size ?? this.snippetLength) : this.snippetLength;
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
      return {
        id: d.id,
        score,
        row: d.row,
        highlights,
        snippets,
      };
    });

    return {
      hits,
      total,
      query: queryString,
      durationMs: performance.now() - start,
    };
  }
}
