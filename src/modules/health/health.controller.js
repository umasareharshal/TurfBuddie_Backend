import { sendSuccess } from '#src/core/http/api-response.js';

import { healthService } from './health.service.js';

export const healthController = {
  /** @type {import('express').RequestHandler} */
  getHealth(_req, res) {
    sendSuccess(res, healthService.getStatus());
  },
};
