import { Prisma } from '@prisma/client';
import {
  findIdsByUnaccentSearch,
  MAX_UNACCENT_SEARCH_TOKEN_LENGTH,
  MAX_UNACCENT_SEARCH_TOKENS,
} from '@packages/helpers/unaccent-search.helper';

describe('findIdsByUnaccentSearch', () => {
  const run = async (search: string) => {
    const $queryRaw = jest.fn().mockResolvedValue([{ id: 'a' }]);
    const ids = await findIdsByUnaccentSearch({ $queryRaw } as never, {
      table: 'classes',
      columns: ['name'],
      search,
    });
    return { ids, sql: $queryRaw.mock.calls[0][0] as Prisma.Sql };
  };

  it('returns the matched ids', async () => {
    await expect(run('vat ly')).resolves.toMatchObject({ ids: ['a'] });
  });

  it('caps the number of search words', async () => {
    const { sql } = await run(Array.from({ length: 20 }, (_, i) => `w${i}`).join(' '));

    expect(sql.values).toHaveLength(MAX_UNACCENT_SEARCH_TOKENS);
  });

  it('cuts very long words so the LIKE pattern stays short', async () => {
    const { sql } = await run('x'.repeat(10_000));

    expect(sql.values[0]).toBe(`%${'x'.repeat(MAX_UNACCENT_SEARCH_TOKEN_LENGTH)}%`);
  });

  it('escapes LIKE wildcards', async () => {
    const { sql } = await run('50%_off');

    expect(sql.values[0]).toBe('%50\\%\\_off%');
  });
});
