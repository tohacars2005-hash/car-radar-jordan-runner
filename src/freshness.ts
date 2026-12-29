import { normalizeDigits } from './http.js';
import type { RawListing } from './types.js';

export interface OsAnchor {
  dayEnd: number;
  maxId: number;
}

/**
 * Maximum allowed distance (frontierId - externalId) between an OpenSooq listing's sequential
 * creation ID and the current market frontier for it to be considered fresh when bumped/reposted.
 * Live measurements: ~2,400 IDs/hr daytime, ~500–675 IDs/hr deep night => 7,200 IDs covers roughly
 * 3–5 hours worst-case daytime (and ~10h deep night), while rejecting day/week-old bumps
 * (observed Δid 64,120 to 5,500,000+). Minute-level scanning catches genuinely new ads immediately.
 */
export const MAX_OPENSOOQ_FRESH_ID_DELTA = 7_200;

function todayStartUtcAmman(nowMs: number): number {
  return Math.floor((nowMs + 3 * 3600_000) / 86400_000) * 86400_000 - 3 * 3600_000;
}

/**
 * Strict sub-day relative freshness only:
 * - Fresh: "الآن"/"الان" or "قبل ..." with second/minute/hour units (incl. ساعتان/ساعتين/ساعة).
 * - NEVER treats "أمس" or "قبل يوم/يومين" or DD-MM-YYYY as fresh.
 */
function isRelativeFresh(rawText: string | undefined): boolean {
  if (!rawText) return false;
  const t = normalizeDigits(rawText).replace(/[‏‎]/g, '').trim();
  if (!t) return false;
  if (/^(الآن|الان)$/.test(t)) return true;
  if (!t.startsWith('قبل')) return false;
  const rest = t.slice(3).trim();
  if (!rest || rest.length > 30) return false;
  if (/(يوم|أيام|ايام|أسبوع|اسبوع|أسابيع|اسابيع|شهر|أشهر|اشهر|سنة|سنوات|عام|أعوام)/.test(rest)) return false;
  return /(?:ثانية|ثواني|ثوان|دقيقة|دقائق|دقيقتين|ساعة|ساعات|ساعتين|ساعتان)/.test(rest);
}

function isRelativeOld(rawText: string | undefined): boolean {
  if (!rawText) return false;
  const t = normalizeDigits(rawText).replace(/[‏‎]/g, '').trim();
  return (
    /قبل\s*.*(?:يوم|أيام|ايام|أسبوع|اسبوع|أسابيع|اسابيع|شهر|أشهر|اشهر|سنة|سنوات|عام|أعوام)/.test(t) ||
    /^(?:أمس|امس)$/.test(t) ||
    /^\d{1,2}-\d{1,2}-\d{4}$/.test(t) ||
    /^\d{4}-\d{1,2}-\d{1,2}/.test(t)
  );
}

/**
 * Self-contained OpenSooq freshness signal from visible card time text only.
 * Note: for bumped/reposted cards `timeText` reflects the BUMP time, not creation time —
 * callers in production pass `frontierId` to `isFreshOpenSooqListing` so old bumps are rejected.
 */
export function isOpenSooqListingFreshBySelf(listing: RawListing, _nowMs = Date.now()): boolean | null {
  if (listing.source !== 'opensooq') return null;
  if (isRelativeFresh(listing.timeText)) return true;
  if (isRelativeOld(listing.timeText)) return false;
  return null; // unknown
}

/**
 * OpenSooq `external_id` (`post_id`) is a sequential creation ID reused on bump/repost.
 * Returns true when externalId is at or ahead of frontierId, or within maxIdDelta IDs behind it.
 */
export function isOpenSooqWithinIdFrontier(externalId: string, frontierId: number, maxIdDelta = MAX_OPENSOOQ_FRESH_ID_DELTA): boolean {
  const id = Number(externalId);
  if (!Number.isFinite(id) || id <= 0) return false;
  if (!Number.isFinite(frontierId) || frontierId <= 0) return false;
  return frontierId - id <= maxIdDelta;
}

/** Build anchors from OpenSooq cards that have relative-fresh time and pvu date (diagnostics/fallback). */
export function buildOpenSooqAnchors(listings: RawListing[], nowMs = Date.now()): OsAnchor[] {
  const anchors: OsAnchor[] = [];
  const todayStart = todayStartUtcAmman(nowMs);
  for (const l of listings) {
    if (l.source !== 'opensooq') continue;
    const id = Number(l.externalId);
    if (!Number.isFinite(id) || id <= 0) continue;
    const pvu = l.priceValidUntil;
    if (!pvu || !/^\d{4}-\d{2}-\d{2}$/.test(pvu)) continue;
    const pvuMs = Date.parse(`${pvu}T00:00:00Z`);
    if (!Number.isFinite(pvuMs)) continue;
    if (isOpenSooqListingFreshBySelf(l, nowMs) === true) {
      const diffDays = Math.round((pvuMs - todayStart) / 86400_000);
      if (diffDays >= 28 && diffDays <= 34) {
        anchors.push({ dayEnd: todayStart + (21 * 3600_000) + 86399_000, maxId: id });
      }
    }
  }
  const byDay = new Map<number, number>();
  for (const a of anchors) byDay.set(a.dayEnd, Math.max(byDay.get(a.dayEnd) ?? 0, a.maxId));
  const out = [...byDay.entries()].map(([dayEnd, maxId]) => ({ dayEnd, maxId }));
  out.sort((a, b) => a.dayEnd - b.dayEnd);
  return out;
}

export function latestPossibleCreationMsOpenSooq(externalId: string, anchors: OsAnchor[], nowMs = Date.now()): number {
  const id = Number(externalId);
  if (!Number.isFinite(id)) return 0;
  for (const a of anchors) {
    if (a.maxId >= id) return a.dayEnd;
  }
  return nowMs;
}

export function isFreshOpenSooqId(externalId: string, anchors: OsAnchor[], nowMs = Date.now(), maxAgeHours = 24): boolean {
  if (anchors.length < 5) return false;
  const newest = anchors[anchors.length - 1]!;
  if (newest.dayEnd < nowMs - 48 * 3600_000) return false;
  const latestPossible = latestPossibleCreationMsOpenSooq(externalId, anchors, nowMs);
  return latestPossible >= nowMs - maxAgeHours * 3600_000;
}

/**
 * Production OpenSooq freshness:
 * - `timeText` must be sub-day relative (الآن / قبل X دقيقة|ساعة...) — never أمس / DD-MM-YYYY / days+.
 * - When `frontierId` is supplied (always in runScan), `frontierId - externalId` must be <= 7,200
 *   so old bumped ads (`reposted` pool with bump timeText) are never delivered as new.
 * - Without frontier/anchors (pure self-only call), sub-day relative timeText returns true.
 */
export function isFreshOpenSooqListing(
  listing: RawListing,
  anchors: OsAnchor[],
  nowMs = Date.now(),
  maxAgeHours = 24,
  frontierId?: number
): boolean {
  const self = isOpenSooqListingFreshBySelf(listing, nowMs);
  if (self === false) return false;
  if (self === true) {
    if (frontierId !== undefined && Number.isFinite(frontierId) && frontierId > 0) {
      return isOpenSooqWithinIdFrontier(listing.externalId, frontierId, MAX_OPENSOOQ_FRESH_ID_DELTA);
    }
    return true;
  }
  return isFreshOpenSooqId(listing.externalId, anchors, nowMs, maxAgeHours);
}
