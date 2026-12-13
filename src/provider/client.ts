// Authorized ChatGPT request layer.
//
// - Runs inside the chatgpt.com page context (content script), so requests are same-origin
//   and ride on the user's existing session cookies. The access token returned by
//   /api/auth/session is held in memory only and never persisted, logged or exported.
// - Every request goes through a per-bucket scheduler (pacing + concurrency + shared cooldown)
//   that honours Retry-After and the history-detail rate limiter observed on chatgpt.com.
// - Every request produces a provenance record (redacted URL, status, timing, safe headers).

import { sleep, abortError, isAbortError, errorMessage, nowIso, randomId } from '../shared/util.ts';
import { redactUrl, safeResponseHeaders } from '../shared/redact.ts';
import { isAllowedFetchUrl } from '../shared/hosts.ts';

/** The only non-GET requests the exporter may make. Both are reads that ChatGPT exposes as POST. */
const READ_POSTS: { path: string; check?: (body: any) => boolean }[] = [
  { path: '/backend-api/conversations/batch' },
  { path: '/backend-api/ecosystem/call_mcp', check: b => b?.method === 'tools/call' && b?.params?.name === 'get_state' },
];

export class ForbiddenRequestError extends Error {}

/**
 * Enforces the exporter's guarantees for every request in one place: it never modifies account
 * content (GET, plus the two read-only POSTs above) and never contacts hosts other than ChatGPT
 * and OpenAI's file CDNs. Violations throw before anything is sent.
 */
export function assertRequestAllowed(url: string, method: string, body: unknown, origin: string): void {
  let u: URL;
  try { u = new URL(url); } catch { throw new ForbiddenRequestError(`Invalid request URL`); }
  const sameOrigin = u.origin === origin;
  if (!sameOrigin && !isAllowedFetchUrl(u.href)) throw new ForbiddenRequestError(`Refusing request to ${u.host}: not a ChatGPT or OpenAI file host`);
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD') return;
  const rule = sameOrigin && m === 'POST' ? READ_POSTS.find(r => r.path === u.pathname) : undefined;
  if (!rule || (rule.check && !rule.check(body))) throw new ForbiddenRequestError(`Refusing ${m} ${u.pathname}: the exporter only reads`);
}

export type Bucket = 'detail' | 'list' | 'files' | 'binary' | 'research' | 'account' | 'misc';

export interface BucketPolicy { minIntervalMs: number; maxConcurrent: number; maxRetries: number }

export const DEFAULT_POLICIES: Record<Bucket, BucketPolicy> = {
  // Conversation detail endpoints share the server-side "history detail" limiter (429 + retry-after: 20 observed).
  detail: { minIntervalMs: 1200, maxConcurrent: 1, maxRetries: 10 },
  list: { minIntervalMs: 350, maxConcurrent: 1, maxRetries: 8 },
  files: { minIntervalMs: 250, maxConcurrent: 2, maxRetries: 6 },
  binary: { minIntervalMs: 0, maxConcurrent: 3, maxRetries: 5 },
  research: { minIntervalMs: 600, maxConcurrent: 1, maxRetries: 6 },
  account: { minIntervalMs: 400, maxConcurrent: 1, maxRetries: 4 },
  misc: { minIntervalMs: 300, maxConcurrent: 2, maxRetries: 4 },
};

export interface RequestRecord {
  id: string;
  bucket: Bucket;
  method: string;
  url: string; // redacted
  status: number | null;
  ok: boolean;
  started_at: string;
  duration_ms: number;
  attempts: number;
  bytes: number | null;
  response_headers?: Record<string, string>;
  error?: string;
  rate_limited_waits_ms?: number;
}

export interface ClientEvents {
  onRateLimit?(info: { bucket: Bucket; waitMs: number; until: number }): void;
  onRequest?(rec: RequestRecord): void;
  onAuthProblem?(info: { status: number; message: string }): void;
}

export interface ClientOptions {
  /** Workspace account id to send as ChatGPT-Account-Id. `undefined` = derive from `_account` cookie; `null` = personal (no header). */
  accountId?: string | null;
  fetchImpl?: typeof fetch;
  cookieString?: () => string;
  origin?: string;
  policies?: Partial<Record<Bucket, Partial<BucketPolicy>>>;
  events?: ClientEvents;
  /** Upper bound for a single 429 wait before we surface the situation to the caller as a pause. */
  maxSingleWaitMs?: number;
  language?: string;
}

export class HttpError extends Error {
  status: number;
  code?: string;
  body?: string;
  retryAfterMs?: number;
  constructor(status: number, message: string, opts: { code?: string; body?: string; retryAfterMs?: number } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = opts.code;
    this.body = opts.body;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

export interface RequestOptions {
  method?: string;
  body?: unknown;
  bucket?: Bucket;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Statuses that should be returned to the caller instead of retried/thrown. */
  acceptStatuses?: number[];
  /** Skip Authorization header (e.g. for signed estuary/CDN URLs). */
  noAuth?: boolean;
  /** Send same-origin credentials (cookies). Default: true for chatgpt.com URLs. */
  credentials?: RequestCredentials;
  accept?: string;
  /** Override workspace header for this call. */
  accountId?: string | null;
}

export interface Fetched<T> { status: number; data: T; record: RequestRecord; headers: Headers }

class BucketState {
  active = 0;
  lastStart = 0;
  cooldownUntil = 0;
  consecutive429 = 0;
  queue: (() => void)[] = [];
  policy: BucketPolicy;
  constructor(policy: BucketPolicy) { this.policy = policy; }
}

function parseRetryAfter(h: string | null): number | null {
  if (!h) return null;
  const n = Number(h);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const d = Date.parse(h);
  return Number.isNaN(d) ? null : Math.max(0, d - Date.now());
}

function jwtExpiry(token: string): number | null {
  try {
    const payload = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch { return null; }
}

export class ChatGPTClient {
  readonly origin: string;
  private fetchImpl: typeof fetch;
  private cookieString: () => string;
  private token: string | null = null;
  private tokenExpiresAt = 0;
  private tokenPromise: Promise<string> | null = null;
  private buckets = new Map<Bucket, BucketState>();
  private events: ClientEvents;
  private accountIdOpt: string | null | undefined;
  private language: string;
  readonly records: RequestRecord[] = [];
  maxRecords = 5000;
  sessionInfo: { userId?: string; planType?: string; accountId?: string; structure?: string } = {};

  constructor(opts: ClientOptions = {}) {
    this.fetchImpl = opts.fetchImpl ?? ((...a) => fetch(...a));
    this.cookieString = opts.cookieString ?? (() => (typeof document !== 'undefined' ? document.cookie : ''));
    this.origin = opts.origin ?? (typeof location !== 'undefined' ? location.origin : 'https://chatgpt.com');
    this.events = opts.events ?? {};
    this.accountIdOpt = opts.accountId;
    this.language = opts.language ?? (typeof navigator !== 'undefined' ? navigator.language : 'en-US');
    for (const [b, p] of Object.entries(DEFAULT_POLICIES) as [Bucket, BucketPolicy][]) {
      this.buckets.set(b, new BucketState({ ...p, ...(opts.policies?.[b] ?? {}) }));
    }
  }

  setEvents(ev: ClientEvents) { this.events = ev; }

  /** Scales request pacing (1 = default; 2 = twice as slow). Never goes below the defaults' half. */
  setPacing(mult: number) {
    const m = Math.max(0.5, Math.min(10, Number(mult) || 1));
    for (const [b, st] of this.buckets) st.policy = { ...st.policy, minIntervalMs: Math.round(DEFAULT_POLICIES[b].minIntervalMs * m) };
  }

  /** Live secrets held in memory, used only to verify they never reach an exported file. */
  liveSecrets(): string[] { return this.token ? [this.token] : []; }

  /** Workspace id to send; null = personal. */
  get accountId(): string | null {
    if (this.accountIdOpt !== undefined) return this.accountIdOpt;
    const m = this.cookieString().match(/(?:^|;\s*)_account=([^;]+)/);
    const v = m ? decodeURIComponent(m[1]) : null;
    return v && v !== 'personal' ? v : null;
  }

  setAccountId(id: string | null | undefined) { this.accountIdOpt = id; }

  private deviceId(): string | null {
    const m = this.cookieString().match(/(?:^|;\s*)oai-did=([^;]+)/);
    return m ? decodeURIComponent(m[1]) : null;
  }

  // ---------------- auth ----------------

  async getToken(force = false): Promise<string> {
    if (!force && this.token && Date.now() < this.tokenExpiresAt - 60_000) return this.token;
    if (this.tokenPromise) return this.tokenPromise;
    this.tokenPromise = (async () => {
      const res = await this.fetchImpl(`${this.origin}/api/auth/session`, { credentials: 'include', cache: 'no-store' });
      if (!res.ok) throw new HttpError(res.status, `Session request failed (${res.status})`);
      const s = await res.json().catch(() => null) as any;
      if (!s?.accessToken) {
        this.events.onAuthProblem?.({ status: 401, message: 'Not signed in to ChatGPT (no access token in session).' });
        throw new HttpError(401, 'Not signed in to ChatGPT (no access token in session).', { code: 'not_signed_in' });
      }
      this.token = s.accessToken as string;
      const exp = jwtExpiry(this.token) ?? (s.expires ? Date.parse(s.expires) : NaN);
      this.tokenExpiresAt = Number.isFinite(exp) ? exp : Date.now() + 10 * 60_000;
      this.sessionInfo = { userId: s.user?.id, planType: s.account?.planType, accountId: s.account?.id, structure: s.account?.structure };
      return this.token;
    })().finally(() => { this.tokenPromise = null; });
    return this.tokenPromise;
  }

  private async authHeaders(opts: RequestOptions): Promise<Record<string, string>> {
    const h: Record<string, string> = {};
    if (!opts.noAuth) h['Authorization'] = `Bearer ${await this.getToken()}`;
    const acct = opts.accountId !== undefined ? opts.accountId : this.accountId;
    if (acct && !opts.noAuth) h['ChatGPT-Account-Id'] = acct;
    const did = this.deviceId();
    if (did && !opts.noAuth) h['oai-device-id'] = did;
    if (!opts.noAuth) h['oai-language'] = this.language;
    return h;
  }

  // ---------------- scheduling ----------------

  private bucket(b: Bucket): BucketState { return this.buckets.get(b)!; }

  /** Current cooldown state of all buckets, for UI display. */
  cooldowns(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [k, s] of this.buckets) if (s.cooldownUntil > Date.now()) out[k] = s.cooldownUntil;
    return out;
  }

  private async acquire(b: Bucket, signal?: AbortSignal): Promise<() => void> {
    const st = this.bucket(b);
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      const now = Date.now();
      if (st.cooldownUntil > now) { await sleep(Math.min(st.cooldownUntil - now, 5000), signal); continue; }
      if (st.active >= st.policy.maxConcurrent) {
        await new Promise<void>(r => st.queue.push(r));
        continue;
      }
      const wait = st.lastStart + st.policy.minIntervalMs - now;
      if (wait > 0) { await sleep(wait, signal); continue; }
      st.active++;
      st.lastStart = Date.now();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        st.active--;
        st.queue.shift()?.();
      };
    }
  }

  private noteRateLimit(b: Bucket, retryAfterMs: number | null): number {
    const st = this.bucket(b);
    st.consecutive429++;
    // Server hint wins; without a hint use a minutes-scale backoff (observed: limiter can stay hot for minutes).
    const fallback = Math.min(300_000, 20_000 * 2 ** Math.min(4, st.consecutive429 - 1));
    const wait = Math.max(retryAfterMs ?? 0, retryAfterMs == null ? fallback : 0) + Math.floor(Math.random() * 750);
    st.cooldownUntil = Math.max(st.cooldownUntil, Date.now() + wait);
    // Slow the bucket down adaptively after repeated 429s.
    st.policy = { ...st.policy, minIntervalMs: Math.min(10_000, Math.round(st.policy.minIntervalMs * 1.5 + 250)) };
    this.events.onRateLimit?.({ bucket: b, waitMs: wait, until: st.cooldownUntil });
    return wait;
  }

  private noteSuccess(b: Bucket) {
    const st = this.bucket(b);
    if (st.consecutive429 > 0) st.consecutive429 = Math.max(0, st.consecutive429 - 1);
  }

  // ---------------- core request ----------------

  resolveUrl(pathOrUrl: string): string {
    if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
    if (pathOrUrl.startsWith('/backend-api/') || pathOrUrl.startsWith('/public-api/') || pathOrUrl.startsWith('/api/')) return this.origin + pathOrUrl;
    return `${this.origin}/backend-api${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
  }

  private isSameOrigin(url: string): boolean {
    try { return new URL(url).origin === this.origin; } catch { return false; }
  }

  /**
   * Performs a request with scheduling, retries and provenance. Returns the Response (body unread)
   * plus the record. Non-accepted error statuses throw HttpError.
   */
  async raw(pathOrUrl: string, opts: RequestOptions = {}): Promise<{ res: Response; record: RequestRecord }> {
    const url = this.resolveUrl(pathOrUrl);
    const bucket = opts.bucket ?? 'misc';
    const method = opts.method ?? (opts.body !== undefined ? 'POST' : 'GET');
    assertRequestAllowed(url, method, opts.body, this.origin);
    const record: RequestRecord = {
      id: randomId('req_'), bucket, method, url: redactUrl(url), status: null, ok: false,
      started_at: nowIso(), duration_ms: 0, attempts: 0, bytes: null,
    };
    const t0 = Date.now();
    let refreshedAuth = false;
    let waited = 0;
    const policy = () => this.bucket(bucket).policy;
    for (let attempt = 1; ; attempt++) {
      record.attempts = attempt;
      const release = await this.acquire(bucket, opts.signal);
      const ctl = new AbortController();
      const onAbort = () => ctl.abort(opts.signal?.reason);
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      const timeout = setTimeout(() => ctl.abort(new Error(`Request timed out after ${opts.timeoutMs ?? 90_000} ms`)), opts.timeoutMs ?? 90_000);
      let res: Response | null = null;
      let netErr: unknown = null;
      try {
        const sameOrigin = this.isSameOrigin(url);
        const headers: Record<string, string> = { ...(sameOrigin && !opts.noAuth ? await this.authHeaders(opts) : {}), ...(opts.headers ?? {}) };
        if (opts.accept) headers['Accept'] = opts.accept;
        let body: BodyInit | undefined;
        if (opts.body !== undefined) {
          if (typeof opts.body === 'string' || opts.body instanceof Blob || opts.body instanceof ArrayBuffer) body = opts.body as BodyInit;
          else { body = JSON.stringify(opts.body); headers['Content-Type'] = 'application/json'; }
        }
        res = await this.fetchImpl(url, {
          method, headers, body, signal: ctl.signal,
          credentials: opts.credentials ?? (sameOrigin ? 'include' : 'omit'),
          referrerPolicy: sameOrigin ? 'strict-origin-when-cross-origin' : 'no-referrer',
          cache: 'no-store',
        });
      } catch (e) {
        netErr = e;
      } finally {
        clearTimeout(timeout);
        opts.signal?.removeEventListener('abort', onAbort);
        release();
      }

      if (opts.signal?.aborted) throw abortError(opts.signal);
      if (res?.redirected && !this.isSameOrigin(res.url) && !isAllowedFetchUrl(res.url)) {
        try { await res.body?.cancel(); } catch { /* ignore */ }
        throw new ForbiddenRequestError(`Refusing a redirect to ${new URL(res.url).host}: not a ChatGPT or OpenAI file host`);
      }

      if (netErr || !res) {
        record.error = errorMessage(netErr);
        if (attempt > policy().maxRetries) { this.finish(record, t0, waited); throw netErr instanceof Error ? netErr : new Error(String(netErr)); }
        const backoff = Math.min(60_000, 1000 * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5);
        waited += backoff;
        await sleep(backoff, opts.signal);
        continue;
      }

      record.status = res.status;
      record.response_headers = safeResponseHeaders(res.headers);

      if (res.status === 429) {
        const ra = parseRetryAfter(res.headers.get('retry-after') ?? res.headers.get('x-oai-history-initial-retry-after'));
        await res.body?.cancel().catch(() => {});
        if (attempt > policy().maxRetries) {
          this.finish(record, t0, waited);
          throw new HttpError(429, 'Rate limited by ChatGPT; retries exhausted', { retryAfterMs: ra ?? undefined });
        }
        const w = this.noteRateLimit(bucket, ra);
        waited += w;
        continue; // acquire() waits for the cooldown
      }

      if (res.status === 401 && !opts.noAuth && !refreshedAuth && this.isSameOrigin(url)) {
        await res.body?.cancel().catch(() => {});
        refreshedAuth = true;
        await this.getToken(true);
        continue;
      }

      if (res.status >= 500 && res.status !== 501 && !opts.acceptStatuses?.includes(res.status)) {
        await res.body?.cancel().catch(() => {});
        if (attempt > Math.min(5, policy().maxRetries)) {
          this.finish(record, t0, waited);
          throw new HttpError(res.status, `Server error ${res.status}`);
        }
        const backoff = Math.min(60_000, 1500 * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5);
        waited += backoff;
        await sleep(backoff, opts.signal);
        continue;
      }

      this.noteSuccess(bucket);
      record.ok = res.ok;
      if (!res.ok && !opts.acceptStatuses?.includes(res.status)) {
        const body = await res.text().catch(() => '');
        let code: string | undefined;
        let msg = `HTTP ${res.status}`;
        try {
          const j = JSON.parse(body);
          code = j?.detail?.code ?? j?.code ?? j?.error?.code;
          msg = j?.detail?.message ?? (typeof j?.detail === 'string' ? j.detail : null) ?? j?.message ?? msg;
        } catch { /* not json */ }
        record.error = `${res.status} ${code ?? ''} ${msg}`.trim();
        this.finish(record, t0, waited);
        if (res.status === 401 || res.status === 403) this.events.onAuthProblem?.({ status: res.status, message: msg });
        throw new HttpError(res.status, msg, { code, body: body.slice(0, 2000) });
      }
      this.finish(record, t0, waited);
      return { res, record };
    }
  }

  private finish(record: RequestRecord, t0: number, waited: number) {
    record.duration_ms = Date.now() - t0;
    if (waited) record.rate_limited_waits_ms = Math.round(waited);
    this.records.push(record);
    if (this.records.length > this.maxRecords) this.records.splice(0, this.records.length - this.maxRecords);
    this.events.onRequest?.(record);
  }

  async json<T = any>(pathOrUrl: string, opts: RequestOptions = {}): Promise<Fetched<T> & { text: string }> {
    const { res, record } = await this.raw(pathOrUrl, opts);
    const text = await res.text();
    record.bytes = text.length;
    let data: T;
    try { data = (text ? JSON.parse(text) : null) as T; }
    catch { throw new HttpError(res.status, `Expected JSON from ${record.url}, got ${res.headers.get('content-type') ?? 'unknown'} (${text.length} bytes)`, { body: text.slice(0, 500) }); }
    return { status: res.status, data, record, headers: res.headers, text };
  }

  async text(pathOrUrl: string, opts: RequestOptions = {}): Promise<Fetched<string>> {
    const { res, record } = await this.raw(pathOrUrl, opts);
    const text = await res.text();
    record.bytes = text.length;
    return { status: res.status, data: text, record, headers: res.headers };
  }

  /**
   * Reads a Server-Sent-Events body with an overall deadline and an inactivity timeout so a
   * stream that never closes cannot hang an export. Returns the raw text read so far and whether it completed.
   */
  async sse(pathOrUrl: string, opts: RequestOptions & { idleTimeoutMs?: number; deadlineMs?: number } = {}): Promise<{ text: string; complete: boolean; status: number; record: RequestRecord }> {
    const deadline = opts.deadlineMs ?? 120_000;
    const { res, record } = await this.raw(pathOrUrl, { ...opts, accept: 'text/event-stream', timeoutMs: deadline + 5000 });
    if (!res.body) { const t = await res.text(); return { text: t, complete: true, status: res.status, record }; }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let text = '';
    let complete = false;
    const start = Date.now();
    try {
      for (;;) {
        const idle = opts.idleTimeoutMs ?? 30_000;
        const remaining = deadline - (Date.now() - start);
        if (remaining <= 0) break;
        const r = await Promise.race([
          reader.read(),
          new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), Math.min(idle, remaining))),
        ]);
        if (r === 'timeout') break;
        if (r.done) { complete = true; break; }
        text += dec.decode(r.value, { stream: true });
        if (/\ndata:\s*\[DONE\]\s*(\n|$)/.test(text.slice(-200))) { complete = true; break; }
      }
    } finally {
      reader.cancel().catch(() => {});
    }
    record.bytes = text.length;
    return { text, complete, status: res.status, record };
  }

  /** Downloads bytes. For signed estuary/CDN URLs pass noAuth. */
  async bytes(pathOrUrl: string, opts: RequestOptions = {}): Promise<Fetched<Uint8Array> & { contentType: string | null }> {
    const { res, record } = await this.raw(pathOrUrl, { bucket: 'binary', timeoutMs: 15 * 60_000, ...opts });
    const buf = new Uint8Array(await res.arrayBuffer());
    record.bytes = buf.byteLength;
    return { status: res.status, data: buf, record, headers: res.headers, contentType: res.headers.get('content-type') };
  }
}

export function isRateLimitError(e: unknown): boolean { return e instanceof HttpError && e.status === 429; }
export function isAuthError(e: unknown): boolean { return e instanceof HttpError && (e.status === 401 || e.code === 'not_signed_in'); }
export { isAbortError };
