import type {
  BaileysEventEmitter,
  MessageUserReceipt,
  proto,
  WAMessageKey,
} from '@whiskeysockets/baileys';
// Avoid static import of ESM-only package; use dynamic import where runtime helpers are needed
import { useLogger, usePrisma } from '../shared.js';
import type { BaileysEventHandler } from '../types.js';
import { transformPrisma } from '../utils.js';
import { findStoredStatus, updateStoredMessage } from '../jid-alias.js';
import axios from 'axios';

const getKeyAuthor = (key: WAMessageKey | undefined | null) =>
  (key?.fromMe ? 'me' : key?.participant || key?.remoteJid) || '';

/**
 * Nada no whats-api lê o conteúdo de mensagens recebidas do banco — a entrega
 * real acontece pelo webhook logo abaixo. Persistimos só o necessário pro
 * funcionamento do protocolo:
 *  - mensagens enviadas por nós (fromMe): a Baileys usa `getMessage()` (wa.ts)
 *    pra reenviar quando o destinatário pede retry de decriptação;
 *  - mensagens de criação de enquete: necessárias pra somar votos depois
 *    (getAggregateVotesInPollMessage precisa do conteúdo original).
 * Mensagem recebida comum (texto/mídia) não precisa virar linha no MySQL.
 */
function shouldPersist(message: proto.IWebMessageInfo): boolean {
  if (message.key?.fromMe) return true;
  const content = message.message;
  return !!(
    content?.pollCreationMessage ||
    content?.pollCreationMessageV2 ||
    content?.pollCreationMessageV3
  );
}

// Cache do webhook por sessão, invalidado por invalidateWebhookCache() quando
// o webhook é criado/removido (ver controllers/session.ts). Evita 1 SELECT
// por mensagem recebida só pra saber a URL de entrega.
const webhookUrlCache = new Map<string, string | null>();

export function invalidateWebhookCache(sessionId: string) {
  webhookUrlCache.delete(sessionId);
}

async function getWebhookUrl(sessionId: string): Promise<string | null> {
  if (webhookUrlCache.has(sessionId)) return webhookUrlCache.get(sessionId)!;

  const prisma = usePrisma();
  const webhook = await prisma.webhook.findFirst({ where: { sessionId } });
  const url = webhook?.url ?? null;
  webhookUrlCache.set(sessionId, url);
  return url;
}

// Dedupe do envio de webhook em memória (a Baileys pode reemitir o mesmo id
// em reconexões). Como mensagem comum não vai mais pro banco, não dá mais
// pra usar "já existe no banco?" como dedupe — por isso esse cache local,
// limitado em tamanho (FIFO) pra não crescer indefinidamente.
const recentlyForwarded = new Map<string, true>();
const MAX_DEDUPE_ENTRIES = 5000;

function markForwarded(dedupeKey: string): boolean {
  if (recentlyForwarded.has(dedupeKey)) return false;

  recentlyForwarded.set(dedupeKey, true);
  if (recentlyForwarded.size > MAX_DEDUPE_ENTRIES) {
    const oldestKey = recentlyForwarded.keys().next().value;
    if (oldestKey !== undefined) recentlyForwarded.delete(oldestKey);
  }
  return true;
}

/**
 * O recibo de outro aparelho da nossa própria conta chega sem o destinatário (`remoteJid`). Ele não diz nada sobre o
 * contato e tem que ser ignorado: o Prisma descarta filtro undefined, então a busca só pelo id acharia a mensagem e
 * trocaria o "lida" do contato pelo "entregue" do nosso aparelho.
 */
const hasChat = (key: WAMessageKey) => !!key.remoteJid;

export default function messageHandler(sessionId: string, event: BaileysEventEmitter) {
  const prisma = usePrisma();
  const logger = useLogger();
  let listening = false;

  /**
   * Numa reconexão chegam centenas de mensagens e, logo atrás, os recibos delas. Sem ordem, o recibo procura uma mensagem
   * que ainda não foi gravada e se perde (ela fica "enviada" para sempre). Por isso as atualizações rodam uma por vez,
   * depois das gravações que começaram antes. As gravações não esperam nada, para não atrasar o webhook das recebidas.
   */
  let saves: Promise<unknown> = Promise.resolve();
  let updates: Promise<unknown> = Promise.resolve();
  const onError = (e: unknown) => logger.error(e, 'An error occured during message event');

  const saving =
    <A>(run: (arg: A) => unknown) =>
    (arg: A) => {
      const save = Promise.resolve(run(arg)).catch(onError);
      const before = saves;
      // Sem valor de retorno: guardar o resultado anterior dentro do novo cresceria para sempre.
      saves = save.then(() => before).then(() => undefined);
    };
  const afterSaves =
    <A>(run: (arg: A) => unknown) =>
    (arg: A) => {
      const before = saves;
      updates = updates
        .then(() => before)
        .then(() => run(arg))
        .then(() => undefined, onError);
    };

  const set: BaileysEventHandler<'messaging-history.set'> = async ({ messages, isLatest }) => {
    try {
      const validMessages = messages.filter(
        (m) => m.key?.id && m.key?.remoteJid && shouldPersist(m)
      );

      await prisma.$transaction(async (tx) => {
        if (isLatest) await tx.message.deleteMany({ where: { sessionId } });

        if (validMessages.length) {
          await tx.message.createMany({
            data: validMessages.map((message) => ({
              ...transformPrisma(message, true, 'Message'),
              key: message.key as unknown as object,
              remoteJid: message.key.remoteJid!,
              id: message.key.id!,
              sessionId,
            })),
          });
        }
      });
      logger.info(
        { received: messages.length, stored: validMessages.length },
        'Synced messages'
      );
    } catch (e) {
      logger.error(e, 'An error occured during messages set');
    }
  };

  const upsert: BaileysEventHandler<'messages.upsert'> = async ({ messages, type }) => {
    if (type !== 'append' && type !== 'notify') return;

    const webhookUrl = await getWebhookUrl(sessionId);

    for (const message of messages) {
      try {
        const dedupeKey = `${sessionId}:${message.key.id}`;
        if (message.message && webhookUrl && markForwarded(dedupeKey)) {
          axios
            .post(webhookUrl, { message })
            .catch((e) => logger.error(e, 'Failed to deliver webhook'));
        }

        if (!message.key.id || !message.key.remoteJid) continue;

        const baileys = await import('@whiskeysockets/baileys');
        const { jidNormalizedUser, toNumber } = baileys;
        const jid = jidNormalizedUser(message.key.remoteJid);

        if (shouldPersist(message)) {
          const data = transformPrisma(message, true, 'Message');
          // A mesma mensagem pode ser entregue de novo, com o status inicial: o que já está gravado só pode subir.
          const { status, ...changes } = data as typeof data & { status?: number };
          await prisma.message.upsert({
            select: { pkId: true },
            create: { ...data, remoteJid: jid, id: message.key.id, sessionId },
            update: changes,
            where: { sessionId_remoteJid_id: { remoteJid: jid, id: message.key.id, sessionId } },
          });
          if (typeof status === 'number') {
            await prisma.message.updateMany({
              data: { status },
              where: { remoteJid: jid, id: message.key.id, sessionId, OR: [{ status: null }, { status: { lt: status } }] },
            });
          }
        }

        if (type === 'notify') {
          const chatExists = (await prisma.chat.count({ where: { id: jid, sessionId } })) > 0;
          if (!chatExists) {
            event.emit('chats.upsert', [
              {
                id: jid,
                conversationTimestamp: toNumber(message.messageTimestamp),
                unreadCount: message.key.fromMe ? 0 : 1,
              },
            ]);
          }
        }
      } catch (e) {
        logger.error(e, 'An error occured during message upsert');
      }
    }
  };

  const update: BaileysEventHandler<'messages.update'> = async (updates) => {
    const webhookUrl = await getWebhookUrl(sessionId);

    for (const { update: received, key } of updates) {
      let update = received;
      if (!hasChat(key)) {
        logger.debug({ key, update }, 'Ignored message update without remoteJid');
        continue;
      }

      try {
        // O contato pode ter vários aparelhos: um lê e outro, horas depois, confirma a entrega. O status atrasado não vale,
        // nem aqui nem no webhook. O erro de envio (0) não é etapa da entrega e passa sempre.
        if (update.status && ((await findStoredStatus(prisma, sessionId, key)) ?? 0) > update.status) {
          const { status: _late, ...rest } = update;
          if (!Object.keys(rest).length) continue;
          update = rest;
        }

        // Na mensagem apagada, `key` é a chave do aviso de exclusão: gravada, trocaria a identidade da mensagem.
        if (update.key && update.key.id !== key.id) {
          const { key: _notice, ...rest } = update;
          update = rest;
        }

        // removeNullable=false: um update de revogação zera `message` pra
        // null explicitamente — precisamos mandar esse null pro updateMany,
        // senão o conteúdo antigo fica preso na linha.
        // A confirmação pode vir com o LID do contato e a mensagem estar gravada com o número (ver jid-alias).
        const count = await updateStoredMessage(
          prisma,
          sessionId,
          key,
          transformPrisma(update as Record<string, any>, false, 'Message')
        );
        if (count === 0) {
          logger.info({ update }, 'Got update for non existent message');
        }

        // Status de entrega/leitura só interessa pra mensagem que NÓS mandamos
        // (fromMe) - status >= DELIVERY_ACK(3) é o que dá pra mostrar como
        // check duplo (entregue) / check colorido (lido) no painel. Ninguém
        // encaminhava isso antes - só ficava salvo aqui, sem sair pro webhook.
        if (key.fromMe && webhookUrl && typeof update.status === 'number' && update.status >= 3) {
          axios
            .post(webhookUrl, { status_update: { key, status: update.status } })
            .catch((e) => logger.error(e, 'Failed to deliver status webhook'));
        }
      } catch (e) {
        logger.error(e, 'An error occured during message update');
      }
    }
  };

  const del: BaileysEventHandler<'messages.delete'> = async (item) => {
    try {
      if ('all' in item) {
        await prisma.message.deleteMany({ where: { remoteJid: item.jid, sessionId } });
        return;
      }

      const jid = item.keys[0].remoteJid!;
      await prisma.message.deleteMany({
        where: { id: { in: item.keys.map((k) => k.id!) }, remoteJid: jid, sessionId },
      });
    } catch (e) {
      logger.error(e, 'An error occured during message delete');
    }
  };

  const updateReceipt: BaileysEventHandler<'message-receipt.update'> = async (updates) => {
    for (const { key, receipt } of updates) {
      if (!hasChat(key)) {
        logger.debug({ key, receipt }, 'Ignored message receipt without remoteJid');
        continue;
      }

      try {
        await prisma.$transaction(async (tx) => {
          const message = await tx.message.findFirst({
            select: { userReceipt: true },
            where: { id: key.id!, remoteJid: key.remoteJid!, sessionId },
          });
          if (!message) {
            return logger.debug({ receipt }, 'Got receipt update for non existent message');
          }

          let userReceipt = (message.userReceipt || []) as unknown as MessageUserReceipt[];
          const recepient = userReceipt.find((m) => m.userJid === receipt.userJid);

          if (recepient) {
            userReceipt = [...userReceipt.filter((m) => m.userJid !== receipt.userJid), receipt];
          } else {
            userReceipt.push(receipt);
          }

          await tx.message.update({
            select: { pkId: true },
            data: transformPrisma({ userReceipt: userReceipt }),
            where: {
              sessionId_remoteJid_id: { id: key.id!, remoteJid: key.remoteJid!, sessionId },
            },
          });
        });
      } catch (e) {
        logger.error(e, 'An error occured during message receipt update');
      }
    }
  };

  const updateReaction: BaileysEventHandler<'messages.reaction'> = async (reactions) => {
    for (const { key, reaction } of reactions) {
      try {
        await prisma.$transaction(async (tx) => {
          const message = await tx.message.findFirst({
            select: { reactions: true },
            where: { id: key.id!, remoteJid: key.remoteJid!, sessionId },
          });
          if (!message) {
            return logger.debug({ update: reaction }, 'Got reaction update for non existent message');
          }

          const authorID = getKeyAuthor(reaction.key);
          const reactions = ((message.reactions || []) as proto.IReaction[]).filter(
            (r) => getKeyAuthor(r.key) !== authorID
          );

          if (reaction.text) reactions.push(reaction);
          await tx.message.update({
            select: { pkId: true },
            data: transformPrisma({ reactions: reactions }),
            where: {
              sessionId_remoteJid_id: { id: key.id!, remoteJid: key.remoteJid!, sessionId },
            },
          });
        });
      } catch (e) {
        logger.error(e, 'An error occured during message reaction update');
      }
    }
  };

  const listeners = {
    'messaging-history.set': saving(set),
    'messages.upsert': saving(upsert),
    'messages.update': afterSaves(update),
    'messages.delete': del,
    'message-receipt.update': afterSaves(updateReceipt),
    'messages.reaction': afterSaves(updateReaction),
  };

  const listen = () => {
    if (listening) return;

    event.on('messaging-history.set', listeners['messaging-history.set']);
    event.on('messages.upsert', listeners['messages.upsert']);
    event.on('messages.update', listeners['messages.update']);
    event.on('messages.delete', listeners['messages.delete']);
    event.on('message-receipt.update', listeners['message-receipt.update']);
    event.on('messages.reaction', listeners['messages.reaction']);
    listening = true;
  };

  const unlisten = () => {
    if (!listening) return;

    event.off('messaging-history.set', listeners['messaging-history.set']);
    event.off('messages.upsert', listeners['messages.upsert']);
    event.off('messages.update', listeners['messages.update']);
    event.off('messages.delete', listeners['messages.delete']);
    event.off('message-receipt.update', listeners['message-receipt.update']);
    event.off('messages.reaction', listeners['messages.reaction']);
    listening = false;
  };

  return { listen, unlisten };
}
