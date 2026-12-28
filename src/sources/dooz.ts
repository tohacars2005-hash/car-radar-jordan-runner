import { fetchWithTimeout, parseNumeric, parseYear, readJson } from '../http.js';
import type { RawListing, SourceFetchResult, TargetModel } from '../types.js';

const ENDPOINT = 'https://api.dooz.com/api/Post/SearchAds';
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

function parseAds(ads: DoozAd[]): RawListing[] {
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
      structured
    });
  }
  return out;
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

  for (let page = 1; page <= maxPages; page++) {
    if (page > 1) await sleep(250);
    const body = {
      PageNO: page,
      ScreenName: 'Buy',
      IsCustomPaid: true,
      IsCustomPage: true,
      IsMetaRequired: false,
      SortBy: 1,
      MinYear: 1980,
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
        retries: 1,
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
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      break;
    }

    const ads = Array.isArray(data.ads) ? data.ads : [];
    const pageListings = parseAds(ads);
    let added = 0;
    for (const item of pageListings) {
      if (seen.has(item.externalId)) continue;
      seen.add(item.externalId);
      listings.push(item);
      added++;
    }
    if (added > 0) pagesFetched++;
    const total = typeof data.AdsCount === 'number' ? data.AdsCount : Infinity;
    if (ads.length === 0 || added === 0 || seen.size >= total) break;
  }

  const success = pagesFetched > 0 && listings.length > 0;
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
