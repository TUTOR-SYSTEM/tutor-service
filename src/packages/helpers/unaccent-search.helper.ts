import { Prisma, type PrismaClient } from '@prisma/client';

/** Số từ tối đa của một chuỗi tìm kiếm (mỗi từ thêm một điều kiện AND). */
export const MAX_UNACCENT_SEARCH_TOKENS = 5;

/** Độ dài tối đa của một từ: chuỗi dài hơn bị cắt, tránh mẫu LIKE quá dài làm chậm truy vấn. */
export const MAX_UNACCENT_SEARCH_TOKEN_LENGTH = 64;

/** Escape ký tự đại diện của LIKE để người dùng nhập gì cũng khớp đúng nghĩa đen. */
const likePattern = (token: string) => `%${token.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

/**
 * Tìm id các dòng trong `table` mà mỗi từ của `search` khớp ít nhất một cột trong `columns`,
 * không phân biệt dấu và hoa thường ("vat ly" → "Vật lý"). Cần extension `unaccent`
 * (gateway migration 0012). `table` và `columns` là tên cố định trong code, không lấy từ người dùng.
 *
 * Dùng chung cho mọi danh sách có tìm kiếm; kết quả đưa vào `where: { id: { in: ids } }`.
 */
export async function findIdsByUnaccentSearch(
  prisma: Pick<PrismaClient, '$queryRaw'>,
  { table, columns, search }: { table: string; columns: readonly string[]; search: string },
): Promise<string[]> {
  const tokens = search
    .trim()
    .split(/\s+/)
    .slice(0, MAX_UNACCENT_SEARCH_TOKENS)
    .map((token) => token.slice(0, MAX_UNACCENT_SEARCH_TOKEN_LENGTH));
  const tableSql = Prisma.raw(`"${table}"`);
  const conditions = tokens.map((token) => {
    const pattern = likePattern(token);
    const ors = columns.map(
      (column) =>
        Prisma.sql`unaccent(lower(${Prisma.raw(`"${column}"`)})) LIKE unaccent(lower(${pattern}))`,
    );
    return Prisma.sql`(${Prisma.join(ors, ' OR ')})`;
  });
  const rows = await prisma.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT id FROM ${tableSql} WHERE ${Prisma.join(conditions, ' AND ')}`,
  );
  return rows.map((r) => r.id);
}
