import { fetchWithTimeout, readJson } from './http.js';
import type { AppConfig } from './config.js';
import type { RadarDatabase } from './db.js';

interface MatrixError {
  errcode?: string;
  error?: string;
  retry_after_ms?: number;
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

export function getMatrixRefreshConfig(db?: RadarDatabase): { refreshToken?: string; clientId?: string; tokenEndpoint?: string } {
  const refreshToken = db?.getState('matrix_refresh_token') || process.env.MATRIX_REFRESH_TOKEN || undefined;
  const clientId = db?.getState('matrix_oidc_client_id') || process.env.MATRIX_OIDC_CLIENT_ID || undefined;
  const tokenEndpoint = db?.getState('matrix_token_endpoint') || process.env.MATRIX_TOKEN_ENDPOINT || 'https://account.matrix.org/oauth2/token';
  return { refreshToken: refreshToken || undefined, clientId: clientId || undefined, tokenEndpoint };
}

export async function refreshMatrixAccessToken(config: AppConfig, db?: RadarDatabase): Promise<{ accessToken?: string; error?: string }> {
  const { refreshToken, clientId, tokenEndpoint } = getMatrixRefreshConfig(db);
  if (!refreshToken || !clientId || !tokenEndpoint) return { error: 'لا يوجد refresh token صالح مضبوط' };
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
      return { error: `فشل تحديث توكن Matrix (HTTP ${res.status})` };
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
    return { accessToken: nextToken };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

async function matrixRequest<T>(
  config: AppConfig,
  path: string,
  init: { method?: 'GET' | 'POST' | 'PUT'; body?: unknown } = {}
): Promise<{ status: number; data: T; error?: string; errcode?: string; retryAfterMs?: number }> {
  if (!config.botToken) {
    return { status: 0, data: undefined as T, error: 'MATRIX_BOT_TOKEN غير مضبوط — ضع توكن حساب @naser.toha:matrix.org في .env / Secrets' };
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.botToken}`,
    Accept: 'application/json'
  };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';

  const response = await fetchWithTimeout(`${config.homeserver}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    timeoutMs: 15000,
    retries: 1,
    noRetryStatuses: [400, 401, 403, 404, 429]
  });
  const text = await response.text();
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
      errcode: data.errcode,
      retryAfterMs: data.retry_after_ms,
      error: redact(`Matrix HTTP ${response.status} ${data.errcode ?? ''}: ${data.error ?? ''}`.trim(), config.botToken)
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
 * Spaces consecutive sends and honors `retry_after_ms` from M_LIMIT_EXCEEDED
 * (same transaction ID on retry keeps Matrix idempotency, never double-sends).
 */
export async function sendTextMessage(
  config: AppConfig,
  body: string
): Promise<{ ok: boolean; eventId?: string; error?: string; errcode?: string }> {
  if (!isValidRoomId(config.roomId) && !isValidRoomAlias(config.roomId)) {
    return { ok: false, error: 'معرّف الغرفة غير صالح — تحقق من MATRIX_ROOM_ID' };
  }
  const txnId = `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
  const path = `/_matrix/client/v3/rooms/${encodeURIComponent(config.roomId)}/send/m.room.message/${txnId}`;
  for (let attempt = 0; attempt <= 3; attempt++) {
    await paceSends();
    const res = await matrixRequest<{ event_id?: string }>(config, path, {
      method: 'PUT',
      body: { msgtype: 'm.text', body }
    });
    if (res.status === 429 || res.errcode === 'M_LIMIT_EXCEEDED') {
      if (attempt === 3) return { ok: false, error: res.error, errcode: res.errcode };
      const wait = Math.min(30000, Math.max(1000, Number(res.retryAfterMs) || 5000));
      await sleep(wait);
      continue;
    }
    if (res.error) return { ok: false, error: res.error, errcode: res.errcode };
    return { ok: true, eventId: res.data?.event_id };
  }
  return { ok: false, error: 'Matrix حدّ المعدل: تعذّر الإرسال بعد إعادة المحاولة' };
}

export function buildTestMessage(config: AppConfig): string {
  return `CAR RADAR JORDAN BOT — اختبار اتصال ✅\nالغرفة: ${config.roomId}\nالمصدران: OpenSooq + Dooz\nحساب الاستقبال: ${config.recipient}`;
}