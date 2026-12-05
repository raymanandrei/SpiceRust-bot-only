// SSE client over fetch streaming: header auth, parser, reconnect with backoff + jitter,
// local budget below the server's 12 reconnects/min, watchdog (no event for N ms -> reconnect).
// The parser only dispatches; decisions are done asynchronously by the bot.
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export class SseClient {
  constructor({ url, apiKey, onEvent, onOpen = () => {}, onDrop = () => {}, log = null, watchdogMs = 20000 }) {
    Object.assign(this, { url: url.replace(/\/$/, '') + '/stream', apiKey, onEvent, onOpen, onDrop, log, watchdogMs });
    this.stopped = false; this.lastEventAt = 0; this.opens = []; this.connected = false; this.replacedCount = 0;
  }

  start() { this.loop(); this.watchdog = setInterval(() => this.checkWatchdog(), 2000); }
  stop() { this.stopped = true; clearInterval(this.watchdog); this.ctrl?.abort(); }

  checkWatchdog() {
    if (this.connected && Date.now() - this.lastEventAt > this.watchdogMs) {
      this.log?.warn('sse.watchdog', { silentMs: Date.now() - this.lastEventAt });
      this.ctrl?.abort();
    }
  }

  async loop() {
    let attempt = 0;
    while (!this.stopped) {
      // budget: <= 10 opens per rolling minute (server allows 12)
      const now = Date.now();
      this.opens = this.opens.filter(t => now - t < 60000);
      if (this.opens.length >= 10) { await sleep(60000 - (now - this.opens[0]) + 50); continue; }
      this.opens.push(Date.now());
      const t0 = Date.now();
      try {
        await this.connectOnce();
      } catch (e) {
        if (!this.stopped) this.log?.warn('sse.error', { err: String(e?.message ?? e) });
      }
      this.connected = false;
      if (this.stopped) break;
      this.onDrop();
      attempt = Date.now() - t0 > 30000 ? 0 : attempt + 1;
      const backoff = Math.min(5000, 200 * 2 ** Math.min(attempt, 5)) + Math.random() * 250;
      await sleep(backoff);
    }
  }

  async connectOnce() {
    this.ctrl = new AbortController();
    const res = await fetch(this.url, { headers: { 'X-Api-Key': this.apiKey, Accept: 'text/event-stream' }, signal: this.ctrl.signal });
    if (!res.ok) { const body = await res.text().catch(() => ''); throw new Error(`stream HTTP ${res.status} ${body.slice(0, 120)}`); }
    this.connected = true; this.lastEventAt = Date.now();
    this.log?.info('sse.open', {});
    this.onOpen();
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + (buf[idx] === '\r' ? 4 : 2));
        this.dispatch(frame);
      }
    }
    this.log?.warn('sse.closed', {});
  }

  dispatch(frame) {
    let event = 'message'; const data = [];
    for (const line of frame.split(/\r?\n/)) {
      if (line.startsWith(':')) continue;
      const i = line.indexOf(':');
      const field = i < 0 ? line : line.slice(0, i);
      let value = i < 0 ? '' : line.slice(i + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value; else if (field === 'data') data.push(value);
    }
    this.lastEventAt = Date.now();
    if (!data.length) return;
    let parsed;
    try { parsed = JSON.parse(data.join('\n')); } catch { parsed = data.join('\n'); }
    try { this.onEvent(event, parsed, Date.now()); } catch (e) { this.log?.error('sse.handler', { event, err: String(e?.stack ?? e) }); }
  }
}
