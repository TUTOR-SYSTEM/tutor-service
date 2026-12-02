# Fix lỗi P3018 khi chạy `db:migrate` của tutor-service

## Lỗi

```
Error: P3018
Migration name: 0_init
Database error code: 42710
ERROR: type "user_role" already exists
error: script "db:migrate" exited with code 1
```

## Nguyên nhân

1. `prisma/migrations/0_init` là migration lịch sử, tạo **toàn bộ** schema cũ, gồm cả bảng và enum của user service: `users`, `grades`, enum `user_role`, enum `gender`.
2. User service (repo `user`) đã áp dụng `20261122165511_init_user` và `20261124000000_add_must_change_password` vào cùng database `tutor_db`. Lúc đó `user_role` và `gender` đã tồn tại.
3. Khi tutor chạy `0_init`, Postgres báo `type "user_role" already exists`, Prisma đánh dấu migration là failed.
4. Migration failed còn nằm trong bảng `_prisma_migrations`, nên mọi lần `migrate deploy` sau đó đều bị chặn ("New migrations cannot be applied before the error is recovered from").

Quy tắc đã ghi trong `.claude/rules/database.md`:
- `0_init` không bao giờ được chạy trên database đã có bảng user.
- Phải đánh dấu `0_init` là applied; phần tutor thật sự nằm trong `0_tutor_schema`.

## Trạng thái database trước khi sửa (đã kiểm tra, chỉ đọc)

Bảng trong `tutor_db`: `_prisma_migrations`, `grades`, `users`. Enum: `user_role`, `gender`.

`_prisma_migrations`:

| migration_name | finished_at | ghi chú |
| --- | --- | --- |
| `20261122165511_init_user` | có | của user service |
| `20261124000000_add_must_change_password` | có | của user service |
| `0_init` | **null** | failed, có log lỗi `user_role already exists` |

`prisma migrate status` báo:
- Migration chung cuối cùng là `0_init`.
- Chưa áp dụng: `0_tutor_schema`, `20261115120000_exercise_answer_key`, `20261121120000_class_max_students`, `20261121150000_curriculum_code_length`, `20261123100000_exercise_assigned`, `20261123120000_tutor_settings`, `20261123130000_tutor_payment_settings`, `20261123140000_exercise_session_student_unique`, `20261128000000_course_api_tables`.
- Có trong DB nhưng không có trong `prisma/migrations` của tutor: `20261122165511_init_user`, `20261124000000_add_must_change_password`.

## Cách sửa

Chạy từ thư mục `tutor/`. Thay `$DATABASE_URL` bằng URL trỏ tới `tutor_db`. Lệnh `prisma` cần biến `DATABASE_URL`, mà `tutor/.env` hiện chỉ có `POSTGRES_*`. Không in URL ra log vì có mật khẩu.

### Bước 1: Xóa trạng thái failed của 0_init

```bash
./node_modules/.bin/prisma migrate resolve --rolled-back 0_init
```

Lệnh này chỉ đánh dấu bản ghi `0_init` là rolled back. Không chạy SQL nào.

### Bước 2: Đánh dấu 0_init là đã áp dụng

```bash
./node_modules/.bin/prisma migrate resolve --applied 0_init
```

Lệnh này ghi `0_init` là đã chạy mà không thực thi SQL. Phần của user (`users`, `grades`, `user_role`, `gender`) đã có sẵn từ user service. Phần tutor (`classes`, `class_sessions`, `exercises`, ...) sẽ được tạo bởi `0_tutor_schema` ở bước 3.

### Bước 3: Áp dụng các migration còn lại của tutor

```bash
bun run db:migrate        # prisma migrate deploy
```

Thứ tự chạy: `0_tutor_schema`, rồi các migration `2026*` theo tên thư mục. Tất cả đều dùng `CREATE ... IF NOT EXISTS`, `ALTER ... ADD COLUMN IF NOT EXISTS`, hoặc tạo object mới. Không có `DROP` trong `20261128000000_course_api_tables`. `0_tutor_schema` không tạo lại `users`, `grades`, `user_role`, `gender`.

### Bước 4: Kiểm tra

```bash
./node_modules/.bin/prisma migrate status
```

Kỳ vọng:
- Không còn migration nào của tutor ở trạng thái "not yet applied".
- Vẫn có thể thấy cảnh báo về `20261122165511_init_user` và `20261124000000_add_must_change_password` là "not found locally". Đây là hệ quả của việc hai service dùng chung bảng `_prisma_migrations`, không phải lỗi.

Kiểm tra bảng:

```sql
select tablename from pg_tables where schemaname = 'public' order by 1;
-- kỳ vọng có: users, grades, classes, class_sessions, exercises, tutor_settings, tutor_payment_settings, course_quiz_attempts, api_routes, ...
```

## Lưu ý

- Chạy trên database local đang trống phần tutor. Các bước trên không xóa dữ liệu nào. Không dùng `migrate reset`, `db push --force-reset` hay `scripts/recreate-db.ts`.
- Hai service (user, tutor) dùng chung bảng `_prisma_migrations` trong `tutor_db`. Nếu sau này có migration mới ở một bên, cần chạy đúng thư mục migration của bên đó. Phương án dài hạn: tách database cho từng service, hoặc đổi tên bảng lịch sử của một bên.
- Nếu bước 1 báo không tìm thấy migration `0_init`, nghĩa là bản ghi failed đã được xóa. Bỏ qua bước 1 và chạy bước 2.
- Nếu bước 3 vẫn lỗi, dừng lại và gửi nguyên văn lỗi. Không chạy lại `0_init` thủ công.

## Liên quan

- `.claude/rules/database.md` — mục "Migration ownership" và "Existing DBs".
- `prisma/migrations/0_tutor_schema/migration.sql` — baseline của tutor không có objects của user.
- `user/prisma/migrations/20261122165511_init_user` — tạo `users`, `user_role`, `gender`, `grades`.
