#!/usr/bin/env bun
/**
 * Seed the DB account used to create the "Vật lý 10" lessons (grade 10 + demo tutor).
 * The curriculum/chapters/lessons themselves are created through the API.
 *
 * Usage: bun scripts/seed-physics-10.ts
 */
import 'dotenv/config';
import './_guard-not-production';
import { requireSeedPassword } from './_seed-password';
import { createPrisma } from './lib/prisma';
import { hashData } from '../src/packages/helpers/hashingData.helper';

const TUTOR_EMAIL = 'vatly10.gv@demo.dev';
const TUTOR_PASSWORD = requireSeedPassword();

async function main() {
  const prisma = createPrisma();
  const grade =
    (await prisma.grade.findUnique({ where: { level: 10 } })) ??
    (await prisma.grade.create({ data: { name: 'Lớp 10', level: 10 } }));
  console.log(`✓ grade id = ${grade.id}`);

  const existing = await prisma.user.findUnique({ where: { email: TUTOR_EMAIL } });
  const tutor =
    existing ??
    (await prisma.user.create({
      data: {
        email: TUTOR_EMAIL,
        username: 'vatly10gv',
        firstName: 'Vật lý',
        lastName: 'Giáo viên',
        password: await hashData(TUTOR_PASSWORD),
        role: 'TUTOR',
        isActive: true,
        emailVerified: true,
      },
    }));
  console.log(`✓ tutor ${existing ? 'exists' : 'created'}: ${tutor.email} (${tutor.id})`);
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
