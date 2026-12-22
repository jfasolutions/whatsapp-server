# Baileys API

An implementation of [@adiwajshing/Baileys](https://github.com/adiwajshing/Baileys) as a simple REST API with multiple device support

## Requirements

- **NodeJS** version **14.5.0** or higher
- **Prisma** [supported databases](https://www.prisma.io/docs/reference/database-reference/supported-databases). Tested on MySQL and PostgreSQL

## Installation

1. Download or clone this repo. If you want to skip the build step, you can download the prebuilt one (file with the `baileys-api-VERSION.tgz` name pattern) from the release page
2. Enter to the project directory
3. Install the dependencies

```sh
npm install
```

4. Build the project using the `build` script

```sh
npm run build
```

You can skip this part if you're using the prebuilt one from the release page

## Setup

1. Copy the `.env.example` file and rename it into `.env`, then update your [connection url](https://www.prisma.io/docs/reference/database-reference/connection-urls) in the `DATABASE_URL` field
1. Update your [provider](https://www.prisma.io/docs/reference/api-reference/prisma-schema-reference#fields) in the `prisma/schema.prisma` file if you're using database other than MySQL
1. Run your [migration](https://www.prisma.io/docs/reference/api-reference/command-reference#prisma-migrate)

```sh
npx prisma migrate (dev|deploy)
```

or push the schema

```sh
npx prisma db push
```

Don't forget to always re-run those whenever there's a change on the `prisma/schema.prisma` file

## `.env` Configurations

```env
# Listening Host
HOST="localhost"

# Listening Port
PORT="3000"

# Database Connection URL
DATABASE_URL="mysql://root:12345@localhost:3306/baileys_api"

# Reconnect Interval (in Milliseconds)
RECONNECT_INTERVAL="5000"

# Maximum Reconnect Attempts
MAX_RECONNECT_RETRIES="5"

# Maximum SSE QR Generation Attempts
SSE_MAX_QR_GENERATION="10"

# Pino Logger Level
LOG_LEVEL="warn"
```

## Usage

1. Make sure you have completed the **Installation** and **Setup** step
1. You can then start the app using the `start` script

```sh
npm run start
```

1. Now the endpoint should be available according to your environment variables configuration. Default is at `http://localhost:3000`

## API Docs

The API documentation is available online [here](https://documenter.getpostman.com/view/18988925/2s8Z73zWbg). You can also import the **Postman Collection File** `(postman_collection.json)` into your Postman App alternatively

## Notes

- There's no authentication, you may want to implement your own. I don't want to force anyone into using a specific authentication method, choose whatever you love

## Notice

This project is intended for learning purpose only, don't use it for spamming or any activities that's prohibited by **WhatsApp**


## Reconexão, saúde e vigia (Sendall)

**Reconexão.** Sessão com aparelho vinculado reconecta sempre: espera `RECONNECT_INTERVAL` (5 s) e dobra a cada falha seguida
até `RECONNECT_MAX_INTERVAL` (5 min); a espera volta ao início quando a conexão abre. Só desiste quando o WhatsApp encerra de
verdade: logout (401, apaga as credenciais, precisa de QR novo), bloqueio (403) ou outra conexão assumindo a sessão (440). Sessão
que nunca foi pareada (QR sem leitura) é descartada em vez de gerar QR sem parar, e não é restaurada no boot. A lógica está em
`src/reconnect.ts` (decisão) e `src/supervisor.ts` (estado e agendamento), ambas com testes.

**Saúde.** `GET /health` devolve, por sessão, `state` (`connected`, `connecting`, `reconnecting`, `disconnected`), `registered`,
`attempts`, `connectedSince`, `nextRetryAt`, `lastDisconnect` e `dropReason`, mais `uptimeSec` e memória. `GET /sessions` traz os
mesmos campos além de `id` e `status`. `POST /sessions/:sessionId/reconnect` recria o socket de uma sessão já pareada, sem QR
(200 já conectada, 202 iniciada, 404 desconhecida, 409 nunca pareada).

**Vigia.** `src/watchdog` consulta o `/health` a cada minuto e escala: sessão pareada fora por mais de 2 min, pede para reconectar
(até 3 vezes); sem efeito, ou serviço sem responder 3 vezes, reinicia (`WATCHDOG_RESTART_CMD`, padrão `pm2 restart index`, com
intervalo mínimo de 10 min e no máximo 3 por hora). Logout/bloqueio só geram aviso (exigem uma pessoa). Avisos por webhook
(`WATCHDOG_WEBHOOK_URL`) e/ou Telegram; sem configurar, ficam só no log. Subir tudo no PM2: `npm run build && pm2 startOrReload
ecosystem.config.cjs && pm2 save`. Fora do PM2 (systemd/container), rode `node dist/watchdog/index.js` e ajuste
`WATCHDOG_RESTART_CMD`.

**Memória.** A cada verificação o vigia registra uma linha `memory` (heap, RSS, tempo no ar, sessões conectadas e a última que caiu),
para mostrar se o consumo cresce aos poucos ou dispara numa reconexão: `grep '"memory"' ~/.pm2/logs/sendall-watchdog-out*.log`.

**Logs.** Erros do Prisma/Baileys são resumidos (`src/log-utils.ts`): antes, um lote recusado despejava o conteúdo inteiro e gerava
arquivos de dezenas de MB em segundos.

**Testes.** `npm test` (gera o cliente do Prisma e roda o vitest).

**Status reportado ao whats-api.** `GET /sessions` e `GET /sessions/:id/status` devolvem `AUTHENTICATED` só com a conexão aberta (antes
saía para qualquer sessão pareada, conectada ou não). Sessão pareada que está reconectando há menos de `STATUS_GRACE_MS` (padrão
2 min) ainda conta como conectada, para quedas de segundos não virarem aviso de "desconectado" seguido de "conectado"; passado
o prazo, vira `DISCONNECTED`. O estado verdadeiro está sempre em `state` (e em `GET /health`).

**Boot e vigia.** O serviço só passa a responder depois de restaurar as sessões do boot (uma a cada `BOOT_RECONNECT_STAGGER_MS`, 2 s). Por
isso o vigia só reinicia depois de `WATCHDOG_FAILURES_BEFORE_RESTART` (padrão 5) verificações seguidas sem resposta; com mais de ~150
sessões, aumente esse valor.
