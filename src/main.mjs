// Entry point + internal supervisor. Usage: node src/main.mjs [--url U] [--key K] [--T 500]
// External supervisor: tools/run.ps1 restarts the process if it ever exits.
import { loadConfig } from './config.mjs';
import { Logger } from './log.mjs';
import { Bot } from './bot.mjs';

const arg = (n) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : undefined; };
const overrides = { server: {}, game: {} };
if (arg('url')) overrides.server.url = arg('url');
if (arg('key')) overrides.server.apiKey = arg('key');
if (arg('T')) overrides.game.playingTicks = Number(arg('T'));
const cfg = loadConfig(overrides);
const log = new Logger({ dir: cfg.log.dir, console: cfg.log.console, name: 'simun' });
console.log(`SIMUN starting -> ${cfg.server.url}  log=${log.path}`);

let bot = null; let restarts = 0;
async function run() {
  try {
    bot = new Bot(cfg, log);
    await bot.start();
  } catch (e) {
    log.error('fatal', { err: String(e?.stack ?? e) });
    if (String(e?.message ?? '').startsWith('V0')) { console.error('V0 FAILED - not starting. Fix config/.env.'); process.exit(3); } // 3 = do not restart (tools/run.ps1)
    restart();
  }
}
function restart() {
  restarts++;
  try { bot?.stop(); } catch {}
  log.alert('supervisor.restart', { restarts });
  setTimeout(run, Math.min(10000, 1000 * restarts));
}
process.on('unhandledRejection', (e) => log.error('unhandledRejection', { err: String(e?.stack ?? e) }));
process.on('uncaughtException', (e) => { log.error('uncaughtException', { err: String(e?.stack ?? e) }); restart(); });
process.on('SIGINT', async () => { bot?.stop(); await log.close(); process.exit(0); });
run();
