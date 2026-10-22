import { PrismaClient } from '@prisma/client';
import pino from 'pino';
import { slimErr } from './log-utils.js';

export const prisma = new PrismaClient();
// `err`/`error` enxutos: o Prisma põe todo o lote recusado dentro da mensagem (linhas de dezenas de MB; ver log-utils.ts).
export const logger = (pino as any)({
  level: process.env.LOG_LEVEL || 'debug',
  serializers: { err: slimErr, error: slimErr },
});
