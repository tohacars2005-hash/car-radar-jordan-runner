import { TARGET_MODELS, type AppConfig } from './config.js';
import { RadarDatabase, type ListingRow } from './db.js';
import { classifyListing, formatMatrixMessage, toMatchedListing } from './matching.js';
import {
  buildTestMessage,
  getMatrixRefreshConfig,
  inspectRoom,
  isValidRoomId,
  isValidRoomAlias,
  joinRoom,
  refreshMatrixAccessToken,
  sendTextMessage,
  verifyEventInRoom,
  whoami
} from './matrix.js';
import { fetchDoozCreatedOnMs, fetchDoozModel } from './sources/dooz.js';
import { fetchOpenSooqModel } from './sources/opensooq.js';
import { buildOpenSooqAnchors, isFreshOpenSooqListing } from './freshness.js';
import type { MatchedListing, RawListing, ScanRunSummary, SourceFetchResult, SourceName, TargetModel } from './types.js';

export interface ScanOptions {
  /** Limit diagnostics to specific model keys; default all 26. */
  modelKeys?: string[];
  /** Fetch real ads without inserting into DB or sending to Matrix. */
  dryRun?: boolean;
  /** Send messages even if dryRun is false; default true when token configured. */
  send?: boolean;
  /** Send all currently listed baseline ads on a fresh DB (default: seed silently). */
  sendBaseline?: boolean;
  /** Store discovered ads silently (should_notify=0) without sending. */
  seedOnly?: boolean;
  /** Called after each non-empty batch of new listings is committed to SQLite. */
  onBatchPersisted?: (inserted: number, dedupKeys?: string[]) => void | Promise<void>;
  /** Called when Matrix OAuth refresh rotates tokens (persist/checkpoint immediately). */
  onTokensRefreshed?: (accessToken?: string) => void | Promise<void>;
  /** Best-effort checkpoint hook after sends (throttled by caller). */
  onCheckpoint?: () => void | Promise<void>;
}

export interface EventIdRecord {
  dedupKey: string;
  eventId: string;
  timelineVerified?: boolean;
}

export type RejectedReasonKey =
  | 'year_out_of_range'
  | 'price_out_of_range'
  | 'excluded_or_model_mismatch'
  | 'not_fresh'
  | 'duplicate';

export type RejectedByReason = Record<RejectedReasonKey, number>;

export interface SourceAggregateMetric {
  okModels: number;
  totalModels: number;
  failedModels: number;
  raw: number;
  rawCards: number;
  durationMsSum: number;
  partialErrorsCount: number;
}

export interface ScanReport {
  summary: ScanRunSummary;
  results: SourceFetchResult[];
  errors: string[];
  sentMessages: Array<{ canonicalName: string; source: SourceName; url: string }>;
  matchedListings: MatchedListing[];
  baseline: boolean;
  rejectedByReason: RejectedByReason;
  stageDurationsMs: { totalMs: number; opensooqMs: number; doozMs: number; persistMs: number; sendMs: number };
  eventIds: EventIdRecord[];
  authFailed: boolean;
  sourceMetrics: Record<string, SourceAggregateMetric>;
}

/** Bounded concurrency so we never hammer a source. */
async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let index = 0;
  const runners = Array.from({ length: Math.min(limit, Math.max(1, items.length)) }, async () => {
    while (index < items.length) {
      const current = index++;
      out[current] = await worker(items[current]!, current);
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
  const started = Date.now();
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
      durationMs: Date.now() - started,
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

export interface PendingDeliveryOptions {
  /** Default false: retry pending ads immediately (urgent queue). */
  respectBackoff?: boolean;
  /** Default false: Level B room-timeline verification after send. */
  verifyTimeline?: boolean;
  onTokensRefreshed?: (accessToken?: string) => void | Promise<void>;
  onCheckpoint?: () => void | Promise<void>;
}

export interface PendingDeliveryReport {
  attempted: number;
  sent: number;
  failures: string[];
  remaining: number;
  sentMessages: Array<{ canonicalName: string; source: SourceName; url: string }>;
  authFailed: boolean;
  eventIds: EventIdRecord[];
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
 * - Uses a stable per-ad Matrix txnId (idempotent across crashes/retries).
 * - Marks each ad sent IMMEDIATELY after a non-empty event_id, before any timeline check.
 * - On OAuth auth failure (M_UNKNOWN_TOKEN / M_MISSING_TOKEN / 401), attempts ONE token refresh
 *   (using bot_state refresh token, which always wins over env), persists rotated tokens, retries once.
 * - On persistent auth / M_FORBIDDEN failure: pauses the queue safely (ads stay pending), sets authFailed=true.
 * - Transient failures get backoff recorded for the in-scan loop while default callers retry immediately.
 */
export async function sendPendingListings(
  config: AppConfig,
  db: RadarDatabase,
  limit = 120,
  options: PendingDeliveryOptions = {}
): Promise<PendingDeliveryReport> {
  const failures: string[] = [];
  const sentMessages: PendingDeliveryReport['sentMessages'] = [];
  const eventIds: EventIdRecord[] = [];
  let sent = 0;
  let attempted = 0;
  let authFailed = false;
  const cfg: AppConfig = { ...config };
  const respectBackoff = options.respectBackoff === true;
  const verifyTimeline = options.verifyTimeline === true;

  // Hard kill-switch: test / no-send runs must never send or refresh tokens, even when bot_state has tokens.
  if (process.env.MATRIX_SEND_DISABLED === '1') {
    return { attempted: 0, sent: 0, failures: [], remaining: db.getStats().pending, sentMessages, authFailed: false, eventIds };
  }

  if (!cfg.botToken) {
    const savedAccess = db.getState('matrix_access_token');
    if (savedAccess) cfg.botToken = savedAccess;
  }
  if (!cfg.botToken && getMatrixRefreshConfig(db).refreshToken) {
    const refreshed = await refreshMatrixAccessToken(cfg, db);
    if (refreshed.accessToken) {
      cfg.botToken = refreshed.accessToken;
      await options.onTokensRefreshed?.(refreshed.accessToken);
    }
  }
  if (!cfg.botToken) {
    return { attempted: 0, sent: 0, failures: [], remaining: db.getStats().pending, sentMessages, authFailed: false, eventIds };
  }

  const pending = uniqueByDedupKey(
    db.getUnsent(Math.max(limit, 200), { respectBackoff }).map(pendingRowToListing)
  ).slice(0, limit);

  let refreshTried = false;
  for (const listing of pending) {
    attempted++;
    const txnId = db.ensureSendTxnId(listing.dedupKey);
    const body = formatMatrixMessage(listing);
    let response: Awaited<ReturnType<typeof sendTextMessage>>;
    try {
      response = await sendTextMessage(cfg, body, txnId);
      if (
        !response.ok &&
        (response.kind === 'auth' || response.errcode === 'M_UNKNOWN_TOKEN' || response.errcode === 'M_MISSING_TOKEN') &&
        !refreshTried
      ) {
        refreshTried = true;
        const refreshed = await refreshMatrixAccessToken(cfg, db);
        if (refreshed.accessToken) {
          cfg.botToken = refreshed.accessToken;
          config.botToken = refreshed.accessToken;
          await options.onTokensRefreshed?.(refreshed.accessToken);
          response = await sendTextMessage(cfg, body, txnId);
        } else if (refreshed.error) {
          response = { ...response, error: `${response.error ?? 'auth failed'} | refresh: ${refreshed.error}` };
        }
      }
    } catch (error) {
      response = { ok: false, error: error instanceof Error ? error.message : String(error), kind: 'transient' };
    }

    if (response.ok && response.eventId && response.eventId.trim()) {
      const eventId = response.eventId.trim();
      // Persist BEFORE anything else (timeline verification / checkpoint push).
      db.markSent(listing.dedupKey, eventId);
      sent++;
      sentMessages.push({ canonicalName: listing.canonicalName, source: listing.source, url: listing.url });
      const rec: EventIdRecord = { dedupKey: listing.dedupKey, eventId };
      eventIds.push(rec);
      if (verifyTimeline) {
        try {
          const v = await verifyEventInRoom(cfg, eventId, body, listing.url);
          rec.timelineVerified = v.verified;
          if (v.verified) db.setTimelineVerified(listing.dedupKey);
        } catch {
          rec.timelineVerified = false;
        }
      }
      try {
        await options.onCheckpoint?.();
      } catch {
        // Checkpoint push is best-effort; sent_at is already committed in SQLite.
      }
      continue;
    }

    const msg = response.error ?? 'فشل الإرسال';
    failures.push(`Matrix/${listing.dedupKey}: ${msg}`);
    const isAuthFailure =
      response.kind === 'auth' ||
      response.kind === 'permanent' ||
      response.errcode === 'M_UNKNOWN_TOKEN' ||
      response.errcode === 'M_MISSING_TOKEN' ||
      response.errcode === 'M_FORBIDDEN';
    db.recordSendFailure(listing.dedupKey, msg, { backoff: !isAuthFailure });
    if (isAuthFailure) {
      // Pause queue safely: remaining ads stay pending and are never dropped.
      authFailed = true;
      break;
    }
  }

  return {
    attempted,
    sent,
    failures,
    remaining: db.getStats().pending,
    sentMessages,
    authFailed,
    eventIds
  };
}

/** Full scan: 26 exact models × 2 sources, per-batch persist+deliver, SQLite dedup, Matrix delivery. */
export async function runScan(config: AppConfig, db: RadarDatabase, options: ScanOptions = {}): Promise<ScanReport> {
  const startedAt = new Date().toISOString();
  const nowMs = Date.now();
  const scanStart = Date.now();
  const seedOnly = options.seedOnly === true;
  const models = options.modelKeys?.length
    ? TARGET_MODELS.filter(m => options.modelKeys!.includes(m.key))
    : [...TARGET_MODELS];

  // Baseline is computed once before any inserts so a fresh DB seeds silently and consistently.
  const baseline =
    seedOnly || (!options.dryRun && db.getStats().total === 0 && options.sendBaseline !== true);
  const shouldSend = options.send !== false && !options.dryRun && !baseline;

  type Job = { model: TargetModel; source: SourceName };
  const jobs: Job[] = models.flatMap(model => [
    { model, source: 'opensooq' as const },
    { model, source: 'dooz' as const }
  ]);

  const results: SourceFetchResult[] = new Array(jobs.length);
  let opensooqMs = 0;
  let doozMs = 0;
  let persistMs = 0;
  let sendMs = 0;
  let newAds = 0;
  let sent = 0;
  let authFailed = false;
  const sentMessages: ScanReport['sentMessages'] = [];
  const sendErrors: string[] = [];
  const eventIds: EventIdRecord[] = [];
  const rejectedByReason: RejectedByReason = {
    year_out_of_range: 0,
    price_out_of_range: 0,
    excluded_or_model_mismatch: 0,
    not_fresh: 0,
    duplicate: 0
  };
  const byModel = new Map<string, Set<SourceName>>();
  const rawByModel = new Map<string, number>();
  const seen = new Map<string, MatchedListing>();
  const matchedListings: MatchedListing[] = [];
  const osFrontier = { id: options.dryRun ? 0 : db.getOpenSooqMaxExternalId() };
  const osListingsForAnchors: RawListing[] = [];

  // Serialize deliveries so early batch delivery and final drain never overlap.
  let deliveryChain: Promise<void> = Promise.resolve();
  let firstDeliveryAt: number | null = null;

  const runDelivery = async (respectBackoff: boolean, limit: number): Promise<void> => {
    if (authFailed) return;
    const t0 = Date.now();
    const delivery = await sendPendingListings(config, db, limit, {
      respectBackoff,
      verifyTimeline: true,
      onTokensRefreshed: async accessToken => {
        if (accessToken) config.botToken = accessToken;
        await options.onTokensRefreshed?.(accessToken);
      },
      onCheckpoint: options.onCheckpoint
    });
    sendMs += Date.now() - t0;
    sent += delivery.sent;
    sendErrors.push(...delivery.failures);
    sentMessages.push(...delivery.sentMessages);
    eventIds.push(...delivery.eventIds);
    if (delivery.authFailed) authFailed = true;
  };

  const enqueueEarlyDelivery = (): void => {
    if (!shouldSend || authFailed) return;
    if (firstDeliveryAt === null) firstDeliveryAt = Date.now();
    deliveryChain = deliveryChain.then(() => runDelivery(true, 120)).catch(error => {
      sendErrors.push(`delivery: ${error instanceof Error ? error.message : String(error)}`);
    });
  };

  const processBatch = async (result: SourceFetchResult): Promise<void> => {
    if (options.dryRun) {
      for (const l of result.listings) {
        rawByModel.set(result.modelKey, (rawByModel.get(result.modelKey) ?? 0) + 1);
        const model = result.success ? classifyListing(l) : null;
        if (!model) continue;
        const m = toMatchedListing(l, model);
        if (seen.has(m.dedupKey)) continue;
        seen.set(m.dedupKey, m);
        matchedListings.push(m);
        if (!byModel.has(model.key)) byModel.set(model.key, new Set());
        byModel.get(model.key)!.add(l.source);
      }
      return;
    }
    if (!result.success) return;

    const p0 = Date.now();
    rawByModel.set(result.modelKey, (rawByModel.get(result.modelKey) ?? 0) + result.listings.length);
    if (result.source === 'opensooq') {
      osListingsForAnchors.push(...result.listings);
      for (const l of result.listings) {
        const n = Number(l.externalId);
        if (Number.isFinite(n) && n > osFrontier.id) osFrontier.id = n;
      }
    }

    const batchMatched: MatchedListing[] = [];
    for (const l of result.listings) {
      const model = classifyListing(l);
      if (!model) {
        if (l.year !== 0 && (l.year < 2015 || l.year > 2027)) rejectedByReason.year_out_of_range++;
        else if (l.priceJod === null || l.priceJod < 0 || l.priceJod > 100_000) rejectedByReason.price_out_of_range++;
        else rejectedByReason.excluded_or_model_mismatch++;
        continue;
      }
      const matched = toMatchedListing(l, model);
      if (seen.has(matched.dedupKey)) {
        rejectedByReason.duplicate++;
        continue;
      }
      seen.set(matched.dedupKey, matched);
      matchedListings.push(matched);
      batchMatched.push(matched);
      if (!byModel.has(model.key)) byModel.set(model.key, new Set());
      byModel.get(model.key)!.add(l.source);
    }

    if (batchMatched.length === 0) {
      persistMs += Date.now() - p0;
      return;
    }

    // Dooz freshness only for unknown matched candidates lacking reliable list timestamp.
    const doozFreshMap = new Map<string, boolean>();
    if (!baseline) {
      const doozCandidates = batchMatched.filter(l => l.source === 'dooz' && Boolean(l.sourceSlug) && !db.isKnown(l));
      const checks = await mapWithConcurrency(doozCandidates, 6, async l => {
        const createdMs = await fetchDoozCreatedOnMs(l.sourceSlug!, Math.min(config.requestTimeoutMs, 10000));
        if (createdMs === null) return { key: l.dedupKey, fresh: false };
        const ageMs = Date.now() - createdMs;
        return { key: l.dedupKey, fresh: ageMs <= 24 * 3600_000 && ageMs >= -15 * 60_000 };
      });
      for (const c of checks) doozFreshMap.set(c.key, c.fresh);
    }

    let batchNew = 0;
    const insertedKeys: string[] = [];
    db.runInTransaction(() => {
      for (const listing of batchMatched) {
        let shouldNotify = false;
        if (!baseline) {
          if (listing.source === 'opensooq') {
            shouldNotify = isFreshOpenSooqListing(listing, [], nowMs, 24, osFrontier.id);
          } else {
            shouldNotify = !db.isKnown(listing) && doozFreshMap.get(listing.dedupKey) === true;
          }
        }
        const inserted = db.insertListing(listing, shouldNotify);
        if (inserted) {
          batchNew++;
          insertedKeys.push(listing.dedupKey);
          if (!shouldNotify) rejectedByReason.not_fresh++;
        } else {
          rejectedByReason.duplicate++;
        }
      }
    });
    persistMs += Date.now() - p0;
    newAds += batchNew;

    if (batchNew > 0) {
      try {
        // Fire-and-forget observer: never delay Matrix early delivery or other scan workers.
        void Promise.resolve(options.onBatchPersisted?.(batchNew, insertedKeys)).catch(() => undefined);
      } catch {
        // Non-fatal observer hook.
      }
      // Deliver newly persisted ads immediately without waiting for remaining jobs or git push.
      enqueueEarlyDelivery();
    }
  };

  await mapWithConcurrency<Job, void>(jobs, 4, async (job, idx) => {
    const result = await fetchSource(job.source, job.model, config);
    results[idx] = result;
    if (result.source === 'opensooq') opensooqMs += result.durationMs;
    else doozMs += result.durationMs;
    await processBatch(result);
  });

  // Wait for all early deliveries to finish, then do one final drain of remaining pending ads.
  await deliveryChain;
  if (shouldSend) {
    await runDelivery(false, 200);
  }

  const sourceMetrics: ScanReport['sourceMetrics'] = {};
  for (const source of ['opensooq', 'dooz'] as const) {
    const sourceResults = results.filter(r => r && r.source === source);
    const okResults = sourceResults.filter(r => r.success);
    const okCount = okResults.length;
    const count = sourceResults.reduce((sum, r) => sum + (r?.listings.length ?? 0), 0);
    const rawCardsSum = sourceResults.reduce((sum, r) => sum + (r?.rawCards ?? r?.listings.length ?? 0), 0);
    const partialErrorsCount = sourceResults.reduce((sum, r) => sum + (r?.partialErrors?.length ?? 0), 0);
    const firstFailed = sourceResults.find(r => !r.success);
    const failingWithStatus = sourceResults.find(r => !r.success && r.statusCode !== undefined);
    const okWithStatus = okResults.find(r => r.statusCode !== undefined);
    sourceMetrics[source] = {
      okModels: okCount,
      totalModels: sourceResults.length,
      failedModels: sourceResults.length - okCount,
      raw: count,
      rawCards: rawCardsSum,
      durationMsSum: source === 'opensooq' ? opensooqMs : doozMs,
      partialErrorsCount
    };
    if (!options.dryRun) {
      db.recordSourceResult(
        source,
        okCount > 0,
        count,
        okCount > 0 ? (okWithStatus?.statusCode ?? 200) : failingWithStatus?.statusCode,
        okCount > 0 ? undefined : firstFailed?.error
      );
    }
  }

  const rawFetched = results.reduce((sum, r) => sum + (r?.listings.length ?? 0), 0);
  const sourceErrors = results
    .filter(r => r && !r.success)
    .map(r => `${r.source}/${r.modelKey}: ${r.error ?? 'فشل غير معروف'}`);

  const finishedAt = new Date().toISOString();
  const summary: ScanRunSummary = {
    startedAt,
    finishedAt,
    rawFetched,
    matched: matchedListings.length,
    newAds,
    sent,
    sendFailures: sendErrors.length,
    sourceFailures: sourceErrors.length
  };
  const stageDurationsMs = {
    totalMs: Date.now() - scanStart,
    opensooqMs,
    doozMs,
    persistMs,
    sendMs
  };
  const osAnchors = buildOpenSooqAnchors(osListingsForAnchors, nowMs);

  if (!options.dryRun) {
    db.recordScanRun(summary, {
      baseline,
      seedOnly,
      osFrontierId: osFrontier.id,
      osAnchors: osAnchors.length,
      perModelRaw: Object.fromEntries(rawByModel),
      perModelSources: Object.fromEntries([...byModel].map(([k, v]) => [k, [...v]])),
      sourceErrors,
      sendErrors,
      rejectedByReason,
      stageDurationsMs,
      sourceMetrics,
      authFailed,
      eventIds,
      partialSourceErrors: results
        .filter(r => r && r.partialErrors?.length)
        .map(r => ({ source: r.source, modelKey: r.modelKey, errors: r.partialErrors }))
    });
  }

  return {
    summary,
    results,
    errors: [...sourceErrors, ...sendErrors],
    sentMessages,
    matchedListings,
    baseline,
    rejectedByReason,
    stageDurationsMs,
    eventIds,
    authFailed,
    sourceMetrics
  };
}

/** Steps shown when credentials or room invitation are missing (never includes secrets). */
export const MATRIX_SETUP_HINTS = [
  `1) الإعداد المعتمد حالياً يستخدم حساب ${configRecipient()} مباشرة (لا حاجة لإنشاء حساب جديد).`,
  '2) عند انتهاء صلاحية رمز Matrix، يقوم البوت تلقائياً بتجديده عبر MATRIX_REFRESH_TOKEN وMATRIX_OIDC_CLIENT_ID ويحفظ التوكن المُدوَّر في bot_state داخل قاعدة SQLite الخاصة (لا تضع التوكن في الكود أو Git).',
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
  lines.push('✅ تمت قراءة MATRIX_BOT_TOKEN من البيئة بأمان (القيمة مخفية)');

  const me = await whoami(config);
  if (me.error || !me.userId) return fail(`فشل الاتصال أو الرمز غير صالح: ${me.error ?? 'لا يوجد userId'}`);
  lines.push(`✅ الاتصال ناجح | حساب البوت: ${me.userId}`);
  if (me.userId === config.recipient) {
    lines.push(`✅ التوكن يعود لحساب الاستقبال المعتمد ${config.recipient} (لا حاجة لحساب جديد).`);
  }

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
