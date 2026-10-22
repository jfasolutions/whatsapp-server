import { describe, expect, it } from 'vitest';
import { slimErr, summarizeMessage } from './log-utils.js';

/** Mensagem como a do Prisma: o lote inteiro recusado vem dentro dela, e o motivo só no fim. */
const prismaMessage = (items: number) =>
  [
    '',
    'Invalid `prisma.chat.createMany()` invocation:',
    '',
    '{',
    `  data: [${Array.from({ length: items }, (_, i) => `{ id: "5511999990${i}@s.whatsapp.net", name: "Fulano ${i}", conversationTimestamp: Long { low: ${i}, high: 0, unsigned: true } }`).join(',\n')}]`,
    '}',
    '',
    'Argument conversationTimestamp: Got invalid value Long { low: 1, high: 0 } on prisma.createManyChat. Provided Long, expected BigInt.',
    'Unknown arg `accountLid` in data.9.accountLid for type ChatCreateManyInput. Available args:',
    'type ChatCreateManyInput { ...muito texto... }',
  ].join('\n');

describe('mensagens de erro do Prisma no log', () => {
  it('um lote enorme vira poucas linhas, mantendo a chamada e o motivo', () => {
    const msg = prismaMessage(5_000);
    expect(msg.length).toBeGreaterThan(500_000);

    const out = summarizeMessage(msg);

    expect(out.length).toBeLessThan(1_200);
    expect(out).toContain('Invalid `prisma.chat.createMany()` invocation:');
    expect(out).toContain('Unknown arg `accountLid`');
    expect(out).toContain('Argument conversationTimestamp');
    expect(out).not.toContain('Fulano 4999');
  });

  it('mensagem curta fica como está', () => {
    expect(summarizeMessage('Connection Closed')).toBe('Connection Closed');
  });

  it('slimErr mantém tipo, código e as primeiras linhas da pilha, sem os dados', () => {
    const err = Object.assign(new Error(prismaMessage(3_000)), { name: 'PrismaClientValidationError', clientVersion: '4.16.2' });
    err.stack = ['PrismaClientValidationError: ' + prismaMessage(3_000), ...Array.from({ length: 40 }, (_, i) => `    at fn${i} (file.js:${i}:1)`)].join('\n');

    const out = JSON.stringify(slimErr(err));

    expect(out.length).toBeLessThan(2_500);
    expect(out).toContain('PrismaClientValidationError');
    expect(out).toContain('4.16.2');
    expect(out).toContain('Unknown arg');
  });

  it('erro do Baileys (Boom) guarda o statusCode', () => {
    const boom = Object.assign(new Error('Connection Terminated'), { output: { statusCode: 428 } });
    expect(slimErr(boom)).toMatchObject({ message: 'Connection Terminated', statusCode: 428 });
  });

  it('valor que não é erro passa direto', () => {
    expect(slimErr('texto')).toBe('texto');
    expect(slimErr(undefined)).toBeUndefined();
  });
});
