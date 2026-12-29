import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig, loadDotEnv, TARGET_MODELS } from './config.js';
import { RadarDatabase } from './db.js';
import { fetchWithTimeout } from './http.js';
import { classifyListing, formatMatrixMessage, toMatchedListing } from './matching.js';
import { buildTestMessage, inspectRoom, isValidRoomAlias, isValidRoomId, joinRoom, sendTextMessage, whoami } from './matrix.js';
import { runScan, sendDiagnosticTest, sendPendingListings } from './scanner.js';
import { ScanScheduler } from './scheduler.js';
import { fetchDoozModel } from './sources/dooz.js';
import { fetchOpenSooqModel } from './sources/opensooq.js';
import { isWebsiteIngestEnabled, pushPersistedKeysToWebsite, reconcileWebsiteFromDb } from './website.js';

loadDotEnv();
const config = getConfig();
const args = process.argv.slice(2);
const has = (flag: string): boolean => args.includes(flag);
const option = (name: string): string | undefined => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

/**
 * Single-rotator seeding: DB bot_state always wins once present.
 * Env secrets are used ONLY to seed an empty bot_state, never to overwrite a rotated DB token.
 */
function seedBotStateFromEnv(db: RadarDatabase): void {
  if (!db.getState('matrix_refresh_token') && process.env.MATRIX_REFRESH_TOKEN) {
    db.setState('matrix_refresh_token', process.env.MATRIX_REFRESH_TOKEN);
  }
  if (!db.getState('matrix_oidc_client_id')) {
    db.setState('matrix_oidc_client_id', process.env.MATRIX_OIDC_CLIENT_ID || '01MB0DE8G1RPZW28TAY7D0KVV7');
  }
  if (!db.getState('matrix_token_endpoint')) {
    db.setState('matrix_token_endpoint', process.env.MATRIX_TOKEN_ENDPOINT || 'https://account.matrix.org/oauth2/token');
  }
  if (process.env.MATRIX_SEND_DISABLED === '1') {
    config.botToken = '';
    return;
  }
  const savedAccess = db.getState('matrix_access_token');
  if (savedAccess) {
    const exp = Number(db.getState('matrix_access_expires_at') || '0');
    if (!exp || exp > Date.now() + 30_000) {
      config.botToken = savedAccess;
    }
  } else if (config.botToken) {
    db.setState('matrix_access_token', config.botToken);
  }
}

async function printStatus(db: RadarDatabase): Promise<void> {
  const stats = db.getStats();
  console.log('=== CAR RADAR JORDAN BOT — الحالة ===');
  console.log(`الموديلات المستهدفة: ${TARGET_MODELS.length}`);
  console.log(`معرف الغرفة: ${config.roomId} (${isValidRoomId(config.roomId) ? 'صيغة صالحة' : 'صيغة غير صالحة'})`);
  console.log(`حساب الاستقبال: ${config.recipient}`);
  console.log(
    `الإعلانات المخزنة: ${stats.total} | مرسلة: ${stats.sent} | ` +
      `بانتظار الإرسال: ${stats.pending} | قاعدة أولية محجوبة: ${stats.baseline}`
  );
  console.log(`حسب المصدر:`, stats.bySource);
  console.log('صحة المصادر:');
  for (const row of db.getSourceHealth()) {
    console.log(
      `  ${row.source}: آخر نجاح=${row.last_success_at ?? 'لا يوجد'} | إعلانات=${row.last_listings_count} | ` +
        `أخطاء متتالية=${row.consecutive_failures} | HTTP=${row.last_status_code ?? '-'} | ${row.last_error ?? ''}`
    );
  }
  console.log('آخر دورات الفحص:');
  for (const run of db.getRecentRuns(5)) console.log(' ', JSON.stringify(run));
  if (config.botToken) {
    const me = await whoami(config);
    console.log(`حساب البوت: ${me.userId ?? me.error}`);
    const room = await inspectRoom(config);
    console.log(`الغرفة: ${room.joined ? `البوت داخل الغرفة (${room.memberCount} أعضاء، الاستقبال موجود: ${room.recipientInRoom})` : room.error}`);
  } else {
    console.log('حساب البوت: MATRIX_BOT_TOKEN غير مضبوط');
  }
}

async function runDiagnostics(db: RadarDatabase, modelKeys?: string[]): Promise<void> {
  const models = modelKeys?.length
    ? TARGET_MODELS.filter(m => modelKeys.includes(m.key))
    : [...TARGET_MODELS];
  let totalRaw = 0;
  let totalMatched = 0;
  let osOk = 0;
  let doozOk = 0;
  let osCount = 0;
  let doozCount = 0;

  for (const model of models) {
    const [os, dz] = await Promise.all([
      fetchOpenSooqModel(model, config.opensooqMaxPages, config.requestTimeoutMs),
      fetchDoozModel(model, config.doozMaxPages, config.requestTimeoutMs)
    ]);
    const matched = [...os.listings, ...dz.listings]
      .filter(l => classifyListing(l)?.key === model.key)
      .map(l => toMatchedListing(l, classifyListing(l)!));
    totalRaw += os.listings.length + dz.listings.length;
    totalMatched += matched.length;
    if (os.success) { osOk++; osCount += os.listings.length; }
    if (dz.success) { doozOk++; doozCount += dz.listings.length; }
    console.log(
      `${model.name.padEnd(26)} | OS ${String(os.listings.length).padStart(2)} (${os.statusCode ?? 'ERR'}) ` +
        `| Dooz ${String(dz.listings.length).padStart(2)} (${dz.statusCode ?? 'ERR'}) | مطابق ${matched.length}`
    );
    for (const m of matched.slice(0, 2)) {
      console.log(`   ↳ [${m.source}] ${m.year} | ${m.priceJod} دينار | ${m.title.slice(0, 80)} | ${m.url}`);
      if (args.includes('--show-message')) console.log('     ' + formatMatrixMessage(m).replace(/\n/g, ' ⏎ '));
    }
    if (!os.success && os.error) console.log(`   OS ERROR: ${os.error}`);
    if (!dz.success && dz.error) console.log(`   DOOZ ERROR: ${dz.error}`);
  }
  console.log(`\nالإجمالي: خام=${totalRaw} (OpenSooq=${osCount}، Dooz=${doozCount}) | مطابق بدقة=${totalMatched}`);
  console.log(`نجاح المصادر: OpenSooq ${osOk}/${models.length} | Dooz ${doozOk}/${models.length}`);
}

/** Strictly read-only check of Matrix settings; never opens SQLite and never prints secrets. */
async function checkMatrixSettings(): Promise<void> {
  console.log('=== فحص إعدادات Matrix (قرائي فقط، دون لمس SQLite) ===');
  console.log(`MATRIX_HOMESERVER: ${config.homeserver}`);
  console.log(`MATRIX_ROOM_ID: ${config.roomId} (${isValidRoomId(config.roomId) || isValidRoomAlias(config.roomId) ? 'صيغة صالحة' : 'صيغة غير صالحة'})`);
  console.log(`MATRIX_RECIPIENT: ${config.recipient}`);
  console.log(`MATRIX_BOT_TOKEN: ${config.botToken ? 'مضبوط (مخفي)' : 'غير مضبوط'}`);
  try {
    const res = await fetchWithTimeout(`${config.homeserver}/_matrix/client/versions`, {
      timeoutMs: config.requestTimeoutMs,
      retries: 0,
      headers: { Accept: 'application/json' }
    });
    console.log(`الاتصال بالخادم: HTTP ${res.status} ${res.ok ? '✅' : '❌'}`);
  } catch (error) {
    console.log(`الاتصال بالخادم: ❌ ${error instanceof Error ? error.message : String(error)}`);
  }
  if (config.botToken) {
    const me = await whoami(config);
    console.log(`التحقق من الرمز: ${me.userId ? `✅ ${me.userId}` : `❌ ${me.error}`}`);
    if (me.userId === config.recipient) {
      console.log(`✅ التوكن يعود لحساب الاستقبال المعتمد ${config.recipient} (الإعداد الحالي المطلوب).`);
    }
    const room = await inspectRoom(config);
    console.log(
      room.joined
        ? `عضوية البوت: ✅ داخل الغرفة (${room.memberCount} أعضاء | الاستقبال موجود: ${room.recipientInRoom})`
        : `عضوية البوت: ❌ ${room.error}`
    );
  }
}

async function main(): Promise<void> {
  if (has('--matrix-check')) {
    await checkMatrixSettings();
    return;
  }
  const db = new RadarDatabase(config.dbPath);
  const isOneShot =
    has('--once') || has('--dry-run') || has('--send-pending') || has('--status') ||
    has('--test-matrix') || has('--diag') || has('--send-test-message');

  try {
    seedBotStateFromEnv(db);

    // Non-blocking, serialized SQLite checkpoint push (atomic VACUUM INTO snapshot + git push).
    const checkpointScript = resolve(dirname(fileURLToPath(import.meta.url)), '../scripts/push-db-checkpoint.sh');
    const checkpointEnabled = (process.env.CHECKPOINT_PUSH === '1' || process.env.CHECKPOINT_PUSH === 'true') && existsSync(checkpointScript);
    let lastPushAt = 0;
    let pushChain: Promise<void> = Promise.resolve();

    const checkpointPush = (force = false): Promise<void> => {
      if (!checkpointEnabled) return Promise.resolve();
      const now = Date.now();
      if (!force && now - lastPushAt < 60_000) return Promise.resolve();
      lastPushAt = now;
      pushChain = pushChain
        .then(
          () =>
            new Promise<void>(resolvePromise => {
              db.checkpoint();
              const child = spawn('bash', [checkpointScript], {
                env: { ...process.env, DB_PATH: config.dbPath, ACTIVE_DB: config.dbPath },
                stdio: ['ignore', 'pipe', 'pipe']
              });
              let tail = '';
              child.stdout.on('data', (d: Buffer) => { tail = (tail + d.toString()).slice(-300); });
              child.stderr.on('data', (d: Buffer) => { tail = (tail + d.toString()).slice(-300); });
              child.on('error', () => resolvePromise());
              child.on('close', code => {
                if (code !== 0) {
                  const clean = tail.replace(/[A-Za-z0-9_+/=-]{32,}/g, '[REDACTED]').trim();
                  console.error(`[checkpoint] push-db-checkpoint rc=${code} ${clean}`);
                }
                resolvePromise();
              });
            })
        )
        .then(() => undefined, () => undefined);
      return pushChain;
    };

    const onTokensRefreshed = async (accessToken?: string): Promise<void> => {
      if (accessToken) config.botToken = accessToken;
      // Rotated MAS refresh tokens invalidate the previous one: persist to private DB immediately.
      await checkpointPush(true);
    };
    const onCheckpoint = (): Promise<void> => checkpointPush(false);

    if (has('--status')) {
      await printStatus(db);
      return;
    }
    if (has('--test-matrix')) {
      const result = await sendDiagnosticTest(config);
      for (const line of result.lines) console.log(line);
      if (!result.ok) process.exitCode = 1;
      return;
    }
    if (has('--diag')) {
      const single = option('--model');
      await runDiagnostics(db, single ? [single] : option('--models')?.split(','));
      return;
    }
    if (has('--send-test-message')) {
      const me = await whoami(config);
      if (me.error) { console.error(me.error); process.exitCode = 1; return; }
      const room = await inspectRoom(config);
      if (!room.joined) {
        const joined = await joinRoom(config);
        if (!joined.joined) { console.error(joined.error); process.exitCode = 1; return; }
      }
      const res = await sendTextMessage(config, buildTestMessage(config));
      console.log(res.ok ? `تم إرسال رسالة الاختبار (${res.eventId})` : res.error);
      process.exitCode = res.ok ? 0 : 1;
      return;
    }

    if (has('--send-pending')) {
      // Phase 2: deliver saved pending ads only (no source fetch, no DB inserts).
      const t0 = Date.now();
      const report = await sendPendingListings(config, db, 200, {
        respectBackoff: false,
        verifyTimeline: process.env.MATRIX_VERIFY_TIMELINE !== '0',
        onTokensRefreshed,
        onCheckpoint
      });
      await checkpointPush(true);
      console.log(JSON.stringify(report, null, 2));
      for (const error of report.failures.slice(0, 12)) console.log('  !', error);
      console.log(`METRIC send_pending_ms=${Date.now() - t0} attempted=${report.attempted} sent=${report.sent} remaining=${report.remaining} auth_failed=${report.authFailed ? 1 : 0}`);
      console.log('EVENT_IDS_JSON=' + JSON.stringify(report.eventIds));
      if (report.authFailed) {
        console.error('Matrix auth/permanent failure: pending queue paused safely, failing workflow.');
        process.exitCode = 1;
      }
      return;
    }

    if (has('--once') || has('--dry-run')) {
      const t0 = Date.now();
      const dryRun = has('--dry-run');
      const modelKeys = option('--models')?.split(',');
      const seedOnly = has('--seed-only') || process.env.SEED_ONLY === 'true';
      const websiteActive = !dryRun && isWebsiteIngestEnabled();
      let websiteChain: Promise<void> = Promise.resolve();
      let websiteImmediatePushed = 0;
      let websiteErrors = 0;
      const report = await runScan(config, db, {
        dryRun,
        seedOnly,
        send: !has('--no-send') && !seedOnly,
        sendBaseline: config.sendBaseline || has('--send-baseline'),
        modelKeys,
        onTokensRefreshed,
        onCheckpoint,
        onBatchPersisted: (_count, dedupKeys) => {
          if (!websiteActive || !dedupKeys?.length) return;
          // Serialized non-blocking chain: runs concurrently with scan & Matrix delivery.
          websiteChain = websiteChain.then(async () => {
            const r = await pushPersistedKeysToWebsite(db, dedupKeys);
            websiteImmediatePushed += r.pushed;
            websiteErrors += r.failedBatches;
          }).catch(() => { websiteErrors++; });
        }
      });
      await websiteChain;
      let websiteReconciled = 0;
      let websiteSweepMs = 0;
      if (websiteActive) {
        const sweep = await reconcileWebsiteFromDb(db, { maxDurationMs: 35_000, batchSize: 200, maxBatches: 15 });
        websiteReconciled = sweep.pushed;
        websiteSweepMs = sweep.durationMs;
        websiteErrors += sweep.failedBatches;
      }
      await checkpointPush(true);
      if (report.baseline) {
        console.log(`قاعدة أولية: تم حفظ ${report.summary.newAds} إعلاناً مطابقاً في SQLite بدون إرسال جماعي.`);
        console.log('الإعلانات الجديدة فقط هي التي ستُرسل إلى الغرفة في الدورات التالية.');
      }
      console.log(JSON.stringify(report.summary, null, 2));
      console.log(`أخطاء المصادر/الإرسال: ${report.errors.length}`);
      for (const error of report.errors.slice(0, 12)) console.log('  !', error);
      console.log(
        `METRIC scan_wall_ms=${Date.now() - t0} opensooq_ms=${report.stageDurationsMs.opensooqMs} ` +
          `dooz_ms=${report.stageDurationsMs.doozMs} persist_ms=${report.stageDurationsMs.persistMs} ` +
          `send_ms=${report.stageDurationsMs.sendMs} new_ads=${report.summary.newAds} sent=${report.summary.sent} ` +
          `event_ids_count=${report.eventIds.length} timeline_verified_count=${report.eventIds.filter(e => e.timelineVerified).length} ` +
          `auth_failed=${report.authFailed ? 1 : 0}`
      );
      console.log('REJECTED_JSON=' + JSON.stringify(report.rejectedByReason));
      console.log('SOURCE_METRICS_JSON=' + JSON.stringify(report.sourceMetrics));
      console.log('EVENT_IDS_JSON=' + JSON.stringify(report.eventIds));
      if (websiteActive) {
        console.log(
          `METRIC website_immediate_pushed=${websiteImmediatePushed} website_reconciled_pushed=${websiteReconciled} ` +
            `website_reconcile_ms=${websiteSweepMs} website_failed_batches=${websiteErrors}`
        );
      }
      if (dryRun) {
        for (const item of report.matchedListings.slice(0, 10)) {
          console.log('  ✓', formatMatrixMessage(item).replace(/\n/g, ' | '));
        }
      }
      if (report.authFailed && !has('--no-send')) {
        console.error('Matrix auth/permanent failure during scan delivery — failing workflow.');
        process.exitCode = 1;
      }
      return;
    }

    // Default: continuous scheduled operation (single-process overlap protection).
    console.log(`CAR RADAR JORDAN BOT بدأ | الفاصل ${config.scanIntervalMinutes} دقيقة | القاعدة ${config.dbPath}`);
    const scheduler = new ScanScheduler(config, db, { onTokensRefreshed, onCheckpoint });
    const shutdown = (): void => {
      console.log('إيقاف البوت...');
      scheduler.stop();
      db.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    await scheduler.start();
  } finally {
    if (isOneShot) {
      try {
        db.close();
      } catch {
        // already closed
      }
    }
  }
}

await main();
