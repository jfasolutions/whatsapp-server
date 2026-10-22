import type { RequestHandler } from 'express';
import { getHealth } from '../wa.js';

/** GET /health: para monitoramento (vigia, balanceador). Sempre 200 enquanto o serviço responde; o estado vem no corpo. */
export const health: RequestHandler = (_req, res) => {
  res.status(200).json(getHealth());
};
