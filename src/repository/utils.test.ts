import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { isLongLike, pickKnownFields, transformPrisma } from './utils.js';

// Long como o Baileys entrega: pode vir de OUTRA cópia da biblioteca `long`, então instanceof não funciona.
const long = (value: number) => ({ low: value, high: 0, unsigned: true, toNumber: () => value });

describe('campos do Baileys que o Prisma recusava (causa dos erros de gravação de 22/10)', () => {
  it('Long de outra cópia da biblioteca vira número', () => {
    expect(isLongLike(long(5))).toBe(true);
    expect(isLongLike({ low: 1, high: 0, unsigned: false })).toBe(true);
    expect(isLongLike(5)).toBe(false);
    expect(isLongLike(null)).toBe(false);

    const data = transformPrisma({ conversationTimestamp: long(1_700_000_000), ephemeralSettingTimestamp: long(7), tcTokenTimestamp: long(9) });
    expect(data).toEqual({ conversationTimestamp: 1_700_000_000, ephemeralSettingTimestamp: 7, tcTokenTimestamp: 9 });
  });

  it('Long serializado (só low/high) também vira número', () => {
    expect(transformPrisma({ t: { low: 5, high: 1, unsigned: true } }).t).toBe(4294967296 + 5);
  });

  it('só mantém as colunas que a tabela tem (lid, phoneNumber, accountLid, conditional saem)', () => {
    const contact = transformPrisma({ id: '5511@s.whatsapp.net', name: 'Fulano', lid: '123@lid', phoneNumber: '5511' }, true, 'Contact');
    expect(contact).toEqual({ id: '5511@s.whatsapp.net', name: 'Fulano' });

    const chat = transformPrisma({ id: '5511@s.whatsapp.net', unreadCount: 2, accountLid: 'x@lid', conditional: () => true, conversationTimestamp: long(3) }, true, 'Chat');
    expect(chat).toEqual({ id: '5511@s.whatsapp.net', unreadCount: 2, conversationTimestamp: 3 });
  });

  it('sem informar o modelo, mantém tudo (comportamento antigo)', () => {
    expect(transformPrisma({ id: 'a', qualquer: 1 })).toEqual({ id: 'a', qualquer: 1 });
  });

  it('pickKnownFields com conjunto nulo devolve tudo', () => {
    const data = { a: 1, b: 2 };
    expect(pickKnownFields(data, null)).toBe(data);
    expect(pickKnownFields(data, new Set(['a']))).toEqual({ a: 1 });
  });

  it('null em coluna Json vira DbNull; nas outras colunas continua null', () => {
    const data = transformPrisma({ message: null, pushName: null, status: 4 }, false, 'Message') as any;
    expect(data).toEqual({ message: Prisma.DbNull, pushName: null, status: 4 });
    expect(transformPrisma({ message: null }, true, 'Message')).toEqual({});
  });

  it('remove nulos e converte Uint8Array em Buffer, como antes', () => {
    const out = transformPrisma({ id: 'a', name: null, tcToken: new Uint8Array([1, 2]) }, true, 'Chat');
    expect(out).not.toHaveProperty('name');
    expect(Buffer.isBuffer((out as { tcToken: unknown }).tcToken)).toBe(true);
  });
});
