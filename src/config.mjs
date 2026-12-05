// Config = config/default.json  <-  config/competition.json  <-  .env / environment  <-  overrides (tests)
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

export function deepMerge(a, b) {
  if (b == null) return a;
  const out = Array.isArray(a) ? [...a] : { ...a };
  for (const [k, v] of Object.entries(b)) {
    if (k.startsWith('_')) continue;
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && a?.[k] && typeof a[k] === 'object' ? deepMerge(a[k], v) : v;
  }
  return out;
}

function readEnvFile() {
  const p = join(root, '.env');
  const env = {};
  if (!existsSync(p)) return env;
  for (const line of readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !line.trim().startsWith('#')) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return env;
}

// Hand-edited JSON on Windows: PowerShell 5.1 and some editors save UTF-8 with a BOM, which JSON.parse rejects.
export function readJson(p) {
  const text = readFileSync(p, 'utf8').replace(/^﻿/, '');
  try { return JSON.parse(text); } catch (e) { throw new Error(`${p} is not valid JSON (${e.message}). Fix the file: check commas and quotes.`); }
}

export function loadConfig(overrides = {}, { useFiles = true } = {}) {
  let cfg = readJson(join(root, 'config', 'default.json'));
  if (useFiles) {
    const comp = join(root, 'config', 'competition.json');
    if (existsSync(comp)) cfg = deepMerge(cfg, readJson(comp));
    const env = { ...readEnvFile(), ...process.env };
    if (env.SIMUN_URL) cfg.server.url = env.SIMUN_URL;
    if (env.SIMUN_KEY) cfg.server.apiKey = env.SIMUN_KEY;
    if (env.SIMUN_NAME) cfg.server.displayName = env.SIMUN_NAME;
    if (env.SIMUN_T) cfg.game.playingTicks = Number(env.SIMUN_T);
    if (env.SIMUN_DPC) cfg.game.demandPerCustomer = Number(env.SIMUN_DPC);
    if (env.SIMUN_K) cfg.game.demandElasticityK = Number(env.SIMUN_K);
  }
  return deepMerge(cfg, overrides);
}

export function validateConfig(cfg) {
  const errs = [];
  if (!cfg.server.url) errs.push('server.url missing');
  if (!cfg.server.apiKey) errs.push('server.apiKey missing (set SIMUN_KEY in .env)');
  if (!(cfg.game.playingTicks > 0)) errs.push('game.playingTicks must be > 0');
  if (!(cfg.game.demandElasticityK > 0)) errs.push('game.demandElasticityK must be > 0');
  if (!(cfg.game.demandPerCustomer > 0)) errs.push('game.demandPerCustomer must be > 0');
  return errs;
}

export const ROOT = root;
