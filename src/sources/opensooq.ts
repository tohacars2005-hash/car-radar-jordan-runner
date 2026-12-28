import { fetchWithTimeout, parseNumeric, parseYear, readTextWithTimeout, stripHtml } from '../http.js';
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
    if (value !== null && value > 0) return value;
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
  // OpenSooq cards often show relative time in a small muted span; grab a short Arabic/relative-looking snippet.
  const candidates: string[] = [];
  for (const m of card.matchAll(/<span[^>]*>([\s\S]*?)<\/span>/gi)) {
    const t = stripHtml(m[1] || '');
    if (!t) continue;
    if (/(?:الآن|قبل|دقيقة|دقائق|ساعة|ساعات|يوم|أمس|امس|ثانية|ثوان)/.test(t) && t.length <= 40) {
      candidates.push(t);
    }
  }
  return candidates[0];
}

/**
 * Parses server-rendered OpenSooq Jordan listing cards.
 * A card is usable only when ID, title, URL, year and JOD price were extracted.
 */
export function parseHtmlCards(html: string): RawListing[] {
  const recHeading = html.search(/<h2[^>]*>[^<]*إعلانات مقترحة/);
  const searchableHtml = recHeading > 0 ? html.slice(0, recHeading) : html;
  const pvuById = extractJsonLdPriceValidUntil(searchableHtml);
  const anchors = [...searchableHtml.matchAll(/<a\s+class="postListItemData[^"]*"[^>]*>/g)];
  const out: RawListing[] = [];
  const seen = new Set<string>();

  for (const anchor of anchors) {
    const startTag = anchor[0];
    const start = anchor.index ?? 0;
    const end = searchableHtml.indexOf('</a>', start);
    const card = searchableHtml.slice(start, end > start ? end : start + 30000);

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
    const yearText = chips.find(c => c.kind === 'year')?.value || title;
    const year = parseYear(yearText) || parseYear(title);
    if (year <= 0) continue;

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

async function fetchOneQuery(
  query: string,
  maxPages: number,
  timeoutMs: number,
  seen: Set<string>,
  listings: RawListing[],
  errors: string[]
): Promise<{ pagesFetched: number; statusCode?: number; blocked: boolean }> {
  let pagesFetched = 0;
  let statusCode: number | undefined;
  let blocked = false;

  for (let page = 1; page <= maxPages; page++) {
    if (page > 1) await sleep(700);
    const url = `${BASE}?query=${encodeURIComponent(query)}${page > 1 ? `&page=${page}` : ''}`;
    let html: string;
    try {
      const response = await fetchWithTimeout(url, {
        timeoutMs,
        retries: 2,
        headers: {
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'ar-JO,ar;q=0.9,en;q=0.8',
          Referer: 'https://jo.opensooq.com/'
        }
      });
      statusCode = response.status;
      if (response.status === 403 || response.status === 429) {
        errors.push(`حجب/تقييد OpenSooq (HTTP ${response.status}) — لم يتم تجاوز الحماية`);
        blocked = true;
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

    const pageListings = parseHtmlCards(html);
    let added = 0;
    for (const item of pageListings) {
      if (seen.has(item.externalId)) continue;
      seen.add(item.externalId);
      listings.push(item);
      added++;
    }
    if (pageListings.length > 0) pagesFetched++;
    // Keep going through pages to maximize recall; stop only on truly empty/duplicate page.
    if (pageListings.length === 0 || added === 0) break;
  }
  return { pagesFetched, statusCode, blocked };
}

/** Fetches real targeted OpenSooq search results for one exact model. */
export async function fetchOpenSooqModel(
  model: TargetModel,
  maxPages: number,
  timeoutMs: number
): Promise<SourceFetchResult> {
  const started = Date.now();
  const listings: RawListing[] = [];
  const seen = new Set<string>();
  const errors: string[] = [];
  let statusCode: number | undefined;
  let pagesFetched = 0;
  const queries = (model.openSooqQueries && model.openSooqQueries.length > 0 ? model.openSooqQueries : [model.openSooqQuery])
    .map(q => q.trim()).filter(Boolean);
  const uniqueQueries = [...new Set(queries)];

  for (let i = 0; i < uniqueQueries.length; i++) {
    if (i > 0) await sleep(500);
    const r = await fetchOneQuery(uniqueQueries[i]!, maxPages, timeoutMs, seen, listings, errors);
    pagesFetched += r.pagesFetched;
    if (r.statusCode) statusCode = r.statusCode;
    if (r.blocked) break;
  }

  // Some models may have no currently listed priced ads; a successful empty crawl is still a healthy source signal.
  const success = pagesFetched > 0 || (statusCode === 200 && errors.length === 0);
  return {
    source: 'opensooq',
    modelKey: model.key,
    success,
    listings,
    statusCode,
    error: success ? undefined : (errors[0] || 'لم يتم استخراج إعلانات صالحة (ID/عنوان/سنة/سعر دينار) من OpenSooq'),
    durationMs: Date.now() - started,
    pagesFetched
  };
}