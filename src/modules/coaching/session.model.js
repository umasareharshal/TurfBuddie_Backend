/**
 * Coaching sessions (chunk 3b): `coachSessions/{sessionId}`.
 *
 * Regular sessions come from the plans' weekly schedules and are NOT stored up front; a
 * document is written the first time the coach marks one (attendance, or "I can't make it").
 * Their ids are deterministic, so the same session always has the same id:
 *
 *   g_<planId>_<YYYY-MM-DD>_<HHmm>        a group batch session (all its students)
 *   o_<enrollmentId>_<YYYY-MM-DD>_<HHmm>  a one-to-one student's session
 *   m_<random>                            a make-up session the coach scheduled
 *
 * Status:
 *   held          the coach marked attendance (`attendance[enrollmentId] = present | absent`)
 *   coach_missed  the coach could not take it (or was on leave): each student is owed a make-up
 *   scheduled     a make-up planned for a date and time (then held, or cancelled)
 *   cancelled     a make-up the coach cancelled
 */
import { z } from 'zod';

import { fields } from '#src/core/db/fields.js';

export const SESSION_KIND = Object.freeze({ REGULAR: 'regular', MAKEUP: 'makeup' });

export const SESSION_STATUS = Object.freeze({
  HELD: 'held',
  COACH_MISSED: 'coach_missed',
  SCHEDULED: 'scheduled',
  CANCELLED: 'cancelled',
});

export const ATTENDANCE = Object.freeze({ PRESENT: 'present', ABSENT: 'absent' });

const sessionReadSchema = z.object({
  coachId: fields.string(),
  planId: fields.string(),
  format: fields.lower(),
  enrollmentIds: fields.stringArray(),
  kind: fields.lower(),
  status: fields.lower(),
  date: fields.string(),
  start: fields.string(),
  minutes: fields.number(),
  attendance: fields.custom((v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {})),
  reason: fields.string(),
  makeupFor: fields.string(),
  markedBy: fields.string(),
  markedAt: fields.date(),
  createdAt: fields.date(),
  updatedAt: fields.date(),
});

export const normalizeSession = (data) => sessionReadSchema.parse(data);

const sessionFields = {
  coachId: z.string().min(1),
  planId: z.string().min(1),
  format: z.enum(['group', 'one_to_one']),
  /** Students this session is for (group: the batch's students on that day). */
  enrollmentIds: z.array(z.string().min(1)).max(100),
  kind: z.enum(Object.values(SESSION_KIND)),
  status: z.enum(Object.values(SESSION_STATUS)),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  start: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  minutes: z.number().int().min(15).max(240),
  attendance: z.record(z.string(), z.enum(Object.values(ATTENDANCE))),
  reason: z.string().max(300).nullable(),
  /** Make-ups: the missed session they make up for. */
  makeupFor: z.string().min(1).nullable(),
  markedBy: z.string().min(1).nullable(),
  markedAt: z.date().nullable(),
};

export const sessionWriteSchema = z.object(sessionFields).strict();
export const sessionUpdateSchema = z.object(sessionFields).partial().strict();
