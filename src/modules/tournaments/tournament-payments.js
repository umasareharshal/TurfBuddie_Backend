/**
 * Tournament registration fee on the payments platform (purpose `tournament_registration`).
 *
 * The registration (`pendingRegistrations/{registrationId}`) and its payment share one id, so
 * registrationId = the payment id. The payments platform calls:
 *
 * Payments are completed only by the webhook (or a status check / the payments job asking
 * the gateway); every path below is idempotent, so a repeated event changes nothing.
 *
 * Seats: registering holds a seat until the payment expires (tournament-seats.js); fulfil
 * releases it, onRejected / onExpired make sure it is released.
 *
 *   fulfil          inside the capture transaction: adds the team (id = registrationId),
 *                   increments `registeredTeams` and marks the registration "registered". If
 *                   the tournament is gone, closed or full, or the user already has a team, the
 *                   registration is marked "refunded" (refundStatus "pending") and the payment
 *                   is refunded in full by the refund engine (retried until it goes through).
 *                   A payment captured after the registration expired is handled the same way.
 *   onFulfilled     WhatsApp confirmation to the captain
 *   onRejected      refund message to the captain; also marks the registration "refunded" when
 *                   the platform rejected the payment before fulfil ran (amount mismatch)
 *   onRefundUpdated refund progress on the registration: refundStatus pending -> processed
 *                   (or failed: an admin has to refund by hand)
 *   onExpired       never paid, or the payer cancelled the checkout: the registration becomes
 *                   "expired" (cancelledAt set when cancelled) and its seat is freed at once
 *   getResult       { registrationId, teamId } for GET /api/payments/:id
 */
import { logger } from '#src/core/logger.js';
import { bookingNotifications } from '#src/modules/notifications/booking-notifications.js';
import { fromPaise } from '#src/modules/payments/money.js';
import { PAYMENT_PURPOSE, REFUND_STATUS } from '#src/modules/payments/payment.model.js';
import { paymentsRepository } from '#src/modules/payments/payments.repository.js';
import { registerPurpose } from '#src/modules/payments/purposes.js';

import { seatsLeft } from './tournament-seats.js';
import { REFUND_PROGRESS, REGISTRATION_STATUS, TOURNAMENT_STATUS } from './tournament.model.js';
import { pendingRegistrationsRepository, tournamentsRepository } from './tournaments.repository.js';

const OPEN_STATUSES = new Set([TOURNAMENT_STATUS.UPCOMING, TOURNAMENT_STATUS.REGISTRATION_OPEN]);

/** Why a paid registration is refunded instead of added (stored reason -> message). */
export const REJECT_REASONS = Object.freeze({
  'Tournament full': 'the tournament filled up while you were paying',
  'Already registered': 'you had already registered a team for this tournament',
  'Registration closed': 'registration for the tournament closed while you were paying',
  'Tournament not found': 'the tournament is no longer available',
  'Registration not found': 'the registration could not be found',
});

const players = (list) =>
  (list ?? []).map((p) =>
    typeof p === 'string' ? { name: p, phone: '' } : { name: p.name, phone: p.phone ?? '' },
  );

async function fulfil(payment, { tx, gatewayPayment, now }) {
  const registrationId = payment.referenceSubId;
  // Reads first (Firestore transactions).
  const registration = await pendingRegistrationsRepository.findById(registrationId, { tx });
  if (!registration) return { reject: 'Registration not found' };
  if (registration.raw.teamId) {
    return { ok: true, result: { registrationId, teamId: registration.raw.teamId } };
  }
  const tournament = await tournamentsRepository.findById(registration.tournamentId, { tx });
  const owner = registration.raw.registeredBy ?? registration.userUid;
  const existing =
    tournament && owner
      ? await tournamentsRepository.findTeamByUser(registration.tournamentId, owner, { tx })
      : null;

  let reason = null;
  if (!tournament) reason = 'Tournament not found';
  else if (existing) reason = 'Already registered';
  else if (tournament.status && !OPEN_STATUSES.has(tournament.status)) {
    reason = 'Registration closed';
  } else if (seatsLeft(tournament, now, registrationId) <= 0) {
    // Seats held by others still paying count as taken; this registration's own hold (if not
    // expired) guarantees its seat.
    reason = 'Tournament full';
  }

  const at = now.toISOString();
  if (tournament) {
    // Paid (added or refunded): the seat hold has done its job.
    await tournamentsRepository.releaseSeat(registration.tournamentId, registrationId, { tx });
  }
  if (reason) {
    await pendingRegistrationsRepository.update(
      registrationId,
      {
        status: REGISTRATION_STATUS.REFUNDED,
        paymentId: gatewayPayment.id,
        refundReason: reason,
        refundStatus: REFUND_PROGRESS.PENDING,
        updatedAt: at,
      },
      { tx },
    );
    return { reject: reason };
  }

  const stored = registration.raw;
  const teamId = await tournamentsRepository.addTeam(
    registration.tournamentId,
    {
      ...(stored.userUid && { userUid: stored.userUid }),
      teamName: stored.teamName,
      captainName: stored.captainName,
      captainPhone: stored.captainPhone,
      ...(stored.registeredBy && { registeredBy: stored.registeredBy }),
      players: players(stored.players),
      amount: Number(stored.amount ?? 0),
      ...(stored.orderId && { orderId: stored.orderId }),
      paymentId: gatewayPayment.id,
    },
    { id: registrationId, tx },
  );
  await tournamentsRepository.incrementRegisteredTeams(registration.tournamentId, 1, { tx });
  await pendingRegistrationsRepository.update(
    registrationId,
    {
      status: REGISTRATION_STATUS.REGISTERED,
      teamId,
      paymentId: gatewayPayment.id,
      registeredAt: at,
      updatedAt: at,
    },
    { tx },
  );
  return { ok: true, result: { registrationId, teamId } };
}

/** Gateway refund status -> the registration's refundStatus. */
const progressOf = (refund) => {
  if (refund.status === REFUND_STATUS.PROCESSED) return REFUND_PROGRESS.PROCESSED;
  if (refund.status === REFUND_STATUS.FAILED) return REFUND_PROGRESS.FAILED;
  return REFUND_PROGRESS.PENDING;
};

async function onFulfilled(payment, result, log = logger) {
  const registration = await pendingRegistrationsRepository.findById(payment.referenceSubId);
  if (!registration) return;
  const tournament = await tournamentsRepository.findById(registration.tournamentId);
  await bookingNotifications.tournamentRegistered(
    {
      captainPhone: registration.captainPhone,
      captainName: registration.captainName,
      teamName: registration.teamName,
      tournamentName: tournament?.name || 'the tournament',
      amount: fromPaise(payment.amountPaise),
      paymentId: payment.gatewayPaymentId,
      userUid: registration.userUid ?? undefined,
      tournamentId: registration.tournamentId,
      teamId: result?.teamId ?? registration.raw.teamId ?? undefined,
      registrationId: payment.referenceSubId,
      ownerId: tournament?.ownerId ?? null,
      turfId: tournament?.turfId ?? null,
      registeredTeams: tournament?.registeredTeams ?? null,
      maxTeams: tournament?.maxTeams ?? null,
    },
    log,
  );
}

async function onRejected(payment, reason, log = logger) {
  const registration = await pendingRegistrationsRepository.findById(payment.referenceSubId);
  if (!registration) return;
  await releaseSeat(registration, log);
  if (registration.raw.status !== REGISTRATION_STATUS.REFUNDED && !registration.raw.teamId) {
    // Rejected by the platform itself (e.g. the amount paid did not match), so fulfil() never
    // ran: the registration must still show the refund. The refund may already have gone
    // through (it is sent before this hook), so its progress is read from the payment.
    const fresh = (await paymentsRepository.findById(payment.id)) ?? payment;
    const refund = fresh.refunds.find((r) => r.gatewayPaymentId === fresh.gatewayPaymentId);
    await pendingRegistrationsRepository.update(payment.referenceSubId, {
      status: REGISTRATION_STATUS.REFUNDED,
      paymentId: payment.gatewayPaymentId,
      refundReason: reason,
      refundStatus: refund ? progressOf(refund) : REFUND_PROGRESS.PENDING,
      ...(refund?.gatewayRefundId && { refundId: refund.gatewayRefundId }),
      updatedAt: new Date().toISOString(),
    });
  }
  await bookingNotifications.refunded(
    {
      phone: registration.captainPhone,
      userUid: registration.userUid ?? undefined,
      name: registration.captainName,
      what: 'tournament registration',
      reason: REJECT_REASONS[reason] ?? reason,
      amount: fromPaise(payment.amountPaise),
      paymentId: payment.gatewayPaymentId,
    },
    log,
  );
}

/** Frees the seat held by a registration that will not be paid (no-op when none is held). */
async function releaseSeat(registration, log) {
  try {
    const tournament = await tournamentsRepository.findById(registration.tournamentId);
    if (tournament?.holds?.[registration.id]) {
      await tournamentsRepository.releaseSeat(registration.tournamentId, registration.id);
    }
  } catch (err) {
    // An unreleased hold still stops counting when it expires.
    log.warn({ err, registrationId: registration.id }, 'Could not release a tournament seat');
  }
}

async function onExpired(payment, log = logger) {
  const registration = await pendingRegistrationsRepository.findById(payment.referenceSubId);
  if (!registration) return;
  await releaseSeat(registration, log);
  if (registration.raw.status !== REGISTRATION_STATUS.PENDING) return;
  await pendingRegistrationsRepository.update(payment.referenceSubId, {
    status: REGISTRATION_STATUS.EXPIRED,
    ...(payment.cancelledAt && { cancelledAt: new Date(payment.cancelledAt).toISOString() }),
    updatedAt: new Date().toISOString(),
  });
}

async function onRefundUpdated(payment, refund) {
  // Only the refund of the registration fee (not of an extra payment on the same order).
  if (refund.gatewayPaymentId !== payment.gatewayPaymentId) return;
  const registration = await pendingRegistrationsRepository.findById(payment.referenceSubId);
  if (registration?.raw.status !== REGISTRATION_STATUS.REFUNDED) return;
  const refundStatus = progressOf(refund);
  if (registration.raw.refundStatus === refundStatus) return;
  await pendingRegistrationsRepository.update(payment.referenceSubId, {
    refundStatus,
    ...(refund.gatewayRefundId && { refundId: refund.gatewayRefundId }),
    updatedAt: new Date().toISOString(),
  });
}

async function getResult(payment) {
  const registration = await pendingRegistrationsRepository.findById(payment.referenceSubId);
  return { registrationId: payment.referenceSubId, teamId: registration?.raw.teamId ?? null };
}

registerPurpose(PAYMENT_PURPOSE.TOURNAMENT_REGISTRATION, {
  fulfil,
  onFulfilled,
  onRejected,
  onExpired,
  onRefundUpdated,
  getResult,
});
