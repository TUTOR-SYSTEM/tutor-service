import { ForbiddenException, Injectable } from '@nestjs/common';
import { ERROR_MESSAGES } from '../data/constants';
import { PrismaService } from './prisma.service';
import { RmqProducer } from '../features/rabbitmq/rmq.producer';

type Actor = { userId: string; role?: string | null };

/**
 * Quyền tải file theo key (R2 object key). Trả về true nếu user liên quan tới buổi học / bài tập /
 * bài giảng có chứa key đó:
 * - buổi học: gia sư của lớp; học sinh đang học lớp và phụ huynh của học sinh đó (file bài tập của
 *   buổi chỉ mở cho học sinh/phụ huynh khi buổi đã COMPLETED, khớp `gateExercises`);
 * - bài tập (đề, bài nộp, đáp án): gia sư chấm, học sinh làm bài, phụ huynh của học sinh;
 * - bài giảng (lesson): mọi TUTOR; học sinh/phụ huynh của lớp đã có buổi COMPLETED của bài đó.
 * So khớp đúng phần tử JSON: `cột @> [{"key": <key>}]` (containment), không tìm chuỗi con.
 */
export async function queryCanAccessFile(
  prisma: Pick<PrismaService, '$queryRaw'>,
  { key, userId, role }: Actor & { key: string },
): Promise<boolean> {
  if (role === 'ADMIN') return true;
  const rows = await prisma.$queryRaw<{ ok: boolean }[]>`
    SELECT (
      EXISTS (
        SELECT 1 FROM class_sessions s
        JOIN classes c ON c.id = s.class_id
        WHERE (s.theory_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
            OR s.exercise_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text)))
          AND c.tutor_id = ${userId}::uuid
      )
      OR EXISTS (
        SELECT 1 FROM class_sessions s
        JOIN classes c ON c.id = s.class_id
        WHERE (s.theory_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
            OR (s.status = 'COMPLETED'
                AND s.exercise_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))))
          AND EXISTS (
            SELECT 1 FROM class_students cs
            JOIN users st ON st.id = cs.student_id
            WHERE cs.class_id = c.id
              AND (cs.student_id = ${userId}::uuid OR st.parent_id = ${userId}::uuid)
          )
      )
      OR EXISTS (
        SELECT 1 FROM exercises e
        JOIN users st ON st.id = e.student_id
        WHERE (e.issue_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
            OR e.exercise_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text)))
          AND (e.tutor_id = ${userId}::uuid OR e.student_id = ${userId}::uuid OR st.parent_id = ${userId}::uuid)
      )
      -- đáp án: gia sư luôn xem; học sinh/phụ huynh chỉ xem sau khi bài đã được chấm
      OR EXISTS (
        SELECT 1 FROM exercises e
        JOIN users st ON st.id = e.student_id
        WHERE e.answer_key_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
          AND (
            e.tutor_id = ${userId}::uuid
            OR (e.status = 'GRADED' AND (e.student_id = ${userId}::uuid OR st.parent_id = ${userId}::uuid))
          )
      )
      -- tài liệu bài giảng đã mở cho lớp: buổi học của bài đó đã COMPLETED (khớp visibleMaterialsFor)
      OR EXISTS (
        SELECT 1 FROM lessons l
        JOIN class_sessions s ON s.lesson_id = l.id AND s.status = 'COMPLETED'
        JOIN class_students cs ON cs.class_id = s.class_id
        JOIN users st ON st.id = cs.student_id
        WHERE (l.theory_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
            OR l.exercise_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text)))
          AND (cs.student_id = ${userId}::uuid OR st.parent_id = ${userId}::uuid)
      )
      OR (
        ${role ?? ''} = 'TUTOR'
        AND EXISTS (
          SELECT 1 FROM lessons l
          WHERE l.theory_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
             OR l.exercise_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
        )
      )
    ) AS ok
  `;
  return rows[0]?.ok === true;
}

/** True khi key đã nằm trong bất kỳ buổi học / bài tập / bài giảng nào. */
export async function queryIsFileKeyReferenced(
  prisma: Pick<PrismaService, '$queryRaw'>,
  key: string,
): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ ok: boolean }[]>`
    SELECT (
      EXISTS (
        SELECT 1 FROM class_sessions s
        WHERE s.theory_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
           OR s.exercise_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
      )
      OR EXISTS (
        SELECT 1 FROM exercises e
        WHERE e.issue_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
           OR e.exercise_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
           OR e.answer_key_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
      )
      OR EXISTS (
        SELECT 1 FROM lessons l
        WHERE l.theory_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
           OR l.exercise_urls @> jsonb_build_array(jsonb_build_object('key', ${key}::text))
      )
    ) AS ok
  `;
  return rows[0]?.ok === true;
}

@Injectable()
export class FileAccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rmq: RmqProducer,
  ) {}

  canAccess(args: Actor & { key: string }) {
    return queryCanAccessFile(this.prisma, args);
  }

  /**
   * Chặn "khai key": quyền tải file dựa trên việc key nằm trong dòng mà user có quyền, nên khi
   * ghi, user chỉ được gắn key họ vốn đã xem được, hoặc key chưa ai dùng nhưng do chính họ upload
   * (owner metadata trên R2, S9). Gắn key của người khác sẽ bị từ chối.
   */
  async assertKeysUsable({
    files,
    userId,
    role,
  }: Actor & { files: ReadonlyArray<{ key?: unknown } | null | undefined> | null | undefined }) {
    if (role === 'ADMIN' || !files?.length) return;
    const keys = [
      ...new Set(
        files.map((f) => (f && typeof f.key === 'string' ? f.key : '')).filter((k) => k.length > 0),
      ),
    ];
    for (const key of keys) {
      if (!(await queryIsFileKeyReferenced(this.prisma, key))) {
        // S9: a key no row references yet may be attached only by the user who uploaded it.
        const owner = await this.ownerOf(key);
        if (owner !== null && owner === userId) continue;
        throw new ForbiddenException(ERROR_MESSAGES.FILE_KEY_NOT_ALLOWED);
      }
      if (await queryCanAccessFile(this.prisma, { key, userId, role })) continue;
      throw new ForbiddenException(ERROR_MESSAGES.FILE_KEY_NOT_ALLOWED);
    }
  }

  /** Owner recorded on the stored object by third-service; null when unknown or not found (fail closed). */
  private async ownerOf(key: string): Promise<string | null> {
    try {
      const { owner } = await this.rmq.send<{ owner: string | null }, { key: string }>(
        'upload.owner',
        { key },
        5000,
        0,
      );
      return owner ?? null;
    } catch {
      return null;
    }
  }
}
