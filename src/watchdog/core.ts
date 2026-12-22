/**
 * Vigia do serviço de WhatsApp: decide o que fazer a partir do GET /health (funções puras, sem rede nem relógio:
 * fáceis de testar). O executor (index.ts) faz as chamadas e aplica as ações.
 *
 * A reconexão normal é do próprio serviço (espera crescente, sem desistir; ver reconnect.ts). O vigia é a rede de
 * segurança, em degraus: 1) pede para reconectar a sessão que ficou fora; 2) reinicia o serviço quando isso não
 * resolve ou ele nem responde; 3) avisa uma vez por problema, e de novo quando volta.
 */

export interface HealthSession {
  id: string;
  state?: 'connecting' | 'connected' | 'reconnecting' | 'disconnected';
  registered?: boolean;
  dropReason?: string | null;
  lastDisconnect?: { code?: number; reason?: string; at: number } | null;
}

export interface Health {
  status: string;
  uptimeSec?: number;
  heapUsedMb?: number;
  rssMb?: number;
  sessions: HealthSession[];
}

/**
 * Amostra de memória para o log do vigia: mostra se o consumo cresce aos poucos ou dispara de uma vez, e qual sessão caiu
 * por último (o processo que estoura a memória não consegue registrar isso sozinho).
 */
export function memorySample(health: Health) {
  const last = health.sessions.reduce<HealthSession | null>(
    (a, s) => (s.lastDisconnect && s.lastDisconnect.at > (a?.lastDisconnect?.at ?? 0) ? s : a),
    null
  );
  return {
    heapUsedMb: health.heapUsedMb,
    rssMb: health.rssMb,
    uptimeSec: health.uptimeSec,
    connected: health.sessions.filter((s) => s.state === 'connected').length,
    total: health.sessions.length,
    lastDisconnect: last?.lastDisconnect ? { sessionId: last.id, code: last.lastDisconnect.code, at: new Date(last.lastDisconnect.at).toISOString() } : null,
  };
}

export interface WatchConfig {
  /** Falhas seguidas do /health antes de reiniciar o serviço. */
  failuresBeforeRestart: number;
  /** Quanto tempo uma sessão pareada pode ficar fora antes de o vigia agir (o serviço já tenta sozinho). */
  graceMs: number;
  /** Intervalo mínimo entre pedidos de reconexão da mesma sessão. */
  reconnectEveryMs: number;
  /** Pedidos de reconexão sem sucesso antes de reiniciar o serviço. */
  reconnectTriesBeforeRestart: number;
  /** "Reconectando" por mais que isso é considerado travado: força nova reconexão. */
  stuckMs: number;
  /** Intervalo mínimo entre reinícios. */
  restartCooldownMs: number;
  maxRestartsPerHour: number;
}

export const DEFAULT_CONFIG: WatchConfig = {
  failuresBeforeRestart: 3,
  graceMs: 120_000,
  reconnectEveryMs: 120_000,
  reconnectTriesBeforeRestart: 3,
  stuckMs: 900_000,
  restartCooldownMs: 600_000,
  maxRestartsPerHour: 3,
};

interface DownInfo {
  since: number;
  tries: number;
  lastTry: number;
}

export interface WatchState {
  healthFailures: number;
  down: Record<string, DownInfo>;
  restarts: number[];
  /** Avisos já enviados (chave -> quando), para não repetir o mesmo aviso a cada minuto. */
  alerted: Record<string, number>;
}

export type Action =
  | { type: 'reconnect'; sessionId: string }
  | { type: 'restart'; reason: string }
  | { type: 'alert'; level: 'info' | 'warn' | 'error'; key: string; text: string };

export const initialState = (): WatchState => ({ healthFailures: 0, down: {}, restarts: [], alerted: {} });

const minutes = (ms: number) => Math.max(1, Math.round(ms / 60_000));

export function evaluate(
  health: Health | null,
  now: number,
  previous: WatchState,
  cfg: WatchConfig = DEFAULT_CONFIG
): { actions: Action[]; state: WatchState } {
  const state: WatchState = {
    healthFailures: previous.healthFailures,
    down: { ...previous.down },
    restarts: previous.restarts.filter((t) => now - t < 3_600_000),
    alerted: { ...previous.alerted },
  };
  const actions: Action[] = [];

  const alertOnce = (level: 'info' | 'warn' | 'error', key: string, text: string) => {
    if (state.alerted[key] !== undefined) return;
    state.alerted[key] = now;
    actions.push({ type: 'alert', level, key, text });
  };
  const clearAlert = (key: string) => {
    delete state.alerted[key];
  };

  const canRestart = () => {
    const last = state.restarts[state.restarts.length - 1];
    if (last !== undefined && now - last < cfg.restartCooldownMs) return false;
    return state.restarts.length < cfg.maxRestartsPerHour;
  };
  const restart = (reason: string) => {
    if (!canRestart()) {
      alertOnce('error', 'restart-blocked', `Reinício necessário (${reason}), mas bloqueado pelo limite (${cfg.maxRestartsPerHour}/h, intervalo de ${minutes(cfg.restartCooldownMs)} min). Precisa de atenção.`);
      return;
    }
    state.restarts.push(now);
    state.healthFailures = 0;
    state.down = {};
    clearAlert('restart-blocked');
    actions.push({ type: 'restart', reason });
    actions.push({ type: 'alert', level: 'warn', key: `restart-${now}`, text: `Serviço de WhatsApp reiniciado pelo vigia: ${reason}.` });
  };

  // 1) O serviço nem responde.
  if (!health) {
    state.healthFailures += 1;
    if (state.healthFailures >= cfg.failuresBeforeRestart) {
      alertOnce('error', 'service-down', `Serviço de WhatsApp sem resposta há ${state.healthFailures} verificações.`);
      restart(`sem resposta há ${state.healthFailures} verificações`);
    }
    return { actions, state };
  }

  // (o reinício zera o contador de falhas, então o aviso de "voltou" depende só de ter avisado a queda)
  if (state.alerted['service-down'] !== undefined) {
    actions.push({ type: 'alert', level: 'info', key: 'service-up', text: 'Serviço de WhatsApp voltou a responder.' });
  }
  state.healthFailures = 0;
  clearAlert('service-down');

  // 2) Cada sessão pareada precisa estar conectada.
  let needsRestart: string | null = null;

  for (const s of health.sessions) {
    if (!s.registered) continue; // nunca foi pareada: não há o que reconectar

    const downKey = `down:${s.id}`;
    const logoutKey = `logout:${s.id}`;

    if (s.state === 'connected') {
      const wasDown = state.down[s.id];
      delete state.down[s.id];
      // O aviso de "fora" é limpo mesmo depois de um reinício (que zera `down`), para o próximo problema avisar de novo.
      if (state.alerted[downKey] !== undefined) {
        clearAlert(downKey);
        actions.push({ type: 'alert', level: 'info', key: `up:${s.id}:${now}`, text: `Sessão ${s.id} reconectada${wasDown ? ` (ficou fora ~${minutes(now - wasDown.since)} min)` : ''}.` });
      }
      clearAlert(logoutKey);
      continue;
    }

    // O WhatsApp encerrou de verdade: reconectar não adianta, só um QR novo (ação de uma pessoa).
    if (s.state === 'disconnected' && (s.dropReason === 'logged-out' || s.dropReason === 'forbidden' || s.dropReason === 'replaced')) {
      const why = s.dropReason === 'logged-out' ? 'o aparelho foi desconectado no celular (precisa ler o QR de novo)' : s.dropReason === 'forbidden' ? 'o WhatsApp bloqueou a conta' : 'outra conexão assumiu a mesma sessão';
      alertOnce('error', logoutKey, `Sessão ${s.id} encerrada: ${why}.`);
      delete state.down[s.id];
      continue;
    }

    const d = (state.down[s.id] ??= { since: now, tries: 0, lastTry: 0 });
    const elapsed = now - d.since;
    if (elapsed < cfg.graceMs) continue;

    alertOnce('warn', downKey, `Sessão ${s.id} desconectada há ${minutes(elapsed)} min (${s.state ?? 'desconhecido'}${s.lastDisconnect?.reason ? `: ${s.lastDisconnect.reason}` : ''}).`);

    const stuck = s.state === 'reconnecting' || s.state === 'connecting' ? elapsed >= cfg.stuckMs : true;
    if (stuck && now - d.lastTry >= cfg.reconnectEveryMs) {
      if (d.tries >= cfg.reconnectTriesBeforeRestart) {
        needsRestart = `sessão ${s.id} fora há ${minutes(elapsed)} min e ${d.tries} reconexões sem efeito`;
        continue;
      }
      d.tries += 1;
      d.lastTry = now;
      actions.push({ type: 'reconnect', sessionId: s.id });
    }
  }

  if (needsRestart) restart(needsRestart);

  return { actions, state };
}
