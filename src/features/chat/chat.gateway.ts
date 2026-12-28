/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument */
import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../database/prisma.service';
import { resolveJwtAccessSecret } from '../../packages/configs/jwt-sign.config';
import { MessageService } from './message.service';
import { ConversationService } from './conversation.service';
import { RmqProducer } from '../rabbitmq/rmq.producer';
import { resolveCorsOrigins } from '@packages/helpers/cors.helper';
import {
  messageContentSchema,
  MESSAGE_RATE_LIMIT_MAX,
  MESSAGE_RATE_WINDOW_MS,
} from './chat.schema';

/** How often an idle socket's session is re-checked (a listener sends nothing to trigger it). */
const SESSION_SWEEP_MS = 30_000;
/** Non-message events (join, read, presence, typing) per user per rate window. */
const EVENT_RATE_LIMIT_MAX = 100;

type AuthenticatedSocket = Socket & {
  userId?: string;
  userRole?: string;
  userEmail?: string;
  sessionId?: string;
};

@WebSocketGateway({
  cors: {
    origin: resolveCorsOrigins(),
    credentials: true,
  },
  namespace: '/chat',
})
export class ChatGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server!: Server;

  private readonly logger = new Logger(ChatGateway.name);

  private readonly sessionTimers = new Map<string, ReturnType<typeof setTimeout>>(); // socketId -> expiry timer
  private readonly onlineUsers = new Map<string, Set<string>>(); // userId -> socketIds (one user, many tabs)
  private readonly sessionSweeps = new Map<string, ReturnType<typeof setInterval>>(); // socketId -> re-check timer
  // kept across disconnects, or reconnecting would reset the limit; expired entries are pruned
  private readonly messageWindows = new Map<string, { count: number; windowStart: number }>(); // userId -> message:send window
  private readonly eventWindows = new Map<string, { count: number; windowStart: number }>();
  // events can arrive while handleConnection is still authenticating: handlers await this
  private readonly pendingAuth = new WeakMap<Socket, Promise<void>>();

  // fixed-window limit per user (not per socket: opening more sockets must not raise the limit)
  private allow(
    windows: Map<string, { count: number; windowStart: number }>,
    userId: string,
    max: number,
    now = Date.now(),
  ): boolean {
    const window = windows.get(userId);
    if (!window || now - window.windowStart >= MESSAGE_RATE_WINDOW_MS) {
      if (windows.size > 10_000) {
        for (const [key, value] of windows) {
          if (now - value.windowStart >= MESSAGE_RATE_WINDOW_MS) windows.delete(key);
        }
      }
      windows.set(userId, { count: 1, windowStart: now });
      return true;
    }
    if (window.count >= max) return false;
    window.count += 1;
    return true;
  }

  /** Authenticated, within the event limit, and (unless `session` is false) still logged in. */
  private async admit(client: AuthenticatedSocket, session = true): Promise<boolean> {
    await this.pendingAuth.get(client);
    if (!client.userId) return false;
    if (!this.allow(this.eventWindows, client.userId, EVENT_RATE_LIMIT_MAX)) return false;
    if (session && !(await this.isSessionLive(client.userId, client.sessionId))) {
      client.disconnect();
      return false;
    }
    return true;
  }

  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
    private readonly messageService: MessageService,
    private readonly conversationService: ConversationService,
    private readonly rmqProducer: RmqProducer,
  ) {}

  private static userRoom(userId: string) {
    return `user:${userId}`;
  }

  // people who share at least one conversation with `userId`: the only ones who see their presence
  private async contactIds(userId: string): Promise<string[]> {
    const rows = await this.prisma.conversationParticipant.findMany({
      where: { userId: { not: userId }, conversation: { participants: { some: { userId } } } },
      select: { userId: true },
      distinct: ['userId'],
    });
    return rows.map((row) => row.userId);
  }

  private async emitPresence(userId: string, status: 'online' | 'offline') {
    try {
      const contacts = await this.contactIds(userId);
      if (contacts.length === 0) return;
      this.server
        .to(contacts.map((id) => ChatGateway.userRoom(id)))
        .emit('user:status', { userId, status });
    } catch (error) {
      this.logger.warn(`[WS] Presence broadcast failed: ${String(error)}`);
    }
  }

  // same rules as JwtAuthGuard: access token carries a session id that must still be live in redis
  private async isSessionLive(userId: string, sid: unknown): Promise<boolean> {
    if (typeof sid !== 'string' || !sid) return false;
    try {
      const live = await this.rmqProducer.send<boolean, { key: string }>(
        'redis.exists',
        { key: `session:${userId}:${sid}` },
        2000,
        1,
      );
      return live === true;
    } catch (error) {
      // fail closed unless explicitly opted out, matching JwtAuthGuard
      if (process.env.SESSION_CHECK_FAIL_OPEN === 'true') return true;
      this.logger.warn(`WS session check unavailable: ${String(error)}`);
      return false;
    }
  }

  handleConnection(client: AuthenticatedSocket) {
    const pending = this.authenticate(client);
    this.pendingAuth.set(client, pending);
    return pending;
  }

  private async authenticate(client: AuthenticatedSocket) {
    try {
      const token =
        client.handshake.auth?.token ||
        client.handshake.headers?.authorization?.replace('Bearer ', '');

      if (!token) {
        client.disconnect();
        return;
      }

      const accessSecret = resolveJwtAccessSecret(this.configService);

      const decoded = this.jwtService.verify(token, {
        secret: accessSecret,
        algorithms: ['HS256'],
      });

      if (!decoded || decoded.typ !== 'access' || decoded.mustChangePassword === true) {
        client.disconnect();
        return;
      }

      const userId = decoded.sub;

      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, isActive: true },
      });
      if (!user || user.isActive === false) {
        client.disconnect();
        return;
      }

      if (!(await this.isSessionLive(userId, decoded.sid))) {
        client.disconnect();
        return;
      }

      // closed while we were checking: registering it now would leave a ghost "online" user
      if (client.connected === false) return;

      // drop the socket when the access token expires so a long-lived connection can't outlive it
      if (typeof decoded.exp === 'number') {
        const ms = Math.max(decoded.exp * 1000 - Date.now(), 0);
        this.sessionTimers.set(
          client.id,
          setTimeout(() => client.disconnect(), Math.min(ms, 2_147_483_647)),
        );
      }

      const sweep = setInterval(() => {
        void this.isSessionLive(userId, decoded.sid).then((live) => {
          if (!live) client.disconnect();
        });
      }, SESSION_SWEEP_MS);
      sweep.unref?.();
      this.sessionSweeps.set(client.id, sweep);

      client.userId = userId;
      client.userRole = decoded.role;
      client.userEmail = decoded.email;
      client.sessionId = decoded.sid;
      client.data.userId = userId;
      void client.join(ChatGateway.userRoom(userId));

      const sockets = this.onlineUsers.get(userId) ?? new Set<string>();
      const wasOffline = sockets.size === 0;
      sockets.add(client.id);
      this.onlineUsers.set(userId, sockets);

      if (wasOffline) {
        await this.emitPresence(userId, 'online');
      }

      this.logger.log(`[WS] User connected (${client.id})`);
    } catch (error) {
      this.logger.warn(`[WS] Connection error: ${String(error)}`);
      client.disconnect();
    }
  }

  handleDisconnect(client: AuthenticatedSocket) {
    const timer = this.sessionTimers.get(client.id);
    if (timer) {
      clearTimeout(timer);
      this.sessionTimers.delete(client.id);
    }
    clearInterval(this.sessionSweeps.get(client.id));
    this.sessionSweeps.delete(client.id);
    if (client.userId) {
      const sockets = this.onlineUsers.get(client.userId);
      if (!sockets?.delete(client.id)) return; // this socket was never registered as online
      // offline only once the user's last socket is gone
      if (sockets.size === 0) {
        this.onlineUsers.delete(client.userId);
        void this.emitPresence(client.userId, 'offline');
      }
      this.logger.log(`[WS] User disconnected (${client.id})`);
    }
  }

  @SubscribeMessage('message:send')
  async handleMessage(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { conversationId: string; content: string },
  ) {
    await this.pendingAuth.get(client);
    if (!client.userId) return;

    if (!this.allow(this.messageWindows, client.userId, MESSAGE_RATE_LIMIT_MAX)) {
      return { event: 'message:error', data: { error: 'Too many messages, slow down' } };
    }

    // a revoked session (logout, password change, deactivation) must not keep sending
    if (!(await this.isSessionLive(client.userId, client.sessionId))) {
      client.disconnect();
      return { event: 'message:error', data: { error: 'Session expired' } };
    }

    if (!messageContentSchema.safeParse(data?.content).success) {
      return { event: 'message:error', data: { error: 'Invalid message content' } };
    }

    try {
      const message = await this.messageService.createMessage(
        data.conversationId,
        client.userId,
        data.content,
      );

      const messagePayload = {
        id: message.id,
        conversationId: message.conversationId,
        senderId: message.senderId,
        senderRole: client.userRole,
        content: message.content,
        timestamp: message.createdAt,
        status: message.status,
      };

      await this.dropStaleRoomMembers(data.conversationId);
      this.server.to(data.conversationId).emit('message:receive', messagePayload);

      return { event: 'message:sent', data: { messageId: message.id, status: 'delivered' } };
    } catch (error) {
      this.logger.error(`[WS] Error sending message: ${String(error)}`);
      return { event: 'message:error', data: { error: 'Failed to send message' } };
    }
  }

  @SubscribeMessage('conversation:join')
  async handleJoinConversation(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { conversationId: string },
  ) {
    // Only participants may subscribe to a room, otherwise anyone who learns a conversation id
    // would receive its `message:receive` broadcasts.
    if (
      !(await this.admit(client)) ||
      !(await this.isParticipant(data?.conversationId, client.userId!))
    ) {
      return { event: 'conversation:error', data: { error: 'Not a participant' } };
    }
    void client.join(data.conversationId);
    return { event: 'conversation:joined', data: { conversationId: data.conversationId } };
  }

  // a socket stays in a room after its user is removed from the conversation (left the class,
  // removed from a group); drop those sockets before broadcasting
  private async dropStaleRoomMembers(conversationId: string) {
    try {
      const [sockets, rows] = await Promise.all([
        this.server.in(conversationId).fetchSockets(),
        this.prisma.conversationParticipant.findMany({
          where: { conversationId },
          select: { userId: true },
        }),
      ]);
      const members = new Set(rows.map((row) => row.userId));
      for (const socket of sockets) {
        if (!members.has(socket.data?.userId)) socket.leave(conversationId);
      }
    } catch (error) {
      this.logger.warn(`[WS] Room clean-up failed: ${String(error)}`);
    }
  }

  private async isParticipant(conversationId: string, userId: string): Promise<boolean> {
    if (typeof conversationId !== 'string' || !conversationId) return false;
    try {
      const row = await this.prisma.conversationParticipant.findUnique({
        where: { conversationId_userId: { conversationId, userId } },
        select: { id: true },
      });
      return !!row;
    } catch {
      return false;
    }
  }

  @SubscribeMessage('conversation:leave')
  handleLeaveConversation(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { conversationId: string },
  ) {
    const conversationId = data?.conversationId;
    if (typeof conversationId !== 'string' || !conversationId) return;
    void client.leave(conversationId);
    return { event: 'conversation:left', data: { conversationId } };
  }

  @SubscribeMessage('typing:start')
  handleTypingStart(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { conversationId: string },
  ) {
    // Only sockets that joined (i.e. passed the participant check) may emit into the room.
    if (!client.userId || !client.rooms.has(data?.conversationId)) return;
    if (!this.allow(this.eventWindows, client.userId, EVENT_RATE_LIMIT_MAX)) return;
    client.to(data.conversationId).emit('typing:start', {
      userId: client.userId,
      conversationId: data.conversationId,
    });
  }

  @SubscribeMessage('typing:stop')
  handleTypingStop(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { conversationId: string },
  ) {
    if (!client.userId || !client.rooms.has(data?.conversationId)) return;
    if (!this.allow(this.eventWindows, client.userId, EVENT_RATE_LIMIT_MAX)) return;
    client.to(data.conversationId).emit('typing:stop', {
      userId: client.userId,
      conversationId: data.conversationId,
    });
  }

  // only the caller's contacts (people they share a conversation with), not every online user
  @SubscribeMessage('user:get-online')
  async handleGetOnlineUsers(@ConnectedSocket() client: AuthenticatedSocket) {
    if (!client || !(await this.admit(client))) return { event: 'user:list-online', data: [] };
    const contacts = await this.contactIds(client.userId!);
    const onlineUserIds = contacts.filter((id) => this.onlineUsers.has(id));
    return { event: 'user:list-online', data: onlineUserIds };
  }

  @SubscribeMessage('message:read')
  async handleMessageRead(
    @ConnectedSocket() client: AuthenticatedSocket,
    @MessageBody() data: { conversationId: string; messageId: string },
  ) {
    if (!(await this.admit(client))) return;
    const userId = client.userId!;
    if (!(await this.isParticipant(data?.conversationId, userId))) return;

    try {
      // the message must belong to this conversation; otherwise nothing is updated or broadcast
      const updated = await this.messageService.updateMessageStatus(
        data.messageId,
        'READ',
        data.conversationId,
        userId,
      );
      await this.messageService.markConversationAsRead(data.conversationId, userId);

      if (updated) {
        this.server.to(data.conversationId).emit('message:read', {
          userId,
          conversationId: data.conversationId,
          messageId: data.messageId,
        });
      }
    } catch (error) {
      this.logger.error(`[WS] Error marking message as read: ${String(error)}`);
    }
  }

  // Utility: send to specific user
  sendToUser(userId: string, event: string, data: unknown) {
    for (const socketId of this.onlineUsers.get(userId) ?? []) {
      this.server.to(socketId).emit(event, data);
    }
  }

  // Utility: broadcast to conversation
  broadcastToConversation(conversationId: string, event: string, data: unknown) {
    this.server.to(conversationId).emit(event, data);
  }

  // Utility: check if user is online
  isUserOnline(userId: string): boolean {
    return (this.onlineUsers.get(userId)?.size ?? 0) > 0;
  }
}
