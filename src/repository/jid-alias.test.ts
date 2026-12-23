import { EventEmitter } from 'node:events';
import axios from 'axios';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import messageHandler, { invalidateWebhookCache } from './handlers/message.js';
import { alternateJid, findStoredMessage, updateStoredMessage } from './jid-alias.js';
import { setLogger, setPrisma } from './shared.js';

const PN = '5531999990000@s.whatsapp.net';
const LID = '117669403594807@lid';

/** Banco em memória com o mínimo que o código usa. */
function fakeDb() {
  const messages = [
    { sessionId: 's1', remoteJid: PN, id: 'A', status: 1, message: { conversation: 'oi' } },
    { sessionId: 's2', remoteJid: PN, id: 'A', status: 1, message: { conversation: 'outra sessão' } },
    { sessionId: 's1', remoteJid: '5531888880000@s.whatsapp.net', id: 'B', status: 1, message: { conversation: 'de outro contato' } },
    { sessionId: 's1', remoteJid: '5511777770000@s.whatsapp.net', id: 'D', status: 1, message: { conversation: 'ao número antigo' } },
    { sessionId: 's1', remoteJid: LID, id: 'C', status: 1, message: { conversation: 'gravada com lid' } },
  ];
  const session: Record<string, string> = {
    'lid-mapping-5531999990000': '"117669403594807"',
    // Número antigo da mesma pessoa: aponta para o LID, mas o _reverse já é do novo.
    'lid-mapping-5511777770000': '"117669403594807"',
    'lid-mapping-5531888880000': '"222"',
    'lid-mapping-117669403594807_reverse': '"5531999990000"',
  };
  // Como o Prisma, ignora o filtro undefined.
  const match = (w: any) =>
    messages.filter(
      (m) => m.sessionId === w.sessionId && (w.remoteJid === undefined || m.remoteJid === w.remoteJid) && m.id === w.id
    );
  const db = {
    session: {
      findUnique: async ({ where: { sessionId_id: k } }: any) =>
        k.sessionId === 's1' && session[k.id] ? { data: session[k.id] } : null,
      findMany: async ({ where }: any) =>
        where.sessionId !== 's1'
          ? []
          : Object.keys(session)
              .filter((id) => id.startsWith(where.id.startsWith) && session[id] === where.data)
              .map((id) => ({ id })),
    },
    message: {
      findFirst: async ({ where }: any) => match(where)[0] ?? null,
      updateMany: async ({ where, data }: any) => {
        const rows = match(where);
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
    },
    webhook: { findFirst: async () => null },
  };
  return { db: db as any, messages };
}

describe('número e LID do mesmo contato', () => {
  let db: any;
  let messages: ReturnType<typeof fakeDb>['messages'];
  beforeEach(() => ({ db, messages } = fakeDb()));

  it('traduz nos dois sentidos, mesmo com o aparelho no endereço', async () => {
    expect(await alternateJid(db, 's1', LID)).toBe(PN);
    expect(await alternateJid(db, 's1', '117669403594807:12@lid')).toBe(PN);
    expect(await alternateJid(db, 's1', PN)).toBe(LID);
  });

  it('grupo e contato sem par não têm outro endereço', async () => {
    expect(await alternateJid(db, 's1', '120363@g.us')).toBeNull();
    expect(await alternateJid(db, 's1', '999@lid')).toBeNull();
    expect(await alternateJid(db, 's2', LID)).toBeNull();
  });

  it('pedido de reenvio vindo com LID acha a mensagem enviada ao número', async () => {
    expect(await findStoredMessage(db, 's1', { remoteJid: LID, id: 'A' })).toEqual({ conversation: 'oi' });
    expect(await findStoredMessage(db, 's1', { remoteJid: PN, id: 'A' })).toEqual({ conversation: 'oi' });
    expect(await findStoredMessage(db, 's1', { remoteJid: PN, id: 'C' })).toEqual({ conversation: 'gravada com lid' });
  });

  it('contato com dois números no mesmo LID: acha a enviada ao número antigo', async () => {
    expect(await findStoredMessage(db, 's1', { remoteJid: LID, id: 'D' })).toEqual({ conversation: 'ao número antigo' });
    expect(await updateStoredMessage(db, 's1', { remoteJid: LID, id: 'D' }, { status: 3 })).toBe(1);
  });

  it('não entrega a um contato a mensagem de outro', async () => {
    expect(await findStoredMessage(db, 's1', { remoteJid: LID, id: 'B' })).toBeUndefined();
  });

  it('atualiza só a mensagem certa', async () => {
    expect(await updateStoredMessage(db, 's1', { remoteJid: LID, id: 'A' }, { status: 3 })).toBe(1);
    expect(messages.map((m) => m.status)).toEqual([3, 1, 1, 1, 1]);
    expect(await updateStoredMessage(db, 's1', { remoteJid: LID, id: 'naoexiste' }, { status: 3 })).toBe(0);
  });

  it('a confirmação do WhatsApp com LID grava o status pelo evento', async () => {
    setPrisma(db);
    await setLogger({ info() {}, error() {}, warn() {}, debug() {} } as any);
    const ev = new EventEmitter();
    messageHandler('s1', ev as any).listen();
    ev.emit('messages.update', [{ key: { remoteJid: LID, id: 'A', fromMe: true }, update: { status: 4 } }]);
    await new Promise((r) => setTimeout(r, 20));
    expect(messages[0].status).toBe(4);
  });

  it('recibo do nosso próprio aparelho (sem destinatário) não mexe na mensagem nem avisa o webhook', async () => {
    const errors: unknown[] = [];
    const post = vi.spyOn(axios, 'post').mockResolvedValue({});
    db.webhook.findFirst = async () => ({ url: 'http://webhook.test' });
    db.$transaction = async (run: any) => run(db);
    db.message.update = vi.fn();
    setPrisma(db);
    await setLogger({ info() {}, error: (e: unknown) => errors.push(e), warn() {}, debug() {} } as any);
    invalidateWebhookCache('s1');
    messages[0].status = 4;

    const ev = new EventEmitter();
    messageHandler('s1', ev as any).listen();
    const own = (id: string) => ({ remoteJid: undefined, id, fromMe: true });
    ev.emit('messages.update', [
      { key: own('A'), update: { status: 3 } },
      { key: own('naoexiste'), update: { status: 3 } },
      // O recibo do contato, no mesmo lote, continua valendo.
      { key: { remoteJid: LID, id: 'C', fromMe: true }, update: { status: 3 } },
    ]);
    ev.emit('message-receipt.update', [{ key: own('A'), receipt: { userJid: '1@lid', receiptTimestamp: 1 } }]);
    await new Promise((r) => setTimeout(r, 20));

    expect(errors).toEqual([]);
    expect(messages.map((m) => m.status)).toEqual([4, 1, 1, 1, 3]);
    expect(db.message.update).not.toHaveBeenCalled();
    expect(post.mock.calls.map((c: any) => c[1].status_update.key.id)).toEqual(['C']);
    post.mockRestore();
    invalidateWebhookCache('s1');
  });
});
