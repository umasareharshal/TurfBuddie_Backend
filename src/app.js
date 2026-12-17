import compression from 'compression';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';

import { config } from '#src/config/index.js';
import { errorHandler } from '#src/middlewares/error-handler.js';
import { httpLogger } from '#src/middlewares/http-logger.js';
import { notFoundHandler } from '#src/middlewares/not-found.js';
import { healthRoutes } from '#src/modules/health/health.routes.js';
import { apiRouter } from '#src/routes/index.js';
import '#src/modules/payment-purposes.js';

const BODY_LIMIT = '1mb';

/** @returns {import('cors').CorsOptions} */
function buildCorsOptions() {
  const { origins } = config.cors;
  const allowAll = origins.length === 0 && !config.isProduction;

  return {
    credentials: false, // Bearer tokens only; no cookies cross origins
    origin: (origin, callback) => {
      // Requests without an Origin header (server-to-server, webhooks, curl) are allowed.
      callback(null, !origin || allowAll || origins.includes(origin));
    },
  };
}

/** Builds the Express app. Kept separate from server.js so tests can use it without listening. */
export function createApp() {
  const app = express();

  app.set('trust proxy', config.server.trustProxy);

  app.use(httpLogger);
  app.use(helmet());
  app.use(cors(buildCorsOptions()));
  app.use(compression());
  app.use(
    express.json({
      limit: BODY_LIMIT,
      // Keep the raw bytes on `req.rawBody` for webhook signature verification (Razorpay, HelloTick).
      verify: (req, _res, buf) => {
        req.rawBody = buf;
      },
    }),
  );
  app.use(express.urlencoded({ extended: true, limit: BODY_LIMIT }));

  // Liveness probe for load balancers, outside the API prefix.
  app.use('/health', healthRoutes);
  app.use(config.server.apiPrefix, apiRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
