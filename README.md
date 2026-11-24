# Replyo

**Every customer, answered.** AI customer support on WhatsApp and Telegram for Indian businesses.

> Status: **Phase 0 (foundations) done.** Phase 1 (chat in, AI reply out) is next.
> The plan, architecture, security model and design decisions live in [docs/](docs/PLAN.md).

## Quick start

You need [Docker](https://docs.docker.com/get-docker/) (Docker Desktop, OrbStack or Colima).

```bash
docker compose up --build
```

That's it: no keys and no `.env` file needed. It builds the images, creates the database
roles, applies migrations, seeds two demo businesses and starts everything:

| Service       | URL                          | What it is                                                |
| ------------- | ---------------------------- | --------------------------------------------------------- |
| api           | http://localhost:3000/readyz | Webhooks, REST API, WebSocket (grows from Phase 1)        |
| dashboard     | http://localhost:5173        | React app (placeholder until Phase 3)                     |
| mock-channels | http://localhost:4010        | Fake WhatsApp and Telegram APIs for development and tests |
| mailpit       | http://localhost:8025        | Catches every email the app sends                         |
| PostgreSQL    | 127.0.0.1:55432              | PostgreSQL 17 + pgvector                                  |
| Redis         | 127.0.0.1:56379              | Queues and caches                                         |

Every port is bound to 127.0.0.1, so nothing is reachable from your network. PostgreSQL and
Redis use 55432 and 56379 rather than the standard ports, so Replyo runs next to a PostgreSQL
or Redis you may already have.

Stop everything with `docker compose down` (add `-v` to also delete the local data).

## Developing with hot reload

You need Node.js 24 and pnpm 10 (`corepack enable` sets up the pinned pnpm version).

```bash
cp .env.example .env
pnpm install
docker compose up -d postgres redis mailpit
pnpm db:setup
pnpm dev
```

- `pnpm db:setup` creates the roles and database, applies migrations and seeds demo data (safe to rerun).
- `pnpm dev` runs api, worker, mock-channels and the dashboard on your machine and restarts them on every change.
- Stop the full Docker stack first if it is running: the ports are the same.

## Tests and checks

```bash
docker compose up -d postgres redis
pnpm test
```

- `pnpm test` runs both suites:
  - **unit:** pure logic, no services needed (`pnpm test:unit`);
  - **integration:** against real PostgreSQL and Redis (`pnpm test:int`). This covers tenant isolation (Row-Level Security), migrations and readiness. Integration tests use their own `replyo_test` database.
- `pnpm lint`, `pnpm typecheck` and `pnpm format:check` cover code quality.
- `pnpm secrets:scan` scans the working tree for secrets with gitleaks.

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) runs all of this on every pull
request, plus a full-history secret scan, a dependency audit and a Docker image build.

## How it is organised

```text
apps/
  api/            Express: health and readiness now; webhooks and REST API from Phase 1
  worker/         Background jobs (queues arrive in Phase 1)
  migrate/        Database CLI: bootstrap | migrate | seed | status | all
  mock-channels/  Fake WhatsApp Cloud API + fake Telegram Bot API
  dashboard/      React + Vite
packages/
  config/         Environment variables, validated at startup
  observability/  Logger that masks secrets and personal data; Sentry with scrubbing
  db/             SQL migrations, Row-Level Security, withTenant(), schema
  channels/       The channel-adapter contract (WhatsApp and Telegram, from Phase 1)
  shared/         IDs, graceful shutdown, health checks
docs/             Plan, architecture, security, edge cases, decisions
```

Each service is bundled into a single file (`apps/<name>/dist/`) and runs on a distroless,
non-root Node image with no `node_modules` and no shell.

## Security basics

- **Configuration comes only from environment variables.** `.env` is git-ignored, and every
  process refuses to start with a missing or invalid value.
- **Logs never contain message text, tokens or full phone numbers.** They are masked before
  anything is written.
- **The database keeps businesses apart (Row-Level Security).** The api and worker refuse to
  start with a database role that could bypass it.
- **Dependencies get a one-day waiting period after release, and install scripts are blocked**
  unless allowlisted (`pnpm-workspace.yaml`).

The full threat model is in [docs/SECURITY.md](docs/SECURITY.md).

## Troubleshooting

- **"port is already allocated":** another program uses one of the ports above. Change
  `POSTGRES_PORT` or `REDIS_PORT` in `.env`, or stop the other program.
- **Integration tests can't connect:** start the databases with `docker compose up -d postgres
redis`. If you changed the passwords in `.env`, tests read the same variables.
- **Colima users:** run `colima start` before `docker compose up`.
