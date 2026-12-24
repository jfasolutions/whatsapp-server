import { EventEmitter } from 'node:events';
import axios from 'axios';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import messageHandler, { invalidateWebhookCache } from './message.js';
import { setLogger, setPrisma } from '../shared.js';

const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
const key = (id: string) => ({ remoteJid: '1@lid', id, fromMe: true });

/** Banco em memória com atraso, para as gravações ainda estarem em curso quando os recibos chegam. */
function slowDb() {
  const rows = new Map<string, any>();
  const db: any = {
    session: { findUnique: async () => null, findMany: async () => [] },
    webhook: { findFirst: async () => null },
    chat: { count: async () => 1 },
    message: {
      upsert: async ({ create, update, where }: any) => {
        await nap(5);
        const { id } = where.sessionId_remoteJid_id;
        rows.set(id, rows.has(id) ? { ...rows.get(id), ...update } : { ...create });
      },
      updateMany: async ({ where, data }: any) => {
        // A primeira atualização demora mais: sem fila, a segunda passa na frente dela.
        await nap(data.status === 3 ? 10 : 1);
        const row = rows.get(where.id);
        // Imita o filtro "status vazio ou menor que" do Prisma.
        const below = where.OR?.find((c: any) => c.status?.lt !== undefined)?.status.lt;
        if (!row || (below !== undefined && row.status != null && row.status >= below)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
      findFirst: async ({ where }: any) => (await nap(1), rows.get(where.id) ?? null),
      update: async ({ where, data }: any) => {
        await nap(1);
        Object.assign(rows.get(where.sessionId_remoteJid_id.id), data);
      },
    },
    $transaction: async (run: any) => run(db),
  };
  return { db, rows };
}

describe('recibos que chegam enquanto as mensagens ainda são gravadas (fila de uma reconexão)', () => {
  let db: any;
  let rows: Map<string, any>;
  let ev: EventEmitter;
  const errors: unknown[] = [];
  const ids = Array.from({ length: 10 }, (_, i) => `m${i}`);

  // O primeiro import do Baileys é lento e o handler o faz durante a gravação.
  beforeAll(() => import('@whiskeysockets/baileys'));

  beforeEach(async () => {
    ({ db, rows } = slowDb());
    errors.length = 0;
    setPrisma(db);
    await setLogger({ info() {}, error: (e: unknown) => errors.push(e), warn() {}, debug() {} } as any);
    ev = new EventEmitter();
    messageHandler('fila', ev as any).listen();
  });

  const save = () =>
    ev.emit('messages.upsert', {
      type: 'append',
      messages: ids.map((id) => ({ key: key(id), status: 2, message: { conversation: id }, messageTimestamp: 1 })),
    });
  const status = (value: number) => ev.emit('messages.update', ids.map((id) => ({ key: key(id), update: { status: value } })));

  it('não perde o status nem o recibo', async () => {
    save();
    status(4);
    ev.emit('message-receipt.update', ids.map((id) => ({ key: key(id), receipt: { userJid: '1@lid', readTimestamp: 5 } })));
    await nap(300);

    expect(errors).toEqual([]);
    expect(ids.map((id) => rows.get(id).status)).toEqual(ids.map(() => 4));
    expect(ids.map((id) => rows.get(id).userReceipt?.[0]?.readTimestamp)).toEqual(ids.map(() => 5));
  });

  it('"entregue" e depois "lida" termina em "lida"', async () => {
    save();
    await nap(120);
    status(3);
    status(4);
    await nap(300);
    expect(ids.map((id) => rows.get(id).status)).toEqual(ids.map(() => 4));
  });

  it('uma falha não trava as atualizações seguintes', async () => {
    save();
    await nap(120);
    const { updateMany } = db.message;
    db.message.updateMany = async () => {
      throw new Error('banco fora');
    };
    status(3);
    await nap(20);
    db.message.updateMany = updateMany;
    status(4);
    await nap(200);
    expect(errors.length).toBeGreaterThan(0);
    expect(rows.get('m0').status).toBe(4);
  });
});

describe('o status nunca anda para trás', () => {
  let rows: Map<string, any>;
  let ev: EventEmitter;
  let post: any;

  beforeAll(() => import('@whiskeysockets/baileys'));
  beforeEach(async () => {
    const slow = slowDb();
    rows = slow.rows;
    slow.db.webhook.findFirst = async () => ({ url: 'http://webhook.test' });
    setPrisma(slow.db);
    await setLogger({ info() {}, error() {}, warn() {}, debug() {} } as any);
    post = vi.spyOn(axios, 'post').mockResolvedValue({});
    invalidateWebhookCache('status');
    ev = new EventEmitter();
    messageHandler('status', ev as any).listen();
  });
  afterEach(() => post.mockRestore());

  const update = (id: string, change: Record<string, any>) => ev.emit('messages.update', [{ key: key(id), update: change }]);
  const sent = () => post.mock.calls.map((c: any) => c[1].status_update?.status).filter((v: any) => v !== undefined);

  it('"entregue" de outro aparelho do contato, depois de "lida", não grava nem vai ao webhook', async () => {
    rows.set('a', { status: 2 });
    update('a', { status: 4 });
    update('a', { status: 3 });
    await nap(60);
    expect(rows.get('a').status).toBe(4);
    expect(sent()).toEqual([4]);
  });

  it('continua subindo: entregue, lida, reproduzida', async () => {
    rows.set('a', { status: 2 });
    for (const status of [3, 4, 5]) update('a', { status });
    await nap(80);
    expect(rows.get('a').status).toBe(5);
    expect(sent()).toEqual([3, 4, 5]);
  });

  it('o resto da atualização vale mesmo com status atrasado, e o erro de envio é gravado', async () => {
    rows.set('a', { status: 4 });
    update('a', { status: 3, starred: true });
    await nap(40);
    expect(rows.get('a')).toMatchObject({ status: 4, starred: true });

    rows.set('b', { status: 1 });
    update('b', { status: 0 });
    await nap(40);
    expect(rows.get('b').status).toBe(0);
  });

  it('mensagem fora do banco continua avisando o webhook', async () => {
    update('fora', { status: 3 });
    await nap(40);
    expect(sent()).toEqual([3]);
  });

  it('a mesma mensagem entregue de novo não volta para "enviada", mas pode subir', async () => {
    const again = (id: string, status: number) =>
      ev.emit('messages.upsert', {
        type: 'append',
        messages: [{ key: key(id), status, message: { conversation: 'nova' }, messageTimestamp: 1 }],
      });
    rows.set('a', { status: 4 });
    rows.set('b', { status: 2 });
    again('a', 2);
    again('b', 4);
    again('c', 2);
    await nap(80);
    expect(rows.get('a')).toMatchObject({ status: 4, message: { conversation: 'nova' } });
    expect(rows.get('b').status).toBe(4);
    expect(rows.get('c').status).toBe(2);
  });
});

describe('mensagem apagada para todos', () => {
  it('limpa o conteúdo gravado e não troca a chave da mensagem', async () => {
    const { db, rows } = slowDb();
    const updateMany = vi.spyOn(db.message, 'updateMany');
    const errors: unknown[] = [];
    setPrisma(db);
    await setLogger({ info() {}, error: (e: unknown) => errors.push(e), warn() {}, debug() {} } as any);
    const ev = new EventEmitter();
    messageHandler('apagada', ev as any).listen();
    rows.set('a', { status: 4, key: key('a'), message: { conversation: 'segredo' } });

    // Como o Baileys manda: `message` nulo e, em `key`, a chave do aviso de exclusão (outro id).
    ev.emit('messages.update', [{ key: key('a'), update: { message: null, messageStubType: 1, key: key('aviso') } }]);
    await nap(40);

    expect(errors).toEqual([]);
    // O Prisma recusa null puro em coluna Json; tem que ser o DbNull.
    expect((updateMany.mock.calls[0][0] as any).data.message).toBe(Prisma.DbNull);
    expect(rows.get('a')).toMatchObject({ status: 4, messageStubType: 1, key: key('a') });
  });
});
