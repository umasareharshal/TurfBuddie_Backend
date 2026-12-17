/**
 * Vercel entry point: every request is rewritten here (vercel.json) and handled by the Express
 * app. src/server.js (app.listen, the in-process order sweep) is for running a normal server;
 * on Vercel the sweep runs as a cron job instead (/api/internal/jobs/orders).
 */
import { createApp } from '#src/app.js';

export default createApp();
