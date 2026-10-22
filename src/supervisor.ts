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
