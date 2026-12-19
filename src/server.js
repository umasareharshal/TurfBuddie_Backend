import { createApp } from '#src/app.js';
import { config } from '#src/config/index.js';
import { logger } from '#src/core/logger.js';
import { jobScheduler } from '#src/modules/jobs/scheduler.js';
import { orderExpiry } from '#src/modules/orders/order-expiry.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

function start() {
  const app = createApp();

  const server = app.listen(config.server.port, () => {
    logger.info(
      { port: config.server.port, apiPrefix: config.server.apiPrefix },
      `Server listening on http://localhost:${config.server.port}`,
    );
  });

  // Expires unpaid orders after BOOKING_HOLD_MINUTES, retries split captures and refunds.
  const stopOrderSweep = orderExpiry.start(logger);
  // Payments, turf, notifications and coaching jobs (JOBS_*_INTERVAL_MINUTES).
  const stopJobs = jobScheduler.start({ log: logger });

  server.on('error', (err) => {
    logger.fatal({ err }, 'Server failed to start');
    process.exit(1);
  });

  const shutdown = (signal) => {
    logger.info({ signal }, 'Shutting down gracefully');
    stopOrderSweep();
    stopJobs();

    server.close((err) => {
      if (err) {
        logger.error({ err }, 'Error while closing the server');
        process.exit(1);
      }
      logger.info('Server closed');
      process.exit(0);
    });

    // Force exit if open connections keep the server alive for too long.
    setTimeout(() => {
      logger.error('Forced shutdown after timeout');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

process.on('unhandledRejection', (reason) => {
  logger.fatal({ err: reason }, 'Unhandled promise rejection');
  process.exit(1);
});

process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception');
  process.exit(1);
});

start();
