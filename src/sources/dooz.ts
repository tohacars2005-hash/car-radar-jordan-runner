import { fetchWithTimeout, normalizeDigits, parseNumeric, readJson } from '../http.js';
import type { RawListing, SourceFetchResult, TargetModel } from '../types.js';

const ENDPOINT = 'https://api.dooz.com/api/Post/SearchAds';
const DETAILS_ENDPOINT = 'https://api.dooz.com/api/Post/GetPublicPost';
const LIST_BASE = 'https://dooz.com/ar/سيارات-للبيع/';

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function firstString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return '';
}

export interface DoozAd {
  PostID?: number | string;
  PostSlugAr?: string;
  PostSlug?: string;
  VehicleFullName?: string;
  VehicleFullArabicName?: string;
  CarMake?: string;
  CarMakeArabic?: string;
  CarModel?: string;
  CarModelArabic?: string;
  TrimName?: string;
  TrimArabicName?: string;
  ModelYearCode?: number | string;
  Price?: number | string;
  Currency?: string;
  IsPriceHidden?: boolean;
  CityName?: string;
  CityArabicName?: string;
}

interface DoozResponse {
  ads?: DoozAd[];
  AdsCount?: number;
}

/**
 * Parses Dooz SearchAds cards.
 * - Missing/0 ModelYearCode => year: 0 (unknown year allowed).
 * - Raw out-of-range years (<2015 or >2027, e.g. 1979/2010/2028) rejected HERE in parser only.
 * - Price 0 JOD allowed; hidden price (priceJod null) and non-JOD currency rejected.
 */
export function parseAds(ads: DoozAd[]): RawListing[] {
  const out: RawListing[] = [];
  const seen = new Set<string>();

  for (const ad of ads) {
    const externalId = firstString(ad.PostID);
    if (!externalId || seen.has(externalId)) continue;
    seen.add(externalId);

    const make = firstString(ad.CarMake, ad.CarMakeArabic);
    const model = firstString(ad.CarModel, ad.CarModelArabic);
    const trim = firstString(ad.TrimName, ad.TrimArabicName) || undefined;
    const title = firstString(ad.VehicleFullName, ad.VehicleFullArabicName) || [make, model, trim].filter(Boolean).join(' ');
    if (!title || !make) continue;

    const rawDigits = normalizeDigits(String(ad.ModelYearCode ?? ''));
    const m = rawDigits.match(/(?:19|20)\d{2}/);
    if (m) {
      const rawYear = Number(m[0]);
      if (rawYear < 2015 || rawYear > 2027) continue;
    }
    const year = m ? Number(m[0]) : 0;

    // Jordan-only, JOD-only, hidden prices are excluded (cannot verify the price range).
    if (ad.Currency && !/^(JD|JOD)$/i.test(String(ad.Currency))) continue;
    if (ad.IsPriceHidden === true) continue;
    const priceJod = parseNumeric(ad.Price);
    if (priceJod === null || priceJod < 0 || priceJod > 100_000) continue;

    const displaySlug = firstString(ad.PostSlugAr, ad.PostSlug);
    const apiSlug = firstString(ad.PostSlug, ad.PostSlugAr);
    const url = displaySlug
      ? `${LIST_BASE}${encodeURI(displaySlug)}`
      : `https://dooz.com/ar/search/${encodeURIComponent(externalId)}`;

    const structured = [make, model, trim, year > 0 ? String(year) : ''].filter(Boolean).join(' ');
    out.push({
      source: 'dooz',
      externalId,
      url,
      title,
      make,
      model,
      trim,
      year,
      priceJod,
      currency: 'JD',
      city: firstString(ad.CityArabicName, ad.CityName) || undefined,
      identity: `${title} ${structured}`,
      structured,
      sourceSlug: apiSlug || undefined
    });
  }
  return out;
}

/**
 * Parse Dooz CreatedOn (Amman local time, no timezone) into UTC epoch ms.
 * Returns null when invalid.
 */
export function parseDoozCreatedOnMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;
  // e.g. "2026-12-27T14:34:51.07" (no TZ) => treat as +03:00 (Amman)
  const hasTz = /(?:Z|[+\-]\d{2}:\d{2})$/i.test(s);
  let iso = s;
  // Trim fractional seconds to milliseconds for Date.parse stability
  iso = iso.replace(/(\.\d{3})\d+/, '$1');
  if (!hasTz) iso = `${iso}+03:00`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export async function fetchDoozCreatedOnMs(sourceSlug: string, timeoutMs: number): Promise<number | null> {
  try {
    const response = await fetchWithTimeout(DETAILS_ENDPOINT, {
      method: 'POST',
      timeoutMs,
      retries: 1,
      noRetryStatuses: [400, 401, 403, 404, 429],
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/plain, */*',
        Origin: 'https://dooz.com',
        Referer: 'https://dooz.com/ar/cars-for-sale'
      },
      body: JSON.stringify({ PostSlug: sourceSlug, BasePostSlug: sourceSlug, AdNavigationIndex: 1, ViewerID: 0 })
    });
    if (!response.ok || response.status === 202) return null;
    const j = await readJson<any>(response, timeoutMs);
    const data = j?.data || j?.Data || j;
    if (!data || typeof data !== 'object' || Object.keys(data).length === 0) return null;
    const statusId = data.StatusID ?? data.StatusId ?? data.statusId;
    if (statusId !== undefined && statusId !== null && Number(statusId) !== 16) return null;
    return parseDoozCreatedOnMs(data.CreatedOn ?? data.createdOn);
  } catch {
    return null;
  }
}

/** Fetches real targeted Dooz search results for one exact model (client-side year/price validation). */
export async function fetchDoozModel(
  model: TargetModel,
  maxPages: number,
  timeoutMs: number
): Promise<SourceFetchResult> {
  const started = Date.now();
  const listings: RawListing[] = [];
  const seen = new Set<string>();
  const rawIdsSeen = new Set<string>();
  let statusCode: number | undefined;
  let lastFailingStatus: number | undefined;
  let lastError: string | undefined;
  let httpPagesOk = 0;
  const errors: string[] = [];

  for (let page = 1; page <= maxPages; page++) {
    if (page > 1) await sleep(120);
    const body = {
      PageNO: page,
      ScreenName: 'Buy',
      IsCustomPaid: null,
      IsCustomPage: true,
      IsMetaRequired: false,
      SortBy: 'Date: Newest',
      // MinYear 0 so server never hides unknown-year ads; strict year bounds enforced in parseAds.
      MinYear: 0,
      MaxYear: 2027,
      MinPrice: 0,
      MaxPrice: 100000,
      FilterMakes: model.dooz.makeId,
      FilterModels: model.dooz.modelIds.join(',')
    };

    let data: DoozResponse & { AdsCount?: number };
    try {
      const response = await fetchWithTimeout(ENDPOINT, {
        method: 'POST',
        timeoutMs,
        retries: 2,
        noRetryStatuses: [400, 401, 403, 404, 429, 202],
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/plain, */*',
          Origin: 'https://dooz.com',
          Referer: 'https://dooz.com/ar/cars-for-sale'
        },
        body: JSON.stringify(body)
      });
      statusCode = response.status;
      lastFailingStatus = response.status;
      if (response.status === 202 || response.status === 401 || response.status === 403 || response.status === 429) {
        lastError = `حجب/تقييد/تحدّي Dooz (HTTP ${response.status}) — لم يتم تجاوز الحماية`;
        errors.push(`صفحة ${page}: ${lastError}`);
        break;
      }
      if (!response.ok) {
        lastError = `استجابة Dooz غير ناجحة (HTTP ${response.status})`;
        errors.push(`صفحة ${page}: ${lastError}`);
        break;
      }
      const parsed = await readJson<any>(response, timeoutMs);
      const root = parsed as Record<string, unknown>;
      const unwrapped =
        root && typeof root === 'object' && root.data && typeof root.data === 'object' && Array.isArray((root.data as any).ads)
          ? (root.data as DoozResponse)
          : root && typeof root === 'object' && (root as any).Data && typeof (root as any).Data === 'object' && Array.isArray((root as any).Data.ads)
            ? ((root as any).Data as DoozResponse)
            : (root as unknown as DoozResponse);

      if (!unwrapped || typeof unwrapped !== 'object' || !Array.isArray(unwrapped.ads)) {
        lastError = 'استجابة Dooz HTTP 200 غير صالحة (غياب مصفوفة ads) — لم تُحتسب نجاحاً';
        errors.push(`صفحة ${page}: ${lastError}`);
        lastFailingStatus = 200;
        break;
      }
      data = unwrapped;
      httpPagesOk++;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      errors.push(`صفحة ${page}: ${lastError}`);
      break;
    }

    const ads = data.ads!;
    const pageRawIds = ads.map(ad => firstString((ad as any).PostID)).filter(Boolean);
    const newRawCount = pageRawIds.filter(id => !rawIdsSeen.has(id)).length;
    for (const id of pageRawIds) rawIdsSeen.add(id);

    const pageListings = parseAds(ads);
    for (const item of pageListings) {
      if (seen.has(item.externalId)) continue;
      seen.add(item.externalId);
      listings.push(item);
    }

    // Pagination stops ONLY on empty raw page, page with no NEW raw IDs, or maxPages —
    // never on filtered/seen parsed count and never on a potentially stale server AdsCount hint.
    if (ads.length === 0 || newRawCount === 0 || page >= maxPages) break;
  }

  const success = httpPagesOk > 0;
  return {
    source: 'dooz',
    modelKey: model.key,
    success,
    listings,
    statusCode: success ? 200 : (lastFailingStatus ?? statusCode),
    error: success ? undefined : (lastError || 'لم يتم استخراج صفحات صالحة من Dooz'),
    durationMs: Date.now() - started,
    pagesFetched: httpPagesOk,
    httpPagesOk,
    rawCards: rawIdsSeen.size,
    partialErrors: success && errors.length > 0 ? errors.slice(0, 10) : undefined
  };
}
