// REST client: X-Api-Key header, timeouts, 429/Retry-After, latency measurement.
// POST results that are uncertain (network error / timeout) are NOT retried:
// the caller reconciles from the next `contracts` SSE event instead.
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export class Api {
  constructor({ url, apiKey, timeoutMs = 4000, log = null }) {
    this.url = url.replace(/\/$/, ''); this.key = apiKey; this.timeoutMs = timeoutMs; this.log = log;
    this.stats = { requests: 0, errors4xx: 0, errors5xx: 0, netErrors: 0, rateLimited: 0 };
    this.recent4xx = []; // timestamps of unexpected 4xx for invariant I6
  }

  async request(method, path, body, { timeoutMs = this.timeoutMs, retry429 = true, expected = [] } = {}) {
    const t0 = performance.now();
    this.stats.requests++;
    let res;
    try {
      res = await fetch(this.url + path, {
        method,
        headers: { 'X-Api-Key': this.key, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      this.stats.netErrors++;
      const ms = performance.now() - t0;
      this.log?.warn('http.neterr', { method, path, err: String(e?.name ?? e), ms: Math.round(ms) });
      return { ok: false, status: 0, body: null, code: 'NETWORK', uncertain: method !== 'GET', ms, sentAt: t0 };
    }
    const ms = performance.now() - t0;
    let data = null;
    const text = await res.text().catch(() => '');
    if (text) { try { data = JSON.parse(text); } catch { data = text; } }
    const out = { ok: res.ok, status: res.status, body: data, code: data?.code ?? null, ms, sentAt: t0 };
    if (res.status === 429) {
      this.stats.rateLimited++;
      const retryMs = Number(data?.retryAfterMs) || (Number(res.headers.get('retry-after')) || 1) * 1000;
      out.retryAfterMs = retryMs;
      if (retry429 && data?.code !== 'BID_RATE_LIMITED' && data?.code !== 'CONTRACT_LIMIT') {
        this.log?.warn('http.429', { method, path, retryMs });
        await sleep(retryMs);
        return this.request(method, path, body, { timeoutMs, retry429: false, expected });
      }
    } else if (res.status >= 500) this.stats.errors5xx++;
    else if (res.status >= 400 && !expected.includes(out.code) && !expected.includes(res.status)) {
      this.stats.errors4xx++; this.recent4xx.push(Date.now());
      this.log?.warn('http.4xx', { method, path, status: res.status, code: out.code, body: typeof data === 'object' ? data : String(data).slice(0, 200) });
    }
    // server-side state hints (GAME_RESET/WRONG_PHASE -> refresh state; 403 -> not on roster / classified)
    if (out.code && this.onCode && (res.status === 409 || res.status === 403)) { try { this.onCode(out.code, res.status, data); } catch {} }
    return out;
  }
  get(path, opts) { return this.request('GET', path, undefined, opts); }
  post(path, body, opts) { return this.request('POST', path, body, opts); }
  put(path, body, opts) { return this.request('PUT', path, body, opts); }
  del(path, opts) { return this.request('DELETE', path, undefined, opts); }

  // RTT probe on a warm keep-alive connection (LOBBY step 2)
  async measureRtt(n = 10) {
    const xs = [];
    for (let i = 0; i < n; i++) { const r = await this.get('/health', { timeoutMs: 2000 }); if (r.status === 200 || r.status === 404) xs.push(r.ms); }
    xs.sort((a, b) => a - b);
    return { min: xs[0] ?? 100, med: xs[Math.floor(xs.length / 2)] ?? 150, n: xs.length };
  }
}
