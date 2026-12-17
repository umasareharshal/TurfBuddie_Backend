import { config } from '#src/config/index.js';

export const healthService = {
  getStatus() {
    return {
      status: 'ok',
      env: config.env,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  },
};
