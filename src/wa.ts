import type { ConnectionState, proto, SocketConfig, WASocket } from '@whiskeysockets/baileys';
// Use dynamic import for runtime values from baileys (ESM-only) inside createSession
import type { Boom } from '@hapi/boom';
import { initStore, Store, useSession } from './repository/index.js';
import { findStoredMessage } from './repository/jid-alias.js';
//import { useSession } from '@f3lpz/baileys-store';
import type { Response } from 'express';
import { toDataURL } from 'qrcode';
import { logger, prisma } from './shared.js';
import { delay } from './utils.js';
import { reportedStatus, SessionSupervisor, wsStatusOf } from './supervisor.js';

// O Baileys 7 tem um destroy() próprio (Promise<void>); o nosso o substitui e devolve se o logout funcionou.
type Session = Omit<WASocket, 'destroy'> & {
  sessionId: string;
  destroy: (logout?: boolean) => Promise<boolean>;
  store: Store;
};

const sessions = new Map<string, Session>();
const SSEQRGenerations = new Map<string, number>();

// Reconexão: espera inicial RECONNECT_INTERVAL (5 s), dobrando a cada falha seguida até RECONNECT_MAX_INTERVAL (5 min), e
// sem limite de tentativas para quem tem aparelho vinculado (ver reconnect.ts). Antes eram 5 tentativas e depois disso a
// sessão era abandonada até alguém reiniciar o serviço (queda de rede/DNS de poucos minutos bastava).
const RECONNECT_INTERVAL = Number(process.env.RECONNECT_INTERVAL || 5000);
const RECONNECT_MAX_INTERVAL = Number(process.env.RECONNECT_MAX_INTERVAL || 300000);
// Tempo que uma sessão pareada, reconectando, ainda é reportada como conectada (oscilações curtas não viram aviso).
const STATUS_GRACE_MS = Number(process.env.STATUS_GRACE_MS || 120000);
export const supervisor = new SessionSupervisor({ baseMs: RECONNECT_INTERVAL, maxMs: RECONNECT_MAX_INTERVAL });
const SSE_MAX_QR_GENERATION = Number(process.env.SSE_MAX_QR_GENERATION || 5);
// No boot, todas as sessões salvas reconectam de uma vez — com várias
// sessões reais isso é uma rajada de handshakes simultâneos (WebSocket +
// troca de chaves Signal) do mesmo IP, exatamente o padrão que a detecção
// de abuso do WhatsApp vigia (visto em relatos de ban no GitHub do
// Baileys). Espaçar o início de cada uma evita a rajada sem atrasar
// perceptivelmente o boot como um todo.
const BOOT_RECONNECT_STAGGER_MS = Number(process.env.BOOT_RECONNECT_STAGGER_MS || 2000);
const SESSION_CONFIG_ID = 'session-config';

// Versão do WhatsApp Web que o socket informa ao conectar. O WhatsApp recusa (code 405 "Connection Failure") versões
// antigas. `fetchLatestBaileysVersion` lê um JSON do repositório do Baileys, que atrasa: em 01/12/2026 ele ainda trazia
// 2.3000.1043857760 e TODAS as sessões passaram a falhar com 405. `fetchLatestWaWebVersion` lê a versão que o próprio
// web.whatsapp.com serve agora. Guardada por 6 h (uma consulta por sessão no boot seria desperdício) e, se a consulta
// falhar, usa a última boa e por fim a do repositório do Baileys.
const WA_VERSION_TTL_MS = Number(process.env.WA_VERSION_TTL_MS || 6 * 60 * 60 * 1000);
let waVersionCache: { version: [number, number, number]; at: number } | null = null;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function resolveWaVersion(baileys: any): Promise<[number, number, number]> {
  if (waVersionCache && Date.now() - waVersionCache.at < WA_VERSION_TTL_MS) {
    return waVersionCache.version;
  }
  for (const fn of ['fetchLatestWaWebVersion', 'fetchLatestBaileysVersion']) {
    try {
      const res = await baileys[fn]?.();
      // `isLatest: false` = a consulta falhou e o Baileys devolveu a versão embutida: tenta a próxima fonte.
      if (res?.version?.length === 3 && res.isLatest !== false) {
        waVersionCache = { version: res.version, at: Date.now() };
        if (fn !== 'fetchLatestWaWebVersion') {
          logger.warn({ fn, version: res.version }, 'Versão do WhatsApp Web veio da fonte reserva');
        }
        return waVersionCache.version;
      }
    } catch (err) {
      logger.warn({ err, fn }, 'Falha ao consultar a versão do WhatsApp Web');
    }
  }
  if (waVersionCache) {
    return waVersionCache.version; // vencida, mas melhor que nada
  }
  return (await baileys.fetchLatestBaileysVersion()).version;
}

export async function init() {
  await initStore({ prisma, logger });
  const saved = await prisma.session.findMany({
    select: { sessionId: true, data: true },
    where: { id: { startsWith: SESSION_CONFIG_ID } },
  });

  for (const { sessionId, data } of saved) {
    // Sessão que nunca foi pareada (QR não lido) não tem o que reconectar: recriá-la a cada boot só gerava QR sem parar.
    if (!(await hasPairedDevice(sessionId))) {
      logger.warn({ sessionId }, 'Sessão sem aparelho vinculado: não será restaurada (removida)');
      await prisma.session.deleteMany({ where: { sessionId } });
      continue;
    }
    const { readIncomingMessages, ...socketConfig } = JSON.parse(data);
    startSession({ sessionId, readIncomingMessages, socketConfig });
    await delay(BOOT_RECONNECT_STAGGER_MS);
  }
}

/** A sessão tem aparelho vinculado (credenciais com `me`, gravadas depois do pareamento)? */
async function hasPairedDevice(sessionId: string): Promise<boolean> {
  const row = await prisma.session.findUnique({ select: { data: true }, where: { sessionId_id: { id: 'creds', sessionId } } });
  if (!row) return false;
  try {
    return !!JSON.parse(row.data)?.me?.id;
  } catch {
    return false;
  }
}

/** createSession sem deixar a falha virar "unhandled rejection" (derrubava o processo): se não subir, tenta de novo. */
function startSession(options: createSessionOptions) {
  createSession(options).catch((e) => {
    logger.error(e, 'createSession falhou; nova tentativa agendada');
    supervisor.retryLater(options.sessionId, () => startSession(options));
  });
}

type createSessionOptions = {
  sessionId: string;
  res?: Response;
  SSE?: boolean;
  readIncomingMessages?: boolean;
  socketConfig?: SocketConfig;
};

export async function createSession(options: createSessionOptions) {
  const { sessionId, res, SSE = false, readIncomingMessages = false, socketConfig } = options;
  const configID = `${SESSION_CONFIG_ID}-${sessionId}`;
  // Dynamically import baileys runtime helpers to avoid require() of ESM module
  // Novo socket: cancela reconexão pendente e invalida o anterior (os eventos dele passam a ser ignorados).
  const token = supervisor.begin(sessionId);
  const previous = sessions.get(sessionId);
  if (previous) {
    try {
      previous.store?.unlisten();
      (previous as any).end?.(undefined);
    } catch {
      // socket anterior já estava fechado
    }
  }
  const baileys = await import('@whiskeysockets/baileys');
  // makeWASocket may be the default export
  // cast to any to avoid circular type issues at runtime
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const makeWASocket: any = baileys.default ?? (baileys as any).makeWASocket;
  const { Browsers, DisconnectReason, isJidBroadcast, makeCacheableSignalKeyStore, getUrlInfo } = baileys as any;
  const version = await resolveWaVersion(baileys);
  let connectionState: Partial<ConnectionState> = { connection: 'close' };
  // immediate console log to ensure we always see when a session creation starts
  // eslint-disable-next-line no-console
  console.log(`createSession START sessionId=${sessionId} SSE=${SSE} readIncoming=${readIncomingMessages}`);
  logger.info({ sessionId, SSE, readIncomingMessages }, 'Starting createSession');

  // Retorna se o logout de verdade (o WhatsApp avisado, dispositivo some de
  // "Aparelhos conectados" no celular) funcionou — Promise.allSettled em vez
  // de Promise.all porque queremos SEMPRE terminar a limpeza local (banco +
  // mapa em memória) mesmo que o logout falhe, e precisamos saber qual dos
  // dois aconteceu pra responder direito pra quem chamou.
  //
  // wipeData controla se as credenciais salvas (prisma.session e o resto)
  // são apagadas. Isso só pode ser true quando o WhatsApp de fato confirmou
  // o logout (DisconnectReason.loggedOut) — dar as credenciais como perdidas
  // só porque esgotaram as tentativas de reconexão (doNotReconnect) forçaria
  // um QR code novo por causa de uma simples queda de rede/energia, mesmo
  // com o aparelho continuando linkado de verdade no WhatsApp.
  const destroy = async (logout = true, wipeData = true) => {
    let logoutSucceeded = !logout;
    try {
      const tasks: Promise<unknown>[] = [logout ? socket.logout() : Promise.resolve()];
      if (wipeData) {
        tasks.push(
          prisma.chat.deleteMany({ where: { sessionId } }),
          prisma.contact.deleteMany({ where: { sessionId } }),
          prisma.message.deleteMany({ where: { sessionId } }),
          prisma.groupMetadata.deleteMany({ where: { sessionId } }),
          prisma.session.deleteMany({ where: { sessionId } })
        );
      }
      const [logoutResult] = await Promise.allSettled(tasks);
      if (logout) {
        logoutSucceeded = logoutResult.status === 'fulfilled';
        if (!logoutSucceeded) {
          logger.error(
            (logoutResult as PromiseRejectedResult).reason,
            'Falha ao enviar o logout pro WhatsApp — sessão local removida mesmo assim, aparelho pode continuar em "Aparelhos conectados" no celular'
          );
        }
      }
    } catch (e) {
      logger.error(e, 'An error occurred during session destroy');
    } finally {
      sessions.delete(sessionId);
    }
    return logoutSucceeded;
  };

  const isPaired = () => !!(state.creds as any)?.me?.id;

  const handleConnectionClose = () => {
    const lastError = connectionState.lastDisconnect?.error as Boom | undefined;
    const code = lastError?.output?.statusCode;
    const decision = supervisor.onClose(
      sessionId,
      token,
      { code, reason: lastError?.message, registered: isPaired() },
      () => startSession(options)
    );
    // Evento de um socket que já foi trocado por outro: ignora (senão cada troca disparava outra reconexão).
    if (!decision) return;

    const detail =
      decision.action === 'retry'
        ? ` attempt=${decision.attempt} delayMs=${decision.delayMs}`
        : decision.action === 'drop'
        ? ` drop=${decision.reason} wipe=${decision.wipe}`
        : '';
    // eslint-disable-next-line no-console
    console.log(`handleConnectionClose sessionId=${sessionId} code=${code} action=${decision.action}${detail} reason="${lastError?.message ?? ''}"`);
    logger.info({ sessionId, code, action: decision.action }, 'Connection closed');

    if (decision.action === 'drop') {
      if (res) {
        !SSE && !res.headersSent && res.status(500).json({ error: 'Unable to create session' });
        res.end();
      }
      // A conexão já fechou nesse ponto: socket.logout() aqui sempre falharia ("Connection Closed"), então o WhatsApp
      // não é avisado — só dá para deslogar de verdade com o socket de pé (botão "Desconectar", ver deleteSession).
      // As credenciais só são apagadas quando já não valem (logout confirmado pelo WhatsApp, ou sessão que nunca foi
      // pareada). Banimento/substituição e quedas de rede mantêm as credenciais.
      destroy(false, decision.wipe);
      return;
    }

    if (decision.action === 'retry') {
      logger.info({ attempts: decision.attempt, delayMs: decision.delayMs, sessionId }, 'Reconnecting...');
    }
    // A nova tentativa já foi agendada pelo supervisor (recria o socket com as mesmas opções).
  };

  const handleNormalConnectionUpdate = async () => {
    if (connectionState.qr?.length) {
      // eslint-disable-next-line no-console
      console.log(`connection.update QR for sessionId=${sessionId} qrLength=${connectionState.qr.length}`);
      logger.info({ sessionId, qrLength: connectionState.qr.length }, 'QR received in connection.update');
      if (res && !res.headersSent) {
        try {
          const qr = await toDataURL(connectionState.qr);
          logger.info({ sessionId, qrDataLength: qr.length }, 'QR converted to data URL; sending in HTTP response');
          res.status(200).json({ qr });
        } catch (e) {
          logger.error(e, 'An error occurred during QR generation');
          res.status(500).json({ error: 'Unable to generate QR' });
        }
        return;
      }
      // O QR já foi entregue na resposta HTTP. O WhatsApp gera um novo QR
      // a cada ~20s enquanto o usuário não escaneia (até uns 3 ciclos,
      // ~60s no total) — isso também dispara connection.update aqui. Antes
      // a sessão era destruída nesse ponto (por já não ter res disponível
      // pra responder de novo), matando o QR bem antes do cliente conseguir
      // ler/escanear. Só quem deve encerrar a sessão é o fechamento real da
      // conexão, tratado em handleConnectionClose.
    }
  };

  const handleSSEConnectionUpdate = async () => {
    let qr: string | undefined = undefined;
    if (connectionState.qr?.length) {
      logger.info({ sessionId, qrLength: connectionState.qr.length }, 'QR received in connection.update (SSE)');
      try {
        qr = await toDataURL(connectionState.qr);
        logger.info({ sessionId, qrDataLength: qr.length }, 'QR converted to data URL for SSE');
      } catch (e) {
        logger.error(e, 'An error occurred during QR generation');
      }
    }

    const currentGenerations = SSEQRGenerations.get(sessionId) ?? 0;
    if (!res || res.writableEnded || (qr && currentGenerations >= SSE_MAX_QR_GENERATION)) {
      res && !res.writableEnded && res.end();
      destroy();
      return;
    }

    const data = { ...connectionState, qr };
    if (qr) SSEQRGenerations.set(sessionId, currentGenerations + 1);
    logger.debug({ sessionId, data: { connection: connectionState.connection, hasQr: !!qr } }, 'Writing SSE data');
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  const handleConnectionUpdate = SSE ? handleSSEConnectionUpdate : handleNormalConnectionUpdate;
  const { state, saveCreds } = await useSession(sessionId);
  logger.info({ sessionId, hasCreds: !!state?.creds }, 'Loaded session state');
  supervisor.markRegistered(sessionId, token, !!(state.creds as any)?.me?.id);

  // Ensure user-provided socketConfig cannot force QR printing in terminal
  const finalSocketConfig = { ...(socketConfig || {}) };
  if ('printQRInTerminal' in finalSocketConfig) delete (finalSocketConfig as any).printQRInTerminal;

  const socket = makeWASocket({
    // Do not print QR in terminal; we'll return it via the HTTP response/SSE
    printQRInTerminal: false,
    version,
    auth: {
      creds: state.creds,
      // Sem isso, toda leitura de chave Signal (pre-key, session record, sender-key)
      // vai direto no MySQL — em cada mensagem enviada/recebida. O cache evita
      // reconsultar o banco pra chaves já lidas nesta sessão em memória.
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    // "SendALL" no nome do dispositivo em "Aparelhos conectados" é um sinal
    // fácil de identificar como automação — usar um identificador comum
    // (Ubuntu/Chrome) reduz a chance de bloqueio.
    browser: Browsers.ubuntu('Chrome'),
    // Sem isso, um link na mensagem sai cru (sem card/imagem) — o Baileys só
    // gera o preview se alguém fornecer essa função (usa link-preview-js por
    // baixo, já era dependência instalada mas nunca conectada aqui).
    generateHighQualityLinkPreview: true,
    getUrlInfo: (text: string) => getUrlInfo(text, { thumbnailWidth: 192, fetchOpts: { timeout: 5000 } }),
   // ...finalSocketConfig,
  logger,
  shouldIgnoreJid: (jid: string) => isJidBroadcast(jid),
  getMessage: async (key: any) => {
      // Pedido de reenvio: sem achar a mensagem, o destinatário fica preso em "Aguardando mensagem".
      return (await findStoredMessage(prisma, sessionId, key)) as proto.IMessage | undefined;
    },
  });
  logger.info({ sessionId }, 'Socket created');

  const store = new Store(sessionId, socket.ev);
  sessions.set(sessionId, { ...socket, sessionId, destroy, store });

  socket.ev.on('creds.update', saveCreds);
  socket.ev.on('connection.update', (update: any) => {
    // Socket antigo (já trocado): ignora.
    if (!supervisor.isCurrent(sessionId, token)) return;
    connectionState = update;
    const { connection } = update;

    if (connection === 'open') {
      supervisor.onOpen(sessionId, token);
      SSEQRGenerations.delete(sessionId);
    }
    if (connection === 'close') handleConnectionClose();
    handleConnectionUpdate();
  });

  if (readIncomingMessages) {
  socket.ev.on('messages.upsert', async (m: any) => {
      const message = m.messages[0];

      if (message.key.fromMe || m.type !== 'notify') return;

      await delay(1000);
      await socket.readMessages([message.key]);
    });
  }

  await prisma.session.upsert({
    create: {
      id: configID,
      sessionId,
      data: JSON.stringify({ readIncomingMessages, ...socketConfig }),
    },
    update: {},
    where: { sessionId_id: { id: configID, sessionId } },
  });
}

export function getSessionStatus(session: Session) {
  return reportedStatus(supervisor.info(session.sessionId), wsStatusOf(session.ws), Date.now(), STATUS_GRACE_MS);
}

function sessionDetail(id: string) {
  const info = supervisor.info(id);
  return info
    ? {
        state: info.state,
        registered: info.registered,
        attempts: info.attempts,
        connectedSince: info.connectedSince,
        nextRetryAt: info.nextRetryAt,
        downSince: info.downSince,
        lastDisconnect: info.lastDisconnect,
        dropReason: info.dropReason,
      }
    : {};
}

export function listSessions() {
  // Campos novos além de id/status (compatível com quem já consome): `state` diz se está conectada, reconectando ou desistida.
  return Array.from(sessions.entries()).map(([id, session]) => ({
    id,
    status: getSessionStatus(session),
    ...sessionDetail(id),
  }));
}

/** Resumo para monitoramento (GET /health): o serviço está de pé e, por sessão, se o aparelho está conectado. */
export function getHealth() {
  const infos = supervisor.all();
  const mem = process.memoryUsage();
  return {
    status: infos.every((i) => !i.registered || i.state === 'connected') ? 'ok' : 'degraded',
    uptimeSec: Math.round(process.uptime()),
    heapUsedMb: Math.round(mem.heapUsed / 1048576),
    rssMb: Math.round(mem.rss / 1048576),
    sessions: infos.map((i) => ({ id: i.sessionId, ...sessionDetail(i.sessionId) })),
  };
}

/**
 * Força a reconexão de uma sessão que já foi pareada (usado pelo vigia e pelo painel): recria o socket com as
 * credenciais salvas, sem pedir QR. Não faz nada se ela já está conectada.
 */
export async function reconnectSession(sessionId: string): Promise<'connected' | 'started' | 'not-found' | 'unpaired'> {
  if (supervisor.info(sessionId)?.state === 'connected') return 'connected';

  const saved = await prisma.session.findUnique({
    select: { data: true },
    where: { sessionId_id: { id: `${SESSION_CONFIG_ID}-${sessionId}`, sessionId } },
  });
  if (!saved) return 'not-found';
  if (!(await hasPairedDevice(sessionId))) return 'unpaired';

  const { readIncomingMessages, ...socketConfig } = JSON.parse(saved.data);
  startSession({ sessionId, readIncomingMessages, socketConfig });
  return 'started';
}

export function getSession(sessionId: string) {
  return sessions.get(sessionId);
}

export async function deleteSession(sessionId: string): Promise<boolean> {
  const session = sessions.get(sessionId);
  if (!session) return false;
  const loggedOut = await session.destroy();
  supervisor.forget(sessionId);
  return loggedOut;
}

export function sessionExists(sessionId: string) {
  return sessions.has(sessionId);
}

export async function jidExists(
  session: Session,
  jid: string,
  type: 'group' | 'number' = 'number'
) {
  try {
      if (type === 'number') {
      const resultArray = await session.onWhatsApp(jid);
      const result = resultArray?.[0] ?? null;
      return result?.jid || null;
    }

    const groupMeta = await session.groupMetadata(jid);
    return !!groupMeta.id;
  } catch (e) {
    return Promise.reject(e);
  }
}

export async function getJid(
  session: Session,
  jid: string,
  type: 'group' | 'number' = 'number'
) {
  try {
    if (type === 'number') {
      const resultArray = await session.onWhatsApp(jid);
      const result = resultArray?.[0] ?? null;
      return result?.jid || null;
    }

    const groupMeta = await session.groupMetadata(jid);
    return groupMeta.id;
  } catch (e) {
    return Promise.reject(e);
  }
}
