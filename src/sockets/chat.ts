import type { Server as HttpServer } from 'http';
import { Server as SocketServer } from 'socket.io';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { db } from '../shared/db';
import { setRoomChecker, setEmitter } from '../modules/chat/service';

// Track presence per socket: userId -> threadId -> Set<socketId>
const presenceMap = new Map<string, Map<string, Set<string>>>();

function addPresence(userId: string, threadId: string, socketId: string) {
  if (!presenceMap.has(userId)) presenceMap.set(userId, new Map());
  const threads = presenceMap.get(userId)!;
  if (!threads.has(threadId)) threads.set(threadId, new Set());
  threads.get(threadId)!.add(socketId);
}

function removePresence(userId: string, threadId: string, socketId: string) {
  presenceMap.get(userId)?.get(threadId)?.delete(socketId);
  if (presenceMap.get(userId)?.get(threadId)?.size === 0) {
    presenceMap.get(userId)?.delete(threadId);
  }
}

function removeSocketPresence(userId: string, socketId: string) {
  const threads = presenceMap.get(userId);
  if (!threads) return;
  for (const [threadId, sockets] of threads) {
    sockets.delete(socketId);
    if (sockets.size === 0) threads.delete(threadId);
  }
}

export function isUserInThreadRoom(userId: string, threadId: string): boolean {
  const count = presenceMap.get(userId)?.get(threadId)?.size ?? 0;
  return count > 0;
}

export function initSockets(httpServer: HttpServer): SocketServer {
  const allowedOrigins = env.CORS_ORIGINS.split(',').map((o) => o.trim());

  const io = new SocketServer(httpServer, {
    cors: { origin: allowedOrigins, credentials: true },
    path: '/socket.io',
  });

  const chat = io.of('/chat');

  // Wire service helpers
  setRoomChecker(isUserInThreadRoom);
  setEmitter((event, room, data) => {
    chat.to(room).emit(event, data);
  });

  chat.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token as string | undefined;
      if (!token) return next(new Error('UNAUTHORIZED'));

      interface AccessPayload { sub: string; sid: string; type?: string }
      const payload = jwt.verify(token, env.JWT_USER_SECRET) as AccessPayload;
      if (payload.type !== 'access') return next(new Error('UNAUTHORIZED'));

      const session = await db.session.findUnique({ where: { id: payload.sid }, include: { user: true } });
      if (!session || session.revokedAt) return next(new Error('SESSION_REVOKED'));
      if (session.user.status === 'SUSPENDED') return next(new Error('ACCOUNT_SUSPENDED'));

      (socket as typeof socket & { userId: string }).userId = session.user.id;
      next();
    } catch {
      next(new Error('UNAUTHORIZED'));
    }
  });

  chat.on('connection', (socket) => {
    const userId = (socket as typeof socket & { userId: string }).userId;

    // Join personal room
    socket.join(`user:${userId}`);

    // Track typing throttle
    const typingThrottle = new Map<string, number>();

    socket.on('thread:join', async (threadId: string, ack?: (r: unknown) => void) => {
      try {
        const thread = await db.chatThread.findUnique({ where: { id: threadId } });
        if (!thread || (thread.buyerId !== userId && thread.sellerId !== userId)) {
          ack?.({ ok: false, error: 'THREAD_NOT_FOUND' });
          return;
        }
        socket.join(`thread:${threadId}`);
        addPresence(userId, threadId, socket.id);
        ack?.({ ok: true });
      } catch {
        ack?.({ ok: false, error: 'INTERNAL_ERROR' });
      }
    });

    socket.on('message:send', async (data: { threadId: string; type: 'TEXT' | 'IMAGE'; body?: string; attachmentMediaId?: string; idempotencyKey?: string }, ack?: (r: unknown) => void) => {
      try {
        const { sendMessage } = await import('../modules/chat/service');
        const msg = await sendMessage(userId, data.threadId, data);
        ack?.({ ok: true, message: msg });
      } catch (err: unknown) {
        const e = err as { code?: string; status?: number; message?: string };
        ack?.({ ok: false, error: e.code ?? 'ERROR' });
      }
    });

    socket.on('typing', async (data: { threadId: string; isTyping: boolean }) => {
      const now = Date.now();
      const last = typingThrottle.get(data.threadId) ?? 0;
      if (now - last < 1000) return;
      typingThrottle.set(data.threadId, now);
      // Send typing only to the other participant's sockets
      const thread = await db.chatThread.findUnique({ where: { id: data.threadId }, select: { buyerId: true, sellerId: true } }).catch(() => null);
      if (!thread) return;
      const otherId = thread.buyerId === userId ? thread.sellerId : thread.buyerId;
      // Emit to thread room (excludes sender's socket) and to other user's personal room
      socket.to(`thread:${data.threadId}`).emit('typing', { userId, threadId: data.threadId, isTyping: data.isTyping });
      // Also emit to other user's personal room for sockets not in the thread room
      chat.to(`user:${otherId}`).emit('typing', { userId, threadId: data.threadId, isTyping: data.isTyping });
    });

    socket.on('message:read', async (data: { threadId: string }) => {
      try {
        const { markRead } = await import('../modules/chat/service');
        await markRead(data.threadId, userId);
        // markRead already emits message:read to thread room via _emit
      } catch { /* ignore */ }
    });

    socket.on('disconnect', () => {
      removeSocketPresence(userId, socket.id);
    });
  });

  return io;
}
