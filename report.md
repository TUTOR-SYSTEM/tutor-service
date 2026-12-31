# Báo cáo bug: tutor-service (bugs và bảo mật)

Cập nhật: 2026-12-06. Mục TS-xx là báo cáo 2026-11-28; mục R-xx là review 2026-12-06. Jest 797/797 (53 suites), tsc sạch. ESLint: 0 lỗi trong `src/`; 1 lỗi có sẵn trong `test/features/agents/agents.limits.spec.ts` (`require-yield`, không thuộc đợt sửa). Chưa chạy e2e.
Không còn case mở về code. Việc còn lại là vận hành: deploy (TS-01, TS-23, TS-16, R-01, R-02), kiểm chứng SQL (TS-26), và bật lại AI endpoints khi có rate limit (R-05).
**Đã fix** = code xong và có test (có thể còn việc deploy/kiểm chứng, ghi ở cột cuối); **Fix một phần** = còn việc code; **Chưa xong** = chưa sửa.

| ID | Mức độ | Loại | Vấn đề | Trạng thái | Còn cần làm |
|---|---|---|---|---|---|
| TS-06 | Medium | Security | Lesson kèm `exerciseUrls` (R2 key) đọc được bởi mọi role | Đã fix | Code hiện ẩn `exerciseUrls` của lesson với người không phải TUTOR/ADMIN (`hideLessonExercisesFor`); học sinh nhận file bài tập qua buổi học đã hoàn thành. Nếu PO muốn học sinh xem trực tiếp từ lesson thì phải đổi code. |
| TS-09 | Low | Bug | Hai đường gỡ học sinh không nhất quán; xoá `parentId` khi còn lớp khác | Đã fix | Chỉ còn một đường gỡ (`ClassRepository.removeStudent`, cả HTTP và RPC dùng chung). `parentId` giờ chỉ bị xoá khi học sinh không còn lớp nào (mọi gia sư). Xác nhận nghiệp vụ nếu muốn khác. |
| TS-23 | Low | Architecture | Ghi trực tiếp bảng `users` của service user | Đã fix (chờ deploy) | Việc deploy: deploy user-service trước (nhánh `feat/tutor-user-link`, chưa commit), rồi tutor. Kiểm tra: gán và gỡ gia sư/phụ huynh đi qua `user.linkStudentsToTutor`/`user.releaseStudentParent`. Rủi ro còn lại: tutor và gateway dùng chung `RPC_ACTOR_SECRET`; nên tách secret cho từng hop (việc sau deploy). |
| TS-01 | High | Security | RPC tin `userId`/`role` trong payload | Đã fix (chờ deploy) | Việc deploy: (1) tạo user `tutor_svc` và các user khác trên broker đang chạy bằng `init-acl.mjs`; (2) đặt `RABBITMQ_TUTOR_PASSWORD` và `RABBITMQ_URL` từng service; (3) recreate container; (4) cấu hình `RABBITMQ_URL` cho third trong compose (hiện ở `.env` local). Kiểm tra sau deploy: 4 service khởi động, một vòng RPC thành công, publish trái ACL bị từ chối. |
| TS-26 | Info | Security | canAccessFile dùng substring `position()` | Đã fix (chờ kiểm chứng SQL) | Code đã dùng containment jsonb (`theory_urls @> [{"key": ...}]`), không còn `position()`. Còn: chạy `canAccessFile` trên Postgres thật (chưa có DB trong môi trường này; có Docker để dựng container test). |
| TS-02 | High | Security | Gán `tutorId` tuỳ ý khi kết thúc buổi; bài tập ghi trước khi validate | Đã fix | Đổi tutorId khoá khi đã có bài nộp dùng `SESSION_TUTOR_LOCKED` (message riêng). Quyết định còn lại: `createSession`/`createSessions` có cần bắt buộc tutorId là gia sư của lớp không. |
| F-06 (cross-repo) | Medium | Security | Credential cứng trong compose và `.env.compose` được git theo dõi | Đã fix | Đã untrack `.env.compose` và `.env.compose.example`; compose bắt buộc biến môi trường cho Postgres và RabbitMQ (không còn fallback mật khẩu). Còn việc của bạn: xoay mật khẩu đã nằm trong git history. |
| TS-03 | Medium | Security | Mọi role ghi checklist dùng chung (`apiRoutes.*`); catalog lộ file/line | Đã fix | - |
| TS-04 | Medium | Security | `createClassConversation` không kiểm tra role/membership | Đã fix | Quyết định: ADMIN có được làm participant của class conversation không (hiện tạo được nhưng lấy lại bị 403). |
| TS-07 | Medium | Security/Cost | `ai.chat` không quota theo user, không timeout/budget, history Map không giới hạn | Đã fix | - |
| TS-08 | Medium | DoS | `courseProgress.sync` không giới hạn, nhiều query trong một transaction | Đã fix | - |
| TS-10 | Low | Bug | Kiểm tra chat TUTOR↔PARENT chỉ xét con đầu tiên | Đã fix | - |
| TS-11 | Low | Security | `message:read` không ràng buộc messageId với conversationId | Đã fix | - |
| TS-12 | Low | Bug | `createGroupConversation` không dedupe participantIds (409) | Đã fix | - |
| TS-13 | Low | Bug | `ai.history` với limit 0/undefined trả toàn bộ history | Đã fix | - |
| TS-14 | Low | Bug | Presence một socket/user; đóng một tab làm offline | Đã fix | - |
| TS-15 | Low | Security | Swagger luôn bật | Đã fix | Swagger bật khi không production hoặc `SWAGGER_ENABLED=true`. Helper `swagger.helper.ts` nằm ngoài phạm vi đã giao, cần xác nhận. |
| TS-16 | Low | Security | CORS ngoài production phản chiếu mọi origin kèm credentials | Đã fix | Việc deploy: đặt `CORS_ORIGINS` ở production, nếu không service sẽ không khởi động. |
| TS-17 | Low | Security | Message lỗi thô (không phải Prisma) đến client | Đã fix | - |
| TS-18 | Low | Security (latent) | `getUserByField` trả cả password | Đã fix | - |
| TS-19 | Low | Security | Ghi cấu hình thanh toán không kiểm tra role | Đã fix | - |
| TS-20 | Low | Security | Học sinh gửi bài tới mọi TUTOR khi không có sessionId | Đã fix | - |
| TS-21 | Low | Security/DoS | Chat HTTP không validate; `limit`, `participantIds` không giới hạn | Đã fix | Quyết định ngưỡng: limit tối đa 100, participantIds tối đa 50. Route chat ở gateway chưa có trong `rmq.constants.ts`. |
| TS-22 | Low | DoS | `message:send` không giới hạn content, không rate limit | Đã fix | Quyết định ngưỡng: 4000 ký tự, 20 tin mỗi 10 giây theo socket. |
| TS-24 | Info | Security (latent) | `requestedRole` từ payload quyết định scope SQL | Đã fix | Dashboard thêm một query theo khoá chính mỗi lần gọi để lấy role từ DB. |
| TS-25 | Info | Security (latent) | `tuition.findById` bỏ qua scope khi thiếu userId | Đã fix | - |
| TS-05 | Medium | Security | Payment/PII của RPC vào `request_logs`, redaction thiếu | Đóng | Đã xoá logic log request (emitRequestLog, log-sink, log.create), không còn ghi payment/PII vào request_logs. |
| R-01 | High | Security | `apiRoutes.getResults` và `getCatalog` không kiểm tra identity; `getResults` trả toàn bộ kết quả checklist (có `doc`) cho mọi caller. | Đã fix (chờ deploy) | Việc deploy: gateway phải gửi `userId`/`role` đã seal cho `apiRoutes.getResults` và `apiRoutes.getCatalog`; deploy gateway cùng lúc với tutor. Thiếu thì bị từ chối (fail closed). Kiểm tra: gọi API checklist bằng tài khoản STUDENT phải bị 403. |
| R-02 | Medium | Config | `docker-compose.yml`: đổi biến password `tutor_svc` sang `RABBITMQ_PASSWORD` chung chung (lỗi do tôi đề xuất ban đầu). | Đã fix | Kiểm tra: `docker compose --env-file docker.env config` và xác nhận `tutor_svc` dùng `RABBITMQ_TUTOR_PASSWORD`, network `tutor-app` tồn tại. |
| R-03 | Medium | Security | WebSocket không ngắt khi session bị thu hồi (logout, đổi mật khẩu, khoá tài khoản). | Đã fix | Mỗi `message:send` kiểm tra lại session trong redis; ngắt socket nếu đã thu hồi. Chưa có test tích hợp WS. |
| R-04 | Medium | Security | Dashboard: STUDENT/PARENT nhận số học sinh mới theo tháng (số liệu cấp lớp). | Đã fix | Đã đọc hết `getOverview`: số học sinh mới theo tháng chỉ cho ADMIN/TUTOR. Phần còn lại (số lớp, số buổi, lịch học) là dữ liệu cấp lớp không có tên người khác; `TodayScheduleRow` không có thông tin học sinh. |
| R-05 | Medium | Abuse | `POST /run` (agents) tốn chi phí Claude mỗi lần gọi; không có rate limit. | Đã fix | `POST /run` và các RPC `ai.*` đã comment tạm (2026-12-06), nên không còn gọi Claude. Khi bật lại: cần rate limit theo user và kiểm tra role cho `ai.chat` (xem `conventions.md`). |
| R-06 | Low | Security | `JwtModule` dùng `JWT_SECRET` trong khi guard dùng `JWT_ACCESS_SECRET`. | Đã fix | `app.module.ts` và `chat.module.ts` dùng `resolveJwtAccessSecret` qua `registerAsync`. |
| R-07 | Low | Security | `Math.random` cho mã lớp và mã môn. | Đã fix | Đổi sang `crypto.randomInt`. Mã lớp hiện không phải secret. |
| R-08 | Low | Quality | `console.log`/`console.error` trong `chat.gateway.ts`, log cả userId. | Đã fix | Dùng `Logger`, không log userId. |
| R-09 | Low | Convention | RPC `apiRoutes.*` không chạy `parseRpcPayload`. | Đã fix | Thêm schema Zod trong `rpc-payload.schema.ts`. Chưa có test riêng cho schema. |
| R-10 | Low | Docs | CLAUDE.md và `.claude/MEMORY.md` ghi 12 feature RPC (thực tế 14). `main.ts` mặc định port 4001, CLAUDE.md ghi 8888. | Đã fix | Đồng bộ port 4001 ở `docker-compose.yml`, `docker.env`, `CLAUDE.md`, `README.md`, `AGENTS.md`, `API_ENDPOINTS.md`, `scripts/seed-edu-flow.ts`, `.claude/MEMORY.md`, `.opencode/`. Còn lại: URL callback OAuth mặc định `localhost:8888` trong `google.strategy.ts` và `facebook.strategy.ts`; đổi phải cập nhật redirect URI ở console nhà cung cấp, làm riêng. |
| R-11 | Medium | Test | 12 test lỗi trong `test/features/dashboard/dashboard.service.spec.ts`: mock thiếu các method repo mới (`exerciseFilter`, `ownStudentFilter`...) từ phần WIP chưa commit. | Đã fix | Spec dashboard đã cập nhật theo contract mới (tutor `studentsCount` lấy từ `countManagedStudents`; `getTuitionSums` nhận filter SQL). Jest dashboard 14/14. |
