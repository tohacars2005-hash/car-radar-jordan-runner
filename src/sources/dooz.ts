import { fetchWithTimeout, parseNumeric, parseYear, readJson } from '../http.js';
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

interface DoozAd {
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

export function parseAds(ads: DoozAd[]): RawListing[] {
  const out: RawListing[] = [];
  const seen = new Set<string>();

  for (const ad of ads) {
    const externalId = firstString(ad.PostID);
    if (!externalId || seen.has(externalId)) continue;
    seen.add(externalId);

    const title = firstString(ad.VehicleFullName, ad.VehicleFullArabicName);
    const make = firstString(ad.CarMake, ad.CarMakeArabic);
    const model = firstString(ad.CarModel, ad.CarModelArabic);
    const trim = firstString(ad.TrimName, ad.TrimArabicName) || undefined;
    if (!title || !make) continue;

    const year = parseYear(ad.ModelYearCode);
    if (year <= 0) continue;

    // Jordan-only, JOD-only, hidden prices are excluded (cannot verify the range).
    if (ad.Currency && ad.Currency.toUpperCase() !== 'JD') continue;
    if (ad.IsPriceHidden === true) continue;
    const priceJod = parseNumeric(ad.Price);
    if (priceJod === null || priceJod <= 0) continue;

    const slug = firstString(ad.PostSlugAr, ad.PostSlug);
    const url = slug
      ? `${LIST_BASE}${encodeURI(slug)}`
      : `https://dooz.com/ar/search/${encodeURIComponent(externalId)}`;

    const structured = [make, model, trim, String(year)].filter(Boolean).join(' ');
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
      sourceSlug: slug || undefined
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
    if (!response.ok) return null;
    const j = await readJson<any>(response, timeoutMs);
    const data = j?.data || j?.Data || j;
    const statusId = data?.StatusID ?? data?.StatusId ?? data?.statusId;
    if (statusId !== undefined && statusId !== null && Number(statusId) !== 16) return null;
    return parseDoozCreatedOnMs(data?.CreatedOn ?? data?.createdOn);
  } catch {
    return null;
  }
}

/** Fetches real targeted Dooz Jordan search results for one exact model. */
export async function fetchDoozModel(
  model: TargetModel,
  maxPages: number,
  timeoutMs: number
): Promise<SourceFetchResult> {
  const started = Date.now();
  const listings: RawListing[] = [];
  const seen = new Set<string>();
  let statusCode: number | undefined;
  let lastError: string | undefined;
  let pagesFetched = 0;
  let httpPagesOk = 0;

  for (let page = 1; page <= maxPages; page++) {
    if (page > 1) await sleep(120);
    const body = {
      PageNO: page,
      ScreenName: 'Buy',
      IsCustomPaid: null,
      IsCustomPage: true,
      IsMetaRequired: false,
      SortBy: 'Date: Newest',
      MinYear: 2015,
      MaxYear: 2027,
      MinPrice: 0,
      MaxPrice: 100000,
      FilterMakes: model.dooz.makeId,
      FilterModels: model.dooz.modelIds.join(',')
    };

    let data: DoozResponse;
    try {
      const response = await fetchWithTimeout(ENDPOINT, {
        method: 'POST',
        timeoutMs,
        retries: 2,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/plain, */*',
          Origin: 'https://dooz.com',
          Referer: 'https://dooz.com/ar/cars-for-sale'
        },
        body: JSON.stringify(body)
      });
      statusCode = response.status;
      if (response.status === 403 || response.status === 429) {
        lastError = `حجب/تقييد Dooz (HTTP ${response.status}) — لم يتم تجاوز الحماية`;
        break;
      }
      if (!response.ok) {
        lastError = `استجابة Dooz غير ناجحة (HTTP ${response.status})`;
        break;
      }
      data = await readJson<DoozResponse>(response, timeoutMs);
      httpPagesOk++;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      break;
    }

    const ads = Array.isArray(data.ads) ? data.ads : [];
    const pageListings = parseAds(ads);
    const rawSeen = new Set<string>();
    let added = 0;
    for (const ad of ads) {
      const ext = firstString((ad as any).PostID);
      if (ext) rawSeen.add(ext);
    }
    for (const item of pageListings) {
      if (seen.has(item.externalId)) continue;
      seen.add(item.externalId);
      listings.push(item);
      added++;
    }
    if (ads.length > 0) pagesFetched++;
    const total = typeof data.AdsCount === 'number' ? data.AdsCount : Infinity;
    // Stop when no raw ads, or we've seen all, or page gave nothing usable and also no new raw IDs.
    if (ads.length === 0 || rawSeen.size === 0 || seen.size >= total) break;
    // if raw ads exist but none added (all hidden price / filtered) keep going to next page to maximize recall
  }

  // Healthy if we got at least one valid HTTP page response from Dooz (even if priced listings were hidden).
  const success = httpPagesOk > 0;
  return {
    source: 'dooz',
    modelKey: model.key,
    success,
    listings,
    statusCode,
    error: success ? undefined : (lastError || 'لم يتم استخراج إعلانات صالحة (ID/عنوان/سنة/سعر دينار) من Dooz'),
    durationMs: Date.now() - started,
    pagesFetched
  };
}