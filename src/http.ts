const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  retries?: number;
  backoffMs?: number;
  /** Never retry these statuses — anti-bot/rate-limit responses must be respected. */
  noRetryStatuses?: number[];
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isRetryable(status: number): boolean {
  return status === 408 || status === 425 || status >= 500;
}

function retryAfterMs(response: Response, capMs = 30_000): number | null {
  const raw = response.headers.get('retry-after');
  if (!raw) return null;
  const secs = Number(raw.trim());
  if (Number.isFinite(secs) && secs >= 0) return Math.min(capMs, secs * 1000);
  const when = Date.parse(raw);
  if (Number.isFinite(when)) return Math.min(capMs, Math.max(0, when - Date.now()));
  return null;
}

/** Fetch with bounded per-attempt timeout and conservative exponential backoff retries. */
export async function fetchWithTimeout(url: string, options: RequestOptions = {}): Promise<Response> {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = 20000,
    retries = 1,
    backoffMs = 800,
    noRetryStatuses = [401, 403, 404, 429]
  } = options;

  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let retryAfter: number | null = null;
    try {
      const response = await fetch(url, {
        method,
        body,
        signal: controller.signal,
        headers: { 'User-Agent': DEFAULT_UA, 'Accept-Language': 'ar-JO,ar;q=0.9,en;q=0.8', ...headers }
      });
      if (noRetryStatuses.includes(response.status) || !isRetryable(response.status) || attempt === retries) {
        return response;
      }
      retryAfter = retryAfterMs(response);
      // Drain body so the socket can be reused.
      await response.arrayBuffer().catch(() => undefined);
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
      if (attempt === retries) throw error;
    } finally {
      clearTimeout(timer);
    }
    const expBackoff = Math.min(15_000, backoffMs * 2 ** attempt);
    await sleep(retryAfter !== null ? Math.max(expBackoff, retryAfter) : expBackoff);
  }
  throw lastError instanceof Error ? lastError : new Error('فشل الاتصال بالمصدر');
}

/** Reads response text with an independent timeout so stalled bodies cannot hang a scan. */
export async function readTextWithTimeout(response: Response, timeoutMs = 20000): Promise<string> {
  const textPromise = response.text();
  textPromise.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      textPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('انتهت مهلة قراءة جسم الاستجابة')), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function readJson<T = unknown>(response: Response, timeoutMs = 20000): Promise<T> {
  const text = await readTextWithTimeout(response, timeoutMs);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error('استجابة المصدر ليست JSON صالحاً');
  }
}

export function stripHtml(value: string): string {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&#x0?27;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeDigits(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/[٠-٩]/g, d => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, d => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));
}

export function parseNumeric(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const cleaned = normalizeDigits(value).replace(/,/g, '').replace(/[^\d.]/g, '');
  if (!cleaned) return null;
  const parsed = Number.parseFloat(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseYear(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const digits = normalizeDigits(value).match(/\b(19\d{2}|20\d{2})\b/);
  if (!digits) return 0;
  const year = Number.parseInt(digits[1]!, 10);
  return year >= 1980 && year <= 2027 ? year : 0;
}
