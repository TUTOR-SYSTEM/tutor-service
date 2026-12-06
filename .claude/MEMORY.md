# Backend Memory — tutor-service (education domain)

## Project Structure

```
tutor-service/
├── src/
│   ├── main.ts                    # Bootstrap: CORS, interceptors, filters, RMQ listener (tutor_queue), listen (port 4001)
│   ├── app.module.ts              # Root module (imports all feature modules)
│   ├── app.controller.ts          # Health-check controller
│   ├── app.service.ts             # Health-check service
│   ├── database/
│   │   ├── database.module.ts     # Global module exporting PrismaService (PrismaClient)
│   │   └── prisma.service.ts      # PrismaService; Prisma schema is prisma/schema.prisma. Real tables: users, grades, classes, class_students, schedules,
│   │                               # class_sessions, curriculums, chapters, lessons, tuitions,
│   │                               # student_scores, ai_messages, attendances,
│   │                               # exercises, conversations, conversation_participants, messages,
│   │                               # tutor_settings, tutor_payment_settings
│   │                               # (categories/wallets/transactions are commented-out dead code;
│   │                               # notifications is owned by third-service)
│   ├── features/                  # class, schedule, session, curriculum, chapter, lesson, tuition,
│   │                               # exercise, attendance, chat, report, dashboard, agents, user,
│   │                               # tutor-settings (RPC only), notification (outbound helper, no
│   │                               # controller), rabbitmq (RmqModule/RmqProducer, global)
│   │                               # (no email/redis/uploads features here — those live in
│   │                               # `third-service`)
│   └── packages/                  # Shared utilities
│       ├── configs/               # JWT sign config
│       ├── decorators/            # @ApiResponse, @Public, @Roles, @CurrentUser decorators
│       ├── entities/              # DTOs + Zod schemas per domain (class, schedule, session, ...)
│       ├── filters/               # HttpExceptionFilter (global)
│       ├── guards/                # JwtAuthGuard (global), RolesGuard
│       ├── helpers/                # hashing, JWT, buildListWhereClause, generateCode
│       ├── interceptor/           # ResponseInterceptor, ErrorInterceptor, LoggerInterceptor
│       ├── interfaces/            # ApiResponseInterface, UserInterface
│       ├── pipes/                 # ZodValidationPipe
│       └── strategy/              # Google/Facebook Passport strategies
├── prisma/                        # schema.prisma + migrations/ (prisma migrate)
├── scripts/                       # Seed scripts (Bun runtime) — some (seed-categories/seed-wallet)
│                                   # target dropped tables, don't run them
└── test/                          # Jest + Supertest tests
```

## Feature Module Pattern

```
features/{name}/
├── {name}.module.ts     # Module definition
├── {name}.controller.ts # Route handlers (@Body with ZodValidationPipe)
├── {name}.service.ts    # Business logic
└── {name}.repository.ts # Prisma DB access (PrismaService)
```

`class` is the canonical reference feature — see `.claude/rules/nestjs-feature-pattern.md` for
the full layering and child-resource authorization rules. Every owned feature except `chat`
also has a `{name}.rpc.controller.ts` (see RPC status below).

## RPC status

`gateway` reserves a `TUTOR_SERVICE` client (`tutor_queue`) and this repo's `main.ts` starts an
RMQ listener on that queue. **All 14 owned features have `@MessagePattern` responders** (`api-routes` and `course-progress` added 2026-12-06)
(`class`, `curriculum`, `chapter`, `lesson`, `tuition`, `schedule`, `session`, `exercise`,
`attendance`, `dashboard`, `agents`, `report`, `api-routes`, `course-progress`) — this service is reachable from `gateway`.
`chat` stays realtime-only (`chat.gateway.ts`, Socket.IO), no RPC responder. `tutor-settings`
adds `settings.*` patterns (RPC only, no HTTP controller). See
`../.claude/rules/architecture.md` and the `add-rpc-endpoint` skill for adding a new pattern.

## Environment Variables

| Variable                      | Description                    |
| ----------------------------- | ------------------------------- |
| `NODE_ENV`                    | Environment mode                |
| `PORT`                        | Server port (default `4001`)    |
| `DATABASE_URL`                | Postgres connection URL         |
| `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` | Must match `gateway`/`user` |
| `JWT_ACCESS_EXPIRES_SECONDS` / `JWT_REFRESH_EXPIRES_SECONDS` | Token TTLs |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` / `GOOGLE_CALLBACK_URL` | Referenced in code but OAuth actually happens in `gateway`/`user` |
| `RABBITMQ_URL`                | RabbitMQ connection (local `amqp://admin:admin@localhost:5672`; Railway: RabbitMQ service private URL) |
| `TUTOR_QUEUE`                 | RMQ listener queue (default `tutor_queue`) |

No `REDIS_*`/`MAIL_*`/`AWS_*`/`CLOUDINARY_*`/`RESEND_*` vars are read anywhere in `src/` —
those packages are installed but unused leftovers from the shared template. Don't configure them.

## Docker Services

`docker-compose.yml` provides Postgres (`POSTGRES_PORT`, default `5432`) and Redis
(`REDIS_PORT`, default `6380`→`6379`) containers — Redis runs but nothing in this repo connects
to it currently.

## Testing

- **One runner: Jest** (+ Supertest for e2e). `bun run test`/`test:e2e` both invoke Jest —
  there is no separate Bun-native test runner despite older docs having claimed one.
- Unit tests `*.spec.ts`, e2e `*.e2e-spec.ts`, both in `test/`.
- ESLint type-checks `test/` through `tsconfig.eslint.json` (tsconfig.json only includes `src/`).
  Type-aware `no-unsafe-*` rules are warnings for `test/` and errors for `src/`.

## Available Skills

`generate-controller`, `generate-db-table`, `generate-entity`, `generate-feature`,
`generate-module`, `generate-repository`, `generate-service` — all scoped to this repo's own
`class`-style layering. `jev-router` (`.claude/skills/jev-router/`) routes prompts to an agent/model
via the TypeSafe API through UserPromptSubmit / PreToolUse hooks in `.claude/settings.json`.

## Available Agents

`dev.md`, `review.md`, `security.md`, `test.md` — see `.claude/agents/`.

## Rules

`conventions.md`, `database.md`, `nestjs-feature-pattern.md` (this repo) plus
`../.claude/rules/architecture.md` and `shared-conventions.md` (cross-service).

## Selective File Reading Guideline (IMPORTANT)

**Do NOT read entire source code.** Only read files necessary for the task — see
`CLAUDE.md`'s "IMPORTANT: Selective File Reading" section for the full breakdown.

## Security hardening (2026-10-11, from gateway/reviews/tutor-review.md)

- Fixed: TUT-01 (curriculum/chapter/lesson ownership + gateway sends userId), TUT-02 (class create
  role/tutor rules), TUT-03/04/12/22 (Zod `.partial()` defaults, in tutor AND gateway schemas),
  TUT-05 (session date filter `toDate`), TUT-06 (chat join/read participant check), TUT-07
  (exercise tutor/self-grade), TUT-08 (`POST /run` no longer public), TUT-11 (PAID stamps paidDate),
  TUT-14 (HH:mm regex only), TUT-21 (no fallback JWT secret).
- NOT done: TUT-09 (agents.service SDK text extraction), 10, 13, 15 (retries/noAck), 16–20, 23–33.
  TUT-30 intentionally kept: `kafka.tutor` is used by `user` as a diagnostic endpoint.
