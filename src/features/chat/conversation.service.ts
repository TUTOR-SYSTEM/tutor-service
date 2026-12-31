import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService, uuidList } from '../../database/prisma.service';
import { advisoryLock } from '../../database/advisory-lock';
import { GROUP_MAX_PARTICIPANTS } from './chat.schema';
import { ERROR_MESSAGES } from 'src/data/constants';
import { canActOnOwned, isAdminRole } from '@packages/helpers/actor.helper';

type UserRole = 'STUDENT' | 'ADMIN' | 'TUTOR' | 'PARENT';

const CHATABLE_USER_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  avatar: true,
  role: true,
} satisfies Prisma.UserSelect;

type UserRow = Prisma.UserGetPayload<{ select: typeof CHATABLE_USER_SELECT }>;

const LAST_MESSAGE_SELECT = {
  id: true,
  senderId: true,
  content: true,
  status: true,
  createdAt: true,
} satisfies Prisma.MessageSelect;

@Injectable()
export class ConversationService {
  constructor(private readonly prisma: PrismaService) {}

  private findChatableUsers(where: Prisma.UserWhereInput): Promise<UserRow[]> {
    // deactivated accounts are never offered (a NULL flag counts as active)
    return this.prisma.user.findMany({
      where: { ...where, OR: [{ isActive: true }, { isActive: null }] },
      select: CHATABLE_USER_SELECT,
    });
  }

  private async assertParticipant(conversationId: string, userId: string) {
    const participant = await this.prisma.conversationParticipant.findUnique({
      where: { conversationId_userId: { conversationId, userId } },
      select: { id: true },
    });

    if (!participant) {
      throw new ForbiddenException('You are not a participant of this conversation');
    }
  }

  async getConversations(userId: string) {
    const convList = await this.prisma.conversation.findMany({
      where: { participants: { some: { userId } } },
      select: {
        id: true,
        type: true,
        name: true,
        classId: true,
        createdBy: true,
        lastMessageAt: true,
        createdAt: true,
      },
      // Postgres sorts NULLs first on DESC, which is what the old drizzle query returned
      orderBy: { lastMessageAt: { sort: 'desc', nulls: 'first' } },
    });

    if (convList.length === 0) return [];
    const convIds = convList.map((c) => c.id);

    // one query per child type for the whole page of conversations (no per-row round trips)
    const [participantRows, lastMessageRows, unreadRows] = await Promise.all([
      this.getParticipantDetailsMany(convIds),
      this.getLastMessages(convIds),
      this.getUnreadCountsFor(userId, convIds),
    ]);

    const participantsByConv = new Map<string, typeof participantRows>();
    for (const row of participantRows) {
      const list = participantsByConv.get(row.conversationId) ?? [];
      list.push(row);
      participantsByConv.set(row.conversationId, list);
    }
    const lastMessageByConv = new Map(lastMessageRows.map((m) => [m.conversationId, m]));
    const unreadByConv = new Map(unreadRows.map((u) => [u.conversationId, Number(u.count)]));

    return convList.map((conv) => ({
      ...conv,
      participants: (participantsByConv.get(conv.id) ?? []).map((p) => ({
        userId: p.userId,
        firstName: p.firstName,
        lastName: p.lastName,
        avatar: p.avatar,
        role: p.role,
        joinedAt: p.joinedAt,
      })),
      lastMessage: this.pickLastMessage(lastMessageByConv.get(conv.id)),
      unreadCount: unreadByConv.get(conv.id) ?? 0,
    }));
  }

  async getConversationById(conversationId: string, userId: string) {
    await this.assertParticipant(conversationId, userId);

    const conv = await this.prisma.conversation.findUnique({ where: { id: conversationId } });

    if (!conv) {
      throw new NotFoundException('Conversation not found');
    }

    const participants = await this.getParticipantDetails(conversationId);
    const lastMessage = await this.getLastMessage(conversationId);

    return {
      ...conv,
      participants,
      lastMessage,
    };
  }

  async createDirectConversation(userId: string, targetUserId: string) {
    if (userId === targetUserId) {
      throw new ForbiddenException('Cannot create conversation with yourself');
    }

    const targetUser = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: { id: true, role: true },
    });

    if (!targetUser) {
      throw new NotFoundException('Target user not found');
    }

    const currentUser = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true },
    });

    if (!currentUser) {
      throw new NotFoundException('Current user not found');
    }

    await this.validateChatPermission(
      currentUser.role ?? 'STUDENT',
      targetUser.role ?? 'STUDENT',
      userId,
      targetUserId,
    );

    const existing = await this.findDirectConversation(userId, targetUserId);
    if (existing) {
      return this.getConversationById(existing.id, userId);
    }

    // lock the pair and look again: two concurrent requests must not split the history
    const conversationId = await this.prisma.$transaction(async (tx) => {
      await advisoryLock(tx, `chat-direct:${[userId, targetUserId].sort().join(':')}`);
      const raced = await this.findDirectConversation(userId, targetUserId, tx);
      if (raced) return raced.id;
      const created = await tx.conversation.create({
        data: { type: 'DIRECT', createdBy: userId },
      });
      await tx.conversationParticipant.createMany({
        data: [
          { conversationId: created.id, userId },
          { conversationId: created.id, userId: targetUserId },
        ],
      });
      return created.id;
    });

    return this.getConversationById(conversationId, userId);
  }

  // every member the creator adds must be a user the creator may chat with (same policy as DM)
  private async assertCanChatWithAll(userId: string, targetIds: string[]) {
    if (targetIds.length === 0) return;
    const rows = await this.prisma.user.findMany({
      where: { id: { in: [userId, ...targetIds] } },
      select: { id: true, role: true },
    });
    const roleById = new Map(rows.map((r) => [r.id, r.role ?? 'STUDENT']));
    const actorRole = roleById.get(userId);
    if (!actorRole) throw new NotFoundException('Current user not found');
    for (const targetId of targetIds) {
      const targetRole = roleById.get(targetId);
      if (!targetRole) throw new NotFoundException('Target user not found');
      await this.validateChatPermission(actorRole, targetRole, userId, targetId);
    }
  }

  async createGroupConversation(userId: string, name: string, participantIds: string[]) {
    // dedupe first: a repeated id would violate the (conversationId, userId) unique key (409)
    const others = [...new Set(participantIds)].filter((id) => id !== userId);
    await this.assertCanChatWithAll(userId, others);
    const allIds = [userId, ...others];

    const newConv = await this.prisma.$transaction(async (tx) => {
      const created = await tx.conversation.create({
        data: { type: 'GROUP', name, createdBy: userId },
      });
      await tx.conversationParticipant.createMany({
        data: allIds.map((id) => ({ conversationId: created.id, userId: id })),
      });
      return created;
    });

    return this.getConversationById(newConv.id, userId);
  }

  // Only ADMIN or the class's own tutor may open its chat. A missing class and a class the caller
  // may not act on get the same 404, so the response does not reveal which class ids exist.
  async createClassConversation(userId: string, classId: string, role?: string | null) {
    const classData = await this.prisma.class.findUnique({ where: { id: classId } });

    const isAdmin = role === 'ADMIN';
    const isOwnTutor =
      role === 'TUTOR' && !!classData && canActOnOwned({ userId, role }, classData.tutorId);
    if (!classData || !(isAdmin || isOwnTutor)) {
      throw new NotFoundException('Class not found');
    }

    const existing = await this.prisma.conversation.findFirst({
      where: { classId, type: 'CLASS' },
    });

    if (existing) {
      // an admin opening a class chat joins it, otherwise reading it back is a 403
      if (isAdmin) {
        await this.prisma.conversationParticipant.createMany({
          data: [{ conversationId: existing.id, userId }],
          skipDuplicates: true,
        });
      }
      return this.getConversationById(existing.id, userId);
    }

    const conversationId = await this.prisma.$transaction(async (tx) => {
      await advisoryLock(tx, `chat-class:${classId}`);
      const raced = await tx.conversation.findFirst({
        where: { classId, type: 'CLASS' },
        select: { id: true },
      });
      const studentRows = await tx.classStudent.findMany({
        where: { classId },
        select: { studentId: true },
      });
      const participantIds = raced
        ? isAdmin
          ? [userId]
          : []
        : [
            ...new Set([
              classData.tutorId,
              ...studentRows.map((row) => row.studentId),
              ...(isAdmin ? [userId] : []),
            ]),
          ];
      const conv =
        raced ??
        (await tx.conversation.create({
          data: { type: 'CLASS', name: classData.name, classId, createdBy: classData.tutorId },
        }));
      if (participantIds.length > 0) {
        await tx.conversationParticipant.createMany({
          data: participantIds.map((id) => ({ conversationId: conv.id, userId: id })),
          skipDuplicates: true,
        });
      }
      return conv.id;
    });

    return this.getConversationById(conversationId, userId);
  }

  /** Leave a group, or (creator / ADMIN) remove a member. Class and direct chats are not edited here. */
  async removeParticipant(
    conversationId: string,
    userId: string,
    targetUserId: string,
    role?: string | null,
  ) {
    await this.assertParticipant(conversationId, userId);
    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { type: true, createdBy: true },
    });
    const mayRemove =
      targetUserId === userId || conversation?.createdBy === userId || role === 'ADMIN';
    if (conversation?.type !== 'GROUP' || !mayRemove) {
      throw new ForbiddenException(ERROR_MESSAGES.PERMISSION_DENIED);
    }
    await this.prisma.conversationParticipant.deleteMany({
      where: { conversationId, userId: targetUserId },
    });
    return { message: 'Participant removed successfully' };
  }

  async addParticipant(conversationId: string, userId: string, newUserId: string) {
    await this.assertParticipant(conversationId, userId);

    const conversation = await this.prisma.conversation.findUnique({
      where: { id: conversationId },
      select: { type: true, classId: true },
    });
    if (conversation?.type === 'DIRECT') {
      throw new ForbiddenException(ERROR_MESSAGES.CHAT_DIRECT_NO_ADD_PARTICIPANT);
    }
    if (conversation?.type === 'CLASS' && conversation.classId) {
      await this.assertClassChatMembership(conversation.classId, userId, newUserId);
    }
    // the new member must be someone the caller may chat with (same policy as DM / group create)
    await this.assertCanChatWithAll(userId, [newUserId]);

    const existing = await this.prisma.conversationParticipant.findUnique({
      where: { conversationId_userId: { conversationId, userId: newUserId } },
      select: { id: true },
    });

    if (existing) {
      return { message: 'User is already a participant' };
    }

    if (conversation?.type === 'GROUP') {
      const members = await this.prisma.conversationParticipant.count({
        where: { conversationId },
      });
      // the creator plus GROUP_MAX_PARTICIPANTS others, as at creation
      if (members > GROUP_MAX_PARTICIPANTS)
        throw new BadRequestException(ERROR_MESSAGES.CHAT_GROUP_FULL);
    }

    await this.prisma.conversationParticipant.create({
      data: { conversationId, userId: newUserId },
    });

    return { message: 'Participant added successfully' };
  }

  /**
   * S14: a class chat is closed. Only the class's tutor or an ADMIN may add members, and the new member
   * must be that class's tutor or a student enrolled in that class. Other members cannot widen it.
   */
  private async assertClassChatMembership(classId: string, actorId: string, newUserId: string) {
    const [classData, actor] = await Promise.all([
      this.prisma.class.findUnique({ where: { id: classId }, select: { tutorId: true } }),
      this.prisma.user.findUnique({ where: { id: actorId }, select: { role: true } }),
    ]);
    if (!classData) throw new NotFoundException('Class not found');
    if (!isAdminRole(actor?.role) && classData.tutorId !== actorId) {
      throw new ForbiddenException(ERROR_MESSAGES.CHAT_CLASS_MEMBER_NOT_ALLOWED);
    }
    if (newUserId === classData.tutorId) return;
    const enrolled = await this.prisma.classStudent.findUnique({
      where: { classId_studentId: { classId, studentId: newUserId } },
      select: { classId: true },
    });
    if (!enrolled) {
      throw new ForbiddenException(ERROR_MESSAGES.CHAT_CLASS_MEMBER_NOT_ALLOWED);
    }
  }

  async markAsRead(conversationId: string, userId: string) {
    await this.prisma.conversationParticipant.updateMany({
      where: { conversationId, userId },
      data: { lastReadAt: new Date() },
    });
  }

  private async findDirectConversation(
    userId1: string,
    userId2: string,
    db: Prisma.TransactionClient = this.prisma,
  ) {
    return db.conversation.findFirst({
      where: {
        type: 'DIRECT',
        AND: [
          { participants: { some: { userId: userId1 } } },
          { participants: { some: { userId: userId2 } } },
        ],
      },
    });
  }

  private pickLastMessage(
    m: Awaited<ReturnType<ConversationService['getLastMessages']>>[number] | undefined,
  ) {
    if (!m) return null;
    return {
      id: m.id,
      senderId: m.senderId,
      content: m.content,
      status: m.status,
      createdAt: m.createdAt,
    };
  }

  private async getParticipantDetailsMany(conversationIds: string[]) {
    const rows = await this.prisma.conversationParticipant.findMany({
      where: { conversationId: { in: conversationIds } },
      select: {
        conversationId: true,
        userId: true,
        joinedAt: true,
        user: { select: { firstName: true, lastName: true, avatar: true, role: true } },
      },
    });
    return rows.map(({ user, ...row }) => ({ ...row, ...user }));
  }

  // newest message per conversation in one DISTINCT ON query
  private async getLastMessages(conversationIds: string[]) {
    return this.prisma.message.findMany({
      where: { conversationId: { in: conversationIds } },
      select: { ...LAST_MESSAGE_SELECT, conversationId: true },
      distinct: ['conversationId'],
      orderBy: [{ conversationId: 'asc' }, { createdAt: 'desc' }],
    });
  }

  // unread = messages from others newer than the user's lastReadAt (all of them if never read)
  private async getUnreadCountsFor(userId: string, conversationIds: string[]) {
    return this.prisma.$queryRaw<{ conversationId: string; count: number }[]>`
      SELECT m.conversation_id AS "conversationId", count(*)::int AS count
      FROM messages m
      INNER JOIN conversation_participants cp
        ON cp.conversation_id = m.conversation_id AND cp.user_id = ${userId}::uuid
      WHERE m.conversation_id IN (${uuidList(conversationIds)})
        AND m.sender_id != ${userId}::uuid
        AND (cp.last_read_at IS NULL OR m.created_at > cp.last_read_at)
      GROUP BY m.conversation_id`;
  }

  private async getParticipantDetails(conversationId: string) {
    const rows = await this.prisma.conversationParticipant.findMany({
      where: { conversationId },
      select: {
        userId: true,
        joinedAt: true,
        user: { select: { firstName: true, lastName: true, avatar: true, role: true } },
      },
    });
    return rows.map(({ user, ...row }) => ({ ...row, ...user }));
  }

  private async getLastMessage(conversationId: string) {
    return this.prisma.message.findFirst({
      where: { conversationId },
      select: LAST_MESSAGE_SELECT,
      orderBy: { createdAt: 'desc' },
    });
  }

  private async validateChatPermission(
    currentUserRole: UserRole,
    targetUserRole: UserRole,
    currentUserId: string,
    targetUserId: string,
  ) {
    if (currentUserRole === 'ADMIN') return;

    if (currentUserRole === 'TUTOR') {
      // S15: a tutor may not reach an admin or another tutor (spam/phishing vector). Checked here so
      // it holds for direct chats, group creation and adding a member alike.
      if (targetUserRole === 'ADMIN' || targetUserRole === 'TUTOR') {
        throw new ForbiddenException(
          'Tutor cannot start a direct chat with admins or other tutors',
        );
      }

      if (targetUserRole === 'STUDENT' || targetUserRole === 'PARENT') {
        const hasAccess = await this.checkTutorStudentAccess(currentUserId, targetUserId);
        if (!hasAccess) {
          throw new ForbiddenException(
            'Tutor can only chat with students/parents in their classes',
          );
        }
        return;
      }
    }

    if (currentUserRole === 'STUDENT') {
      if (targetUserRole === 'TUTOR') {
        const hasAccess = await this.checkTutorStudentAccess(targetUserId, currentUserId);
        if (!hasAccess) {
          throw new ForbiddenException('Student can only chat with their tutors');
        }
        return;
      }

      if (targetUserRole === 'STUDENT') {
        const sameClass = await this.checkStudentsInSameClass(currentUserId, targetUserId);
        if (!sameClass) {
          throw new ForbiddenException('Students can only chat with classmates');
        }
        return;
      }
    }

    if (currentUserRole === 'PARENT') {
      if (targetUserRole === 'TUTOR') {
        const hasAccess = await this.checkParentTutorAccess(currentUserId, targetUserId);
        if (!hasAccess) {
          throw new ForbiddenException('Parent can only chat with tutors of their children');
        }
        return;
      }
    }

    throw new ForbiddenException('You do not have permission to chat with this user');
  }

  private async checkTutorStudentAccess(tutorId: string, studentOrParentId: string) {
    const targetUser = await this.prisma.user.findUnique({
      where: { id: studentOrParentId },
      select: { role: true },
    });

    if (!targetUser) return false;

    // a parent qualifies when ANY child is enrolled in one of this tutor's classes
    const where =
      targetUser.role === 'PARENT'
        ? { student: { parentId: studentOrParentId }, class: { tutorId } }
        : { studentId: studentOrParentId, class: { tutorId } };

    const enrollment = await this.prisma.classStudent.findFirst({
      where,
      select: { id: true },
    });

    return !!enrollment;
  }

  private async checkStudentsInSameClass(student1Id: string, student2Id: string) {
    const shared = await this.prisma.classStudent.findFirst({
      where: {
        studentId: student2Id,
        class: { students: { some: { studentId: student1Id } } },
      },
      select: { id: true },
    });
    return !!shared;
  }

  private async checkParentTutorAccess(parentId: string, tutorId: string) {
    const tutorClass = await this.prisma.class.findFirst({
      where: { tutorId, students: { some: { student: { parentId } } } },
      select: { id: true },
    });
    return !!tutorClass;
  }

  async getChatableUsers(userId: string) {
    const currentUser = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true },
    });

    if (!currentUser) {
      throw new NotFoundException('User not found');
    }

    const userRole = currentUser.role ?? 'STUDENT';

    let chatableUsers: UserRow[] = [];

    switch (userRole) {
      case 'ADMIN':
        chatableUsers = await this.findChatableUsers({ isActive: true, id: { not: userId } });
        break;

      case 'TUTOR': {
        const studentRows = await this.prisma.classStudent.findMany({
          where: { class: { tutorId: userId } },
          select: { studentId: true },
        });
        const studentIdList = studentRows.map((s) => s.studentId);

        // S15: admins are not listed for tutors (they cannot start a DM with them either).
        if (studentIdList.length > 0) {
          // B5: the parents are the students' `parentId` (not users whose parentId is a student).
          const parentRows = await this.prisma.user.findMany({
            where: { id: { in: studentIdList }, parentId: { not: null } },
            select: { parentId: true },
          });
          const parentIdList = [...new Set(parentRows.map((r) => r.parentId as string))];
          const [parents, students] = await Promise.all([
            parentIdList.length > 0
              ? this.findChatableUsers({ id: { in: parentIdList } })
              : Promise.resolve([] as UserRow[]),
            this.findChatableUsers({ id: { in: studentIdList } }),
          ]);

          const seen = new Set<string>();
          chatableUsers = [...students, ...parents].filter((u) => {
            if (seen.has(u.id)) return false;
            seen.add(u.id);
            return true;
          });
        } else {
          chatableUsers = [];
        }
        break;
      }

      case 'STUDENT': {
        const classIds = (
          await this.prisma.classStudent.findMany({
            where: { studentId: userId },
            select: { classId: true },
          })
        ).map((c) => c.classId);

        if (classIds.length > 0) {
          const [classmates, tutors] = await Promise.all([
            this.findChatableUsers({
              classEnrollments: { some: { classId: { in: classIds } } },
            }),
            this.findChatableUsers({ classesTaught: { some: { id: { in: classIds } } } }),
          ]);

          const seen = new Set<string>();
          chatableUsers = [...classmates, ...tutors].filter((u) => {
            if (u.id === userId) return false;
            if (seen.has(u.id)) return false;
            seen.add(u.id);
            return true;
          });
        }
        break;
      }

      case 'PARENT': {
        const tutorClasses = await this.prisma.class.findMany({
          where: { students: { some: { student: { parentId: userId } } } },
          select: { id: true },
        });

        if (tutorClasses.length > 0) {
          const classIds = tutorClasses.map((c) => c.id);
          const tutors = await this.findChatableUsers({
            classesTaught: { some: { id: { in: classIds } } },
          });

          const seen = new Set<string>();
          chatableUsers = tutors.filter((u) => {
            if (seen.has(u.id)) return false;
            seen.add(u.id);
            return true;
          });
        }
        break;
      }
    }

    const existingParticipants = await this.prisma.conversationParticipant.findMany({
      where: { conversation: { participants: { some: { userId } } } },
      select: { userId: true },
    });
    const existingUserIds = new Set(existingParticipants.map((p) => p.userId));

    return chatableUsers.map((u) => ({
      id: u.id,
      firstName: u.firstName,
      lastName: u.lastName,
      avatar: u.avatar,
      role: u.role ?? 'STUDENT',
      hasConversation: existingUserIds.has(u.id),
    }));
  }
}
