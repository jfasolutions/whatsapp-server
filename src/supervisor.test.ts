import { describe, expect, it } from 'vitest';
import { CLOSE } from './reconnect.js';
import { SessionSupervisor } from './supervisor.js';

/** Relógio e timers falsos: `advance(ms)` dispara o que venceu. */
function fakeClock() {
  let now = 1_000_000;
  let seq = 0;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      const id = ++seq;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (h: unknown) => pending.delete(h as number),
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...pending]) {
        if (t.at <= now) {
          pending.delete(id);
          t.fn();
        }
      }
    },
    pendingCount: () => pending.size,
  };
}

const make = () => {
  const clock = fakeClock();
  const sup = new SessionSupervisor({ baseMs: 5_000, maxMs: 300_000, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, random: () => 0.5 });
  return { clock, sup };
};

describe('reconexão das sessões', () => {
  it('REPETE O INCIDENTE: queda de rede longa não derruba a sessão para sempre; ela volta quando a rede volta', () => {
    const { clock, sup } = make();
    let recreated = 0;
    let token = sup.begin('s1');
    sup.onOpen('s1', token);
    expect(sup.info('s1')?.state).toBe('connected');

    // A rede cai e o WhatsApp fica inalcançável por muito tempo (antes, a 6ª falha abandonava a sessão).
    const recreate = () => {
      recreated++;
      token = sup.begin('s1'); // createSession cria o socket novo
    };
    let drops = 0;
    for (let i = 0; i < 30; i++) {
      const decision = sup.onClose('s1', token, { code: CLOSE.timedOut, reason: 'Opening handshake has timed out', registered: true }, recreate);
      if (decision?.action === 'drop') drops++;
      expect(sup.info('s1')?.state).toBe('reconnecting');
      clock.advance(300_000); // vence a espera (no máximo 5 min)
    }
    expect(drops).toBe(0);
    expect(recreated).toBe(30);

    // A rede volta: o próximo socket abre e tudo zera.
    sup.onOpen('s1', token);
    const info = sup.info('s1')!;
    expect(info.state).toBe('connected');
    expect(info.attempts).toBe(0);
    expect(info.nextRetryAt).toBeNull();
  });

  it('a espera cresce a cada falha e fica no teto de 5 minutos', () => {
    const { clock, sup } = make();
    let token = sup.begin('s1');
    sup.onOpen('s1', token);
    const waits: number[] = [];
    for (let i = 0; i < 9; i++) {
      const before = clock.now();
      sup.onClose('s1', token, { code: CLOSE.connectionClosed, registered: true }, () => {
        token = sup.begin('s1');
      });
      waits.push(sup.info('s1')!.nextRetryAt! - before);
      clock.advance(300_000);
    }
    expect(waits).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
  });

  it('evento de um socket antigo (já trocado) é ignorado: não dispara outra reconexão', () => {
    const { clock, sup } = make();
    const old = sup.begin('s1');
    sup.onOpen('s1', old);
    const fresh = sup.begin('s1'); // socket novo substitui o antigo
    let recreated = 0;

    const decision = sup.onClose('s1', old, { code: CLOSE.connectionClosed, registered: true }, () => recreated++);
    clock.advance(600_000);

    expect(decision).toBeNull();
    expect(recreated).toBe(0);
    expect(sup.onOpen('s1', old)).toBe(false);
    expect(sup.isCurrent('s1', fresh)).toBe(true);
  });

  it('begin() cancela a reconexão que estava agendada (ex.: o painel mandou reconectar na hora)', () => {
    const { clock, sup } = make();
    let recreated = 0;
    const token = sup.begin('s1');
    sup.onOpen('s1', token);
    sup.onClose('s1', token, { code: CLOSE.timedOut, registered: true }, () => recreated++);
    expect(clock.pendingCount()).toBe(1);

    sup.begin('s1');
    clock.advance(600_000);

    expect(clock.pendingCount()).toBe(0);
    expect(recreated).toBe(0);
  });

  it('515 recomeça na hora e não conta como tentativa', () => {
    const { clock, sup } = make();
    let recreated = 0;
    const token = sup.begin('s1', true);
    sup.onClose('s1', token, { code: CLOSE.restartRequired, registered: true }, () => recreated++);

    expect(sup.info('s1')?.attempts).toBe(0);
    clock.advance(0);
    expect(recreated).toBe(1);
  });

  it('logout (401) encerra e marca o motivo; nada é agendado', () => {
    const { clock, sup } = make();
    const token = sup.begin('s1');
    sup.onOpen('s1', token);
    const d = sup.onClose('s1', token, { code: CLOSE.loggedOut, reason: 'Intentional Logout', registered: true }, () => {
      throw new Error('não deveria recriar');
    });

    expect(d).toEqual({ action: 'drop', wipe: true, reason: 'logged-out' });
    expect(sup.info('s1')).toMatchObject({ state: 'disconnected', dropReason: 'logged-out' });
    expect(clock.pendingCount()).toBe(0);
  });

  it('sessão sem pareamento que perde a conexão é descartada (fim do laço de QR)', () => {
    const { sup } = make();
    const token = sup.begin('zumbi');
    const d = sup.onClose('zumbi', token, { code: CLOSE.timedOut, reason: 'QR refs attempts ended', registered: false }, () => {
      throw new Error('não deveria recriar');
    });

    expect(d).toEqual({ action: 'drop', wipe: true, reason: 'unpaired' });
  });

  it('retryLater: falha ao recriar o socket (ex.: banco fora) agenda outra tentativa em vez de ficar parada', () => {
    const { clock, sup } = make();
    let calls = 0;
    const token = sup.begin('s1', true);
    sup.markRegistered('s1', token, true);

    sup.retryLater('s1', () => calls++);
    expect(sup.info('s1')).toMatchObject({ state: 'reconnecting', attempts: 1 });
    clock.advance(10_000);

    expect(calls).toBe(1);
  });

  it('retryLater em sessão sem pareamento não fica tentando para sempre', () => {
    const { clock, sup } = make();
    const token = sup.begin('s1');
    sup.markRegistered('s1', token, false);

    sup.retryLater('s1', () => {
      throw new Error('não deveria recriar');
    });
    clock.advance(600_000);

    expect(sup.info('s1')?.state).toBe('disconnected');
  });

  it('forget (sessão apagada pelo usuário) cancela tudo e invalida o socket', () => {
    const { clock, sup } = make();
    const token = sup.begin('s1');
    sup.onOpen('s1', token);
    sup.onClose('s1', token, { code: CLOSE.timedOut, registered: true }, () => {
      throw new Error('não deveria recriar');
    });

    sup.forget('s1');
    clock.advance(600_000);

    expect(sup.info('s1')).toBeUndefined();
    expect(sup.all()).toEqual([]);
    expect(sup.isCurrent('s1', token)).toBe(false);
  });

  it('guarda o último motivo da queda para o /health', () => {
    const { clock, sup } = make();
    const token = sup.begin('s1');
    sup.onOpen('s1', token);
    sup.onClose('s1', token, { code: CLOSE.timedOut, reason: 'getaddrinfo EAI_AGAIN web.whatsapp.com', registered: true }, () => {});

    expect(sup.info('s1')?.lastDisconnect).toEqual({ code: 408, reason: 'getaddrinfo EAI_AGAIN web.whatsapp.com', at: clock.now() });
  });
});
