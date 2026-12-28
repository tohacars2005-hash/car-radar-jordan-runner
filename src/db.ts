import { DatabaseSync } from 'node:sqlite';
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

  /** Adds should_notify to databases created by earlier versions. */
  private migrate(): void {
    const columns = this.db.prepare('PRAGMA table_info(listings)').all() as unknown as Array<{ name: string }>;
    if (!columns.some(c => c.name === 'should_notify')) {
      this.db.exec('ALTER TABLE listings ADD COLUMN should_notify INTEGER NOT NULL DEFAULT 1');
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

  /** Inserts a new ad; returns true only when this exact ad was not stored before. */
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
          sourceSlug: listing.sourceSlug
        })
      );
    return Number(result.changes) > 0;
  }

  markSent(dedupKey: string, eventId: string): void {
    this.db
      .prepare('UPDATE listings SET sent_at = ?, event_id = ? WHERE dedup_key = ?')
      .run(new Date().toISOString(), eventId, dedupKey);
  }

  /** Returns ads stored earlier whose Matrix send failed, for retry on the next scan. */
  getUnsent(): ListingRow[] {
    return this.db
      .prepare('SELECT * FROM listings WHERE sent_at IS NULL AND should_notify = 1 ORDER BY id ASC LIMIT 100')
      .all() as unknown as ListingRow[];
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

  /** Records per-source health; partial query failures preserve last_success_at. */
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
          consecutive_failures = excluded.consecutive_failures,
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
    this.db.close();
  }
}