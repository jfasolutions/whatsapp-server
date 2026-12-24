import type { PrismaClient } from '@prisma/client';

/**
 * O mesmo contato tem dois endereços no WhatsApp: o número (`...@s.whatsapp.net`) e o LID (`...@lid`). A mensagem é gravada
 * com o endereço usado no envio, mas a confirmação e o pedido de reenvio costumam chegar com o outro. O Baileys guarda o
 * par nas chaves da sessão (`lid-mapping-<número>` e `lid-mapping-<lid>_reverse`).
 */
type Db = Pick<PrismaClient, 'session' | 'message'>;

const PN = '@s.whatsapp.net';
const LID = '@lid';

/** O outro endereço do contato, ou null (grupo, transmissão ou par desconhecido). */
export async function alternateJid(db: Db, sessionId: string, jid: string): Promise<string | null> {
  const isLid = jid.endsWith(LID);
  if (!isLid && !jid.endsWith(PN)) return null;

  const user = jid.split('@')[0].split(':')[0];
  const row = await db.session.findUnique({
    select: { data: true },
    where: { sessionId_id: { sessionId, id: isLid ? `lid-mapping-${user}_reverse` : `lid-mapping-${user}` } },
  });
  if (!row) return null;

  const other = JSON.parse(row.data);
  return typeof other === 'string' && other ? `${other}${isLid ? PN : LID}` : null;
}

/**
 * Os outros números ligados ao mesmo LID. O `_reverse` guarda só o último número; quem trocou de número fica com dois
 * apontando para o LID, e a mensagem pode ter sido enviada pelo mais antigo.
 */
async function otherNumbersOf(db: Db, sessionId: string, lidJid: string): Promise<string[]> {
  if (!lidJid.endsWith(LID)) return [];
  const lid = lidJid.split('@')[0].split(':')[0];
  const rows = await db.session.findMany({
    select: { id: true },
    where: { sessionId, id: { startsWith: 'lid-mapping-' }, data: JSON.stringify(lid) },
  });
  return rows
    .map((r) => r.id.slice('lid-mapping-'.length))
    .filter((user) => !user.endsWith('_reverse'))
    .map((user) => `${user}${PN}`);
}

/** Roda a busca com o endereço recebido; sem resultado, repete com os outros endereços do mesmo contato. */
async function withAlternate<T>(
  db: Db,
  sessionId: string,
  jid: string,
  run: (jid: string) => Promise<T>,
  found: (result: T) => boolean
): Promise<T> {
  const result = await run(jid);
  if (found(result)) return result;

  const other = await alternateJid(db, sessionId, jid);
  if (other) {
    const viaOther = await run(other);
    if (found(viaOther)) return viaOther;
  }

  for (const number of await otherNumbersOf(db, sessionId, jid)) {
    if (number === other) continue;
    const viaNumber = await run(number);
    if (found(viaNumber)) return viaNumber;
  }
  return result;
}

type StoredKey = { remoteJid?: string | null; id?: string | null };

async function findStored(db: Db, sessionId: string, key: StoredKey) {
  if (!key.remoteJid || !key.id) return null;
  const id = key.id;
  return withAlternate(
    db,
    sessionId,
    key.remoteJid,
    (remoteJid) => db.message.findFirst({ where: { remoteJid, id, sessionId } }),
    (r) => r !== null
  );
}

/** Conteúdo de uma mensagem guardada (o Baileys pede para reenviar quando o destinatário não conseguiu abrir). */
export async function findStoredMessage(db: Db, sessionId: string, key: StoredKey) {
  return (await findStored(db, sessionId, key))?.message ?? undefined;
}

/** Status de uma mensagem guardada, ou null quando ela não está no banco. */
export async function findStoredStatus(db: Db, sessionId: string, key: StoredKey): Promise<number | null> {
  return (await findStored(db, sessionId, key))?.status ?? null;
}

/** Atualiza a mensagem guardada; devolve quantas linhas mudaram. */
export async function updateStoredMessage(
  db: Db,
  sessionId: string,
  key: StoredKey,
  data: Record<string, any>
): Promise<number> {
  if (!key.remoteJid || !key.id) return 0;
  const id = key.id;
  const result = await withAlternate(
    db,
    sessionId,
    key.remoteJid,
    (remoteJid) => db.message.updateMany({ data, where: { id, remoteJid, sessionId } }),
    (r) => r.count > 0
  );
  return result.count;
}
