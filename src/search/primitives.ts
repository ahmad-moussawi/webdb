/**
 * @file Core text normalization, tokenization, edit-distance, highlighting,
 * snippet extraction, and shared search interfaces/helpers.
 */

import {
  DataType,
  UlidCodec,
  UuidCodec,
  type DbValue,
} from '@ahmadmoussawi/webdb';

// ============================================================================
// 1. Shared Search Interfaces
// ============================================================================

export interface SearchFieldConfig {
  name: string;
  weight?: number;
  highlight?: boolean;
  snippet?: boolean | { size?: number };
}

export interface SearchHit<T = Record<string, unknown>> {
  id: any;
  score: number;
  row: T;
  highlights: Record<string, string>;
  snippets: Record<string, string>;
}

export interface SearchResult<T = Record<string, unknown>> {
  hits: SearchHit<T>[];
  total: number;
  query: string;
  durationMs: number;
}

// ============================================================================
// 2. Text Normalization, Tokenization & Distance Primitives
// ============================================================================

/**
 * Normalizes a text by trimming, lowercasing, and stripping Unicode diacritics/accents
 * (e.g. "Café" -> "cafe", "München" -> "munchen").
 */
export function normalizeText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

let cachedSegmenter: any = null;
let cachedLocale = '';

/**
 * Splits text into normalized, word-like tokens. Uses the browser's native
 * `Intl.Segmenter` where available, with a resilient Unicode regex fallback.
 */
export function tokenize(value: unknown, locale: string = 'en'): string[] {
  const norm = normalizeText(value);
  if (!norm) return [];

  if (typeof Intl !== 'undefined' && (Intl as any).Segmenter) {
    try {
      if (!cachedSegmenter || cachedLocale !== locale) {
        cachedSegmenter = new (Intl as any).Segmenter(locale, { granularity: 'word' });
        cachedLocale = locale;
      }
      const tokens: string[] = [];
      for (const seg of cachedSegmenter.segment(norm)) {
        if (seg.isWordLike) {
          const w = seg.segment.trim();
          if (w) tokens.push(w);
        }
      }
      if (tokens.length > 0) return tokens;
    } catch {
      // Fall through to regex if Segmenter throws for an unsupported locale
    }
  }

  // Unicode letter & number word matching fallback
  return norm.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/**
 * Splits text into character n-grams of length `n` (default: 3 / trigrams).
 * E.g., `ngrams("webdb", 3)` -> `["web", "ebd", "bdb"]`.
 * If `pad` is true, pads start and end with boundary markers `^` and `$`.
 */
const MAX_NGRAM_SIZE = 64;

export function ngrams(
  value: unknown,
  n: number = 3,
  options?: { pad?: boolean; locale?: string }
): string[] {
  if (!Number.isInteger(n) || n <= 0 || n > MAX_NGRAM_SIZE) return [];
  const norm = normalizeText(value);
  if (!norm) return [];

  const tokens = tokenize(norm, options?.locale);
  const result: string[] = [];

  for (const token of tokens) {
    const text = options?.pad
      ? `${'^'.repeat(Math.max(1, n - 1))}${token}${'$'.repeat(Math.max(1, n - 1))}`
      : token;

    if (text.length < n) {
      result.push(text);
      continue;
    }

    for (let i = 0; i <= text.length - n; i++) {
      result.push(text.slice(i, i + n));
    }
  }

  return result;
}

/**
 * Splits text into word-level n-grams (e.g. bigrams, trigrams).
 * E.g., `wordNgrams("Fast relational database in browser", 2)` ->
 * `["fast relational", "relational database", "database in", "in browser"]`.
 */
export function wordNgrams(
  value: unknown,
  n: number = 2,
  options?: { locale?: string }
): string[] {
  if (!Number.isInteger(n) || n <= 0 || n > MAX_NGRAM_SIZE) return [];
  const tokens = tokenize(value, options?.locale);
  if (tokens.length < n) return tokens.length > 0 ? [tokens.join(' ')] : [];

  const result: string[] = [];
  for (let i = 0; i <= tokens.length - n; i++) {
    result.push(tokens.slice(i, i + n).join(' '));
  }
  return result;
}

/**
 * Computes Sørensen-Dice similarity coefficient (between 0.0 and 1.0)
 * using character n-grams between two strings.
 * Formula: 2 * |A ∩ B| / (|A| + |B|)
 */
export function ngramSimilarity(
  a: string,
  b: string,
  n: number = 3,
  options?: { pad?: boolean }
): number {
  if (a === b) return 1.0;
  if (!a || !b) return 0.0;

  const gramsA = ngrams(a, n, options);
  const gramsB = ngrams(b, n, options);

  if (gramsA.length === 0 || gramsB.length === 0) return 0.0;

  const countsA = new Map<string, number>();
  for (const g of gramsA) {
    countsA.set(g, (countsA.get(g) ?? 0) + 1);
  }

  let intersection = 0;
  for (const g of gramsB) {
    const count = countsA.get(g);
    if (count && count > 0) {
      intersection++;
      countsA.set(g, count - 1);
    }
  }

  return (2.0 * intersection) / (gramsA.length + gramsB.length);
}

/**
 * Computes the restricted Damerau-Levenshtein distance (Optimal String Alignment)
 * between two strings. Correctly accounts for insertions, deletions, substitutions,
 * and adjacent character transpositions (e.g. "tehs" -> "thes" = 1 edit).
 * Supports bounded early exit if distance exceeds maxDistance.
 */
const MAX_DL_WORK = 4_000_000;

export function damerauLevenshtein(
  a: string,
  b: string,
  maxDistance: number = Infinity
): number {
  if (Number.isNaN(maxDistance)) return NaN;
  if (a === b) return 0;
  if (maxDistance < 0) return maxDistance + 1;
  // Swap so `b` is the shorter string -> O(min(|a|, |b|)) memory
  if (a.length < b.length) {
    const tmp = a;
    a = b;
    b = tmp;
  }
  const la = a.length;
  const lb = b.length;
  if (la - lb > maxDistance) return maxDistance + 1;
  if (lb === 0) return la <= maxDistance ? la : maxDistance + 1;

  const isBounded = Number.isFinite(maxDistance);
  const bound = isBounded ? Math.floor(maxDistance) : la;
  const estWork = la * (isBounded ? Math.min(lb, 2 * bound + 1) : lb);
  if (estWork > MAX_DL_WORK) {
    throw new RangeError(
      `damerauLevenshtein input exceeds maximum computation budget (${estWork} > ${MAX_DL_WORK}); pass a smaller maxDistance`,
    );
  }
  const INF = bound + 1;

  // Three rolling 1D Int32Array rows (O(min(|a|, |b|)) space) + Ukkonen diagonal band
  let prevPrev = new Int32Array(lb + 1);
  let prev = new Int32Array(lb + 1);
  let curr = new Int32Array(lb + 1);

  prevPrev.fill(INF);
  for (let j = 0; j <= lb; j++) {
    prev[j] = j <= bound ? j : INF;
  }

  for (let i = 1; i <= la; i++) {
    const jStart = isBounded ? Math.max(1, i - bound) : 1;
    const jEnd = isBounded ? Math.min(lb, i + bound) : lb;

    curr[0] = i <= bound ? i : INF;
    if (jStart > 1) {
      curr[jStart - 1] = INF;
    }
    if (jEnd < lb) {
      curr[jEnd + 1] = INF;
    }

    let rowMin = jStart === 1 ? curr[0] : INF;
    const ai = a.charCodeAt(i - 1);
    const aiPrev = i > 1 ? a.charCodeAt(i - 2) : -1;

    for (let j = jStart; j <= jEnd; j++) {
      const bj = b.charCodeAt(j - 1);
      const cost = ai === bj ? 0 : 1;
      let minVal = prev[j] + 1; // deletion
      const insVal = curr[j - 1] + 1; // insertion
      if (insVal < minVal) minVal = insVal;
      const subVal = prev[j - 1] + cost; // substitution
      if (subVal < minVal) minVal = subVal;

      // Adjacent transposition
      if (
        i > 1 &&
        j > 1 &&
        ai === b.charCodeAt(j - 2) &&
        aiPrev === bj
      ) {
        const transVal = prevPrev[j - 2] + 1;
        if (transVal < minVal) {
          minVal = transVal;
        }
      }

      curr[j] = minVal;
      if (minVal < rowMin) rowMin = minVal;
    }

    if (isBounded && rowMin > bound) {
      return maxDistance + 1;
    }

    const tmp = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = tmp;
  }

  const dist = prev[lb];
  return isBounded && dist > bound ? maxDistance + 1 : dist;
}

/**
 * Returns true if the Damerau-Levenshtein distance between a and b is <= max.
 */
export function withinEdits(a: string, b: string, max: number): boolean {
  return damerauLevenshtein(a, b, max) <= max;
}

/** Match classification: 0 = none, 1 = typo (fuzzy), 2 = prefix, 3 = exact. */
export type MatchKind = 0 | 1 | 2 | 3;

export interface MatchOptions {
  /** Allow typo tolerance (Damerau-Levenshtein edit distance). Defaults to true. */
  fuzzy?: boolean;
  /** Allow prefix matching for typing-as-you-type. Defaults to true. */
  prefix?: boolean;
  /** Minimum token length required to trigger prefix matching. Defaults to 2. */
  prefixMinLength?: number;
  /** Maximum edit distance allowed, or a function resolving it per token. */
  maxDistance?: number | ((token: string) => number);
}

/**
 * Standard default typo tolerance based on token length:
 * - < 4 chars: 0 edits (exact or prefix only)
 * - 4..7 chars: 1 edit
 * - >= 8 chars: 2 edits
 */
export function defaultMaxDistance(token: string): number {
  if (token.length < 4) return 0;
  if (token.length < 8) return 1;
  return 2;
}

/**
 * Evaluates the match quality between a word and a search token.
 */
export function matchWord(
  word: string,
  token: string,
  options?: MatchOptions
): MatchKind {
  if (!word || !token) return 0;
  if (word === token) return 3;

  const prefix = options?.prefix !== false;
  const prefixMinLength = options?.prefixMinLength ?? 2;
  if (prefix && token.length >= prefixMinLength && word.startsWith(token)) {
    return 2;
  }

  const fuzzy = options?.fuzzy !== false;
  if (fuzzy) {
    const maxDist =
      typeof options?.maxDistance === 'function'
        ? options.maxDistance(token)
        : typeof options?.maxDistance === 'number'
          ? options.maxDistance
          : defaultMaxDistance(token);

    if (maxDist > 0 && damerauLevenshtein(word, token, maxDist) <= maxDist) {
      return 1;
    }
  }

  return 0;
}

/**
 * Finds the highest quality match between a list of document words and a search token.
 */
export function bestMatch(
  wordList: string[],
  token: string,
  options?: MatchOptions
): MatchKind {
  let result: MatchKind = 0;
  for (const w of wordList) {
    const m = matchWord(w, token, options);
    if (m > result) {
      result = m;
      if (result === 3) break;
    }
  }
  return result;
}

// ============================================================================
// 3. Highlighting & Contextual Snippets
// ============================================================================

/** Escapes special HTML characters to prevent XSS in rendered snippets. */
export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface HighlightOptions extends MatchOptions {
  /** HTML tag used for matches. Defaults to 'mark'. */
  tag?: string;
  /** Optional CSS class applied to the tag. */
  className?: string;
  /** Locale for tokenization. Defaults to 'en'. */
  locale?: string;
}

const SAFE_HIGHLIGHT_TAGS = new Set([
  'mark',
  'span',
  'b',
  'strong',
  'em',
  'i',
  'u',
  'code',
  'small',
  'ins',
  'abbr',
  'cite',
  'kbd',
  'samp',
  'sub',
  'sup',
]);

function sanitizeHighlightTag(tag?: string): string {
  if (!tag || typeof tag !== 'string') return 'mark';
  const normalized = tag.trim().toLowerCase();
  if (SAFE_HIGHLIGHT_TAGS.has(normalized)) {
    return normalized;
  }
  return 'mark';
}

const WORD_RE = /[\p{L}\p{N}]+/gu;

/**
 * Wraps all words in text that match the search query with HTML highlight tags.
 * Output is safely HTML-escaped and safe for `v-html` or `dangerouslySetInnerHTML`.
 */
export function highlight(
  text: unknown,
  query: unknown,
  options?: HighlightOptions
): string {
  const source = String(text ?? '');
  if (!source) return '';

  const tokens = tokenize(query, options?.locale);
  if (tokens.length === 0) {
    return escapeHtml(source);
  }

  const tag = sanitizeHighlightTag(options?.tag);
  const openTag = options?.className
    ? `<${tag} class="${escapeHtml(options.className)}">`
    : `<${tag}>`;
  const closeTag = `</${tag}>`;

  let out = '';
  let last = 0;

  for (const m of source.matchAll(WORD_RE)) {
    const start = m.index ?? 0;
    const word = m[0];
    const normWord = normalizeText(word);

    const isMatch = tokens.some((tok) => matchWord(normWord, tok, options) > 0);

    out += escapeHtml(source.slice(last, start));
    if (isMatch) {
      out += `${openTag}${escapeHtml(word)}${closeTag}`;
    } else {
      out += escapeHtml(word);
    }
    last = start + word.length;
  }

  out += escapeHtml(source.slice(last));
  return out;
}

export interface SnippetOptions extends HighlightOptions {
  /** Target character length for the snippet. Defaults to 140. */
  size?: number;
  /** Ellipsis string appended/prepended when excerpted. Defaults to '…'. */
  ellipsis?: string;
}

/**
 * Extracts a contextual window around the first matching term, wrapped in highlighted HTML.
 */
export function snippet(
  text: unknown,
  query: unknown,
  options?: SnippetOptions
): string {
  const source = String(text ?? '');
  if (!source) return '';

  const size = Math.max(0, options?.size ?? 140);
  const ellipsis = escapeHtml(options?.ellipsis ?? '…');
  const tokens = tokenize(query, options?.locale);

  if (tokens.length === 0) {
    if (source.length <= size) {
      return highlight(source, '', options);
    }
    const truncated = source.slice(0, size).trimEnd();
    return `${highlight(truncated, '', options)}${ellipsis}`;
  }

  let firstMatchIndex = -1;
  let firstMatchLength = 0;

  for (const m of source.matchAll(WORD_RE)) {
    const word = m[0];
    const normWord = normalizeText(word);
    if (tokens.some((tok) => matchWord(normWord, tok, options) > 0)) {
      firstMatchIndex = m.index ?? 0;
      firstMatchLength = word.length;
      break;
    }
  }

  if (firstMatchIndex === -1) {
    if (source.length <= size) {
      return highlight(source, '', options);
    }
    const truncated = source.slice(0, size).trimEnd();
    return `${highlight(truncated, '', options)}${ellipsis}`;
  }

  let start = Math.max(0, firstMatchIndex - Math.floor(size / 3));
  let end = Math.min(source.length, start + size);

  if (start > 0) {
    const nextSpace = source.indexOf(' ', start);
    if (nextSpace !== -1 && nextSpace < firstMatchIndex) {
      start = nextSpace + 1;
    }
  }

  if (end < source.length) {
    const prevSpace = source.lastIndexOf(' ', end);
    if (prevSpace > firstMatchIndex + firstMatchLength) {
      end = prevSpace;
    }
  }

  const excerpt = source.slice(start, end).trim();
  const highlighted = highlight(excerpt, query, options);
  const prefix = start > 0 ? ellipsis : '';
  const suffix = end < source.length ? ellipsis : '';

  return `${prefix}${highlighted}${suffix}`;
}

/** Counts words in a text string. */
export function wordCount(text: unknown): number {
  return (String(text ?? '').match(/\S+/g) ?? []).length;
}

// ============================================================================
// 4. Multi-Field Relevance Scoring
// ============================================================================

export interface ScoreOptions extends MatchOptions {
  /** If true, every query token must match in at least one field. Defaults to true. */
  matchAll?: boolean;
  locale?: string;
}

/**
 * Computes a relevance score across multiple document fields.
 * Weights: Exact = 10 * weight, Prefix = 6 * weight, Typo = 3 * weight.
 */
export function scoreRow(
  fieldValues: unknown[],
  weights: number[],
  query: unknown,
  options?: ScoreOptions
): number {
  const tokens = tokenize(query, options?.locale);
  if (tokens.length === 0) return 0;

  const matchAll = options?.matchAll !== false;
  const fieldTokenLists = fieldValues.map((v) => tokenize(v, options?.locale));

  let totalScore = 0;
  for (const token of tokens) {
    let bestScoreForToken = 0;

    for (let i = 0; i < fieldValues.length; i++) {
      const weight = weights[i] ?? 1;
      const kind = bestMatch(fieldTokenLists[i], token, options);
      let score = 0;
      if (kind === 3) score = 10 * weight;
      else if (kind === 2) score = 6 * weight;
      else if (kind === 1) score = 3 * weight;

      if (score > bestScoreForToken) {
        bestScoreForToken = score;
      }
    }

    if (bestScoreForToken === 0 && matchAll) {
      return 0;
    }

    totalScore += bestScoreForToken;
  }

  return totalScore;
}

// ============================================================================
// 5. Internal Shared Helpers for BM25 & Persisted FTS
// ============================================================================

export function normalizeFieldConfigs(
  fields: (string | SearchFieldConfig)[]
): SearchFieldConfig[] {
  return (fields ?? []).map((f) =>
    typeof f === 'string'
      ? { name: f, weight: 1, highlight: false, snippet: false }
      : {
          name: f.name,
          weight: f.weight ?? 1,
          highlight: f.highlight ?? false,
          snippet: f.snippet ?? false,
        }
  );
}

/**
 * Normalizes a document ID / primary key value to its canonical WebDB runtime
 * representation for the given column type so keys from changesets and
 * deserialized rows always match identically.
 */
export function normalizeIdValue(value: unknown, colType?: DataType): DbValue {
  if (value === null || value === undefined) return null;
  if (colType === DataType.INT64) {
    if (typeof value === 'bigint') return value;
    if (typeof value === 'number' && Number.isInteger(value)) {
      return BigInt(value);
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (/^-?\d+$/.test(trimmed)) {
        return BigInt(trimmed);
      }
    }
  } else if (colType === DataType.UUID) {
    if (value instanceof Uint8Array && value.byteLength === 16) {
      return UuidCodec.decode(value).toLowerCase();
    }
    if (typeof value === 'string') {
      return value.toLowerCase();
    }
  } else if (colType === DataType.ULID) {
    if (value instanceof Uint8Array && value.byteLength === 16) {
      return UlidCodec.decode(value);
    }
    if (typeof value === 'string') {
      return value.toUpperCase();
    }
  }
  return value as DbValue;
}

/**
 * Canonical collision-free string key for any WebDB primary key / document ID value.
 */
export function encodeDocIdKey(id: unknown): string {
  if (id === null) return 'null';
  if (id === undefined) return 'undef';
  const t = typeof id;
  if (t === 'number') return `n:${id}`;
  if (t === 'bigint') return `b:${id}`;
  if (t === 'string') return `s:${id}`;
  if (id instanceof Uint8Array) {
    let hex = '';
    for (let i = 0; i < id.byteLength; i++) {
      hex += id[i].toString(16).padStart(2, '0');
    }
    return `u:${hex}`;
  }
  return `o:${String(id)}`;
}

/**
 * Binary search returning the smallest index `i` such that `sorted[i] >= target`.
 */
export function lowerBound(sorted: readonly string[], target: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < target) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/**
 * BM25 edit-distance budget per query token.
 */
export function bm25MaxEditDistance(token: string): number {
  if (token.length <= 2) return 0;
  if (token.length <= 4) return 1;
  return 2;
}

/**
 * Sound character-code pre-filter eliminating pairs that cannot be within `maxDist` edits.
 */
export function passesFuzzyCharPreFilter(
  term: string,
  query: string,
  maxDist: number
): boolean {
  if (Math.abs(term.length - query.length) > maxDist) return false;
  if (maxDist === 1 && term.length >= 2 && query.length >= 2) {
    const t0 = term.charCodeAt(0);
    const t1 = term.charCodeAt(1);
    const q0 = query.charCodeAt(0);
    const q1 = query.charCodeAt(1);
    return t0 === q0 || t0 === q1 || t1 === q0 || t1 === q1;
  }
  if (maxDist === 2 && term.length >= 3 && query.length >= 3) {
    const t0 = term.charCodeAt(0);
    const t1 = term.charCodeAt(1);
    const t2 = term.charCodeAt(2);
    const q0 = query.charCodeAt(0);
    const q1 = query.charCodeAt(1);
    const q2 = query.charCodeAt(2);
    return (
      t0 === q0 || t0 === q1 || t0 === q2 ||
      t1 === q0 || t1 === q1 || t1 === q2 ||
      t2 === q0 || t2 === q1 || t2 === q2
    );
  }
  return true;
}

/**
 * Collects all terms from a lexicographically sorted array that start with `prefix`.
 */
export function collectPrefixTerms(
  sortedTerms: readonly string[],
  prefix: string,
  excludeExact: boolean
): string[] {
  if (!prefix) return [];
  const results: string[] = [];
  let idx = lowerBound(sortedTerms, prefix);
  while (idx < sortedTerms.length) {
    const term = sortedTerms[idx];
    if (!term.startsWith(prefix)) break;
    if (!excludeExact || term !== prefix) {
      results.push(term);
    }
    idx++;
  }
  return results;
}

/**
 * Collects all terms from length-bucketed vocabulary within `maxDist`
 * Damerau-Levenshtein edits of `query`, skipping any terms in `skipSet`.
 */
export function collectFuzzyTerms(
  termsByLen: ReadonlyMap<number, string[]>,
  query: string,
  maxDist: number,
  skipSet: ReadonlySet<string>
): string[] {
  if (maxDist <= 0 || !query) return [];
  const results: string[] = [];
  const minLen = Math.max(1, query.length - maxDist);
  const maxLen = query.length + maxDist;

  for (let len = minLen; len <= maxLen; len++) {
    const bucket = termsByLen.get(len);
    if (!bucket) continue;
    for (let i = 0; i < bucket.length; i++) {
      const term = bucket[i];
      if (skipSet.has(term)) continue;
      if (!passesFuzzyCharPreFilter(term, query, maxDist)) continue;
      if (damerauLevenshtein(term, query, maxDist) <= maxDist) {
        results.push(term);
      }
    }
  }
  return results;
}
