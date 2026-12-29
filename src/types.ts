export type SourceName = 'opensooq' | 'dooz';

export interface RawListing {
  source: SourceName;
  externalId: string;
  url: string;
  title: string;
  make: string;
  model: string;
  trim?: string;
  year: number;
  priceJod: number | null;
  currency?: string;
  city?: string;
  /** Full identity text (make + model + trim + title) used for strict matching. */
  identity: string;
  /** Structured attributes only (no free-form title), when available. */
  structured: string;
  discoveredAt?: string;
  /** OpenSooq listing-vas attribute (e.g. "reposted" / "posted"). */
  listingVas?: string;
  /** OpenSooq visible time text (e.g. "قبل ساعتين", "أمس", "27-12-2026"). */
  timeText?: string;
  /** OpenSooq JSON-LD priceValidUntil (ISO date). */
  priceValidUntil?: string;
  /** Dooz PostSlug for GetPublicPost. */
  sourceSlug?: string;
}

export interface TargetModel {
  key: string;
  /** Exact canonical name requested by the user; used in Matrix messages. */
  name: string;
  brand: string;
  /** Free-text query for OpenSooq SERP (?query=...). */
  openSooqQuery: string;
  /** Extra OpenSooq query variants (Arabic/alternate spellings) to maximize recall. */
  openSooqQueries?: string[];
  /** Verified Dooz taxonomy IDs from api/Post/getSearchData. */
  dooz: {
    makeId: string;
    modelIds: string[];
  };
  /** Brand tokens (EN + AR) that must appear in the identity. */
  brandPattern: RegExp;
  /** Model token patterns (EN + AR); at least one must match. */
  modelPatterns: RegExp[];
  /** Patterns that prove the ad is a different model; any match rejects. */
  rejectPatterns?: RegExp[];
  /** Patterns that must additionally match (e.g. Champion, Hybrid). */
  requirePatterns?: RegExp[];
}

export interface MatchedListing extends RawListing {
  modelKey: string;
  canonicalName: string;
  dedupKey: string;
  fingerprint: string;
}

export interface SourceFetchResult {
  source: SourceName;
  modelKey: string;
  success: boolean;
  listings: RawListing[];
  statusCode?: number;
  error?: string;
  durationMs: number;
  pagesFetched: number;
  /** Raw cards/posts seen across fetched pages (before parse/filter drops). */
  rawCards?: number;
  /** Valid HTTP 200 pages accepted (malformed/challenge pages excluded). */
  httpPagesOk?: number;
  /** Non-fatal partial page/query errors encountered during a healthy fetch. */
  partialErrors?: string[];
}

export interface ScanRunSummary {
  startedAt: string;
  finishedAt: string;
  rawFetched: number;
  matched: number;
  newAds: number;
  sent: number;
  sendFailures: number;
  sourceFailures: number;
}
