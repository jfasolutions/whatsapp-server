import { decideClose, type CloseDecision, type DropReason } from './reconnect.js';

/**
 * Estado e agendamento da reconexão de cada sessão. Não conhece o Baileys: quem usa (wa.ts) avisa quando a conexão
 * abre/fecha e passa a função que recria o socket. Isso deixa a lógica testável com relógio falso.
 *
 * Cada recriação de socket recebe um "token" (geração). Eventos de um socket antigo (que já foi trocado) chegam com
 * token velho e são ignorados: sem isso, fechar o socket antigo disparava outra reconexão (sockets duplicados e
 * "conflict" entre eles).
 */
export type SessionState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected';

export interface SessionInfo {
  sessionId: string;
  state: SessionState;
  /** Tem aparelho vinculado (credenciais válidas)? Sessão sem pareamento não é reconectada. */
  registered: boolean;
  /** Tentativas seguidas desde a última conexão aberta. */
  attempts: number;
  connectedSince: number | null;
  lastConnectedAt: number | null;
  nextRetryAt: number | null;
  /** Desde quando a sessão não está conectada (null enquanto conectada). Base da tolerância do status reportado. */
  downSince: number | null;
  lastDisconnect: { code?: number; reason?: string; at: number } | null;
  /** Preenchido quando o serviço desistiu da sessão (state = disconnected). */
  dropReason: DropReason | null;
}

export interface SupervisorOptions {
  baseMs?: number;
  maxMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  random?: () => number;
}

export interface CloseEvent {
  code?: number;
  reason?: string;
  registered: boolean;
}

/**
 * Estado do WebSocket como texto. O Baileys 7 não expõe `readyState` (usa isOpen/isConnecting/isClosing/isClosed); com
 * `readyState` numérico (versões antigas) também funciona. Sempre devolve um valor válido, nunca undefined.
 */
export function wsStatusOf(ws: unknown): 'CONNECTING' | 'CONNECTED' | 'DISCONNECTING' | 'DISCONNECTED' {
  const w = (ws ?? {}) as { isOpen?: boolean; isConnecting?: boolean; isClosing?: boolean; readyState?: number };
  if (typeof w.readyState === 'number') return (['CONNECTING', 'CONNECTED', 'DISCONNECTING', 'DISCONNECTED'] as const)[w.readyState] ?? 'DISCONNECTED';
  if (w.isOpen) return 'CONNECTED';
  if (w.isConnecting) return 'CONNECTING';
  if (w.isClosing) return 'DISCONNECTING';
  return 'DISCONNECTED';
}

/**
 * Status que o whats-api lê em GET /sessions e /sessions/:id/status (só `AUTHENTICATED` vale como conectado; qualquer
 * outro valor, ou 404, vira "desconectado" lá e dispara o aviso ao dono).
 *
 * Antes, `AUTHENTICATED` saía sempre que a sessão tinha usuário nas credenciais, ou seja, para toda sessão já pareada, estando
 * a conexão aberta ou não: o status mentia para quem tinha caído sem estar na lista. Agora só vale com a conexão aberta.
 *
 * Tolerância (`graceMs`): uma sessão pareada que está reconectando há menos que isso ainda é reportada como conectada.
 * Queda e volta em segundos (comum: "Connection Terminated") não deve virar aviso "desconectado" seguido de "conectado".
 * Passado o prazo, é desconectada de verdade. `wsStatus`: estado do WebSocket (CONNECTING/CONNECTED/DISCONNECTING/DISCONNECTED).
 */
export function reportedStatus(info: SessionInfo | undefined, wsStatus: string, now: number, graceMs: number): string {
  if (info?.state === 'connected') return 'AUTHENTICATED';
  if (info?.registered && (info.state === 'connecting' || info.state === 'reconnecting') && info.downSince !== null && now - info.downSince < graceMs) {
    return 'AUTHENTICATED';
  }
  return wsStatus === 'AUTHENTICATED' ? 'DISCONNECTED' : wsStatus;
}

export class SessionSupervisor {
  private readonly infos = new Map<string, SessionInfo>();
  private readonly tokens = new Map<string, number>();
  private readonly timers = new Map<string, unknown>();
  private readonly baseMs: number;
  private readonly maxMs: number;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private readonly random: () => number;

  constructor(options: SupervisorOptions = {}) {
    this.baseMs = options.baseMs ?? 5_000;
    this.maxMs = options.maxMs ?? 300_000;
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.random = options.random ?? Math.random;
  }

  /** Começa um novo socket para a sessão: cancela reconexão pendente e invalida o socket anterior. */
  begin(sessionId: string, registered = false): number {
    this.cancelTimer(sessionId);
    const token = (this.tokens.get(sessionId) ?? 0) + 1;
    this.tokens.set(sessionId, token);

    const prev = this.infos.get(sessionId);
    this.infos.set(sessionId, {
      sessionId,
      state: 'connecting',
      registered: registered || (prev?.registered ?? false),
      attempts: prev?.attempts ?? 0,
      connectedSince: null,
      lastConnectedAt: prev?.lastConnectedAt ?? null,
      nextRetryAt: null,
      // Já estava fora do ar (reconectando): a contagem continua; sessão nova começa a contar agora.
      downSince: prev?.state === 'connected' ? this.now() : prev?.downSince ?? this.now(),
      lastDisconnect: prev?.lastDisconnect ?? null,
      dropReason: null,
    });
    return token;
  }

  /** Informa se a sessão tem aparelho vinculado (credenciais lidas do banco). */
  markRegistered(sessionId: string, token: number, registered: boolean) {
    const info = this.infos.get(sessionId);
    if (info && this.isCurrent(sessionId, token)) info.registered = registered;
  }

  /**
   * A recriação do socket falhou antes de existir conexão (erro no banco, por exemplo) e nenhum evento de fechamento
   * virá: agenda outra tentativa com a espera crescente, para a sessão nunca ficar parada sem ninguém olhando.
   */
  retryLater(sessionId: string, recreate: () => void): void {
    const info = this.infos.get(sessionId);
    if (!info) return;
    this.onClose(sessionId, this.tokens.get(sessionId) ?? 0, { code: 408, reason: 'falha ao recriar a sessão', registered: info.registered }, recreate);
  }

  isCurrent(sessionId: string, token: number): boolean {
    return this.tokens.get(sessionId) === token;
  }

  /** Conexão aberta: zera as tentativas. Devolve false se o evento é de um socket antigo. */
  onOpen(sessionId: string, token: number): boolean {
    const info = this.infos.get(sessionId);
    if (!info || !this.isCurrent(sessionId, token)) return false;

    info.state = 'connected';
    info.registered = true;
    info.attempts = 0;
    info.connectedSince = this.now();
    info.lastConnectedAt = info.connectedSince;
    info.nextRetryAt = null;
    info.downSince = null;
    info.dropReason = null;
    return true;
  }

  /**
   * Conexão fechada. Decide o que fazer e agenda `recreate` quando for reconectar. Devolve a decisão, ou null se o
   * evento é de um socket antigo (ignorar). Em 'drop', quem chamou apaga a sessão local (e as credenciais se `wipe`).
   */
  onClose(sessionId: string, token: number, event: CloseEvent, recreate: () => void): CloseDecision | null {
    const info = this.infos.get(sessionId);
    if (!info || !this.isCurrent(sessionId, token)) return null;

    info.registered = event.registered;
    info.connectedSince = null;
    info.downSince ??= this.now();
    info.lastDisconnect = { code: event.code, reason: event.reason, at: this.now() };

    const decision = decideClose({
      code: event.code,
      registered: event.registered,
      attempt: info.attempts,
      baseMs: this.baseMs,
      maxMs: this.maxMs,
      random: this.random,
    });

    this.cancelTimer(sessionId);

    if (decision.action === 'drop') {
      info.state = 'disconnected';
      info.dropReason = decision.reason;
      info.nextRetryAt = null;
      return decision;
    }

    const delayMs = decision.action === 'restart' ? 0 : decision.delayMs;
    if (decision.action === 'retry') info.attempts = decision.attempt;
    info.state = 'reconnecting';
    info.nextRetryAt = this.now() + delayMs;
    this.timers.set(
      sessionId,
      this.setTimer(() => {
        this.timers.delete(sessionId);
        recreate();
      }, delayMs)
    );
    return decision;
  }

  info(sessionId: string): SessionInfo | undefined {
    const info = this.infos.get(sessionId);
    return info ? { ...info, lastDisconnect: info.lastDisconnect ? { ...info.lastDisconnect } : null } : undefined;
  }

  all(): SessionInfo[] {
    return Array.from(this.infos.keys()).map((id) => this.info(id)!);
  }

  /** Esquece a sessão (logout/exclusão): cancela reconexão e invalida qualquer socket dela. */
  forget(sessionId: string) {
    this.cancelTimer(sessionId);
    this.tokens.set(sessionId, (this.tokens.get(sessionId) ?? 0) + 1);
    this.infos.delete(sessionId);
  }

  private cancelTimer(sessionId: string) {
    const handle = this.timers.get(sessionId);
    if (handle !== undefined) this.clearTimer(handle);
    this.timers.delete(sessionId);
  }
}
