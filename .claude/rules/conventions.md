# Rule: Code conventions

- **Imports**: use the `@packages/*` alias for anything under `src/packages/`
  (e.g. `import { Public } from '@packages/decorators'`) — never long relative `../../..` paths.
- **Validation**: every request body/query is validated with a **Zod v4** schema via
  `new ZodValidationPipe<Dto>(schema)`. RMQ `.rpc.controller.ts` handlers use the same schemas through
  `parseRpcPayload` (see `nestjs-feature-pattern.md`). DTOs are `z.infer<>` types, never hand-written interfaces.
  Pagination query schemas use plain `z.coerce.number()` fields (`page`/`limit`), not `z.preprocess`.
- **Secrets**: `.env*` files may be read and edited (no hook gate; user decision 2026-11-28). Never print secret values into chat or commit them. Reference config via `process.env` / `ConfigModule`.
  Reference config via `process.env` / `ConfigModule`.
- **Style**: single quotes, trailing commas, 100-char width, semicolons. Formatting/lint is
  auto-applied by a PostToolUse hook, so match surrounding code and let the hook normalize it.
- **Auth**: `JwtAuthGuard` also refuses a user row whose `isActive === false`, on top of the
  redis session check. Routes are guarded globally by `JwtAuthGuard`; add `@Public()` only for
  intentionally open endpoints, and `@Roles('ADMIN')` (from `@packages/decorators`, paired with
  `RolesGuard` from `@packages/guards`) for admin-only ones. `AdminRoleGuard` is also available
  in `@packages/guards`. Read the acting user with `@CurrentUser()` from `@packages/decorators`
  (returns the JWT payload; use `user.id`). **No fallback JWT secret**: read it only through
  `resolveJwtAccessSecret(configService)` (`@packages/configs/jwt-sign.config`) — including the `JwtModule` registrations in `app.module.ts` and `chat.module.ts` (`registerAsync`), so module and guard share one source. It throws when
  `JWT_ACCESS_SECRET`/`JWT_SECRET` is unset. Nothing is `@Public()` except health — the demo
  The agents AI endpoints (`POST /run`, RPC `ai.chat`/`ai.history`/`ai.clearHistory`) are temporarily commented out (2026-12-06) because every call starts a paid Claude session. Re-enable only after a per-user rate limit and a role check on `ai.chat`.
- **Zod `update` schemas**: Zod 4's `.partial()` KEEPS the `.default(...)` of wrapped fields, so
  `createX.partial()` makes an update that omits a field overwrite it with the default (tuition
  `status`→UNPAID, class `tuition/status/format`→0/OPEN/OFFLINE, schedule `format`, chapter/lesson
  `order`→0). Redeclare every defaulted field with `.extend({ field: <type>.optional() })` in the
  update schema — and do the same in gateway's copy of the schema, since gateway validates first
  and forwards the already-defaulted DTO. Date fields that can be cleared use
  `z.coerce.date().nullable().optional()` (`z.coerce.date()` alone turns `null` into 1970-01-01).
  `test/packages/entities/update-schemas.spec.ts` guards this.
- **Date helper** (`@packages/helpers/date.helper`): `toDate(value)` turns an ISO string into a
  `Date` (passes `Date`/`null`/`undefined` through). Use it on every date field of an insert/update
  that comes from an RPC payload — see `database.md`.
- **Helpers** (`@packages/helpers`): `checkUuidValid` / `generateCode` (from `generate.helper`),
  `hashData` / `compareData` (bcrypt from `hashingData.helper`), `buildListWhereClause` (for
  paginated list queries), `signAccessToken` / `signRefreshToken` (from `jwt.helper`).
- **Messages**: error strings in `ERROR_MESSAGES` (`src/data/constants`); success strings in
  `SUCCESS_MESSAGES` (same barrel). Never hardcode message text in services.
- **Swagger**: body/query schemas in `src/data/swaggers/data/{name}.swagger.ts`, response
  messages in `src/data/swaggers/messages/{name}.msg.ts`. Use `@ApiResponse()` decorator from
  `@packages/decorators` for success messages.
- **RabbitMQ per-target exchanges** (TS-01, `rmq-exchange.ts`, identical in all four services): with `RMQ_EXCHANGES=true` (all compose files) requests go to `rpc.<target>` and replies to `rpc.reply.<caller>`; no broker account may write to `amq.default`. A new caller/target pair needs both the `callers` list in the target's `main.ts` and the grants in `docker/rabbitmq/init-acl.mjs` (identical in four repos). Off, e.g. local dev as admin, Nest's default transport is used.
- **Every RPC handler that takes input parses it** (`parseRpcPayload`); `data` written to the DB
  must go through a `z.object` schema so unknown keys (e.g. another `tutorId`) are stripped.
- **Compose has no `env_file`**: a new env var must be listed under `environment` in
  `docker-compose.yml` (and in `scripts/check-env.mjs` if required).
- **RPC keys are limited per peer** (S-04): a valid MAC only proves which pair signed. third allow-lists patterns and roles in `rpc-caller.policy.ts`; user-service limits tutor's key to the two link patterns; tutor accepts only the gateway's key. A new cross-service call must be added there. tutor-service notifies as `SYSTEM`, never `ADMIN`. `RPC_ACTOR_SECRET` is ignored for any pair that has its `RPC_KEY_*`.
