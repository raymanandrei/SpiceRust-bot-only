// JSONL decision/event log (source for V4 report and the pitch) + concise console output.
import { mkdirSync, createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from './config.mjs';

const LEVELS = { debug: 10, info: 20, warn: 30, alert: 40, error: 50, silent: 99 };

export class Logger {
  constructor({ dir = 'runs', name = null, console: level = 'info', file = true } = {}) {
    this.level = LEVELS[level] ?? 20;
    this.counts = {};
    this.listeners = [];
    this.dir = dir; this.name = name ?? 'simun';
    if (file) this.open();
  }
  open(suffix = '') {
    const d = join(ROOT, this.dir); mkdirSync(d, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    this.path = join(d, `${this.name}${suffix}-${stamp}.jsonl`);
    this.stream = createWriteStream(this.path, { flags: 'a' });
    this.stream.on('error', () => {}); // a disk/log problem must never crash the bot
  }
  /** New file per game (competition rounds), so V4 reports never mix games. */
  rotate(suffix) {
    if (!this.stream) return;
    const old = this.stream; this.open(suffix); old.end();
    this.write('info', 'log.rotate', { path: this.path });
  }
  write(level, type, data = {}) {
    this.counts[type] = (this.counts[type] ?? 0) + 1;
    const rec = { t: Date.now(), level, type, ...data };
    if (this.stream && !this.stream.writableEnded) this.stream.write(JSON.stringify(rec) + '\n'); // late async records after close() are dropped, never thrown
    for (const l of this.listeners) l(rec);
    if ((LEVELS[level] ?? 20) >= this.level) {
      const msg = data.msg ?? '';
      const rest = { ...data }; delete rest.msg;
      const tail = Object.keys(rest).length ? ' ' + JSON.stringify(rest) : '';
      const line = `[${new Date().toISOString().slice(11, 23)}] ${level.toUpperCase().padEnd(5)} ${type} ${msg}${tail}`;
      (level === 'error' || level === 'alert') ? console.error(line) : console.log(line.length > 400 ? line.slice(0, 400) + '…' : line);
    }
  }
  debug(type, d) { this.write('debug', type, d); }
  info(type, d) { this.write('info', type, d); }
  warn(type, d) { this.write('warn', type, d); }
  alert(type, d) { this.write('alert', type, d); }
  error(type, d) { this.write('error', type, d); }
  /** Resolves once everything written so far has reached the file. */
  flush() { return new Promise(r => this.stream && !this.stream.writableEnded ? this.stream.write('', () => r()) : r()); }
  close() { return new Promise(r => this.stream ? this.stream.end(r) : r()); }
}
