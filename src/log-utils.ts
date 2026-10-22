/**
 * Erros enxutos para o log. O Prisma, quando recusa um lote da sincronização de histórico (milhares de contatos,
 * chats e mensagens), coloca TODO o conteúdo enviado dentro da mensagem do erro: eram linhas de dezenas de MB
 * (arquivos de 40 a 87 MB em segundos), enchendo disco e CPU do Pi e escondendo o motivo de verdade.
 */

const MAX_MESSAGE = 800;
const MAX_STACK_LINES = 8;

/** Linhas que explicam o motivo do erro do Prisma (e não os dados enviados). */
const REASON_LINE = /^(Unknown arg|Unknown argument|Argument |Invalid value|Expected |Got invalid|Unique constraint|Foreign key|Can't reach|Timed out|Transaction|Inconsistent|Value out of range)/;

export function summarizeMessage(message: string, max = MAX_MESSAGE): string {
  if (message.length <= max) return message;

  const lines = message.split('\n');
  const head = lines.find((l) => l.trim() !== '')?.trim() ?? '';
  const reasons = lines
    .map((l) => l.trim())
    .filter((l) => REASON_LINE.test(l))
    .map((l) => (l.length > 160 ? `${l.slice(0, 160)}…` : l));
  const unique = Array.from(new Set(reasons)).slice(0, 8);

  const out = [head, ...unique].join('\n');
  return `${out.length > max ? `${out.slice(0, max)}…` : out}\n(mensagem original de ${message.length} caracteres, resumida)`;
}

/** Serializador de erros do pino: mantém tipo, código e a causa, sem os dados gigantes. */
export function slimErr(err: unknown): unknown {
  if (!err || typeof err !== 'object') return err;
  const e = err as Record<string, unknown> & { message?: unknown; stack?: unknown; name?: unknown };

  const out: Record<string, unknown> = {
    type: e.name ?? e.constructor?.name ?? 'Error',
    message: typeof e.message === 'string' ? summarizeMessage(e.message) : e.message,
  };
  if (typeof e.stack === 'string') out.stack = e.stack.split('\n').slice(0, MAX_STACK_LINES).join('\n');
  for (const key of ['code', 'statusCode', 'clientVersion', 'errorCode']) {
    if (e[key] !== undefined) out[key] = e[key];
  }
  const output = e.output as { statusCode?: number } | undefined;
  if (output?.statusCode !== undefined) out.statusCode = output.statusCode;
  return out;
}
