import { execFile } from 'node:child_process';
import 'dotenv/config';
import { DEFAULT_CONFIG, evaluate, initialState, memorySample, type Action, type Health, type WatchConfig } from './core.js';

/**
 * Executor do vigia: a cada minuto consulta o GET /health do serviço, aplica as ações decididas em core.ts
 * (reconectar sessão, reiniciar o serviço, avisar) e registra tudo em linhas JSON no stdout.
 *
 * Roda como um segundo app do PM2 (ver ecosystem.config.cjs) ou como qualquer processo (systemd, container).
 * Configuração por variáveis de ambiente (todas opcionais):
 *   WATCHDOG_URL            endereço do serviço (padrão: http://HOST:PORT do .env; 0.0.0.0 vira 127.0.0.1)
 *   WATCHDOG_INTERVAL_MS    intervalo entre verificações (padrão 60000)
 *   WATCHDOG_RESTART_CMD    comando que reinicia o serviço (padrão: "pm2 restart index")
 *   WATCHDOG_FAILURES_BEFORE_RESTART  verificações seguidas sem resposta antes de reiniciar (padrão 5)
 *   WATCHDOG_WEBHOOK_URL    recebe POST JSON {text, level} a cada aviso (Slack/Discord/n8n...)
 *   WATCHDOG_TELEGRAM_BOT_TOKEN e WATCHDOG_TELEGRAM_CHAT_ID   aviso por Telegram
 */
const host = !process.env.HOST || process.env.HOST === '0.0.0.0' ? '127.0.0.1' : process.env.HOST;
const baseUrl = (process.env.WATCHDOG_URL || `http://${host}:${process.env.PORT || 3000}`).replace(/\/$/, '');
const intervalMs = Number(process.env.WATCHDOG_INTERVAL_MS || 60_000);
const restartCmd = (process.env.WATCHDOG_RESTART_CMD || 'pm2 restart index').trim().split(/\s+/);
const webhookUrl = process.env.WATCHDOG_WEBHOOK_URL;
const telegramToken = process.env.WATCHDOG_TELEGRAM_BOT_TOKEN;
const telegramChat = process.env.WATCHDOG_TELEGRAM_CHAT_ID;
// O serviço só responde depois de restaurar as sessões do boot (uma a cada BOOT_RECONNECT_STAGGER_MS, 2 s): com muitas sessões o
// boot demora. 5 verificações (5 min) cobrem uns 150 sessões; ajuste se tiver mais, para o vigia não reiniciar durante o boot.
const config: WatchConfig = { ...DEFAULT_CONFIG, failuresBeforeRestart: Number(process.env.WATCHDOG_FAILURES_BEFORE_RESTART || 5) };

const log = (event: string, data: Record<string, unknown> = {}) => console.log(JSON.stringify({ at: new Date().toISOString(), event, ...data }));

async function fetchHealth(): Promise<Health | null> {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return null;
    return (await res.json()) as Health;
  } catch {
    return null;
  }
}

async function notify(level: string, text: string) {
  const message = `[WhatsApp ${level.toUpperCase()}] ${text}`;
  const tasks: Promise<unknown>[] = [];
  if (webhookUrl) {
    tasks.push(
      fetch(webhookUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: message, level }), signal: AbortSignal.timeout(8_000) })
    );
  }
  if (telegramToken && telegramChat) {
    tasks.push(
      fetch(`https://api.telegram.org/bot${telegramToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: telegramChat, text: message }),
        signal: AbortSignal.timeout(8_000),
      })
    );
  }
  // Aviso nunca pode derrubar o vigia: falha de envio só vai para o log.
  const results = await Promise.allSettled(tasks);
  results.forEach((r) => r.status === 'rejected' && log('notify-failed', { error: String(r.reason) }));
}

function restartService(): Promise<void> {
  return new Promise((resolve) => {
    execFile(restartCmd[0], restartCmd.slice(1), { timeout: 60_000 }, (error, stdout, stderr) => {
      log('restart-command', { cmd: restartCmd.join(' '), ok: !error, error: error ? String(error.message) : undefined, out: String(stdout).slice(-300), err: String(stderr).slice(-300) });
      resolve();
    });
  });
}

async function apply(action: Action) {
  if (action.type === 'alert') {
    log('alert', { level: action.level, text: action.text });
    await notify(action.level, action.text);
  } else if (action.type === 'reconnect') {
    try {
      const res = await fetch(`${baseUrl}/sessions/${encodeURIComponent(action.sessionId)}/reconnect`, { method: 'POST', signal: AbortSignal.timeout(15_000) });
      log('reconnect', { sessionId: action.sessionId, status: res.status });
    } catch (e) {
      log('reconnect-failed', { sessionId: action.sessionId, error: String(e) });
    }
  } else {
    log('restart', { reason: action.reason });
    await restartService();
  }
}

let state = initialState();

async function tick() {
  try {
    const health = await fetchHealth();
    const result = evaluate(health, Date.now(), state, config);
    state = result.state;
    if (health) log('memory', memorySample(health));
    else log('health-failed', { failures: state.healthFailures });
    for (const action of result.actions) await apply(action);
  } catch (e) {
    log('tick-error', { error: String(e) });
  }
}

log('watchdog-start', { baseUrl, intervalMs, restartCmd: restartCmd.join(' '), webhook: !!webhookUrl, telegram: !!(telegramToken && telegramChat) });
void tick();
setInterval(() => void tick(), intervalMs);
