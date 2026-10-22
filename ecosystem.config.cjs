/**
 * PM2: serviço de WhatsApp + vigia.
 *
 *   pm2 startOrReload ecosystem.config.cjs      # sobe/atualiza os dois
 *   pm2 save                                    # lembra a lista depois de reiniciar a máquina
 *
 * O app do serviço continua se chamando "index" (o vigia reinicia por esse nome: WATCHDOG_RESTART_CMD).
 * O serviço roda com a pasta de trabalho em dist/, como sempre rodou no Pi (o .env da raiz chega pelo Prisma, que o procura
 * na raiz do projeto). O vigia usa a raiz, onde está o .env (dotenv).
 */
const path = require('node:path');

module.exports = {
  apps: [
    {
      name: 'index',
      script: path.join(__dirname, 'dist/index.js'),
      cwd: path.join(__dirname, 'dist'),
      // Em 14-15/10 o processo estourou a memória (heap ~1,7 GB) e caiu: reinicia antes disso, de forma limpa.
      max_memory_restart: '1G',
      node_args: '--max-old-space-size=1536',
      // Se cair em laço (erro de configuração, banco fora), espera cada vez mais entre as subidas.
      exp_backoff_restart_delay: 200,
      // Dá tempo de a sessão fechar o socket antes de matar o processo.
      kill_timeout: 10_000,
      autorestart: true,
    },
    {
      name: 'sendall-watchdog',
      script: path.join(__dirname, 'dist/watchdog/index.js'),
      cwd: __dirname,
      max_memory_restart: '150M',
      autorestart: true,
      // Avisos opcionais (defina no .env ou aqui): WATCHDOG_WEBHOOK_URL, WATCHDOG_TELEGRAM_BOT_TOKEN, WATCHDOG_TELEGRAM_CHAT_ID.
      env: {
        WATCHDOG_RESTART_CMD: 'pm2 restart index',
      },
    },
  ],
};
