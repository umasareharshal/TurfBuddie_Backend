/**
 * Paid tournament team registration, on the payments platform (tournament-payments.js).
 *
 *   registerTeam: (logged in) checks the tournament is open, not full and the roster fits,
 *                 and the user has no team in it yet, then writes the registration
 *                 (`pendingRegistrations/{registrationId}`) and its payment together and opens
 *                 the checkout. The app pays, then polls GET /api/payments/:paymentId; the
 *                 Razorpay webhook completes the payment and its purpose handler adds the
 *                 team or refunds the fee. Unpaid registrations expire with their payment.
 *   confirmRegistration: registrations made before the payments platform (keyed by the
 *                 Razorpay order id, notes.kind "tournament"), still paid by webhook. Removed
 *                 once those are settled.
 *   listForUser / getForUser: the caller's own registrations.
 */
import { config } from '#src/config/index.js';
import { runTransaction } from '#src/core/db/transaction.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '#src/core/errors/index.js';
import { logger } from '#src/core/logger.js';
import { bookingNotifications } from '#src/modules/notifications/booking-notifications.js';
import { toPaise } from '#src/modules/payments/money.js';
import { PAYMENT_PURPOSE } from '#src/modules/payments/payment.model.js';
import { paymentService } from '#src/modules/payments/payment.service.js';
import { paymentsRepository } from '#src/modules/payments/payments.repository.js';
import { refundPayment } from '#src/modules/payments/refunds.js';

import { expiredSeatHolds, ownActiveHold, seatsLeft } from './tournament-seats.js';
import { REFUND_PROGRESS, REGISTRATION_STATUS, TOURNAMENT_STATUS } from './tournament.model.js';
import { pendingRegistrationsRepository, tournamentsRepository } from './tournaments.repository.js';
import { toTournamentView } from './tournaments.service.js';

const OPEN_STATUSES = new Set([TOURNAMENT_STATUS.UPCOMING, TOURNAMENT_STATUS.REGISTRATION_OPEN]);

/** Why a paid registration is refunded instead of added. */
const REFUND_REASONS = Object.freeze({
  full: {
    stored: 'Tournament full',
    message: 'the tournament filled up while you were paying',
  },
  duplicate: {
    stored: 'Already registered',
    message: 'you had already registered a team for this tournament',
  },
});

class RefundSignal extends Error {
  constructor(reason, pending) {
    super(reason);
    this.reason = reason;
    this.pending = pending;
  }
}

const ALREADY_REGISTERED = 'You have already registered a team for this tournament';

/** Registration status: older documents have no `status` (pending) or were deleted when paid. */
function registrationStatus(registration, now = new Date()) {
  if (registration.status === REGISTRATION_STATUS.REFUNDED) return REGISTRATION_STATUS.REFUNDED;
  if (registration.status === REGISTRATION_STATUS.EXPIRED) return REGISTRATION_STATUS.EXPIRED;
  if (registration.teamId || registration.status === REGISTRATION_STATUS.REGISTERED) {
    return REGISTRATION_STATUS.REGISTERED;
  }
  // Unpaid past its deadline: shown as expired even before the payments job has run (a
  // payment that still arrives late is processed as usual).
  if (registration.expiresAt && registration.expiresAt <= now) return REGISTRATION_STATUS.EXPIRED;
  return REGISTRATION_STATUS.PENDING;
}

const PAYMENT_STATUS = Object.freeze({
  [REGISTRATION_STATUS.PENDING]: 'pending',
  [REGISTRATION_STATUS.REGISTERED]: 'paid',
  [REGISTRATION_STATUS.REFUNDED]: 'refunded',
  [REGISTRATION_STATUS.EXPIRED]: 'expired',
});

/**
 * paymentStatus shown to the customer: pending | paid | expired, and for a refunded
 * registration refund_pending | refunded | refund_failed. Older registrations have no
 * refundStatus: "refunded" (or refund_failed when the old flow could not refund).
 */
function paymentStatus(registration) {
  const status = registrationStatus(registration);
  if (status !== REGISTRATION_STATUS.REFUNDED) return PAYMENT_STATUS[status];
  if (registration.refundFailed || registration.refundStatus === REFUND_PROGRESS.FAILED) {
    return 'refund_failed';
  }
  if (registration.refundStatus === REFUND_PROGRESS.PENDING) return 'refund_pending';
  return 'refunded';
}

/** The registration, or 404 / 403 when it is missing / someone else's. */
async function ownRegistration(registrationId, userUid) {
  const registration = await pendingRegistrationsRepository.findById(registrationId);
  if (!registration) throw new NotFoundError('Registration not found');
  if (registration.userUid !== userUid) {
    throw new ForbiddenError('This registration belongs to another user');
  }
  return registration;
}

export const tournamentRegistrationService = {
  /**
   * @param {string} tournamentId
   * @param {{ teamName: string, captainName: string, captainPhone: string,
   *           players: Array<{ name: string, phone?: string }> }} team
   * @param {string} userUid the logged-in player (never taken from the body)
   */
  async registerTeam(tournamentId, team, userUid, { log = logger, now = new Date() } = {}) {
    const tournament = await tournamentsRepository.findById(tournamentId);
    if (!tournament) throw new NotFoundError('Tournament not found');
    if (tournament.teamSize && team.players.length > tournament.teamSize) {
      throw new BadRequestError(`A team can have at most ${tournament.teamSize} players`);
    }
    const fee = tournament.registrationFee ?? 0;
    if (fee < 1) throw new BadRequestError('This tournament has no registration fee set');
    const amountPaise = toPaise(fee);
    const roster = {
      teamName: team.teamName,
      captainName: team.captainName,
      captainPhone: team.captainPhone,
      players: team.players.map((p) => ({ name: p.name, phone: p.phone ?? '' })),
    };

    // One transaction: checks the seats left (holds included) and holds one, so two people can
    // never start paying for the last seat. The registration and its payment share one id.
    const newId = paymentsRepository.newId();
    const expiresAt = new Date(now.getTime() + config.payments.holdMinutes * 60_000);
    const registrationId = await runTransaction(async (tx) => {
      const current = await tournamentsRepository.findById(tournamentId, { tx });
      if (!current) throw new NotFoundError('Tournament not found');
      if (current.status && !OPEN_STATUSES.has(current.status)) {
        throw new BadRequestError('Registration for this tournament is closed');
      }
      if (await tournamentsRepository.findTeamByUser(tournamentId, userUid, { tx })) {
        throw new ConflictError(ALREADY_REGISTERED);
      }
      // Still paying for an earlier registration (a double tap, a retry, the app reopened):
      // the same registration and order are returned, so one user never holds two seats.
      const own = ownActiveHold(current, userUid, now);
      if (own) return own[0];
      if (seatsLeft(current, now) <= 0) throw new BadRequestError('Tournament is full');

      await paymentService.prepare(
        {
          purpose: PAYMENT_PURPOSE.TOURNAMENT_REGISTRATION,
          referenceId: tournamentId,
          referenceSubId: newId,
          userUid,
          amountPaise,
          breakdown: { basePaise: amountPaise },
          metadata: { tournamentId },
          expiresAt,
        },
        { tx, now, id: newId },
      );
      await pendingRegistrationsRepository.create(
        newId,
        {
          tournamentId,
          userUid,
          ...roster,
          registeredBy: userUid,
          amount: fee,
          expiresAt: expiresAt.toISOString(),
        },
        { tx },
      );
      await tournamentsRepository.holdSeat(
        tournamentId,
        newId,
        { userUid, expiresAt },
        { prune: expiredSeatHolds(current, now), tx },
      );
      return newId;
    });

    if (registrationId !== newId) {
      // Resumed: keep the latest team details while it is unpaid.
      const existing = await pendingRegistrationsRepository.findById(registrationId);
      if (existing?.raw.status === REGISTRATION_STATUS.PENDING && !existing.raw.teamId) {
        await pendingRegistrationsRepository.update(registrationId, {
          ...roster,
          updatedAt: now.toISOString(),
        });
      }
      log.info({ tournamentId, registrationId }, 'Tournament registration resumed');
    }
    const payment = await paymentService.openCheckout(registrationId, { log });
    const orderId = payment.checkout?.orderId ?? null;
    if (orderId) await pendingRegistrationsRepository.update(registrationId, { orderId });
    return {
      registrationId, // GET /tournaments/my-registrations/:registrationId
      paymentId: payment.paymentId, // the app polls GET /api/payments/:paymentId after checkout
      orderId,
      amount: payment.amountPaise,
      currency: payment.currency,
      keyId: payment.checkout?.keyId,
      expiresAt: payment.expiresAt,
      payment,
    };
  },

  /**
   * @param {string} orderId
   * @param {string} paymentId
   * @param {{ tournamentId?: string, log?: import('pino').Logger }} [options]
   *   tournamentId: when given (verify route) it must match the registration
   * @returns {Promise<{ status: 'registered', teamId: string } | { status: 'already_processed', teamId: string }
   *   | { status: 'refunded', reason: 'full' | 'duplicate' } | { status: 'not_found' }>}
   */
  async confirmRegistration(orderId, paymentId, { tournamentId, log = logger } = {}) {
    let outcome;
    try {
      outcome = await runTransaction(async (tx) => {
        const pending = await pendingRegistrationsRepository.findById(orderId, { tx });
        if (!pending) return { status: 'not_found' };
        if (tournamentId && pending.tournamentId !== tournamentId) {
          throw new BadRequestError('Tournament ID mismatch');
        }
        if (pending.raw.status === 'refunded') {
          const reason =
            pending.raw.refundReason === REFUND_REASONS.duplicate.stored ? 'duplicate' : 'full';
          return { status: 'refunded', reason };
        }
        if (pending.raw.teamId) return { status: 'already_processed', teamId: pending.raw.teamId };

        const tournament = await tournamentsRepository.findById(pending.tournamentId, { tx });
        if (!tournament) throw new NotFoundError('Tournament not found');
        // Two payments by the same user (e.g. two tabs): the first one wins, the other is refunded.
        const { registeredBy } = pending.raw;
        if (
          registeredBy &&
          (await tournamentsRepository.findTeamByUser(pending.tournamentId, registeredBy, { tx }))
        ) {
          throw new RefundSignal('duplicate', pending.raw);
        }
        // Old web app payments hold no seat: seats held by app users being paid count as taken.
        if (seatsLeft(tournament) <= 0) {
          throw new RefundSignal('full', pending.raw);
        }

        const { status: _s, createdAt: _c, ...stored } = pending.raw;
        const teamId = await tournamentsRepository.addTeam(
          pending.tournamentId,
          {
            ...(stored.userUid && { userUid: stored.userUid }),
            teamName: stored.teamName,
            captainName: stored.captainName,
            captainPhone: stored.captainPhone,
            ...(stored.registeredBy && { registeredBy: stored.registeredBy }),
            players: (stored.players ?? []).map((p) =>
              typeof p === 'string'
                ? { name: p, phone: '' }
                : { name: p.name, phone: p.phone ?? p.Phone ?? '' },
            ),
            amount: Number(stored.amount ?? 0),
            orderId,
            paymentId,
          },
          { id: orderId, tx },
        );
        await tournamentsRepository.incrementRegisteredTeams(pending.tournamentId, 1, { tx });
        // Kept as the registration record (My Registrations); teamId makes repeats a no-op.
        await pendingRegistrationsRepository.update(
          orderId,
          {
            status: REGISTRATION_STATUS.REGISTERED,
            teamId,
            paymentId,
            registeredAt: new Date().toISOString(),
          },
          { tx },
        );
        return {
          status: 'registered',
          teamId,
          notify: {
            captainPhone: stored.captainPhone,
            captainName: stored.captainName,
            teamName: stored.teamName,
            tournamentName: tournament.raw.name || 'the tournament',
            amount: Number(stored.amount ?? 0),
            paymentId,
            userUid: stored.userUid ?? stored.registeredBy ?? undefined,
            tournamentId: pending.tournamentId,
            teamId,
            registrationId: orderId,
            ownerId: tournament.ownerId ?? null,
            turfId: tournament.turfId ?? null,
            registeredTeams: (tournament.registeredTeams ?? 0) + 1,
            maxTeams: tournament.maxTeams ?? null,
          },
        };
      });
    } catch (err) {
      if (!(err instanceof RefundSignal)) throw err;
      outcome = { status: 'refund', reason: err.reason, pending: err.pending };
    }

    if (outcome.status === 'not_found') {
      // Already confirmed by the other caller (verify / webhook)?
      const teamId = await this.findTeamIdByPayment(tournamentId, paymentId);
      return teamId ? { status: 'already_processed', teamId } : { status: 'not_found' };
    }
    if (outcome.status === 'registered') {
      void bookingNotifications.tournamentRegistered(outcome.notify, log);
      return { status: 'registered', teamId: outcome.teamId };
    }
    if (outcome.status !== 'refund') return outcome;

    const why = REFUND_REASONS[outcome.reason];
    const refund = await refundPayment(paymentId, {
      reason: `tournament ${orderId}: ${why.stored.toLowerCase()}`,
      log,
    });
    await pendingRegistrationsRepository.update(orderId, {
      status: REGISTRATION_STATUS.REFUNDED,
      paymentId,
      refundReason: why.stored,
      refundFailed: !refund.refunded,
      ...(refund.refundId && { refundId: refund.refundId }),
    });
    if (refund.refunded && outcome.pending) {
      void bookingNotifications.refunded(
        {
          phone: outcome.pending.captainPhone,
          userUid: outcome.pending.userUid ?? outcome.pending.registeredBy ?? undefined,
          name: outcome.pending.captainName,
          what: 'tournament registration',
          reason: why.message,
          amount: Number(outcome.pending.amount ?? 0),
          paymentId,
        },
        log,
      );
    }
    return { status: 'refunded', reason: outcome.reason };
  },

  /** GET /my-registrations: the caller's registrations, newest first, with tournament basics. */
  async listForUser(userUid) {
    const registrations = await pendingRegistrationsRepository.listByUser(userUid);
    const ids = [...new Set(registrations.map((r) => r.tournamentId).filter(Boolean))];
    const found = await Promise.all(ids.map((id) => tournamentsRepository.findById(id)));
    const byId = new Map(found.filter(Boolean).map((t) => [t.id, t]));
    return registrations.map((r) => {
      const t = byId.get(r.tournamentId);
      return {
        registrationId: r.id,
        status: registrationStatus(r),
        paymentStatus: paymentStatus(r),
        teamName: r.teamName,
        registrationFee: r.amount,
        ...(registrationStatus(r) === REGISTRATION_STATUS.PENDING && {
          expiresAt: r.expiresAt, // pay before this, or the seat is released
        }),
        createdAt: r.createdAt,
        tournament: t
          ? {
              id: t.id,
              name: t.name,
              sport: t.sport,
              venue: t.venue,
              startDate: t.startDate,
              endDate: t.endDate,
              image: t.image,
              status: t.status,
            }
          : null,
      };
    });
  },

  /** GET /my-registrations/:registrationId: full registration + full tournament. */
  async getForUser(registrationId, userUid) {
    const r = await ownRegistration(registrationId, userUid);
    const tournament = await tournamentsRepository.findById(r.tournamentId);
    const status = registrationStatus(r);
    return {
      registration: {
        registrationId: r.id,
        tournamentId: r.tournamentId,
        teamId: r.teamId,
        status,
        paymentStatus: paymentStatus(r),
        ...(status === REGISTRATION_STATUS.PENDING && { expiresAt: r.expiresAt }),
        teamName: r.teamName,
        captainName: r.captainName,
        captainPhone: r.captainPhone,
        players: r.players,
        registrationFee: r.amount,
        payment: {
          orderId: r.orderId ?? r.id,
          paymentId: r.paymentId,
          amount: r.amount,
          currency: config.payments.currency,
          ...(status === REGISTRATION_STATUS.REFUNDED && {
            refundId: r.refundId,
            refundReason: r.refundReason,
            refundStatus: r.refundStatus ?? null,
          }),
        },
        createdAt: r.createdAt,
        registeredAt: r.registeredAt,
      },
      tournament: tournament ? toTournamentView(tournament) : null,
    };
  },

  /** Team created by this payment, when the tournament is known. */
  async findTeamIdByPayment(tournamentId, paymentId) {
    if (!tournamentId) return null;
    const teams = await tournamentsRepository.listTeams(tournamentId);
    return teams.find((t) => t.raw.paymentId === paymentId)?.id ?? null;
  },
};
