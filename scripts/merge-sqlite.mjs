#!/usr/bin/env node
// Atomic, non-destructive SQLite merge for CAR RADAR JORDAN checkpoint pushes.
// Merges:
//   --target      <path>  destination working-tree data/radar.sqlite (updated IN PLACE via SQL transaction)
//   --active      <path>  live runner DB (snapshotted via VACUUM INTO first; skipped if same as target)
//   --remote-blob <path>  optional git-show copy of origin/<branch>:data/radar.sqlite
// Guarantees:
//   - Never deletes or replaces rows; never overwrites non-null sent_at/event_id; never flips should_notify 0->1 or 1->0 on existing rows.
//   - Post-merge sent count >= max(sent of every input DB); total >= max(total of every input DB); quick_check === 'ok'.
//   - Matrix bot_state tokens: union of missing keys; token set overwritten ONLY by strictly newer matrix_access_expires_at (single-rotator safe).
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 2) {
    const k = argv[i];
    if (!k.startsWith('--')) throw new Error(`Unexpected argument: ${k}`);
    out[k.slice(2)] = argv[i + 1];
  }
  return out;
}

function statsOf(db) {
  const ok = Object.values(db.prepare('PRAGMA quick_check').get())[0] === 'ok';
  const total = Number(db.prepare('SELECT COUNT(*) c FROM listings').get().c);
  const sent = Number(db.prepare('SELECT COUNT(*) c FROM listings WHERE sent_at IS NOT NULL').get().c);
  const uniq = Number(db.prepare('SELECT COUNT(DISTINCT dedup_key) c FROM listings').get().c);
  return { ok, total, sent, uniq };
}

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

const TOKEN_KEYS = [
  'matrix_access_token',
  'matrix_refresh_token',
  'matrix_access_expires_at',
  'matrix_oidc_client_id',
  'matrix_token_endpoint'
];

export function mergeSqliteFiles({ target, active, remoteBlob }) {
  if (!target || !fs.existsSync(target)) throw new Error(`target SQLite missing: ${target}`);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crj-merge-'));
  try {
    const targetReal = path.resolve(target);
    let snapPath = null;

    if (active && fs.existsSync(active) && path.resolve(active) !== targetReal) {
      snapPath = path.join(workDir, 'snap.sqlite');
      const src = new DatabaseSync(active);
      src.exec('PRAGMA busy_timeout = 15000');
      src.exec(`VACUUM INTO '${snapPath.replace(/'/g, "''")}'`);
      src.close();
      const check = new DatabaseSync(snapPath, { readOnly: true });
      const s = statsOf(check);
      check.close();
      if (!s.ok || s.uniq !== s.total || s.total < 1) {
        throw new Error(`active snapshot integrity failed: ${JSON.stringify(s)}`);
      }
    }

    let remotePath = null;
    if (remoteBlob && fs.existsSync(remoteBlob) && fs.statSync(remoteBlob).size > 100) {
      remotePath = path.join(workDir, 'remote.sqlite');
      fs.copyFileSync(remoteBlob, remotePath);
      const rc = new DatabaseSync(remotePath, { readOnly: true });
      const rs = statsOf(rc);
      rc.close();
      if (!rs.ok || rs.total < 1) {
        throw new Error(`remote SQLite integrity failed: ${JSON.stringify(rs)}`);
      }
    }

    const dst = new DatabaseSync(targetReal);
    dst.exec('PRAGMA busy_timeout = 20000');
    const preTarget = statsOf(dst);
    if (!preTarget.ok) {
      dst.close();
      throw new Error('target quick_check failed before merge');
    }

    // Ensure additive columns exist on target even if target is slightly behind runner code.
    const existingCols = new Set(dst.prepare('PRAGMA table_info(listings)').all().map(r => r.name));
    const additive = [
      ['send_txn_id', 'TEXT'],
      ['send_attempts', 'INTEGER NOT NULL DEFAULT 0'],
      ['next_attempt_at', 'TEXT'],
      ['last_send_error', 'TEXT'],
      ['timeline_verified_at', 'TEXT']
    ];
    for (const [col, def] of additive) {
      if (!existingCols.has(col)) dst.exec(`ALTER TABLE listings ADD COLUMN ${col} ${def}`);
    }

    const allTargetCols = dst.prepare('PRAGMA table_info(listings)').all().map(r => r.name).filter(c => c !== 'id');
    const hasNextAttempt = allTargetCols.includes('next_attempt_at');
    const insertStmt = dst.prepare(
      `INSERT OR IGNORE INTO listings (${allTargetCols.join(', ')}) VALUES (${allTargetCols.map(() => '?').join(',')})`
    );
    const findByKey = dst.prepare('SELECT id, sent_at, event_id FROM listings WHERE dedup_key = ?');
    const findByUrl = dst.prepare('SELECT id, sent_at, event_id FROM listings WHERE url = ?');
    const updateSent = dst.prepare(
      hasNextAttempt
        ? 'UPDATE listings SET sent_at = ?, event_id = COALESCE(event_id, ?), next_attempt_at = NULL WHERE id = ? AND sent_at IS NULL'
        : 'UPDATE listings SET sent_at = ?, event_id = COALESCE(event_id, ?) WHERE id = ? AND sent_at IS NULL'
    );
    const stateSelect = dst.prepare('SELECT value FROM bot_state WHERE key = ?');
    const stateInsertIgnore = dst.prepare('INSERT OR IGNORE INTO bot_state (key, value) VALUES (?, ?)');
    const stateUpsert = dst.prepare('INSERT INTO bot_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

    let insertedNew = 0;
    let sentMerged = 0;
    const inputStats = [preTarget];

    function applyListings(sourceDb) {
      const colsInfo = sourceDb.prepare('PRAGMA table_info(listings)').all().map(r => r.name);
      const useCols = allTargetCols.filter(c => colsInfo.includes(c));
      for (const r of sourceDb.prepare('SELECT * FROM listings').all()) {
        const byKey = findByKey.get(r.dedup_key);
        const byUrl = !byKey && r.url ? findByUrl.get(r.url) : null;
        const existing = byKey || byUrl;
        if (!existing) {
          const values = allTargetCols.map(c => {
            if (r[c] !== undefined && r[c] !== null) return r[c];
            if (c === 'should_notify') return 1;
            if (c === 'send_attempts') return 0;
            return null;
          });
          const info = insertStmt.run(...values);
          if (Number(info.changes) > 0) insertedNew++;
        } else if (!existing.sent_at && r.sent_at) {
          const info = updateSent.run(r.sent_at, r.event_id || null, existing.id);
          if (Number(info.changes) > 0) sentMerged++;
        }
      }
    }

    function applyBotState(sourceDb) {
      if (!tableExists(sourceDb, 'bot_state')) return;
      // 1) Union: never lose keys that exist only on one side.
      for (const row of sourceDb.prepare('SELECT key, value FROM bot_state').all()) {
        stateInsertIgnore.run(row.key, row.value);
      }
      // 2) Token freshness: newer expires_at wins; missing local refresh token falls back to remote.
      const srcExp = Number(sourceDb.prepare("SELECT value FROM bot_state WHERE key = 'matrix_access_expires_at'").get()?.value || 0);
      const locExp = Number(stateSelect.get('matrix_access_expires_at')?.value || 0);
      if (Number.isFinite(srcExp) && srcExp > locExp) {
        for (const k of TOKEN_KEYS) {
          const row = sourceDb.prepare('SELECT value FROM bot_state WHERE key = ?').get(k);
          if (row && row.value) stateUpsert.run(k, row.value);
        }
      } else {
        const localRt = stateSelect.get('matrix_refresh_token')?.value;
        const srcRt = sourceDb.prepare("SELECT value FROM bot_state WHERE key = 'matrix_refresh_token'").get()?.value;
        if (!localRt && srcRt) stateUpsert.run('matrix_refresh_token', srcRt);
        const localAt = stateSelect.get('matrix_access_token')?.value;
        const srcAt = sourceDb.prepare("SELECT value FROM bot_state WHERE key = 'matrix_access_token'").get()?.value;
        if (!localAt && srcAt) stateUpsert.run('matrix_access_token', srcAt);
      }
    }

    function applyAux(sourceDb) {
      if (tableExists(sourceDb, 'scan_runs') && tableExists(dst, 'scan_runs')) {
        const ins = dst.prepare(
          'INSERT INTO scan_runs (started_at, finished_at, raw_fetched, matched, new_ads, sent, send_failures, source_failures, details_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        );
        const exists = dst.prepare('SELECT 1 FROM scan_runs WHERE started_at = ? AND finished_at = ? LIMIT 1');
        for (const r of sourceDb.prepare('SELECT * FROM scan_runs').all()) {
          if (!exists.get(r.started_at, r.finished_at)) {
            ins.run(r.started_at, r.finished_at, r.raw_fetched, r.matched, r.new_ads, r.sent, r.send_failures, r.source_failures, r.details_json ?? null);
          }
        }
      }
      if (tableExists(sourceDb, 'source_health') && tableExists(dst, 'source_health')) {
        const up = dst.prepare(`
          INSERT INTO source_health (source, last_success_at, last_error, last_status_code, consecutive_failures, last_listings_count, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(source) DO UPDATE SET
            last_success_at = COALESCE(excluded.last_success_at, source_health.last_success_at),
            last_error = CASE WHEN COALESCE(excluded.updated_at,'') > COALESCE(source_health.updated_at,'') THEN excluded.last_error ELSE source_health.last_error END,
            last_status_code = CASE WHEN COALESCE(excluded.updated_at,'') > COALESCE(source_health.updated_at,'') THEN excluded.last_status_code ELSE source_health.last_status_code END,
            consecutive_failures = CASE WHEN COALESCE(excluded.updated_at,'') > COALESCE(source_health.updated_at,'') THEN excluded.consecutive_failures ELSE source_health.consecutive_failures END,
            last_listings_count = CASE WHEN COALESCE(excluded.updated_at,'') > COALESCE(source_health.updated_at,'') THEN excluded.last_listings_count ELSE source_health.last_listings_count END,
            updated_at = CASE WHEN COALESCE(excluded.updated_at,'') > COALESCE(source_health.updated_at,'') THEN excluded.updated_at ELSE source_health.updated_at END
        `);
        for (const r of sourceDb.prepare('SELECT * FROM source_health').all()) {
          up.run(r.source, r.last_success_at, r.last_error, r.last_status_code, r.consecutive_failures, r.last_listings_count, r.updated_at);
        }
      }
    }

    const openSources = [];
    try {
      dst.exec('BEGIN IMMEDIATE');
      for (const p of [snapPath, remotePath]) {
        if (!p) continue;
        const sdb = new DatabaseSync(p, { readOnly: true });
        openSources.push(sdb);
        inputStats.push(statsOf(sdb));
        applyListings(sdb);
        applyBotState(sdb);
        applyAux(sdb);
      }
      dst.exec('COMMIT');
    } catch (e) {
      try { dst.exec('ROLLBACK'); } catch {}
      for (const s of openSources) { try { s.close(); } catch {} }
      throw e;
    } finally {
      for (const s of openSources) { try { s.close(); } catch {} }
    }

    const post = statsOf(dst);
    const maxTotal = Math.max(...inputStats.map(s => s.total));
    const maxSent = Math.max(...inputStats.map(s => s.sent));
    const pass = post.ok && post.uniq === post.total && post.total >= maxTotal && post.sent >= maxSent;
    dst.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    dst.close();
    if (!pass) {
      throw new Error(`post-merge invariant failed: post=${JSON.stringify(post)} maxTotal=${maxTotal} maxSent=${maxSent}`);
    }
    return { quickCheck: 'ok', total: post.total, sent: post.sent, preTotal: preTarget.total, preSent: preTarget.sent, insertedNew, sentMerged };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv);
  const result = mergeSqliteFiles({ target: args.target, active: args.active, remoteBlob: args['remote-blob'] });
  console.log(`[merge-sqlite] ${JSON.stringify(result)}`);
}
