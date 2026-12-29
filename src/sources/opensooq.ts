import { fetchWithTimeout, normalizeDigits, parseNumeric, readTextWithTimeout, stripHtml } from '../http.js';
import type { RawListing, SourceFetchResult, TargetModel } from '../types.js';

const BASE = 'https://jo.opensooq.com/ar/سيارات-ومركبات/سيارات-للبيع';
const CITY_MAP: Record<string, string> = {
  Amman: 'عمان',
  Irbid: 'إربد',
  Zarqa: 'الزرقاء',
  Aqaba: 'العقبة',
  Madaba: 'مادبا',
  Jerash: 'جرش',
  Ajloun: 'عجلون',
  Balqa: 'البلقاء',
  Karak: 'الكرك',
  "Ma'an": 'معان',
  Tafila: 'الطفيلة',
  Mafraq: 'المفرق'
};

interface Chip {
  kind: string;
  value: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Global OpenSooq request limiter shared across all concurrent model workers:
 * caps in-flight OpenSooq requests at 4 and spaces request starts by >= 110ms (~<=9 req/s hard ceiling).
 */
const MAX_OS_IN_FLIGHT = 4;
const MIN_OS_START_GAP_MS = 110;
let osInFlight = 0;
let osLastStartAt = 0;
const osWaiters: Array<() => void> = [];

async function withOpenSooqSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (osInFlight >= MAX_OS_IN_FLIGHT) {
    await new Promise<void>(resolve => osWaiters.push(resolve));
  }
  osInFlight++;
  try {
    const wait = osLastStartAt + MIN_OS_START_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    osLastStartAt = Date.now();
    return await fn();
  } finally {
    osInFlight--;
    const next = osWaiters.shift();
    if (next) next();
  }
}

function extractPrice(card: string): number | null {
  const candidates: string[] = [];
  const redPrice = card.match(/text-\[#c62828\][^>]*>([\s\S]*?)<\/span>/);
  if (redPrice) candidates.push(stripHtml(redPrice[1]!));
  const largeSpan = card.match(/<span[^>]*class="[^"]*text-lg[^"]*"[^>]*>([\s\S]*?)<\/span>/);
  if (largeSpan) candidates.push(stripHtml(largeSpan[1]!));
  const beforeTitle = card.slice(0, card.indexOf('<h2') > 0 ? card.indexOf('<h2') : card.length);
  const dinar = beforeTitle.match(/([\d,]+)\s*دينار/);
  if (dinar) candidates.push(dinar[1]!);

  for (const text of candidates) {
    if (!text) continue;
    if (/(\$|USD|دولار|€|£)/i.test(text)) return null; // Foreign currency: cannot verify JOD range.
    const value = parseNumeric(text);
    if (value !== null && value >= 0) return value;
  }
  return null;
}

function extractJsonLdPriceValidUntil(html: string): Map<string, string> {
  const out = new Map<string, string>();
  const scripts = html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi);
  for (const m of scripts) {
    try {
      const obj = JSON.parse(m[1]!.trim());
      const graph = Array.isArray(obj?.['@graph']) ? obj['@graph'] : [obj];
      for (const node of graph) {
        const items = Array.isArray(node?.itemListElement) ? node.itemListElement : [];
        for (const e of items) {
          const url = String(e?.item?.url || '');
          const id = url.match(/(\d{7,})/)?.[1];
          const pvu = String(e?.item?.offers?.priceValidUntil || '');
          if (id && /^\d{4}-\d{2}-\d{2}$/.test(pvu)) out.set(id, pvu);
        }
      }
    } catch {
      // ignore malformed JSON-LD block
    }
  }
  return out;
}

function extractTimeText(card: string): string | undefined {
  // Primary location: OpenSooq renders the card timestamp in the leading col-span-2 span
  // (e.g. "قبل ساعتين", "أمس", or "27-12-2026").
  const colSpan2 = card.match(/<span[^>]*class="[^"]*col-span-2[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
  if (colSpan2) {
    const t = stripHtml(colSpan2[1] || '').replace(/[‏‎]/g, '').trim();
    if (t && t.length <= 40) return t;
  }
  const candidates: string[] = [];
  for (const m of card.matchAll(/<span[^>]*>([\s\S]*?)<\/span>/gi)) {
    const t = stripHtml(m[1] || '').replace(/[‏‎]/g, '').trim();
    if (!t || t.length > 40) continue;
    if (/(?:الآن|الان|قبل|أمس|امس)/.test(t) || /^\d{1,2}-\d{1,2}-\d{4}$/.test(t)) {
      candidates.push(t);
    }
  }
  return candidates[0];
}

function searchableMainHtml(html: string): string {
  const recHeading = html.search(/<h2[^>]*>[^<]*إعلانات مقترحة/);
  return recHeading > 0 ? html.slice(0, recHeading) : html;
}

/** Raw main-results card IDs (before year/price/model filters, excluding "إعلانات مقترحة"). */
export function extractRawCardIds(html: string): string[] {
  const main = searchableMainHtml(html);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of main.matchAll(/<a\s+class="postListItemData[^"]*"[^>]*>/g)) {
    const id = m[0].match(/data-id1="(\d+)"/)?.[1];
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function countRawCards(html: string): number {
  return extractRawCardIds(html).length;
}

/** Detects empty/malformed HTTP-200 bodies and WAF challenge pages masquerading as 200. */
export function isValidOpenSooqHtml(html: string): boolean {
  if (typeof html !== 'string' || html.trim().length < 150) return false;
  const rawCount = countRawCards(html);
  if (/<title>[^<]*(?:Just a moment|Attention Required|Access denied)/i.test(html) && rawCount === 0) return false;
  if (/(?:cf-chl-bypass|_cf_chl_opt|challenge-platform)/.test(html) && rawCount === 0) return false;
  if (!/<html|<body|<div/i.test(html)) return false;
  if (rawCount > 0) return true;
  return /serp-results|__next_f|لم يتم العثور|لا توجد إعلانات|لا يوجد إعلانات|لا توجد نتائج/.test(html);
}

/** Extracts raw 4-digit model year (19xx/20xx) preferring the year chip, then title. */
function extractRawYear(yearChip: string | undefined, title: string): number | null {
  const chipDigits = normalizeDigits(yearChip || '');
  const chipMatch = chipDigits.match(/(?:19|20)\d{2}/);
  if (chipMatch) return Number(chipMatch[0]);
  const titleDigits = normalizeDigits(title || '');
  const titleMatch = titleDigits.match(/(?:19|20)\d{2}/);
  return titleMatch ? Number(titleMatch[0]) : null;
}

/**
 * Parses server-rendered OpenSooq Jordan listing cards.
 * - Missing/unparseable year => year: 0 (unknown year is allowed).
 * - Raw out-of-range years (<2015 or >2027, e.g. 1979/2010/2028) are rejected HERE in the parser.
 * - Price 0 JOD is allowed; null (foreign currency / missing price) is rejected.
 */
export function parseHtmlCards(html: string): RawListing[] {
  const main = searchableMainHtml(html);
  const pvuById = extractJsonLdPriceValidUntil(main);
  const anchors = [...main.matchAll(/<a\s+class="postListItemData[^"]*"[^>]*>/g)];
  const out: RawListing[] = [];
  const seen = new Set<string>();

  for (const anchor of anchors) {
    const startTag = anchor[0];
    const start = anchor.index ?? 0;
    const end = main.indexOf('</a>', start);
    const card = main.slice(start, end > start ? end : start + 30000);

    const externalId = startTag.match(/data-id1="(\d+)"/)?.[1] || '';
    if (!externalId || seen.has(externalId)) continue;
    seen.add(externalId);

    const href = startTag.match(/href="([^"]+)"/)?.[1] || '';
    const url = /^https?:\/\//i.test(href)
      ? href
      : href.startsWith('/')
        ? `https://jo.opensooq.com${href}`
        : `https://jo.opensooq.com/ar/search/${externalId}`;

    const title = stripHtml(card.match(/<h2[^>]*>([\s\S]*?)<\/h2>/)?.[1] || '');
    const priceJod = extractPrice(card);
    if (!title || priceJod === null) continue;

    const chips: Chip[] = [];
    for (const m of card.matchAll(
      /icons\/star_cps\/([a-z_]+)\.webp"[^>]*alt="([^"]*)"[^>]*\/>([^<]*)/g
    )) {
      const value = stripHtml(m[3] || m[2] || '');
      if (value) chips.push({ kind: m[1]!, value });
    }

    const chipValues = chips.map(c => c.value);
    const rawYear = extractRawYear(chips.find(c => c.kind === 'year')?.value, title);
    if (rawYear !== null && (rawYear < 2015 || rawYear > 2027)) continue;
    const year = rawYear ?? 0;

    const structured = chipValues.join(' ');
    const cityRaw = stripHtml(startTag.match(/data-city="([^"]*)"/)?.[1] || '');
    const city = CITY_MAP[cityRaw] || cityRaw || undefined;
    const listingVas = startTag.match(/listing-vas="([^"]*)"/)?.[1] || undefined;

    out.push({
      source: 'opensooq',
      externalId,
      url,
      title,
      make: chips.find(c => c.kind === 'make_mode_trim')?.value || '',
      model: chips.filter(c => c.kind === 'make_mode_trim')[1]?.value || '',
      trim: chips.filter(c => c.kind === 'make_mode_trim')[2]?.value,
      year,
      priceJod,
      currency: 'JOD',
      city,
      identity: `${title} ${structured}`,
      structured,
      listingVas,
      timeText: extractTimeText(card),
      priceValidUntil: pvuById.get(externalId)
    });
  }
  return out;
}

interface QueryFetchResult {
  pagesFetched: number;
  httpPagesOk: number;
  statusCode?: number;
  blocked: boolean;
  rawIds: Set<string>;
}

async function fetchOneQuery(
  query: string,
  maxPages: number,
  timeoutMs: number,
  seen: Set<string>,
  modelRawIdsSeen: Set<string>,
  listings: RawListing[],
  errors: string[],
  stopSignal: { blocked: boolean }
): Promise<QueryFetchResult> {
  const queryRawIds = new Set<string>();
  let httpPagesOk = 0;
  let statusCode: number | undefined;
  let blocked = false;

  for (let page = 1; page <= maxPages; page++) {
    if (stopSignal.blocked) break;
    if (page > 1) await sleep(350);
    if (stopSignal.blocked) break;

    const url = `${BASE}?query=${encodeURIComponent(query)}${page > 1 ? `&page=${page}` : ''}`;
    let html: string;
    try {
      const response = await withOpenSooqSlot(() =>
        fetchWithTimeout(url, {
          timeoutMs,
          retries: 2,
          noRetryStatuses: [401, 403, 404, 429, 202],
          headers: {
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'ar-JO,ar;q=0.9,en;q=0.8',
            Referer: 'https://jo.opensooq.com/'
          }
        })
      );
      statusCode = response.status;
      if (response.status === 202 || response.status === 401 || response.status === 403 || response.status === 429) {
        errors.push(`حجب/تقييد/تحدّي OpenSooq (HTTP ${response.status}) — لم يتم تجاوز الحماية`);
        blocked = true;
        stopSignal.blocked = true;
        break;
      }
      if (!response.ok) {
        errors.push(`استجابة OpenSooq غير ناجحة (HTTP ${response.status})`);
        break;
      }
      html = await readTextWithTimeout(response, timeoutMs);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      break;
    }

    if (!isValidOpenSooqHtml(html)) {
      errors.push(`استجابة OpenSooq HTTP 200 غير صالحة أو فارغة أو صفحة تحدٍ (صفحة ${page})`);
      break;
    }
    httpPagesOk++;

    const rawIds = extractRawCardIds(html);
    const newRawCount = rawIds.filter(id => !modelRawIdsSeen.has(id)).length;
    for (const id of rawIds) {
      modelRawIdsSeen.add(id);
      queryRawIds.add(id);
    }

    const pageListings = parseHtmlCards(html);
    for (const item of pageListings) {
      if (seen.has(item.externalId)) continue;
      seen.add(item.externalId);
      listings.push(item);
    }

    // Pagination stops ONLY on empty raw page, a page with zero NEW raw IDs, or maxPages —
    // never merely because filtered/added count was 0 or one card was already seen.
    if (rawIds.length === 0 || newRawCount === 0 || page >= maxPages) break;
  }

  return { pagesFetched: httpPagesOk, httpPagesOk, statusCode, blocked, rawIds: queryRawIds };
}

/** Fetches real targeted OpenSooq search results for one exact model (independent fault isolation per model). */
export async function fetchOpenSooqModel(
  model: TargetModel,
  maxPages: number,
  timeoutMs: number
): Promise<SourceFetchResult> {
  const started = Date.now();
  const listings: RawListing[] = [];
  const seen = new Set<string>();
  const errors: string[] = [];
  let pagesFetched = 0;
  const rawIdsAll = new Set<string>();
  let lastFailingStatus: number | undefined;
  const stopSignal = { blocked: false };

  const queries = (model.openSooqQueries && model.openSooqQueries.length > 0 ? model.openSooqQueries : [model.openSooqQuery])
    .map(q => q.trim()).filter(Boolean);
  const uniqueQueries = [...new Set(queries)];

  // Bounded query concurrency per model = 2 (plus global semaphore cap 4 across all models).
  let index = 0;
  const workers = Array.from({ length: Math.min(2, uniqueQueries.length) }, async () => {
    while (index < uniqueQueries.length) {
      if (stopSignal.blocked) break;
      const i = index++;
      const r = await fetchOneQuery(uniqueQueries[i]!, maxPages, timeoutMs, seen, rawIdsAll, listings, errors, stopSignal);
      pagesFetched += r.httpPagesOk;
      if (!r.httpPagesOk && r.statusCode !== undefined) lastFailingStatus = r.statusCode;
      if (r.blocked) break;
      await sleep(200);
    }
  });
  await Promise.all(workers);

  // Healthy when at least one valid HTTP 200 search page was fetched; statusCode reflects aggregate reality.
  const success = pagesFetched > 0;
  return {
    source: 'opensooq',
    modelKey: model.key,
    success,
    listings,
    statusCode: success ? 200 : lastFailingStatus,
    error: success ? undefined : (errors[0] || 'لم يتم استخراج صفحات بحث صالحة من OpenSooq'),
    durationMs: Date.now() - started,
    pagesFetched,
    httpPagesOk: pagesFetched,
    rawCards: rawIdsAll.size,
    partialErrors: success && errors.length > 0 ? errors.slice(0, 10) : undefined
  };
}
