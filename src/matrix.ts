import { createHash } from 'node:crypto';
import { fetchWithTimeout, readJson } from './http.js';
import type { AppConfig } from './config.js';
import type { RadarDatabase } from './db.js';

interface MatrixError {
  errcode?: string;
  error?: string;
  retry_after_ms?: number;
}

export type MatrixSendKind = 'auth' | 'rate_limited' | 'transient' | 'permanent' | 'invalid_input';

export interface MatrixSendResult {
  ok: boolean;
  eventId?: string;
  error?: string;
  errcode?: string;
  status?: number;
  kind?: MatrixSendKind;
}

/** Accepts both classic `!id:server` and modern opaque `!id` room IDs. */
export function isValidRoomId(value: string): boolean {
  return /^![A-Za-z0-9._~=-]{10,255}(?::[A-Za-z0-9.-]+(?::\d+)?)?$/.test(value);
}

export function isValidRoomAlias(value: string): boolean {
  return /^#[A-Za-z0-9._~=-]+:[A-Za-z0-9.-]+(?::\d+)?$/.test(value);
}

export function isValidUserId(value: string): boolean {
  return /^@[A-Za-z0-9._~=-]+:[A-Za-z0-9.-]+(?::\d+)?$/.test(value);
}

function redact(value: string, token: string): string {
  if (!token) return value;
  return value.split(token).join('[REDACTED]');
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Minimum spacing between Matrix message sends (respects homeserver rate limits). */
let lastSendAt = 0;

function sendIntervalMs(): number {
  const raw = Number(process.env.MATRIX_SEND_INTERVAL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 4000;
}

async function paceSends(): Promise<void> {
  const interval = sendIntervalMs();
  if (interval <= 0) return;
  const wait = lastSendAt + interval - Date.now();
  if (wait > 0) await sleep(wait);
  lastSendAt = Date.now();
}

export interface EnvTokenSeed {
  MATRIX_BOT_TOKEN?: string;
  MATRIX_REFRESH_TOKEN?: string;
  MATRIX_OIDC_CLIENT_ID?: string;
  MATRIX_TOKEN_ENDPOINT?: string;
  MATRIX_SEND_DISABLED?: string;
}

/**
 * Single-rotator seeding with explicit secret-rotation support:
 * - Unchanged MATRIX_REFRESH_TOKEN secret NEVER overwrites a rotated bot_state refresh token
 *   (matched via non-reversible SHA-256 fingerprint of the env secret, never logged).
 * - If an operator changes the GitHub MATRIX_REFRESH_TOKEN secret (recovery from revoked/lost
 *   token family), the new secret re-seeds bot_state once so stale DB credentials never mask it.
 * - A bot_state access token overrides env MATRIX_BOT_TOKEN only when its expiry is explicitly
 *   known and still >30s in the future (tokens with unknown expiry never mask a fresh secret).
 */
export function seedBotStateTokens(
  db: RadarDatabase,
  env: EnvTokenSeed = process.env
): { botToken: string; refreshReSeeded: boolean } {
  const setIfChanged = (k: string, v: string): void => {
    if (db.getState(k) !== v) db.setState(k, v);
  };

  const envRefresh = (env.MATRIX_REFRESH_TOKEN || '').trim();
  let refreshReSeeded = false;
  if (envRefresh) {
    const fp = createHash('sha256').update(envRefresh).digest('hex').slice(0, 24);
    const storedFp = db.getState('matrix_refresh_token_env_fp') || '';
    const dbRt = db.getState('matrix_refresh_token') || '';
    if (!dbRt || storedFp === fp) {
      if (!dbRt) {
        setIfChanged('matrix_refresh_token', envRefresh);
        setIfChanged('matrix_refresh_token_env_fp', fp);
      }
    } else if (!storedFp) {
      // Legacy pre-fingerprint state: record fingerprint only if env already matches DB token.
      if (dbRt === envRefresh) setIfChanged('matrix_refresh_token_env_fp', fp);
    } else {
      // Operator explicitly rotated the GitHub secret -> re-seed bot_state once.
      setIfChanged('matrix_refresh_token', envRefresh);
      setIfChanged('matrix_refresh_token_env_fp', fp);
      refreshReSeeded = true;
    }
  }
  if (env.MATRIX_OIDC_CLIENT_ID && !db.getState('matrix_oidc_client_id')) {
    setIfChanged('matrix_oidc_client_id', env.MATRIX_OIDC_CLIENT_ID);
  }
  if (!db.getState('matrix_oidc_client_id')) {
    setIfChanged('matrix_oidc_client_id', '01MB0DE8G1RPZW28TAY7D0KVV7');
  }
  if (!db.getState('matrix_token_endpoint')) {
    setIfChanged('matrix_token_endpoint', env.MATRIX_TOKEN_ENDPOINT || 'https://account.matrix.org/oauth2/token');
  }

  if (env.MATRIX_SEND_DISABLED === '1') return { botToken: '', refreshReSeeded };

  const envAccess = (env.MATRIX_BOT_TOKEN || '').trim();
  if (refreshReSeeded && envAccess) return { botToken: envAccess, refreshReSeeded };

  const savedAccess = db.getState('matrix_access_token') || '';
  const exp = Number(db.getState('matrix_access_expires_at') || '0');
  if (savedAccess && Number.isFinite(exp) && exp > Date.now() + 30_000) {
    return { botToken: savedAccess, refreshReSeeded };
  }
  if (envAccess) return { botToken: envAccess, refreshReSeeded };
  return { botToken: savedAccess, refreshReSeeded };
}

/** DB bot_state ALWAYS wins over env secret (MAS rotates refresh tokens on every use). */
export function getMatrixRefreshConfig(db?: RadarDatabase): { refreshToken?: string; clientId?: string; tokenEndpoint?: string } {
  const refreshToken = db?.getState('matrix_refresh_token') || process.env.MATRIX_REFRESH_TOKEN || undefined;
  const clientId = db?.getState('matrix_oidc_client_id') || process.env.MATRIX_OIDC_CLIENT_ID || undefined;
  const tokenEndpoint = db?.getState('matrix_token_endpoint') || process.env.MATRIX_TOKEN_ENDPOINT || 'https://account.matrix.org/oauth2/token';
  return { refreshToken: refreshToken || undefined, clientId: clientId || undefined, tokenEndpoint };
}

export async function refreshMatrixAccessToken(
  config: AppConfig,
  db?: RadarDatabase
): Promise<{ accessToken?: string; error?: string; status?: number; oauthError?: string }> {
  const { refreshToken, clientId, tokenEndpoint } = getMatrixRefreshConfig(db);
  if (!refreshToken || !clientId || !tokenEndpoint) return { error: 'لا يوجد refresh token صالح مضبوط', status: 0, oauthError: 'missing_refresh_token' };
  try {
    const body = new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken });
    const res = await fetchWithTimeout(tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
      timeoutMs: 15000,
      retries: 1,
      noRetryStatuses: [400, 401, 403, 429]
    });
    const data = await readJson<any>(res, 15000).catch(() => ({}));
    if (!res.ok || !data?.access_token) {
      return {
        error: `فشل تحديث توكن Matrix (HTTP ${res.status}${data?.error ? ` ${String(data.error)}` : ''})`,
        status: res.status,
        oauthError: data?.error ? String(data.error) : undefined
      };
    }
    const nextToken = String(data.access_token);
    const nextRefresh = data.refresh_token ? String(data.refresh_token) : refreshToken;
    if (db) {
      db.setState('matrix_access_token', nextToken);
      db.setState('matrix_refresh_token', nextRefresh);
      db.setState('matrix_oidc_client_id', clientId);
      db.setState('matrix_token_endpoint', tokenEndpoint);
      if (data.expires_in) db.setState('matrix_access_expires_at', String(Date.now() + Number(data.expires_in) * 1000));
    }
    return { accessToken: nextToken, status: res.status };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { error: redact(msg, refreshToken), status: 0 };
  }
}

async function matrixRequest<T>(
  config: AppConfig,
  path: string,
  init: { method?: 'GET' | 'POST' | 'PUT'; body?: unknown; timeoutMs?: number } = {}
): Promise<{ status: number; data: T; error?: string; errcode?: string; retryAfterMs?: number }> {
  if (!config.botToken) {
    return { status: 0, data: undefined as T, error: 'MATRIX_BOT_TOKEN غير مضبوط' };
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.botToken}`,
    Accept: 'application/json'
  };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';

  let response: Response;
  try {
    response = await fetchWithTimeout(`${config.homeserver}${path}`, {
      method: init.method ?? 'GET',
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      timeoutMs: init.timeoutMs ?? 15000,
      retries: 1,
      noRetryStatuses: [400, 401, 403, 404, 429]
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { status: 0, data: undefined as T, error: redact(msg, config.botToken) };
  }

  let text = '';
  try {
    text = await response.text();
  } catch (error) {
    return { status: response.status, data: undefined as T, error: redact(error instanceof Error ? error.message : String(error), config.botToken) };
  }
  let data: T & MatrixError;
  try {
    data = JSON.parse(text) as T & MatrixError;
  } catch {
    return {
      status: response.status,
      data: undefined as T,
      error: redact(`استجابة غير JSON من Matrix (HTTP ${response.status})`, config.botToken)
    };
  }
  if (!response.ok) {
    return {
      status: response.status,
      data,
      errcode: data?.errcode,
      retryAfterMs: data?.retry_after_ms,
      error: redact(`Matrix HTTP ${response.status} ${data?.errcode ?? ''}: ${data?.error ?? ''}`.trim(), config.botToken)
    };
  }
  return { status: response.status, data };
}

/** Returns the bot's own Matrix user ID (verifies the token). */
export async function whoami(config: AppConfig): Promise<{ userId?: string; error?: string }> {
  const res = await matrixRequest<{ user_id?: string }>(config, '/_matrix/client/v3/account/whoami');
  return { userId: res.data?.user_id, error: res.error };
}

/** Checks whether the bot has joined the target room and whether the recipient is present. */
export async function inspectRoom(config: AppConfig): Promise<{
  joined: boolean;
  recipientInRoom?: boolean;
  memberCount?: number;
  error?: string;
  errcode?: string;
}> {
  if (!isValidRoomId(config.roomId) && !isValidRoomAlias(config.roomId)) {
    return { joined: false, error: `صيغة معرّف الغرفة غير صالحة: ${config.roomId}` };
  }
  const res = await matrixRequest<{ joined?: Record<string, unknown>; joined_members?: Record<string, unknown> }>(
    config,
    `/_matrix/client/v3/rooms/${encodeURIComponent(config.roomId)}/joined_members`
  );
  if (res.error) return { joined: false, error: res.error, errcode: res.errcode };
  const members = Object.keys(res.data?.joined ?? res.data?.joined_members ?? {});
  return {
    joined: true,
    memberCount: members.length,
    recipientInRoom: members.includes(config.recipient)
  };
}

/** Joins a room by ID or alias; requires a prior invite for private rooms. */
export async function joinRoom(config: AppConfig): Promise<{ joined: boolean; roomId?: string; error?: string }> {
  const target = config.roomId;
  if (!isValidRoomId(target) && !isValidRoomAlias(target)) {
    return { joined: false, error: 'معرّف الغرفة غير صالح' };
  }
  const res = await matrixRequest<{ room_id?: string }>(
    config,
    `/_matrix/client/v3/join/${encodeURIComponent(target)}`,
    { method: 'POST', body: {} }
  );
  if (res.error) {
    const hint =
      res.errcode === 'M_FORBIDDEN'
        ? ' — يجب دعوة حساب البوت إلى غرفة CAR RADAR JORDAN أولاً من حساب @naser.toha:matrix.org'
        : '';
    return { joined: false, error: res.error + hint };
  }
  return { joined: true, roomId: res.data?.room_id };
}

/**
 * Sends a plain text message (no images, no media).
 * - `txnId` (when provided) is stable per listing so retries after crash/timeout/429 are idempotent in Matrix.
 * - Never marks ok=true without a non-empty `event_id`.
 * - Does NOT query the timeline here (verification is a separate explicit function).
 */
export async function sendTextMessage(
  config: AppConfig,
  body: string,
  txnId?: string
): Promise<MatrixSendResult> {
  if (!isValidRoomId(config.roomId) && !isValidRoomAlias(config.roomId)) {
    return { ok: false, error: 'معرّف الغرفة غير صالح — تحقق من MATRIX_ROOM_ID', kind: 'invalid_input' };
  }
  const effectiveTxn = txnId && txnId.trim()
    ? encodeURIComponent(txnId.trim())
    : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  const path = `/_matrix/client/v3/rooms/${encodeURIComponent(config.roomId)}/send/m.room.message/${effectiveTxn}`;

  for (let attempt = 0; attempt <= 3; attempt++) {
    await paceSends();
    const res = await matrixRequest<{ event_id?: string }>(config, path, {
      method: 'PUT',
      body: { msgtype: 'm.text', body }
    });
    if (res.status === 429 || res.errcode === 'M_LIMIT_EXCEEDED') {
      if (attempt === 3) return { ok: false, error: res.error, errcode: res.errcode, status: res.status, kind: 'rate_limited' };
      const wait = Math.min(30000, Math.max(1000, Number(res.retryAfterMs) || 5000));
      await sleep(wait);
      continue;
    }
    if (res.error) {
      let kind: MatrixSendKind = 'transient';
      if (!config.botToken || res.status === 401 || res.errcode === 'M_UNKNOWN_TOKEN' || res.errcode === 'M_MISSING_TOKEN') {
        kind = 'auth';
      } else if (res.status === 403 || res.errcode === 'M_FORBIDDEN') {
        kind = 'permanent';
      } else if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        kind = res.errcode === 'M_UNKNOWN' ? 'transient' : 'invalid_input';
      }
      return { ok: false, error: res.error, errcode: res.errcode, status: res.status, kind };
    }
    const eventId = res.data?.event_id;
    if (typeof eventId === 'string' && eventId.trim()) {
      return { ok: true, eventId, status: res.status };
    }
    return { ok: false, error: 'Matrix HTTP 200 بدون event_id صالح — لم يُعتبر مرسلاً', status: res.status, kind: 'transient' };
  }
  return { ok: false, error: 'Matrix حدّ المعدل: تعذّر الإرسال بعد إعادة المحاولة', kind: 'rate_limited', status: 429 };
}

/**
 * Level B delivery verification: checks the event actually exists in the target room timeline
 * and matches expected content/URL. Never called inside sendTextMessage.
 */
export async function verifyEventInRoom(
  config: AppConfig,
  eventId: string,
  expectedBody?: string,
  expectedUrl?: string
): Promise<{ verified: boolean; status?: number; error?: string }> {
  if (!eventId || !eventId.trim()) return { verified: false, error: 'empty event_id' };
  const res = await matrixRequest<{ event_id?: string; type?: string; content?: { body?: unknown } }>(
    config,
    `/_matrix/client/v3/rooms/${encodeURIComponent(config.roomId)}/event/${encodeURIComponent(eventId)}`,
    { timeoutMs: 10000 }
  );
  if (res.error) return { verified: false, status: res.status, error: res.error };
  const ev = res.data;
  const body = ev?.content?.body;
  const bodyOk =
    typeof body === 'string' &&
    (expectedBody !== undefined
      ? body === expectedBody
      : expectedUrl
        ? body.includes(expectedUrl)
        : true);
  const verified = Boolean(ev && ev.type === 'm.room.message' && bodyOk && (ev.event_id === undefined || ev.event_id === eventId));
  return { verified, status: res.status, error: verified ? undefined : 'event missing or content mismatch' };
}

export function buildTestMessage(config: AppConfig): string {
  return `CAR RADAR JORDAN BOT — اختبار اتصال ✅\nالغرفة: ${config.roomId}\nالمصدران: OpenSooq + Dooz\nحساب الاستقبال: ${config.recipient}`;
}
