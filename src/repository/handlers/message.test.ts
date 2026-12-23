import { EventEmitter } from 'node:events';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import messageHandler from './message.js';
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
        if (row) Object.assign(row, data);
        return { count: row ? 1 : 0 };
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
