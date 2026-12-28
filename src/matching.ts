import { TARGET_MODELS } from './config.js';
import { normalizeDigits } from './http.js';
import type { MatchedListing, RawListing, TargetModel } from './types.js';

export const MIN_YEAR = 2015;
export const MAX_YEAR = 2027;
export const MIN_PRICE = 0;
export const MAX_PRICE = 100_000;

/** Normalizes Arabic variants so titles in either script match reliably. */
export function normalizeText(value: string): string {
  return normalizeDigits(value)
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, '') // diacritics
    .replace(/\u0640/g, '') // tatweel
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/چ/g, 'ج')
    .replace(/ڤ/g, 'ف')
    .replace(/[^\p{L}\p{N}.+-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Ads that are not cars for sale in Jordan. */
const EXCLUSION_PATTERNS: RegExp[] = [
  /قطع\s*غيار|قطع\s*\/\s*غيار|اكسسوارات|تاييرات|اطارات\s*للبيع|محرك\s*للبيع|جير\s*للبيع|spare\s*parts|car\s*parts/i,
  /كمبيوتر\s*(?:شرق|اوسط|للسياره|t2)?|وحده\s*تحكم|اوامر\s*صوتيه|برمجه|توننج|شريحه\s*ذكيه|حساس\s*للبيع/i,
  /للإيجار|للايجار|ايجار\s*سياره|تأجير|للتنازل\s*عن\s*الايجار|for\s*rent|rent\s*a\s*car/i,
  /سكراب|خرده|خردة|scrap|للصهر|تقطيع/i,
  /مطلوب\s*(?:بشراء|شراء|سياره)?|wanted|ببحث\s*عن/i,
  /تم\s*البيع|مباع|sold\s*out|already\s*sold/i,
  / financing\s*offer|عرض\s*تمويل|عروض\s*تمويل|قسط\s*شهري\s*فقط/i
];

/** Distinct brands appearing in a title must not contradict the requested brand. */
const BRAND_TOKENS: Record<string, RegExp> = {
  BYD: /(?:^|[^a-z0-9])(?:byd|بي\s*واي\s*دي|بي\s*و\s*اي\s*دي|باي\s*دي)(?:$|[^a-z0-9])/i,
  Volkswagen: /(?:^|[^a-z0-9])(?:volkswagen|vw|فولكس\s*فاجن|فولكس\s*واغن|فوكس\s*فاجن)(?:$|[^a-z0-9])/i,
  'Mercedes-Benz': /(?:^|[^a-z0-9])(?:mercedes(?:-benz)?|مرسيدس)(?:$|[^a-z0-9])/i,
  Jetour: /(?:^|[^a-z0-9])(?:jetour|جيتور)(?:$|[^a-z0-9])/i,
  BMW: /(?:^|[^a-z0-9])(?:bmw|بي\s*ام\s*دبليو|بي\s*ام\s*دي\s*بليو)(?:$|[^a-z0-9])/i,
  Toyota: /(?:^|[^a-z0-9])(?:toyota|تويوتا|توتا)(?:$|[^a-z0-9])/i,
  Kia: /(?:^|[^a-z0-9])(?:kia|كيا)(?:$|[^a-z0-9])/i,
  Hyundai: /(?:^|[^a-z0-9])(?:hyundai|هونداي|هيونداي)(?:$|[^a-z0-9])/i,
  Honda: /(?:^|[^a-z0-9])(?:honda|هوندا)(?:$|[^a-z0-9])/i,
  Nissan: /(?:^|[^a-z0-9])(?:nissan|نيسان)(?:$|[^a-z0-9])/i,
  Mazda: /(?:^|[^a-z0-9])(?:mazda|مازدا)(?:$|[^a-z0-9])/i,
  Ford: /(?:^|[^a-z0-9])(?:ford|فورد)(?:$|[^a-z0-9])/i,
  Chevrolet: /(?:^|[^a-z0-9])(?:chevrolet|chevy|شيفروليه)(?:$|[^a-z0-9])/i,
  GMC: /(?:^|[^a-z0-9])(?:gmc|جي\s*ام\s*سي)(?:$|[^a-z0-9])/i,
  Lexus: /(?:^|[^a-z0-9])(?:lexus|لكزس)(?:$|[^a-z0-9])/i,
  Changan: /(?:^|[^a-z0-9])(?:changan|شانجان)(?:$|[^a-z0-9])/i,
  Chery: /(?:^|[^a-z0-9])(?:chery|شيري)(?:$|[^a-z0-9])/i,
  MG: /(?:^|[^a-z0-9])(?:mg|إم\s*جي)(?:$|[^a-z0-9])/i,
  Geely: /(?:^|[^a-z0-9])(?:geely|جيلي)(?:$|[^a-z0-9])/i,
  Audi: /(?:^|[^a-z0-9])(?:audi|اودي)(?:$|[^a-z0-9])/i,
  Renault: /(?:^|[^a-z0-9])(?:renault|رينو)(?:$|[^a-z0-9])/i,
  Peugeot: /(?:^|[^a-z0-9])(?:peugeot|بيجو)(?:$|[^a-z0-9])/i,
  Skoda: /(?:^|[^a-z0-9])(?:skoda|سكودا)(?:$|[^a-z0-9])/i,
  Subaru: /(?:^|[^a-z0-9])(?:subaru|سوبارو)(?:$|[^a-z0-9])/i,
  Mitsubishi: /(?:^|[^a-z0-9])(?:mitsubishi|ميتسوبيشي)(?:$|[^a-z0-9])/i,
  Volvo: /(?:^|[^a-z0-9])(?:volvo|فولفو)(?:$|[^a-z0-9])/i
};

export function isExcludedAd(text: string): boolean {
  const normalized = normalizeText(text);
  return EXCLUSION_PATTERNS.some(pattern => pattern.test(normalized));
}

/** Checks strict model identity (brand + exact model + no conflicting variants). */
export function matchesModel(listing: RawListing, model: TargetModel): boolean {
  const identity = normalizeText(listing.identity);
  if (!identity) return false;
  if (isExcludedAd(identity)) return false;

  if (!model.brandPattern.test(identity)) return false;
  if (!model.modelPatterns.some(pattern => pattern.test(identity))) return false;
  if (model.rejectPatterns?.some(pattern => pattern.test(identity))) return false;
  if (model.requirePatterns?.some(pattern => !pattern.test(identity))) return false;

  // Reject mismatched OpenSooq cards whose title names a different brand than their chips.
  const title = normalizeText(listing.title);
  for (const [brand, pattern] of Object.entries(BRAND_TOKENS)) {
    if (brand !== model.brand && pattern.test(title)) return false;
  }
  return true;
}

/** Validates Jordan-only range constraints. */
export function isWithinSearchCriteria(listing: RawListing): boolean {
  const yearOk = listing.year === 0 || (listing.year >= MIN_YEAR && listing.year <= MAX_YEAR);
  return (
    yearOk &&
    listing.priceJod !== null &&
    listing.priceJod >= MIN_PRICE &&
    listing.priceJod <= MAX_PRICE
  );
}

/** Returns the single requested canonical model an ad belongs to, or null. */
export function classifyListing(listing: RawListing): TargetModel | null {
  if (!isWithinSearchCriteria(listing)) return null;
  for (const model of TARGET_MODELS) {
    if (matchesModel(listing, model)) return model;
  }
  return null;
}

export function toMatchedListing(listing: RawListing, model: TargetModel): MatchedListing {
  const dedupKey = `${listing.source}:${listing.externalId}`;
  // Fallback fingerprint for rare cases where a source recycles an external ID.
  const fingerprint = `${listing.source}|${normalizeText(listing.title)}|${listing.year}|${listing.priceJod ?? ''}|${model.key}`;
  return {
    ...listing,
    modelKey: model.key,
    canonicalName: model.name,
    dedupKey,
    fingerprint
  };
}

/** Exact Matrix message format requested by the user — no images. */
export function formatMatrixMessage(listing: MatchedListing): string {
  const price = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(listing.priceJod ?? 0);
  const source = listing.source === 'opensooq' ? 'OpenSooq' : 'Dooz';
  return [
    'إعلان جديد 🚗',
    '',
    `السيارة: ${listing.canonicalName}`,
    `السعر: ${price} دينار`,
    `السنة: ${listing.year}`,
    `المصدر: ${source}`,
    '',
    `رابط الإعلان: ${listing.url}`
  ].join('\n');
}
