import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { TARGET_MODELS } from './config.js';
import type { MatchedListing, ScanRunSummary, SourceName } from './types.js';

export interface ListingRow {
  id: number;
  dedup_key: string;
  fingerprint: string;
  source: string;
  external_id: string;
  url: string;
  model_key: string;
  canonical_name: string;
  title: string;
  price_jod: number;
  year: number;
  city: string | null;
  first_seen_at: string;
  sent_at: string | null;
  event_id: string | null;
  should_notify?: number;
  send_txn_id?: string | null;
  send_attempts?: number;
  next_attempt_at?: string | null;
  last_send_error?: string | null;
  timeline_verified_at?: string | null;
}

export interface SourceHealthRow {
  source: string;
  last_success_at: string | null;
  last_error: string | null;
  last_status_code: number | null;
  consecutive_failures: number;
  last_listings_count: number;
  updated_at: string | null;
}

export interface GetUnsentOptions {
  /** When true, skip rows whose next_attempt_at is in the future (backoff). Default false. */
  respectBackoff?: boolean;
  nowIso?: string;
}

/** Persistent SQLite store (built-in node:sqlite — zero paid services, zero native addons). */
export class RadarDatabase {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS listings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        dedup_key TEXT NOT NULL UNIQUE,
        fingerprint TEXT NOT NULL,
        source TEXT NOT NULL,
        external_id TEXT NOT NULL,
        url TEXT NOT NULL,
        model_key TEXT NOT NULL,
        canonical_name TEXT NOT NULL,
        title TEXT NOT NULL,
        price_jod REAL NOT NULL,
        year INTEGER NOT NULL,
        city TEXT,
        first_seen_at TEXT NOT NULL,
        sent_at TEXT,
        event_id TEXT,
        should_notify INTEGER NOT NULL DEFAULT 1,
        raw_json TEXT
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_listings_url ON listings(url);
      CREATE INDEX IF NOT EXISTS idx_listings_fingerprint ON listings(fingerprint);
      CREATE INDEX IF NOT EXISTS idx_listings_sent_at ON listings(sent_at);
      CREATE INDEX IF NOT EXISTS idx_listings_model_key ON listings(model_key);
      CREATE INDEX IF NOT EXISTS idx_listings_source_external ON listings(source, external_id);

      CREATE TABLE IF NOT EXISTS scan_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        raw_fetched INTEGER NOT NULL,
        matched INTEGER NOT NULL,
        new_ads INTEGER NOT NULL,
        sent INTEGER NOT NULL,
        send_failures INTEGER NOT NULL,
        source_failures INTEGER NOT NULL,
        details_json TEXT
      );

      CREATE TABLE IF NOT EXISTS source_health (
        source TEXT PRIMARY KEY,
        last_success_at TEXT,
        last_error TEXT,
        last_status_code INTEGER,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_listings_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS dooz_taxonomy (
        model_key TEXT NOT NULL,
        make_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        label TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (model_key, model_id)
      );

      CREATE TABLE IF NOT EXISTS bot_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    this.migrate();
    this.seedTaxonomy();
  }

  /** Additive, non-destructive migrations for databases created by earlier versions. */
  private migrate(): void {
    const columns = this.db.prepare('PRAGMA table_info(listings)').all() as unknown as Array<{ name: string }>;
    const names = new Set(columns.map(c => c.name));
    if (!names.has('should_notify')) {
      this.db.exec('ALTER TABLE listings ADD COLUMN should_notify INTEGER NOT NULL DEFAULT 1');
    }
    const additive: Array<[string, string]> = [
      ['send_txn_id', 'TEXT'],
      ['send_attempts', 'INTEGER NOT NULL DEFAULT 0'],
      ['next_attempt_at', 'TEXT'],
      ['last_send_error', 'TEXT'],
      ['timeline_verified_at', 'TEXT']
    ];
    for (const [name, type] of additive) {
      if (!names.has(name)) this.db.exec(`ALTER TABLE listings ADD COLUMN ${name} ${type}`);
    }
  }

  private seedTaxonomy(): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO dooz_taxonomy (model_key, make_id, model_id, label, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(model_key, model_id) DO UPDATE SET
        make_id = excluded.make_id,
        label = excluded.label,
        updated_at = excluded.updated_at
    `);
    for (const model of TARGET_MODELS) {
      for (const modelId of model.dooz.modelIds) {
        stmt.run(model.key, model.dooz.makeId, modelId, model.name, now);
      }
    }
  }

  /** Runs a multi-step write atomically (IMMEDIATE write transaction, rollback on error). */
  runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  }

  /** Flushes WAL frames into the main SQLite file (safe point-in-time copy while single writer is idle). */
  checkpoint(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {
      // Non-fatal: main DB file remains consistent via SQLite transactions.
    }
  }

  getState(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM bot_state WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  setState(key: string, value: string): void {
    this.db.prepare(`
      INSERT INTO bot_state (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value);
  }

  /**
   * Checks stable dedup keys before sending: source+externalId and canonical URL.
   * Fingerprint is kept for diagnostics only (not used as a dedup blocker) to avoid
   * falsely treating distinct ads with similar titles as duplicates.
   */
  isKnown(listing: MatchedListing): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM listings WHERE dedup_key = ? OR url = ? LIMIT 1')
      .get(listing.dedupKey, listing.url);
    return row !== undefined;
  }

  /** Inserts a new ad; returns true only when this exact ad was not stored before. Never mutates existing rows. */
  insertListing(listing: MatchedListing, shouldNotify = true): boolean {
    if (this.isKnown(listing)) return false;
    const now = new Date().toISOString();
    const result = this.db
      .prepare(`
        INSERT OR IGNORE INTO listings (
          dedup_key, fingerprint, source, external_id, url, model_key, canonical_name,
          title, price_jod, year, city, first_seen_at, should_notify, raw_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        listing.dedupKey,
        listing.fingerprint,
        listing.source,
        listing.externalId,
        listing.url,
        listing.modelKey,
        listing.canonicalName,
        listing.title,
        listing.priceJod ?? 0,
        listing.year,
        listing.city ?? null,
        now,
        shouldNotify ? 1 : 0,
        JSON.stringify({
          make: listing.make,
          model: listing.model,
          trim: listing.trim,
          currency: listing.currency,
          discoveredAt: listing.discoveredAt,
          sourceSlug: listing.sourceSlug,
          timeText: listing.timeText,
          listingVas: listing.listingVas
        })
      );
    return Number(result.changes) > 0;
  }

  /** Marks an ad sent only with a non-empty Matrix event_id; never overwrites prior sent_at/event_id. */
  markSent(dedupKey: string, eventId: string): void {
    const clean = (eventId ?? '').trim();
    if (!clean) throw new Error('markSent requires a non-empty Matrix event_id');
    this.db
      .prepare(`
        UPDATE listings
        SET sent_at = COALESCE(sent_at, ?),
            event_id = COALESCE(event_id, ?),
            next_attempt_at = NULL,
            last_send_error = NULL
        WHERE dedup_key = ?
      `)
      .run(new Date().toISOString(), clean, dedupKey);
  }

  /**
   * Deterministic per-ad Matrix transaction ID (txnId).
   * Derived from dedup_key so even if the ephemeral container dies after Matrix accepted the PUT
   * and BEFORE SQLite was pushed to git, the next runner generates the EXACT same txnId and
   * Matrix deduplicates the retry (returning the original event_id instead of a second message).
   */
  ensureSendTxnId(dedupKey: string): string {
    const deterministic = 'crj-' + createHash('sha256').update('car-radar-jordan-matrix-txn:' + dedupKey).digest('hex').slice(0, 32);
    this.db.prepare('UPDATE listings SET send_txn_id = COALESCE(send_txn_id, ?) WHERE dedup_key = ?').run(deterministic, dedupKey);
    const row = this.db.prepare('SELECT send_txn_id FROM listings WHERE dedup_key = ?').get(dedupKey) as { send_txn_id: string | null } | undefined;
    return row?.send_txn_id || deterministic;
  }

  recordSendFailure(dedupKey: string, error: string, options: { backoff?: boolean } = {}): void {
    const backoff = options.backoff === true;
    const row = this.db.prepare('SELECT COALESCE(send_attempts, 0) AS n FROM listings WHERE dedup_key = ?').get(dedupKey) as { n: number } | undefined;
    const attempts = (row?.n ?? 0) + 1;
    const nextAttemptAt = backoff
      ? new Date(Date.now() + Math.min(15 * 60_000, 30_000 * 2 ** Math.min(attempts - 1, 6))).toISOString()
      : null;
    const msg = (error || 'فشل غير معروف').slice(0, 500);
    this.db
      .prepare('UPDATE listings SET send_attempts = ?, last_send_error = ?, next_attempt_at = ? WHERE dedup_key = ? AND sent_at IS NULL')
      .run(attempts, msg, nextAttemptAt, dedupKey);
  }

  setTimelineVerified(dedupKey: string, atIso = new Date().toISOString()): void {
    this.db.prepare('UPDATE listings SET timeline_verified_at = ? WHERE dedup_key = ?').run(atIso, dedupKey);
  }

  /** Returns ads stored for notification whose Matrix send has not succeeded. Default ignores backoff. */
  getUnsent(limit = 200, options: GetUnsentOptions = {}): ListingRow[] {
    if (options.respectBackoff) {
      const nowIso = options.nowIso ?? new Date().toISOString();
      return this.db
        .prepare(`
          SELECT * FROM listings
          WHERE sent_at IS NULL AND should_notify = 1
            AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
          ORDER BY COALESCE(next_attempt_at, first_seen_at) ASC, id ASC
          LIMIT ?
        `)
        .all(nowIso, limit) as unknown as ListingRow[];
    }
    return this.db
      .prepare(`
        SELECT * FROM listings
        WHERE sent_at IS NULL AND should_notify = 1
        ORDER BY id ASC
        LIMIT ?
      `)
      .all(limit) as unknown as ListingRow[];
  }

  /** Highest numeric OpenSooq external_id ever observed in SQLite (never exceeds current creation frontier). */
  getOpenSooqMaxExternalId(): number {
    const row = this.db
      .prepare(`SELECT MAX(CAST(external_id AS INTEGER)) AS m FROM listings WHERE source = 'opensooq' AND external_id GLOB '[0-9]*'`)
      .get() as { m: number | null } | undefined;
    return row?.m && Number.isFinite(row.m) ? Number(row.m) : 0;
  }

  /** Bot-eligible rows (canonical 26 model keys, year 0 or 2015..2027, price 0..100000 non-null) for website sync. Read-only w.r.t. notification state. */
  getBotEligibleForWebsite(options: { beforeId?: number; limit?: number } = {}): ListingRow[] {
    const keys = TARGET_MODELS.map(m => m.key);
    const placeholders = keys.map(() => '?').join(',');
    const limit = Math.min(1000, Math.max(1, Math.floor(options.limit ?? 200)));
    const beforeClause = options.beforeId && options.beforeId > 0 ? 'AND id < ?' : '';
    const params: Array<string | number> = [...keys];
    if (options.beforeId && options.beforeId > 0) params.push(options.beforeId);
    params.push(limit);
    return this.db
      .prepare(`
        SELECT * FROM listings
        WHERE model_key IN (${placeholders})
          AND (year = 0 OR (year BETWEEN 2015 AND 2027))
          AND price_jod IS NOT NULL AND price_jod >= 0 AND price_jod <= 100000
          AND source IN ('opensooq', 'dooz')
          AND external_id != '' AND url != ''
          ${beforeClause}
        ORDER BY id DESC
        LIMIT ?
      `)
      .all(...params) as unknown as ListingRow[];
  }

  getListingsByDedupKeys(dedupKeys: string[]): ListingRow[] {
    const clean = [...new Set(dedupKeys.filter(Boolean))].slice(0, 500);
    if (clean.length === 0) return [];
    const placeholders = clean.map(() => '?').join(',');
    return this.db
      .prepare(`SELECT * FROM listings WHERE dedup_key IN (${placeholders})`)
      .all(...clean) as unknown as ListingRow[];
  }

  getStats(): {
    total: number;
    sent: number;
    pending: number;
    baseline: number;
    bySource: Record<string, number>;
    byModel: Record<string, number>;
  } {
    const total = (this.db.prepare('SELECT COUNT(*) AS c FROM listings').get() as { c: number }).c;
    const sent = (this.db.prepare('SELECT COUNT(*) AS c FROM listings WHERE sent_at IS NOT NULL').get() as { c: number }).c;
    const pending = (
      this.db.prepare('SELECT COUNT(*) AS c FROM listings WHERE sent_at IS NULL AND should_notify = 1').get() as { c: number }
    ).c;
    const baseline = (
      this.db.prepare('SELECT COUNT(*) AS c FROM listings WHERE should_notify = 0').get() as { c: number }
    ).c;
    const bySource: Record<string, number> = {};
    for (const row of this.db.prepare('SELECT source, COUNT(*) AS c FROM listings GROUP BY source').all() as unknown as Array<{ source: string; c: number }>) {
      bySource[row.source] = row.c;
    }
    const byModel: Record<string, number> = {};
    for (const row of this.db.prepare('SELECT canonical_name, COUNT(*) AS c FROM listings GROUP BY canonical_name').all() as unknown as Array<{ canonical_name: string; c: number }>) {
      byModel[row.canonical_name] = row.c;
    }
    return { total, sent, pending, baseline, bySource, byModel };
  }

  getRecent(limit = 20): ListingRow[] {
    return this.db
      .prepare('SELECT * FROM listings ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as ListingRow[];
  }

  getSourceHealth(): SourceHealthRow[] {
    return this.db.prepare('SELECT * FROM source_health ORDER BY source').all() as unknown as SourceHealthRow[];
  }

  /** Records per-source health with real consecutive failure counter and last_status_code. */
  recordSourceResult(
    source: SourceName,
    ok: boolean,
    count: number,
    statusCode?: number,
    error?: string
  ): void {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO source_health (source, last_success_at, last_error, last_status_code, consecutive_failures, last_listings_count, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source) DO UPDATE SET
          last_success_at = CASE WHEN excluded.last_success_at IS NOT NULL THEN excluded.last_success_at ELSE source_health.last_success_at END,
          last_error = excluded.last_error,
          last_status_code = excluded.last_status_code,
          consecutive_failures = CASE WHEN excluded.last_success_at IS NOT NULL THEN 0 ELSE COALESCE(source_health.consecutive_failures, 0) + 1 END,
          last_listings_count = excluded.last_listings_count,
          updated_at = excluded.updated_at
      `)
      .run(
        source,
        ok ? now : null,
        ok ? null : (error ?? 'فشل غير معروف') + (statusCode ? ` (HTTP ${statusCode})` : ''),
        statusCode ?? null,
        ok ? 0 : 1,
        count,
        now
      );
  }

  recordScanRun(summary: ScanRunSummary, details: Record<string, unknown>): void {
    this.db
      .prepare(`
        INSERT INTO scan_runs (
          started_at, finished_at, raw_fetched, matched, new_ads, sent,
          send_failures, source_failures, details_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        summary.startedAt,
        summary.finishedAt,
        summary.rawFetched,
        summary.matched,
        summary.newAds,
        summary.sent,
        summary.sendFailures,
        summary.sourceFailures,
        JSON.stringify(details)
      );
  }

  getRecentRuns(limit = 10): unknown[] {
    return this.db.prepare('SELECT * FROM scan_runs ORDER BY id DESC LIMIT ?').all(limit);
  }

  close(): void {
    try {
      this.checkpoint();
    } finally {
      this.db.close();
    }
  }
}
