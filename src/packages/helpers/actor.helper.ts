/**
 * Acting identity forwarded by the gateway with every tutor-domain call (CONTRACT C4):
 * `userId` and `role` come from the verified JWT, never from a request body.
 */
export type ActorRef = { userId: string; role?: string | null };

export function isAdminRole(role: string | null | undefined): boolean {
  return role === 'ADMIN';
}

/**
 * Ownership gate for owner-scoped records (`tutorId` / `userId`). ADMIN bypasses ownership;
 * everyone else must be the owner. A missing actor role is treated as non-admin (fail closed).
 */
export function canActOnOwned(actor: ActorRef, ownerId: string | null | undefined): boolean {
  if (isAdminRole(actor.role)) return true;
  return !!ownerId && !!actor.userId && ownerId === actor.userId;
}

/** TUTOR or ADMIN: may see a lesson's exercise files outside the session gate. */
export function isStaffRole(role: string | null | undefined): boolean {
  return role === 'TUTOR' || isAdminRole(role);
}

/**
 * Students and parents see a lesson's exercise files only through the class/session views, which
 * unlock them once the session is COMPLETED. Catalog reads blank them for a known non-staff role.
 * An unknown role (caller sent no actor) is left as is so existing gateway calls keep working.
 */
export function hideLessonExercisesFor<T extends { exerciseUrls?: unknown }>(
  lesson: T,
  role: string | null | undefined,
): T {
  if (!role || isStaffRole(role)) return lesson;
  return { ...lesson, exerciseUrls: [] };
}
