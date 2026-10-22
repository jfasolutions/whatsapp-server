import { describe, expect, it } from 'vitest';
import { backoffDelay, CLOSE, decideClose, MAX_BAD_SESSION_ATTEMPTS } from './reconnect.js';

const noJitter = () => 0.5; // 0.8 + 0.4 * 0.5 = 1.0

describe('espera entre tentativas', () => {
  it('dobra a cada falha seguida e para no teto (5 s, 10 s, 20 s ... 5 min)', () => {
    const seq = [1, 2, 3, 4, 5, 6, 7, 8, 20].map((n) => backoffDelay(n, 5_000, 300_000, noJitter));
    expect(seq).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000]);
  });

  it('varia 20% para sessões diferentes não baterem ao mesmo tempo', () => {
    expect(backoffDelay(3, 5_000, 300_000, () => 0)).toBe(16_000);
    expect(backoffDelay(3, 5_000, 300_000, () => 1)).toBe(24_000);
  });

  it('tentativa 0 ou inválida conta como a primeira', () => {
    expect(backoffDelay(0, 5_000, 300_000, noJitter)).toBe(5_000);
    expect(backoffDelay(-3, 5_000, 300_000, noJitter)).toBe(5_000);
  });
});

describe('o que fazer quando a conexão fecha', () => {
  const base = { registered: true, attempt: 0, random: noJitter };

  it('queda de rede / DNS / handshake / connection terminated: tenta de novo, sempre (o defeito de 21/10)', () => {
    for (const code of [CLOSE.timedOut, CLOSE.connectionClosed, CLOSE.unavailableService, undefined]) {
      const d = decideClose({ ...base, code, attempt: 50 });
      expect(d.action).toBe('retry');
    }
  });

  it('depois de muitas falhas seguidas continua tentando, com espera no teto', () => {
    const d = decideClose({ ...base, code: CLOSE.timedOut, attempt: 400 });
    expect(d).toEqual({ action: 'retry', attempt: 401, delayMs: 300_000 });
  });

  it('515 (reiniciar, normal depois de ler o QR) recomeça na hora, sem contar tentativa', () => {
    expect(decideClose({ ...base, code: CLOSE.restartRequired })).toEqual({ action: 'restart' });
    expect(decideClose({ registered: false, attempt: 0, code: CLOSE.restartRequired })).toEqual({ action: 'restart' });
  });

  it('401: o aparelho foi desconectado no celular. Desiste e apaga as credenciais (precisa de QR novo)', () => {
    expect(decideClose({ ...base, code: CLOSE.loggedOut })).toEqual({ action: 'drop', wipe: true, reason: 'logged-out' });
  });

  it('403 (bloqueio) e 440 (outra conexão assumiu): não insiste e mantém as credenciais', () => {
    expect(decideClose({ ...base, code: CLOSE.forbidden })).toEqual({ action: 'drop', wipe: false, reason: 'forbidden' });
    expect(decideClose({ ...base, code: CLOSE.connectionReplaced })).toEqual({ action: 'drop', wipe: false, reason: 'replaced' });
  });

  it('sessão que nunca foi pareada (QR sem leitura) é descartada, em vez de gerar QR para sempre', () => {
    expect(decideClose({ registered: false, attempt: 0, code: CLOSE.timedOut })).toEqual({ action: 'drop', wipe: true, reason: 'unpaired' });
  });

  it('sessão corrompida (500/411) tenta algumas vezes e então desiste sem apagar nada', () => {
    expect(decideClose({ ...base, code: CLOSE.badSession, attempt: MAX_BAD_SESSION_ATTEMPTS - 1 }).action).toBe('retry');
    expect(decideClose({ ...base, code: CLOSE.badSession, attempt: MAX_BAD_SESSION_ATTEMPTS })).toEqual({ action: 'drop', wipe: false, reason: 'bad-session' });
  });
});
