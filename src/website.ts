import { TARGET_MODELS } from './config.js';
import type { RadarDatabase, ListingRow } from './db.js';
import type { SourceName } from './types.js';

/**
 * Pushes bot-verified eligible listings to the Cloudflare Worker `/api/ingest` endpoint.
 * - Strictly read-only with respect to Matrix notification state (never touches sent_at / should_notify).
 * - Dedicated Bearer secret (WEBSITE_INGEST_SECRET), never logged.
 * - Immediate push on batch persistence + bounded background reconciliation sweep for existing backlog.
 */

export interface WebsiteIngestItem {
  source: SourceName;
  externalId: string;
  url: string;
  title: string;
  make: string;
  model: string;
  modelKey: string;
  year: number;
  priceJod: number;
  city: string;
  mileageKm: number | null;
  imageUrl: null;
  discoveredAt: string;
  botEligible: true;
}

const MODEL_BY_KEY = new Map(TARGET_MODELS.map(m => [m.key, m]));

export function isWebsiteIngestEnabled(): boolean {
  if (process.env.MATRIX_SEND_DISABLED === '1' || process.env.WEBSITE_INGEST_DISABLED === '1') return false;
  return Boolean((process.env.WEBSITE_INGEST_URL || '').trim() && (process.env.WEBSITE_INGEST_SECRET || '').trim());
}

export function isBotEligibleRow(row: Pick<ListingRow, 'model_key' | 'year' | 'price_jod' | 'source' | 'external_id' | 'url' | 'title'>): boolean {
  if (!MODEL_BY_KEY.has(row.model_key)) return false;
  if (!(row.year === 0 || (row.year >= 2015 && row.year <= 2027))) return false;
  if (row.price_jod === null || row.price_jod === undefined || row.price_jod < 0 || row.price_jod > 100_000) return false;
  if (row.source !== 'opensooq' && row.source !== 'dooz') return false;
  return Boolean(row.external_id && row.url && row.title);
}

export function rowToWebsiteItem(row: ListingRow): WebsiteIngestItem | null {
  if (!isBotEligibleRow(row)) return null;
  const model = MODEL_BY_KEY.get(row.model_key)!;
  return {
    source: row.source as SourceName,
    externalId: String(row.external_id),
    url: row.url,
    title: row.title,
    make: model.brand,
    model: model.name,
    modelKey: model.key,
    year: row.year,
    priceJod: row.price_jod,
    city: row.city ?? '',
    mileageKm: null,
    imageUrl: null,
    discoveredAt: row.first_seen_at,
    botEligible: true
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export interface WebsitePushResult {
  ok: boolean;
  pushed: number;
  batches: number;
  failedBatches: number;
  authError?: boolean;
  errors: string[];
  durationMs: number;
}

function redactSecret(text: string, secret: string): string {
  return secret ? text.split(secret).join('[REDACTED]') : text;
}

/** Normalizes a base Worker URL into its /api/ingest endpoint (idempotent). */
export function normalizeIngestUrl(rawUrl: string): string {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.pathname === '' || u.pathname === '/') {
      u.pathname = '/api/ingest';
    }
    return u.toString();
  } catch {
    return trimmed;
  }
}

async function postBatch(
  rawUrl: string,
  secret: string,
  items: WebsiteIngestItem[],
  timeoutMs: number
): Promise<{ ok: boolean; error?: string; authError?: boolean; rejected?: number }> {
  const url = normalizeIngestUrl(rawUrl);
  let lastErr = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secret}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({ listings: items }),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (res.status === 401 || res.status === 403) {
        return { ok: false, authError: true, error: `Website ingest auth failed (HTTP ${res.status})` };
      }
      if (res.status === 408 || res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get('retry-after') || '0');
        lastErr = `HTTP ${res.status}`;
        if (attempt < 2) {
          await sleep(Math.min(8000, Math.max(500 * 2 ** attempt, Number.isFinite(retryAfter) ? retryAfter * 1000 : 0)));
          continue;
        }
        return { ok: false, error: lastErr };
      }
      if (!res.ok) {
        const bodyText = (await res.text().catch(() => '')).slice(0, 200);
        return { ok: false, error: `HTTP ${res.status} ${redactSecret(bodyText, secret)}` };
      }
      const data = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (data && data.ok === false) {
        return { ok: false, error: String(data.error || 'ingest returned ok:false') };
      }
      return { ok: true, rejected: typeof data?.rejected === 'number' ? data.rejected : 0 };
    } catch (error) {
      clearTimeout(timer);
      lastErr = redactSecret(error instanceof Error ? error.message : String(error), secret);
      if (attempt < 2) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
    }
  }
  return { ok: false, error: lastErr || 'website ingest request failed' };
}

export async function pushItemsToWebsite(
  items: WebsiteIngestItem[],
  options: { url?: string; secret?: string; timeoutMs?: number; batchSize?: number } = {}
): Promise<WebsitePushResult> {
  const t0 = Date.now();
  const url = normalizeIngestUrl(options.url ?? process.env.WEBSITE_INGEST_URL ?? '');
  const secret = (options.secret ?? process.env.WEBSITE_INGEST_SECRET ?? '').trim();
  const result: WebsitePushResult = { ok: true, pushed: 0, batches: 0, failedBatches: 0, errors: [], durationMs: 0 };
  if (!url || !secret || items.length === 0) {
    result.durationMs = Date.now() - t0;
    return result;
  }
  const dedup = new Map<string, WebsiteIngestItem>();
  for (const item of items) dedup.set(`${item.source}:${item.externalId}`, item);
  const unique = [...dedup.values()];
  const batchSize = Math.min(500, Math.max(1, options.batchSize ?? 200));
  const timeoutMs = options.timeoutMs ?? 15_000;

  for (let i = 0; i < unique.length; i += batchSize) {
    const batch = unique.slice(i, i + batchSize);
    result.batches++;
    const r = await postBatch(url, secret, batch, timeoutMs);
    if (r.ok) {
      result.pushed += Math.max(0, batch.length - (r.rejected ?? 0));
    } else {
      result.ok = false;
      result.failedBatches++;
      if (r.error) result.errors.push(redactSecret(r.error, secret));
      if (r.authError) {
        result.authError = true;
        break; // Never hammer on wrong secret.
      }
    }
  }
  result.durationMs = Date.now() - t0;
  return result;
}

/** Immediate push of specific newly persisted DB rows (preserves exact SQLite first_seen_at). */
export async function pushPersistedKeysToWebsite(
  db: RadarDatabase,
  dedupKeys: string[],
  timeoutMs = 15_000
): Promise<WebsitePushResult> {
  if (!isWebsiteIngestEnabled() || dedupKeys.length === 0) {
    return { ok: true, pushed: 0, batches: 0, failedBatches: 0, errors: [], durationMs: 0 };
  }
  const items = db
    .getListingsByDedupKeys(dedupKeys)
    .map(rowToWebsiteItem)
    .filter((x): x is WebsiteIngestItem => x !== null);
  return pushItemsToWebsite(items, { timeoutMs });
}

/**
 * Reconciles existing bot-eligible backlog into website D1 in bounded batches (newest first).
 * Uses a keyset cursor in bot_state (website_ingest_cursor_id) so a short per-run budget still
 * advances monotonically across runs and wraps around for full re-sweeps.
 * Never modifies listings/notification fields (only bot_state cursor key).
 */
export async function reconcileWebsiteFromDb(
  db: RadarDatabase,
  options: { maxDurationMs?: number; batchSize?: number; maxBatches?: number } = {}
): Promise<WebsitePushResult & { completedSweep: boolean; cursorId: number }> {
  const t0 = Date.now();
  const maxDurationMs = options.maxDurationMs ?? 45_000;
  const batchSize = Math.min(500, Math.max(20, options.batchSize ?? 200));
  const maxBatches = options.maxBatches ?? 20;
  const total: WebsitePushResult & { completedSweep: boolean; cursorId: number } = {
    ok: true,
    pushed: 0,
    batches: 0,
    failedBatches: 0,
    errors: [],
    durationMs: 0,
    completedSweep: false,
    cursorId: 0
  };
  if (!isWebsiteIngestEnabled()) {
    return total;
  }

  let cursor = Number(db.getState('website_ingest_cursor_id') || '0');
  if (!Number.isFinite(cursor) || cursor < 0) cursor = 0;

  while (total.batches < maxBatches && Date.now() - t0 < maxDurationMs) {
    const rows = db.getBotEligibleForWebsite({ beforeId: cursor > 0 ? cursor : undefined, limit: batchSize });
    if (rows.length === 0) {
      db.setState('website_ingest_cursor_id', '0');
      db.setState('website_ingest_last_sweep_at', new Date().toISOString());
      total.completedSweep = true;
      cursor = 0;
      break;
    }
    const items = rows.map(rowToWebsiteItem).filter((x): x is WebsiteIngestItem => x !== null);
    const r = await pushItemsToWebsite(items, { timeoutMs: Math.min(15_000, Math.max(5000, maxDurationMs - (Date.now() - t0))) });
    total.batches += r.batches;
    total.pushed += r.pushed;
    total.failedBatches += r.failedBatches;
    total.errors.push(...r.errors);
    if (r.authError || !r.ok) {
      total.ok = false;
      if (r.authError) total.authError = true;
      break; // Keep cursor unchanged so failed batch is retried next run.
    }
    const minId = rows[rows.length - 1]!.id;
    cursor = minId;
    db.setState('website_ingest_cursor_id', String(minId));
    if (rows.length < batchSize) {
      db.setState('website_ingest_cursor_id', '0');
      db.setState('website_ingest_last_sweep_at', new Date().toISOString());
      total.completedSweep = true;
      cursor = 0;
      break;
    }
  }
  total.cursorId = cursor;
  total.durationMs = Date.now() - t0;
  return total;
}
