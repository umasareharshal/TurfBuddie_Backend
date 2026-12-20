/**
 * Coach ledger endpoints: the coach's own (GET /api/coaches/me/ledger) and an admin's view of
 * any coach (GET /api/admin/coaches/:coachId/ledger). See coach-ledger.js.
 */
import { NotFoundError } from '#src/core/errors/index.js';

import { buildCoachLedger } from './coach-ledger.js';
import { coachPayouts } from './coach-payouts.js';
import { coachesRepository } from './coaches.repository.js';
import { coachesService } from './coaches.service.js';
import { plansRepository } from './plans.repository.js';
import { trialsRepository } from './trials.repository.js';

async function ledgerOf(coachId, query, now) {
  const [trials, payments, enrollments, finance] = await Promise.all([
    trialsRepository.listByCoach(coachId),
    plansRepository.listPaymentsByCoach(coachId),
    plansRepository.listEnrollmentsByCoach(coachId),
    coachPayouts.finance(coachId),
  ]);
  return { finance, ...buildCoachLedger({ trials, payments, enrollments }, query, now) };
}

export const coachLedgerService = {
  /** The logged-in coach: profile (as GET /api/coaches/me shows it), commissions and ledger. */
  async forCoach(uid, query, now = new Date()) {
    const coach = await coachesRepository.findByUid(uid);
    if (!coach) throw new NotFoundError('No coach profile for this account');
    const [profile, ledger] = await Promise.all([
      coachesService.getOwn(uid),
      ledgerOf(coach.id, query, now),
    ]);
    return { coach: profile, ...ledger };
  },

  /** Admin: any coach (admin profile view). */
  async forAdmin(coachId, query, now = new Date()) {
    const coach = await coachesRepository.findById(coachId);
    if (!coach) throw new NotFoundError('Coach not found');
    const [{ coach: profile }, ledger] = await Promise.all([
      coachesService.adminGet(coachId),
      ledgerOf(coachId, query, now),
    ]);
    return { coach: profile, ...ledger };
  },
};
