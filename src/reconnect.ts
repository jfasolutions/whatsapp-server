/**
 * Política de reconexão das sessões do WhatsApp (funções puras, sem Baileys nem timers: fáceis de testar).
 *
 * Antes, depois de MAX_RECONNECT_RETRIES (5) falhas seguidas, a sessão era abandonada para sempre: uma queda de
 * rede/DNS de poucos minutos (comum de madrugada no Pi) deixava o aparelho "desconectado" na plataforma por horas,
 * ainda vinculado no celular, até alguém reiniciar o serviço. Agora quem tem credenciais válidas reconecta sempre,
 * com espera crescente; só se desiste quando o WhatsApp encerra a sessão de verdade (logout, banimento).
 */

/** Códigos de DisconnectReason do Baileys que importam aqui. */
export const CLOSE = {
  loggedOut: 401,
  forbidden: 403,
  timedOut: 408,
  multideviceMismatch: 411,
  connectionClosed: 428,
  connectionReplaced: 440,
  badSession: 500,
  unavailableService: 503,
  restartRequired: 515,
} as const;

export type DropReason = 'logged-out' | 'unpaired' | 'forbidden' | 'replaced' | 'bad-session';

export type CloseDecision =
  /** 515: o WhatsApp pede o recomeço da conexão (normal logo depois de parear o QR). Imediato, sem contar tentativa. */
  | { action: 'restart' }
  /** Queda transitória: tenta de novo depois de `delayMs`. */
  | { action: 'retry'; attempt: number; delayMs: number }
  /** Não adianta insistir. `wipe`: apagar as credenciais salvas (só quando elas já não valem mais). */
  | { action: 'drop'; wipe: boolean; reason: DropReason };

export interface CloseInput {
  /** statusCode da desconexão (Boom output), se houver. */
  code?: number;
  /** A sessão já foi pareada (tem aparelho vinculado)? */
  registered: boolean;
  /** Quantas tentativas seguidas já foram feitas desde a última conexão aberta. */
  attempt: number;
  baseMs?: number;
  maxMs?: number;
  random?: () => number;
}

/** Quantas tentativas seguidas para uma sessão corrompida (500/411) antes de desistir. */
export const MAX_BAD_SESSION_ATTEMPTS = 5;

/** Espera exponencial (base, 2x, 4x...) limitada a `maxMs`, com ±20% de variação para as sessões não baterem juntas. */
export function backoffDelay(attempt: number, baseMs = 5_000, maxMs = 300_000, random: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(attempt));
  const raw = Math.min(maxMs, baseMs * 2 ** (n - 1));
  return Math.round(raw * (0.8 + 0.4 * random()));
}

export function decideClose(input: CloseInput): CloseDecision {
  const { code, registered, attempt } = input;

  // Pareamento em andamento: depois de ler o QR o WhatsApp pede para reiniciar a conexão (515).
  if (code === CLOSE.restartRequired) return { action: 'restart' };

  // Sem aparelho vinculado não há o que reconectar: QR expirado/abandonado. Insistir só gera QR sem parar.
  if (!registered) return { action: 'drop', wipe: true, reason: 'unpaired' };

  if (code === CLOSE.loggedOut) return { action: 'drop', wipe: true, reason: 'logged-out' };
  // Conta bloqueada/banida ou outra instância usando as mesmas credenciais: reconectar só piora (ping-pong ou ban).
  if (code === CLOSE.forbidden) return { action: 'drop', wipe: false, reason: 'forbidden' };
  if (code === CLOSE.connectionReplaced) return { action: 'drop', wipe: false, reason: 'replaced' };

  const next = attempt + 1;
  if ((code === CLOSE.badSession || code === CLOSE.multideviceMismatch) && next > MAX_BAD_SESSION_ATTEMPTS) {
    return { action: 'drop', wipe: false, reason: 'bad-session' };
  }

  // Todo o resto (408 timeout/handshake, 428 conexão encerrada, 503, DNS, queda de rede...): é transitório.
  return { action: 'retry', attempt: next, delayMs: backoffDelay(next, input.baseMs, input.maxMs, input.random) };
}
