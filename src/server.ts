import http from 'http';
import { createApp } from './app';
import { startCron, stopCron } from './cron';
import { initSockets } from './sockets/chat';
import { db } from './shared/db';
import { env } from './config/env';

const app = createApp();
const httpServer = http.createServer(app);

initSockets(httpServer);

httpServer.listen(env.PORT, () => {
  console.log(`🚀 MARBOU API running on port ${env.PORT} [${env.NODE_ENV}]`);
  startCron();
});

// Fail loudly on programming errors instead of limping along
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason);
  process.exitCode = 1;
  void shutdown('unhandledRejection');
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down gracefully...`);

  // Stop accepting new connections and idle keep-alive sockets
  httpServer.close(() => console.log('HTTP server closed'));
  httpServer.closeIdleConnections?.();
  httpServer.closeAllConnections?.();

  stopCron();

  // Hard timeout: exit even if something hangs
  const hardExit = setTimeout(() => {
    console.error('Graceful shutdown timed out after 10 s; forcing exit');
    process.exit(1);
  }, 10_000);
  hardExit.unref?.();

  try {
    await db.$disconnect();
    console.log('Prisma disconnected');
  } catch (e) {
    console.error('Prisma disconnect error:', e);
  }
  process.exit(process.exitCode ?? 0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

export { httpServer };
export default httpServer;
