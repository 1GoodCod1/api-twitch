import { NestExpressApplication } from '@nestjs/platform-express';
import { SHUTDOWN_TIMEOUT_MS } from './bootstrap.constants.js';
import { bootstrapLogger } from './bootstrap.logger.js';

export function registerProcessHandlers(app: NestExpressApplication): void {
  let shuttingDown = false;

  const shutdown = async (reason: string, exitCode = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    bootstrapLogger.log(`Received ${reason} — shutting down gracefully`);

    const forceExit = setTimeout(() => {
      bootstrapLogger.error(
        `Forced shutdown — did not complete within ${SHUTDOWN_TIMEOUT_MS}ms`,
      );
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    try {
      await app.close();
      bootstrapLogger.log('Application closed cleanly');
      process.exit(exitCode);
    } catch (err) {
      const msg = err instanceof Error ? err.stack ?? err.message : String(err);
      bootstrapLogger.error(`Error during shutdown: ${msg}`);
      process.exit(1);
    }
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.on('SIGINT', () => void shutdown('SIGINT', 0));

  process.on('unhandledRejection', (reason: unknown) => {
    const msg = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
    bootstrapLogger.error(`Unhandled promise rejection: ${msg}`);
  });

  process.on('uncaughtException', (err: Error) => {
    bootstrapLogger.error(`Uncaught exception: ${err.stack ?? err.message}`);
    void shutdown('uncaughtException', 1);
  });
}
