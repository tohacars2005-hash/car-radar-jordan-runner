import { TARGET_MODELS, type AppConfig } from './config.js';
import { RadarDatabase, type ListingRow } from './db.js';
import { classifyListing, formatMatrixMessage, toMatchedListing } from './matching.js';
import { buildTestMessage, inspectRoom, isValidRoomId, isValidRoomAlias, joinRoom, refreshMatrixAccessToken, sendTextMessage, whoami } from './matrix.js';
import { fetchDoozCreatedOnMs, fetchDoozModel } from './sources/dooz.js';
import { fetchOpenSooqModel } from './sources/opensooq.js';
import { buildOpenSooqAnchors, isFreshOpenSooqListing } from './freshness.js';
import type { MatchedListing, RawListing, ScanRunSummary, SourceFetchResult, SourceName, TargetModel } from './types.js';

export interface ScanOptions {
  /** Limit diagnostics to specific model keys; default all 25. */
  modelKeys?: string[];
  /** Fetch real ads without inserting into DB or sending to Matrix. */
  dryRun?: boolean;
  /** Send messages even if dryRun is false; default true when token configured. */
  send?: boolean;
  /** Send all currently listed baseline ads on a fresh DB (default: seed silently). */
  sendBaseline?: boolean;
  /** Store discovered ads silently (should_notify=0) without sending. */
  seedOnly?: boolean;
}

export interface ScanReport {
  summary: ScanRunSummary;
  results: SourceFetchResult[];
  errors: string[];
  sentMessages: Array<{ canonicalName: string; source: SourceName; url: string }>;
  matchedListings: MatchedListing[];
  baseline: boolean;
}

/** Bounded concurrency so we never hammer a source. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      out[current] = await worker(items[current]!);
    }
  });
  await Promise.all(runners);
  return out;
}

async function fetchSource(
  source: SourceName,
  model: TargetModel,
  config: AppConfig
): Promise<SourceFetchResult> {
  try {
    return source === 'opensooq'
      ? await fetchOpenSooqModel(model, config.opensooqMaxPages, config.requestTimeoutMs)
      : await fetchDoozModel(model, config.doozMaxPages, config.requestTimeoutMs);
  } catch (error) {
    return {
      source,
      modelKey: model.key,
      success: false,
      listings: [],
      error: error instanceof Error ? error.message : String(error),
      durationMs: 0,
      pagesFetched: 0
    };
  }
}

/** Keeps the first occurrence of each ad before delivery (prevents double sends). */
export function uniqueByDedupKey<T extends { dedupKey: string }>(items: T[]): T[] {
  const seen = new Map<string, T>();
  for (const item of items) {
    if (!seen.has(item.dedupKey)) seen.set(item.dedupKey, item);
  }
  return [...seen.values()];
}

export interface PendingDeliveryReport {
  attempted: number;
  sent: number;
  failures: string[];
  remaining: number;
  sentMessages: Array<{ canonicalName: string; source: SourceName; url: string }>;
}

function pendingRowToListing(row: ListingRow): MatchedListing {
  return {
    source: row.source as SourceName,
    externalId: row.external_id,
    url: row.url,
    title: row.title,
    make: '',
    model: '',
    year: row.year,
    priceJod: row.price_jod,
    city: row.city ?? undefined,
    identity: row.title,
    structured: '',
    modelKey: row.model_key,
    canonicalName: row.canonical_name,
    dedupKey: row.dedup_key,
    fingerprint: row.fingerprint
  };
}

/**
 * Sends ONLY ads already persisted in SQLite with should_notify = 1 AND sent_at IS NULL.
 * Each ad is marked sent immediately after a successful Matrix response; failures stay
 * pending for retry on a future run. Never fetches sources and never inserts ads.
 */
export async function sendPendingListings(
  config: AppConfig,
  db: RadarDatabase,
  limit = 120
): Promise<PendingDeliveryReport> {
  const failures: string[] = [];
  const sentMessages: PendingDeliveryReport['sentMessages'] = [];
  if (!config.botToken) {
    return { attempted: 0, sent: 0, failures: ['MATRIX_BOT_TOKEN غير مضبوط'], remaining: db.getUnsent().length, sentMessages };
  }

  const cfg: AppConfig = { ...config };
  const pending = uniqueByDedupKey(db.getUnsent().map(pendingRowToListing)).slice(0, limit);
  let sent = 0;
  for (const listing of pending) {
    try {
      let response = await sendTextMessage(cfg, formatMatrixMessage(listing));
      if (!response.ok && (response.errcode === 'M_UNKNOWN_TOKEN' || response.errcode === 'M_MISSING_TOKEN')) {
        const refreshed = await refreshMatrixAccessToken(cfg, db);
        if (refreshed.accessToken) {
          cfg.botToken = refreshed.accessToken;
          response = await sendTextMessage(cfg, formatMatrixMessage(listing));
        }
      }
      if (response.ok && response.eventId) {
        db.markSent(listing.dedupKey, response.eventId);
        sent++;
        sentMessages.push({ canonicalName: listing.canonicalName, source: listing.source, url: listing.url });
      } else {
        failures.push(`Matrix/${listing.dedupKey}: ${response.error ?? 'فشل الإرسال'}`);
        if (response.errcode === 'M_UNKNOWN_TOKEN' || response.errcode === 'M_MISSING_TOKEN' || response.error?.includes('M_UNKNOWN_TOKEN') || response.error?.includes('M_MISSING_TOKEN')) break;
      }
    } catch (error) {
      failures.push(`Matrix/${listing.dedupKey}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { attempted: pending.length, sent, failures, remaining: db.getUnsent().length, sentMessages };
}

/** Full scan: 25 exact models × 2 sources, strict matching, SQLite dedup, Matrix delivery. */
export async function runScan(config: AppConfig, db: RadarDatabase, options: ScanOptions = {}): Promise<ScanReport> {
  const startedAt = new Date().toISOString();
  const nowMs = Date.now();
  const seedOnly = options.seedOnly === true;
  const models = options.modelKeys?.length
    ? TARGET_MODELS.filter(m => options.modelKeys!.includes(m.key))
    : [...TARGET_MODELS];

  type Job = { model: TargetModel; source: SourceName };
  const jobs: Job[] = models.flatMap(model => [
    { model, source: 'opensooq' as const },
    { model, source: 'dooz' as const }
  ]);

  const results = await mapWithConcurrency<Job, SourceFetchResult>(jobs, 4, job =>
    fetchSource(job.source, job.model, config)
  );

  // Aggregate per-source health honestly: a source is healthy when at least one model fetch succeeded (HTTP/page-level evidence).
  if (!options.dryRun) {
    for (const source of ['opensooq', 'dooz'] as const) {
      const sourceResults = results.filter(r => r.source === source);
      const okCount = sourceResults.filter(r => r.success).length;
      const count = sourceResults.reduce((sum, r) => sum + r.listings.length, 0);
      const firstFailed = sourceResults.find(r => !r.success);
      db.recordSourceResult(
        source,
        okCount > 0,
        count,
        firstFailed?.statusCode,
        firstFailed?.error
      );
    }
  }

  const rawFetched = results.reduce((sum, r) => sum + r.listings.length, 0);
  const errors = results
    .filter(r => !r.success)
    .map(r => `${r.source}/${r.modelKey}: ${r.error ?? 'فشل غير معروف'}`);

  // Build OpenSooq freshness anchors from all valid OpenSooq cards (before filtering to target matches).
  const osAnchors = buildOpenSooqAnchors(
    results.filter(r => r.source === 'opensooq' && r.success).flatMap(r => r.listings),
    nowMs
  );

  // Strict matching & cross-source dedup before any DB write or Matrix send.
  const seen = new Map<string, MatchedListing>();
  const matchedListings: MatchedListing[] = [];
  const byModel = new Map<string, Set<SourceName>>();
  const rawByModel = new Map<string, number>();
  for (const result of results) {
    rawByModel.set(result.modelKey, (rawByModel.get(result.modelKey) ?? 0) + result.listings.length);
    if (!result.success) continue;
    for (const listing of result.listings) {
      const model = classifyListing(listing);
      if (!model) continue;
      const matched = toMatchedListing(listing, model);
      if (seen.has(matched.dedupKey)) continue;
      seen.set(matched.dedupKey, matched);
      matchedListings.push(matched);
      if (!byModel.has(model.key)) byModel.set(model.key, new Set());
      byModel.get(model.key)!.add(listing.source);
    }
  }

  let newAds = 0;
  let sent = 0;
  let sendFailures = 0;
  const sentMessages: ScanReport['sentMessages'] = [];
  const sendErrors: string[] = [];
  const baseline =
    seedOnly || (!options.dryRun && db.getStats().total === 0 && options.sendBaseline !== true);
  const shouldSend = options.send !== false && Boolean(config.botToken) && !options.dryRun && !baseline;

  // For Dooz freshness, only check unknown matched candidates (and only in normal mode).
  const doozFreshMap = new Map<string, boolean>();
  if (!options.dryRun && !baseline) {
    const doozCandidates = matchedListings.filter(l => l.source === 'dooz' && !db.isKnown(l));
    const checks = await mapWithConcurrency(doozCandidates, 6, async (l) => {
      if (!l.sourceSlug) return { key: l.dedupKey, fresh: false };
      const createdMs = await fetchDoozCreatedOnMs(l.sourceSlug, Math.min(config.requestTimeoutMs, 10000));
      if (createdMs === null) return { key: l.dedupKey, fresh: false };
      const ageMs = nowMs - createdMs;
      return { key: l.dedupKey, fresh: ageMs <= 24 * 3600_000 && ageMs >= -15 * 60_000 };
    });
    for (const c of checks) doozFreshMap.set(c.key, c.fresh);
  }

  if (!options.dryRun) {
    for (const listing of matchedListings) {
      let shouldNotify = false;
      if (baseline) {
        shouldNotify = false;
      } else if (listing.source === 'opensooq') {
        shouldNotify = isFreshOpenSooqListing(listing, osAnchors, nowMs, 24);
      } else {
        // Dooz: only notify when CreatedOn is verified fresh; unknown/missing => store silently.
        if (db.isKnown(listing)) {
          shouldNotify = false;
        } else {
          shouldNotify = doozFreshMap.get(listing.dedupKey) === true;
        }
      }
      const inserted = db.insertListing(listing, shouldNotify);
      if (inserted) newAds++;
    }
  }

  if (shouldSend) {
    const delivery = await sendPendingListings(config, db);
    sent = delivery.sent;
    sendFailures = delivery.failures.length;
    sendErrors.push(...delivery.failures);
    sentMessages.push(...delivery.sentMessages);
  }

  const finishedAt = new Date().toISOString();
  const summary: ScanRunSummary = {
    startedAt,
    finishedAt,
    rawFetched,
    matched: matchedListings.length,
    newAds,
    sent,
    sendFailures,
    sourceFailures: errors.length
  };

  if (!options.dryRun) {
    db.recordScanRun(summary, {
      baseline,
      seedOnly,
      osAnchors: osAnchors.length,
      perModelRaw: Object.fromEntries(rawByModel),
      perModelSources: Object.fromEntries([...byModel].map(([k, v]) => [k, [...v]])),
      sourceErrors: errors,
      sendErrors
    });
  }

  return {
    summary,
    results,
    errors: [...errors, ...sendErrors],
    sentMessages,
    matchedListings,
    baseline
  };
}

/** Steps shown when credentials or room invitation are missing (never includes secrets). */
export const MATRIX_SETUP_HINTS = [
  `1) الإعداد المعتمد حالياً يستخدم حساب ${configRecipient()} مباشرة (لا حاجة لإنشاء حساب جديد).`,
  '2) سجّل الدخول إلى Element Web (https://app.element.io): الإعدادات ← Help & About ← Advanced ← Access Token، انسخ التوكن وضعه في MATRIX_BOT_TOKEN داخل ملف .env أو GitHub Secrets (لا تشاركه، لا ترفعه إلى Git، ولا تُسجّل الخروج من هذه الجلسة لأن ذلك يُبطل التوكن).',
  '3) تأكد أن الحساب عضو في غرفة CAR RADAR JORDAN، ثم أعد: npm run test:matrix'
];

function configRecipient(): string {
  return process.env.MATRIX_RECIPIENT || '@naser.toha:matrix.org';
}

/**
 * Read-only/one-message Matrix diagnostic: verifies token, bot identity,
 * room membership and sends a single plain-text test message (no ad data).
 * Never prints or returns the access token.
 */
export async function sendDiagnosticTest(
  config: AppConfig
): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [];
  const fail = (message: string): { ok: boolean; lines: string[] } => {
    lines.push(`❌ ${message}`);
    return { ok: false, lines };
  };

  lines.push('=== اختبار Matrix / Element ===');
  lines.push(`الخادم: ${config.homeserver}`);
  lines.push(`معرف الغرفة: ${config.roomId}`);

  if (!config.botToken) {
    lines.push('❌ MATRIX_BOT_TOKEN غير مضبوط في .env');
    lines.push(...MATRIX_SETUP_HINTS);
    return { ok: false, lines };
  }
  if (!isValidRoomId(config.roomId) && !isValidRoomAlias(config.roomId)) {
    return fail('صيغة MATRIX_ROOM_ID غير صالحة');
  }
  lines.push('✅ تمت قراءة MATRIX_BOT_TOKEN من .env/البيئة بأمان (القيمة مخفية)');

  // 1) Connection + token validity + bot identity.
  const me = await whoami(config);
  if (me.error || !me.userId) return fail(`فشل الاتصال أو الرمز غير صالح: ${me.error ?? 'لا يوجد userId'}`);
  lines.push(`✅ الاتصال ناجح | حساب البوت: ${me.userId}`);
  if (me.userId === config.recipient) {
    lines.push(`✅ التوكن يعود لحساب الاستقبال المعتمد ${config.recipient} (لا حاجة لحساب جديد).`);
  }

  // 2) Room membership (bot + recipient).
  let room = await inspectRoom(config);
  if (!room.joined) {
    const join = await joinRoom(config);
    if (join.joined) {
      lines.push('✅ تم انضمام البوت إلى الغرفة بناءً على الدعوة الموجودة');
      room = await inspectRoom(config);
    }
  }
  if (!room.joined) {
    lines.push(`❌ البوت ليس عضواً في الغرفة: ${room.error ?? 'غير منضم'}`);
    lines.push(...MATRIX_SETUP_HINTS);
    return { ok: false, lines };
  }
  lines.push(
    `✅ عضوية البوت مؤكدة (${room.memberCount ?? '?'} أعضاء) | ` +
      `حساب الاستقبال ${config.recipient} داخل الغرفة: ${room.recipientInRoom ? 'نعم' : 'لا'}`
  );
  if (!room.recipientInRoom) {
    lines.push(`⚠️ تحقق من وجود ${config.recipient} داخل غرفة CAR RADAR JORDAN`);
  }

  // 3) Single plain-text test message (no ads, no images).
  const send = await sendTextMessage(config, buildTestMessage(config));
  if (!send.ok) {
    const hint = send.error?.includes('M_FORBIDDEN')
      ? ' — تأكد من دعوة حساب البوت إلى الغرفة'
      : '';
    return fail(`فشل إرسال رسالة الاختبار: ${send.error}${hint}`);
  }
  lines.push(`✅ تم إرسال رسالة الاختبار بنجاح إلى الغرفة (event_id: ${send.eventId})`);
  lines.push('=== نجح اختبار Matrix — لم تُرسل أي إعلانات ولم تُعدّل قاعدة SQLite ===');
  return { ok: true, lines };
}