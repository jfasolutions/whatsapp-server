import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, evaluate, initialState, memorySample, type Action, type Health, type WatchState } from './core.js';

const MIN = 60_000;
const T0 = 1_700_000_000_000;
const session = (over: Partial<Health['sessions'][number]> = {}) => ({ id: 's1', state: 'connected' as const, registered: true, ...over });
const health = (...sessions: Health['sessions']): Health => ({ status: 'ok', sessions });

/** Roda uma sequência de verificações (uma por minuto) e junta as ações. */
function run(steps: { health: Health | null; at: number }[]) {
  let state: WatchState = initialState();
  const log: { at: number; actions: Action[] }[] = [];
  for (const step of steps) {
    const r = evaluate(step.health, T0 + step.at, state);
    state = r.state;
    log.push({ at: step.at, actions: r.actions });
  }
  return { state, log, all: log.flatMap((l) => l.actions) };
}

const types = (actions: Action[]) => actions.map((a) => a.type);

describe('vigia: serviço saudável', () => {
  it('tudo conectado: nada a fazer', () => {
    const r = run([0, 1, 2, 3].map((m) => ({ health: health(session()), at: m * MIN })));
    expect(r.all).toEqual([]);
  });

  it('sessão que nunca foi pareada é ignorada', () => {
    const r = run([0, 5, 10, 30].map((m) => ({ health: health(session({ registered: false, state: 'disconnected' })), at: m * MIN })));
    expect(r.all).toEqual([]);
  });
});

describe('vigia: serviço sem resposta', () => {
  it('só reinicia depois de 3 falhas seguidas, avisa e depois avisa que voltou', () => {
    const r = run([
      { health: null, at: 0 },
      { health: null, at: MIN },
      { health: null, at: 2 * MIN },
      { health: health(session()), at: 3 * MIN },
    ]);

    expect(types(r.log[0].actions)).toEqual([]);
    expect(types(r.log[1].actions)).toEqual([]);
    expect(types(r.log[2].actions)).toEqual(['alert', 'restart', 'alert']);
    expect(r.log[3].actions).toEqual([{ type: 'alert', level: 'info', key: 'service-up', text: 'Serviço de WhatsApp voltou a responder.' }]);
  });

  it('não entra em laço de reinícios: respeita o intervalo mínimo e o limite por hora', () => {
    // O serviço nunca volta: uma verificação por minuto durante duas horas.
    const steps = Array.from({ length: 120 }, (_, m) => ({ health: null, at: m * MIN }));
    const r = run(steps);

    const restarts = r.all.filter((a) => a.type === 'restart');
    expect(restarts.length).toBeLessThanOrEqual(3 * 2 + 1); // no máximo 3 por hora
    // entre dois reinícios há pelo menos 10 minutos
    const at = r.log.filter((l) => l.actions.some((a) => a.type === 'restart')).map((l) => l.at);
    at.slice(1).forEach((t, i) => expect(t - at[i]).toBeGreaterThanOrEqual(DEFAULT_CONFIG.restartCooldownMs));
    expect(r.all.some((a) => a.type === 'alert' && a.key === 'restart-blocked')).toBe(true);
  });
});

describe('vigia: sessão fora do ar (o incidente de 21/10)', () => {
  const fora = (over = {}) => health(session({ state: 'disconnected', dropReason: null, lastDisconnect: { code: 408, reason: 'getaddrinfo EAI_AGAIN web.whatsapp.com', at: T0 }, ...over }));

  it('dá tempo para o serviço reconectar sozinho (2 min) antes de agir', () => {
    const r = run([
      { health: fora(), at: 0 },
      { health: fora(), at: MIN },
    ]);
    expect(r.all).toEqual([]);
  });

  it('passado o prazo, avisa uma vez e manda reconectar; ao conectar, avisa que voltou', () => {
    const r = run([
      { health: fora(), at: 0 },
      { health: fora(), at: 2 * MIN },
      { health: fora(), at: 3 * MIN },
      { health: health(session()), at: 4 * MIN },
    ]);

    expect(types(r.log[1].actions)).toEqual(['alert', 'reconnect']);
    expect(r.log[1].actions[1]).toEqual({ type: 'reconnect', sessionId: 's1' });
    expect(r.log[2].actions).toEqual([]); // não repete o aviso nem o pedido a cada minuto
    expect(r.log[3].actions).toHaveLength(1);
    expect(r.log[3].actions[0]).toMatchObject({ type: 'alert', level: 'info' });
    expect((r.log[3].actions[0] as { text: string }).text).toContain('reconectada');
  });

  it('se reconectar não resolve (3 pedidos), reinicia o serviço', () => {
    const steps = [0, 2, 4, 6, 8, 10].map((m) => ({ health: fora(), at: m * MIN }));
    const r = run(steps);

    expect(r.all.filter((a) => a.type === 'reconnect')).toHaveLength(3);
    expect(r.all.filter((a) => a.type === 'restart')).toHaveLength(1);
  });

  it('depois de um reinício, um novo problema avisa de novo', () => {
    const steps = [
      ...[0, 2, 4, 6, 8].map((m) => ({ health: fora(), at: m * MIN })),
      { health: health(session()), at: 10 * MIN },
      { health: fora(), at: 100 * MIN },
      { health: fora(), at: 103 * MIN },
    ];
    const r = run(steps);

    expect(r.log[r.log.length - 1].actions.map((a) => a.type)).toEqual(['alert', 'reconnect']);
  });

  it('"reconectando" por pouco tempo não é tratado como travado: só avisa depois do prazo', () => {
    const r = run([
      { health: health(session({ state: 'reconnecting' })), at: 0 },
      { health: health(session({ state: 'reconnecting' })), at: 3 * MIN },
    ]);
    expect(types(r.all)).toEqual(['alert']);
  });

  it('"reconectando" por mais de 15 min é considerado travado: força nova reconexão', () => {
    const r = run([
      { health: health(session({ state: 'reconnecting' })), at: 0 },
      { health: health(session({ state: 'reconnecting' })), at: 16 * MIN },
    ]);
    expect(types(r.all)).toEqual(['alert', 'reconnect']);
  });
});

describe('vigia: o WhatsApp encerrou a sessão de verdade', () => {
  it('logout: avisa UMA vez que precisa de QR novo, sem reconectar nem reiniciar', () => {
    const logout = health(session({ state: 'disconnected', dropReason: 'logged-out' }));
    const r = run([0, 2, 10, 60].map((m) => ({ health: logout, at: m * MIN })));

    expect(types(r.all)).toEqual(['alert']);
    expect((r.all[0] as { text: string }).text).toContain('QR');
  });

  it('bloqueio (403) e substituição (440) também só avisam', () => {
    for (const dropReason of ['forbidden', 'replaced']) {
      const r = run([0, 5, 30].map((m) => ({ health: health(session({ state: 'disconnected', dropReason })), at: m * MIN })));
      expect(types(r.all)).toEqual(['alert']);
    }
  });
});

describe('vigia: várias sessões', () => {
  it('uma fora do ar não mexe nas conectadas, e o reinício (se vier) é um só', () => {
    const h = (a: string, b: string) =>
      health(
        session({ id: 'a', state: a as 'connected' }),
        session({ id: 'b', state: b as 'connected', dropReason: null })
      );
    const r = run([0, 2, 4, 6, 8, 10].map((m) => ({ health: h('connected', 'disconnected'), at: m * MIN })));

    expect(r.all.filter((a) => a.type === 'reconnect').every((a) => (a as { sessionId: string }).sessionId === 'b')).toBe(true);
    expect(r.all.filter((a) => a.type === 'restart')).toHaveLength(1);
  });
});

describe('vigia: amostra de memória', () => {
  it('traz a memória, as sessões conectadas e a última que caiu', () => {
    const h: Health = {
      ...health(
        session({ id: 'a', lastDisconnect: { code: 408, at: T0 } }),
        session({ id: 'b', state: 'reconnecting', lastDisconnect: { code: 500, at: T0 + MIN } }),
        session({ id: 'c' })
      ),
      uptimeSec: 60,
      heapUsedMb: 50,
      rssMb: 185,
    };
    expect(memorySample(h)).toEqual({
      heapUsedMb: 50,
      rssMb: 185,
      uptimeSec: 60,
      connected: 2,
      total: 3,
      lastDisconnect: { sessionId: 'b', code: 500, at: new Date(T0 + MIN).toISOString() },
    });
  });

  it('nenhuma queda: lastDisconnect nulo', () => {
    expect(memorySample(health(session())).lastDisconnect).toBeNull();
  });
});
