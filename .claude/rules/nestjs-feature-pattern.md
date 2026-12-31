# Rule: NestJS feature pattern

When adding or modifying a feature under `src/features/{name}/`, follow the established
layering — do not invent new shapes. Use `class` (`src/features/class/*`) as the canonical
reference. (The old `category`/`wallet`/`transaction` finance features have been removed —
this is now an education / tutoring domain.)

- **Layers**: `{name}.controller.ts` → `{name}.service.ts` → `{name}.repository.ts`, plus
  `{name}.module.ts`. Controllers hold no business logic (they only read `@CurrentUser()` and
  delegate); repositories hold all Prisma access (`PrismaService`). Every owned feature (all but `chat`, which
  is realtime via `chat.gateway.ts`) also has a `{name}.rpc.controller.ts` —
  `@UseFilters(RpcExceptionFilter)` (`@packages/filters`), one
  `@MessagePattern('<feature>.<methodName>')` per gateway call, delegating to the *same*
  `*Service` the HTTP controller uses. Each handler first validates its payload with
  `parseRpcPayload(<schema>, payload)` (`@packages/pipes`) against the schema for that pattern in
  `src/packages/entities/rpc/rpc-payload.schema.ts` (add one there for a new pattern; `userId` must be
  a UUID). The RPC identity seal (`sealRpcIdentity`/`verifyRpcIdentity`) is checked by
  `RpcIdentityInterceptor`, which also rejects replayed envelopes (`RpcReplayGuard`, counted in
  third-service's `redis.incr`, shared by all replicas). See `../../../.claude/rules/architecture.md` for the
  cross-repo RPC contract and the `add-rpc-endpoint` skill for adding a new pattern.
- **Entities live separately** under `src/packages/entities/{domain}/` as
  `{domain}.schema.ts` (Zod), `{domain}.dto.ts` (inferred types), and `index.ts` (barrel).
- **Service methods** are suffixed `...Service` (`createClassService`, `getClassesService`,
  `delClassService`) and take `{ userId, data | query | id }`; they validate the user and
  ownership before delegating to the repo.
- **Curriculum content ownership**: `curriculum` update/delete require `canActOnOwned` on
  `curriculum.userId` (ADMIN bypasses). `chapter` and `lesson` writes (create/update/delete) take a required `userId` in the
  service/RPC payload and authorize through the parent curriculum (`CurriculumRepository` is
  provided in both modules); misses are `404`. A lesson update strips `curriculumId` so a lesson
  can't be moved to another curriculum. Gateway sends `userId` on those six patterns. Reads stay
  open (shared library) — confirm with the PO before restricting.
- **Acting identity (CONTRACT C4)**: the gateway forwards `{ userId, role }` (from the verified JWT)
  in every RPC payload; HTTP controllers pass `user.id` / `user.role`. Services take an optional
  `role` and gate with `canActOnOwned({ userId, role }, ownerId)` from `@packages/helpers`, where
  `ADMIN` bypasses ownership and a missing role is non-admin (fail closed). Use it for every owner
  check instead of hand-written `tutorId === userId`.
- **Class creation**: only `TUTOR`/`ADMIN` may create a class; a tutor can only create for
  themselves (`tutorId === userId`), only `ADMIN` may assign another tutor, and the assignee must
  be a `TUTOR`/`ADMIN`.
- **Exercise create**: `studentId !== tutorId`, and when a `sessionId` is given the `tutorId` must be
  that session's class tutor (otherwise a student could name themselves tutor and self-grade).
- **Chat WebSocket**: `conversation:join` and `message:read` check `conversation_participants`;
  `typing:*` only works for sockets that already joined the room.
- **Chat socket auth**: `ChatGateway.handleConnection` must mirror `JwtAuthGuard`: user exists and
  `isActive !== false`, the token's `sid` is live in redis (`redis.exists` via `RmqProducer`, fail
  closed unless `SESSION_CHECK_FAIL_OPEN=true`), and the socket is disconnected when the token's
  `exp` passes. Each `message:send` re-checks the session (`sid`) in redis and disconnects the socket if it was revoked (logout, password change, deactivation), so a socket cannot outlive its session.
- **Exercise answer key**: `answerKeyUrls` is hidden (`ExerciseService.hideAnswerKey`) from anyone but
  the exercise's tutor/ADMIN until status is `GRADED`. Apply it to every service method that
  returns an exercise to a student/parent.
- **Chat membership**: `addParticipant` refuses DIRECT conversations (`CHAT_DIRECT_NO_ADD_PARTICIPANT`)
  and runs `assertCanChatWithAll` on the new member, the same policy as DM and group create.
  `ADMIN` may chat with anyone; `TUTOR` needs a class link to students/parents.
- **Validate optional cross-entity FKs in the service, not the DB.** Before an insert/update,
  check that any optional foreign-key value (e.g. `lessonId`, `tutorId`) actually references an
  existing row — inject the owning service (`LessonService.getLessonByIdService`,
  `UserService.getUserByField`) and throw `NotFoundException` on a miss. Never let a bad FK fall
  through to Postgres (a raw `23503` surfaces as an ugly 500). Owner-type FKs (`tutorId`) default
  to the acting `userId` when omitted; only validate them when a different value is passed. See
  `SessionService.resolveSessionRefs` as the reference.
- **Repository list methods** return `{ <resource>, pagination: { total, page, limit,
  totalPages } }` — the list key is named after the resource (e.g. `classes`), not `data`.
- **Child resources** (owned via a parent `class`, e.g. `schedule`/`session`) authorize
  *through the parent*: inject the parent service, check `parent.tutorId === userId`, and throw
  `NotFoundException` (not `Forbidden`) on a miss. The primary listing is by parent
  (`GET /schedules/class/:classId`). Bulk create takes `{ parentId, items: [...] }` and does one
  multi-row insert (`repo.createMany`). See `src/features/schedule/*` as the reference.
- **User-scoped "my" list** (optional): a child resource may *also* expose a global paginated
  list scoped to every parent the acting user can reach — classes they own (`classes.tutorId =
  userId`) **or** are enrolled in (`class_students.studentId = userId`) — so one route serves both
  tutor and student. Build the two id sets with subqueries and `or(inArray(...), inArray(...))`,
  `leftJoin` the parent to nest its summary (`class { id, name, code, subject }`) on each row, and
  still return `{ <resource>, pagination }`. See `SessionRepository.getAll` (`GET /sessions`).
- **Admin endpoints**: use `@Roles('ADMIN')` decorator (from `@packages/decorators`) +
  `RolesGuard` (from `@packages/guards`) — not a non-existent `@Admin()` decorator.
- **Error messages**: use `ERROR_MESSAGES` constants from `src/data/constants/error.constant.ts`.
  Never hardcode strings in `BadRequestException` / `ConflictException` / etc. For messages with
  dynamic values, compose via template literal: `` `${ERROR_MESSAGES.EMAIL_EXISTS}: ${email}` ``.
- **Success responses**: use `ApiResponse` decorator from `@packages/decorators` for swagger
  metadata. Response body `message` can come from `SUCCESS_MESSAGES` or be inline depending on
  context.
- **List query conditions**: `buildListWhereClause({ search, searchFields, filters })` from
  `@packages/helpers` is the standard helper for search+filter list endpoints — it returns a Prisma
  `where` object (`OR` of case-insensitive `contains` over `searchFields`, `AND` exact-match
  `filters`) or `undefined`. For simple queries (≤2 filters), a hand-written `where` in the
  repository is acceptable. `searchFields` is declared *inside the repository* — the
  service/controller only pass through `page`/`limit`/`search`/raw filter values from the query
  DTO, never an empty `{}` placeholder. See `ClassRepository.getClasses` or
  `CurriculumRepository.findAll` (search matches `subject` + `code`) as the reference. Also:
  double-check a `GET .../` controller imports its *own* domain's `get{Name}sQuerySchema` /
  `Get{Name}sQueryDto` — copy-pasting from another feature (e.g. a leftover wallet/category/
  transaction import) silently drops fields like `search` from validation.
- **Nesting a parent's children into a paginated list row** (e.g. each class row in
  `GET /classes` carries its `students` and `schedules`): after fetching the page of parent
  rows, collect their ids, then fetch all children for that whole id set in one query per child
  type via `inArray(child.parentId, parentIds)` (run the child queries together with
  `Promise.all`), group each result into a `Map<parentId, child[]>`, and attach
  `map.get(parent.id) ?? []` when mapping the final response. Never loop the parent rows and
  query per-row (N+1). Skip the child queries entirely when the id list is empty. See
  `ClassRepository.getClasses` (students + schedules) as the reference; the single-row
  equivalent (`ClassRepository.getClass`) just does one join since there's only one parent id.
- **M:N enrollment / linking** (e.g. add students to a class via `class_students`): expose a
  `POST /classes/:id/students` taking `{ studentIds: [...] }` (one route serves both single and
  bulk — a single is just a length-1 array). The service checks parent ownership
  (`class.tutorId === userId` → `NotFound`), dedupes the ids, and validates each references an
  existing user of the right role. The repo does one multi-row insert into the join table with
  `.onConflictDoNothing().returning()` (relies on the `(class_id, student_id)` unique index), so
  re-adding is a safe no-op. Return `{ <parentId>, added, skipped, <ids> }`. See
  `ClassService.addStudentsService` / `ClassRepository.addStudents`.
- **Swagger content** lives in `src/data/swaggers/data/{name}.swagger.ts` and
  `src/data/swaggers/messages/{name}.msg.ts`, not inline strings.
- **Register** every new module in `src/app.module.ts` `imports: [...]`, and import the
  modules of any sibling services it injects.
- **Route names are plural** (`@Controller('classes')`); class/file names are singular.
- Reuse existing helpers — `buildListWhereClause`, `checkUuidValid`, `generateCode`
  (`@packages/helpers`), `ZodValidationPipe` (`@packages/pipes`), `@CurrentUser`/`@Public`/
  `@Admin` (`@packages/decorators`). Never re-implement pagination, validation, or UUID checks,
  and do not use the old `@User` decorator.
- **Infra modules**: `redis`/`email`/`uploads` live in `third-service`, not here. The RMQ
  client is back in this repo as `src/features/rabbitmq/` (`RmqModule` is `@Global()`,
  `RmqProducer.send(pattern, payload, timeout, retries)`) — copied from gateway, used to *call*
  `third-service` (`notification.create`). Any new infra module is a deliberate exception to the
  layering above: `@Global()` module, one `Service` owning the connection lifecycle
  (`OnModuleInit`/`OnModuleDestroy`, config via `ConfigService`, `Logger` not `console.log`),
  exported so any feature can inject it directly. Inbound RPC is the RMQ microservice `main.ts`
  opens on `tutor_queue`.
- **Outbound notifications** go through `NotificationNotifier` (`src/features/notification/`,
  `notifyUsers({ role, senderId, recipients, type, title, content, redirectUrl })`). It is
  send-only: no controller, no repository, no `.rpc.controller.ts` — the same kind of exception as
  `user`. Never send `classId` (third-service would fan out to the whole class); send one
  `notification.create` per recipient id. Failures are logged as warnings and never fail the
  business call. Pass the acting `role` (third-service only lets TUTOR/ADMIN create `STUDENT`
  notifications).
- **`src/features/tutor-settings/*`** is an RPC-only domain feature: `settings.*` message patterns
  (teaching/payment get + update) backed by `tutor_settings` / `tutor_payment_settings` (1:1 with
  `users`, keyed by `tutor_id`). It has no HTTP controller — the gateway reaches it over RMQ only.
- **Exercise status lifecycle**: `ASSIGNED` (created by session completion, not yet submitted) →
  `SUBMITTED` → `GRADING` (`exercise.startGrading`, tutor/ADMIN) → `GRADED`; a tutor may set
  `RESUBMIT` (student re-submits through the submit endpoint, not `create`). Grade rejects
  `ASSIGNED` rows (`EXERCISE_NOT_SUBMITTED`). "Submitted" in reports = SUBMITTED, GRADING, GRADED.
- **Completed work is locked**: only ADMIN moves a session out of `COMPLETED`; a session with
  attendance or submitted work, and a class with completed sessions, cannot be deleted. Class
  materials expose exercise files of `COMPLETED` sessions only. A tutor change hands open sessions
  and non-GRADED exercises to the new tutor (`ClassRepository`).
- **Check-then-insert races**: use `advisoryLock(tx, key)` (`src/database/advisory-lock.ts`) inside
  `$transaction` and re-check under the lock (session numbers, class name, curriculum code, chat
  conversations, course sync).
- **Class-scoped lists** use `classScopeFor` (`@packages/helpers/class-scope.helper`), so PARENT
  and ADMIN are handled.
- **Time and money**: day/month boundaries come from `@packages/helpers/vn-time.helper`
  (Asia/Ho_Chi_Minh, never the process TZ). Tuition `OVERDUE` is derived (UNPAID past `dueDate`);
  a PAID record always gets a `paidDate`. Clearable dates that must not be null use `nonNullDate`
  (`@packages/entities/date.schema`).
- **Chat socket handlers** start with `admit(client)` (waits for auth, per-user event limit,
  session still live).
- **Tutor/parent link writes** (`users.tutor_id`, `users.parent_id`): tutor-service does not write them. Class flow calls `UserLinkClient` (`src/features/class/user-link.client.ts`) → user-service `user.linkStudentsToTutor` / `user.releaseStudentParent`, sent as the acting user (signed like the gateway, `src/packages/helpers/user-actor.helper.ts`). user-service derives the tutor from the class row, never from the payload. Do not add direct `users` writes in tutor-service.
- **RabbitMQ identity per service**: each service connects as its own broker user (`gateway_svc`, `user_svc`, `tutor_svc`, `third_svc`), granted by `docker/rabbitmq/init-acl.mjs`. Never put `RABBITMQ_URL` in a shared compose anchor (gateway's `x-infra-env` merges into every service), set it per service.
- **`src/features/user/*`** is a deliberate exception too — a read-only lookup (`getUserByField`)
  against the shared `users` table (this DB and `user`'s DB are the same Postgres instance).
  No controller, no `.rpc.controller.ts`, not a domain feature — don't add write methods or a
  controller to it; the `user` service owns that data.
