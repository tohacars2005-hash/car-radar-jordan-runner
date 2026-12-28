import type { RawListing } from './types.js';

export interface OsAnchor {
  dayEnd: number;
  maxId: number;
}

function todayStartUtcAmman(nowMs: number): number {
  return Math.floor((nowMs + 3 * 3600_000) / 86400_000) * 86400_000 - 3 * 3600_000;
}

function isRelativeFresh(text: string | undefined): boolean {
  if (!text) return false;
  const t = text.trim();
  if (/^(الآن|الان)$/.test(t)) return true;
  if (/قبل\s*\d+\s*(?:ثانية|ثواني|ثوان|دقيقة|دقائق|دقيقتين|ساعة|ساعات|ساعتين)/.test(t)) return true;
  if (/^قبل\s*(?:ثانية|ثانيتين|دقيقة|دقيقتين|ساعة|ساعتين|لحظات|قليل)$/.test(t)) return true;
  if (/^(?:أمس|امس)$/.test(t)) return true;
  if (/^قبل\s*(?:يوم|يومين)$/.test(t)) return true;
  return false;
}

function isRelativeOld(text: string | undefined): boolean {
  if (!text) return false;
  const t = text.trim();
  return /قبل\s*(?:\d+\s*)?(?:أيام|ايام|أسبوع|اسبوع|أسابيع|اسابيع|شهر|أشهر|اشهر|سنة|سنوات)/.test(t);
}

export function isOpenSooqListingFreshBySelf(listing: RawListing, nowMs = Date.now()): boolean | null {
  if (listing.source !== 'opensooq') return null;
  if (isRelativeFresh(listing.timeText)) return true;
  if (isRelativeOld(listing.timeText)) return false;
  return null; // unknown
}

/**
 * Build anchors from valid OpenSooq cards that have relative-fresh time and pvu date.
 */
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
    const selfFresh = isOpenSooqListingFreshBySelf(l, nowMs);
    if (selfFresh === true) {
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

export function isFreshOpenSooqListing(listing: RawListing, anchors: OsAnchor[], nowMs = Date.now(), maxAgeHours = 24): boolean {
  const self = isOpenSooqListingFreshBySelf(listing, nowMs);
  if (self === true) return true;
  if (self === false) return false;
  // Unknown self age: use anchor system; fail-closed when anchors insufficient.
  return isFreshOpenSooqId(listing.externalId, anchors, nowMs, maxAgeHours);
}