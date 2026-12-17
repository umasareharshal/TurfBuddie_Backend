/**
 * Scheduled job endpoints: GET (Vercel Cron) or POST (other schedulers)
 * /api/internal/jobs/:job with `Authorization: Bearer <CRON_SECRET>`.
 */
import { timingSafeEqual } from 'node:crypto';

import { Router } from 'express';

import { config } from '#src/config/index.js';
import { AppError, NotFoundError, UnauthorizedError } from '#src/core/errors/index.js';
import { sendSuccess } from '#src/core/http/api-response.js';

import { JOB_NAMES, jobsService } from './jobs.service.js';

function safeEqual(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** @type {import('express').RequestHandler} */
function requireCronSecret(req, _res, next) {
  const secret = config.jobs.cronSecret;
  if (!secret) throw new AppError('CRON_SECRET is not configured', 500, 'CONFIG_ERROR');
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  if (!token || !safeEqual(token, secret)) throw new UnauthorizedError('Invalid job token');
  next();
}

/** @type {import('express').RequestHandler} */
async function runJob(req, res) {
  const { job } = req.params;
  if (!JOB_NAMES.includes(job)) throw new NotFoundError(`Unknown job: ${job}`);
  const result = await jobsService.run(job, req.log);
  sendSuccess(res, { job, result });
}

export const jobRoutes = Router();

jobRoutes.use(requireCronSecret);
jobRoutes.get('/:job', runJob);
jobRoutes.post('/:job', runJob);
