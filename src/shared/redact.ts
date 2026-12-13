// Credential redaction for everything that is persisted (raw captures, diagnostics, manifests).
//
// The exporter never writes the session access token, cookies or Authorization headers anywhere.
// Server responses can still embed short-lived bearer capabilities, e.g.
//   - signed download URLs (estuary `sig=`, Azure SAS `sig=`, S3 `X-Amz-Signature=`)
//   - Deep Research `tool_response_metadata.websocket_url` with a `verify=` token
// Those are redacted in place (the URL structure is kept so the reference stays meaningful),
// and every redaction is recorded so the archive documents exactly what was changed.

export const REDACTED = '[REDACTED]';

const SECRET_QUERY_PARAMS = new Set([
  'sig', 'signature', 'verify', 'token', 'access_token', 'id_token', 'refresh_token', 'auth', 'key',
  'x-amz-signature', 'x-amz-security-token', 'x-amz-credential', 'x-goog-signature', 'x-goog-credential',
  'policy', 'key-pair-id', 'sp_sig', 'jwt', 'session', 'sessiontoken', 'code',
]);

const SECRET_KEYS = new Set([
  'accesstoken', 'access_token', 'refreshtoken', 'refresh_token', 'idtoken', 'id_token', 'sessiontoken', 'session_token',
  'authorization', 'x-authorization', 'cookie', 'set-cookie', 'password', 'client_secret', 'api_key', 'apikey', 'bearer',
  'turnstile_token', 'proof_token', 'sentinel_token', 'chat_requirements_token',
]);

export interface RedactionRecord { path: string; kind: 'key' | 'url-param' | 'bearer'; detail: string }

export function redactUrl(url: string, rec?: (detail: string) => void): string {
  if (!/^(https?|wss?):\/\//i.test(url) && !url.startsWith('/')) return url;
  let u: URL;
  try { u = new URL(url, 'https://chatgpt.com'); } catch { return url; }
  let changed = false;
  for (const k of [...u.searchParams.keys()]) {
    if (SECRET_QUERY_PARAMS.has(k.toLowerCase()) && u.searchParams.get(k) !== REDACTED) {
      u.searchParams.set(k, REDACTED);
      changed = true;
      rec?.(k);
    }
  }
  if (!changed) return url;
  const out = u.toString();
  // keep relative URLs relative
  return url.startsWith('/') ? out.replace(/^https:\/\/chatgpt\.com/, '') : out;
}

const URL_IN_TEXT = /(?:https?|wss?):\/\/[^\s"'<>()\]]+/gi;
const BEARER_IN_TEXT = /\b(Bearer\s+)[A-Za-z0-9\-._~+/]{20,}=*/g;
const JWT_IN_TEXT = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;

export function redactString(s: string, rec?: (kind: RedactionRecord['kind'], detail: string) => void): string {
  let out = s;
  if (out.includes('://')) {
    out = out.replace(URL_IN_TEXT, (m) => redactUrl(m, (k) => rec?.('url-param', k)));
  }
  if (/Bearer\s/.test(out)) out = out.replace(BEARER_IN_TEXT, (_m, p1) => { rec?.('bearer', 'Bearer token'); return p1 + REDACTED; });
  if (out.includes('eyJ')) out = out.replace(JWT_IN_TEXT, () => { rec?.('bearer', 'JWT'); return REDACTED; });
  return out;
}

/**
 * Returns a redacted deep copy of a JSON value plus a log of redactions.
 * Strings nested inside JSON-encoded strings (e.g. widget_state) are handled too, because
 * URL/JWT patterns are matched textually inside every string value.
 *
 * The `content` of user and assistant messages is copied verbatim: it is the conversation itself
 * (what the user wrote / what ChatGPT answered), not a session secret, and the official ChatGPT
 * data export contains it unchanged. Metadata, tool outputs and everything else is redacted.
 */
export function redactJson<T>(value: T, basePath = ''): { value: T; redactions: RedactionRecord[] } {
  const redactions: RedactionRecord[] = [];
  const visit = (v: unknown, path: string): unknown => {
    if (v && typeof v === 'object' && !Array.isArray(v) && isAuthoredMessage(v as Record<string, unknown>)) {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        const p = path ? `${path}.${k}` : k;
        out[k] = k === 'content' ? structuredClone(x) : visit(x, p);
      }
      return out;
    }
    if (typeof v === 'string') {
      if (!v.includes('://') && !v.includes('Bearer') && !v.includes('eyJ')) return v;
      return redactString(v, (kind, detail) => redactions.push({ path, kind, detail }));
    }
    if (Array.isArray(v)) return v.map((x, i) => visit(x, `${path}[${i}]`));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) {
        const p = path ? `${path}.${k}` : k;
        if (SECRET_KEYS.has(k.toLowerCase()) && x !== null && x !== undefined && x !== '') {
          out[k] = REDACTED;
          redactions.push({ path: p, kind: 'key', detail: k });
        } else {
          out[k] = visit(x, p);
        }
      }
      return out;
    }
    return v;
  };
  return { value: visit(value, basePath) as T, redactions };
}

function isAuthoredMessage(o: Record<string, unknown>): boolean {
  const role = (o.author as any)?.role;
  return 'content' in o && (role === 'user' || role === 'assistant') && typeof o.content === 'object' && o.content !== null;
}

/**
 * Last line of defence before anything is persisted: replaces exact occurrences of known live
 * secrets (the in-memory access token) with [REDACTED]. Returns the count replaced.
 */
export function scrubKnownSecrets(text: string, secrets: (string | null | undefined)[]): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const s of secrets) {
    if (!s || s.length < 16 || !out.includes(s)) continue;
    const parts = out.split(s);
    count += parts.length - 1;
    out = parts.join(REDACTED);
  }
  return { text: out, count };
}

/** Redacts a raw text body (SSE streams, non-JSON responses). */
export function redactText(text: string): { value: string; redactions: RedactionRecord[] } {
  const redactions: RedactionRecord[] = [];
  const value = redactString(text, (kind, detail) => redactions.push({ path: '(text)', kind, detail }));
  return { value, redactions };
}

/** Header allow-list for provenance records: nothing that could carry credentials. */
export function safeResponseHeaders(h: Headers): Record<string, string> {
  const keep = ['content-type', 'content-length', 'content-encoding', 'date', 'last-modified', 'etag', 'x-oai-request-id', 'x-request-id', 'retry-after', 'x-build', 'cf-ray', 'content-disposition', 'x-oai-history-detail-rate-limited'];
  const out: Record<string, string> = {};
  for (const k of keep) { const v = h.get(k); if (v !== null) out[k] = k === 'content-disposition' ? v : redactString(v); }
  return out;
}
