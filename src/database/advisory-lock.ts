import type { Prisma } from '@prisma/client';

/**
 * Serialises "check then insert" on a logical key for the rest of the transaction, without a
 * unique index (existing rows may already collide, so a constraint could not be added safely).
 */
export async function advisoryLock(tx: Prisma.TransactionClient, key: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}
