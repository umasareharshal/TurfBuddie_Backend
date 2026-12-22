/**
 * Push notification content for every feature: title, body and the `data` the app uses to
 * open the right screen. FCM adds `data.type` = the event name (push.provider.js).
 *
 * Keep titles short (they are cut at ~40 characters on Android) and put the key fact (amount,
 * time) in the body. The data keys are listed in docs/push-notifications.md.
 */
import { formatIst } from '#src/modules/coaching/trial-time.js';

import { indiaTime, money, playDate } from './order-messages.js';

const rupees = (n) =>
  `₹${Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
const turfOf = (order) => order.turfName || 'the turf';
const slotsOf = (order) => order.timeSlots.join(', ');
const firstName = (name) =>
  String(name ?? '')
    .trim()
    .split(/\s+/)[0] || 'A teammate';
const sentence = (text) => (text ? ` ${String(text).trim()}` : '');

/** Where a trial / plan happens: "@Home, Baner" or the venue name. */
const placeOf = (x) =>
  x.mode === 'home' ? `@Home${x.homeArea ? `, ${x.homeArea}` : ''}` : x.venue?.name || 'the venue';

// ---- turf bookings (Orders API) --------------------------------------------------------------

const orderData = (order, extra = {}) => ({ screen: 'order', orderId: order.id, ...extra });

export const orderPush = {
  /** A teammate was added to a split booking: their share and their own pay link. */
  split_invite: (order, share) => ({
    title: `Pay your share: ${money(share.amountPaise)}`,
    body:
      `${firstName(order.shares[0]?.name)} added you to ${turfOf(order)}, ${playDate(order)} · ${slotsOf(order)}.` +
      ` Pay by ${indiaTime(order.holdExpiresAt)} to lock the slot.`,
    data: orderData(order, { paymentUrl: share.paymentLinkUrl ?? null, shareIndex: share.index }),
  }),

  /** Group booking: every member's own pay link. */
  group_payment_link: (order, share) => ({
    title: `Pay your share: ${money(share.amountPaise)}`,
    body:
      `Group booking at ${turfOf(order)}, ${playDate(order)} · ${slotsOf(order)}.` +
      ` Pay by ${indiaTime(order.holdExpiresAt)}; it is confirmed when everyone has paid.`,
    data: orderData(order, { paymentUrl: share.paymentLinkUrl ?? null, shareIndex: share.index }),
  }),

  /** Split: a teammate paid; the organizer sees the progress. */
  split_share_paid: (order, _share, { payer }) => {
    const paid = order.shares.filter((s) => ['authorized', 'captured'].includes(s.status));
    const waiting = order.shares.filter((s) => !paid.includes(s)).map((s) => firstName(s.name));
    return {
      title: `${firstName(payer.name)} paid ${money(payer.amountPaise)}`,
      body:
        `${paid.length} of ${order.shares.length} paid for ${turfOf(order)}, ${playDate(order)}.` +
        (waiting.length ? ` Waiting for ${waiting.join(', ')}.` : ''),
      data: orderData(order),
    };
  },

  /** Split / group: the hold ends soon. Unpaid members: pay; the organizer who paid: who is missing. */
  split_payment_reminder: (order, share, { minutesLeft }) => {
    const unpaid = order.shares.filter((s) => !['authorized', 'captured'].includes(s.status));
    if (unpaid.includes(share)) {
      return {
        title: `${minutesLeft} min left to pay ${money(share.amountPaise)}`,
        body: `Pay your share for ${turfOf(order)}, ${playDate(order)} · ${slotsOf(order)}, or the slot is released.`,
        data: orderData(order, {
          paymentUrl: share.paymentLinkUrl ?? null,
          shareIndex: share.index,
        }),
      };
    }
    return {
      title: `${minutesLeft} min left: ${unpaid.length} still to pay`,
      body:
        `Waiting for ${unpaid.map((s) => firstName(s.name)).join(', ')} (${turfOf(order)}, ${playDate(order)}).` +
        ' Everyone who paid is refunded if they miss it.',
      data: orderData(order),
    };
  },

  booking_confirmed: (order) => ({
    title: 'Booking confirmed ✅',
    body: `${turfOf(order)}, ${playDate(order)} · ${slotsOf(order)}. See you on the field!`,
    data: orderData(order),
  }),

  order_closed: (order, share, { expired }) => ({
    title: expired ? 'Booking expired' : 'Booking cancelled',
    body:
      (expired
        ? `Not everyone paid in time for ${turfOf(order)}, ${playDate(order)}.`
        : `${turfOf(order)}, ${playDate(order)} · ${slotsOf(order)} was cancelled.`) +
      (share.razorpayPaymentId ? ' Anything you paid is refunded in full.' : ''),
    data: orderData(order),
  }),

  late_payment_refund: (order, share) => ({
    title: 'Payment refunded',
    body: `Your ${money(share.amountPaise)} for ${turfOf(order)} arrived after the booking closed. It is refunded in full (5-7 business days).`,
    data: orderData(order),
  }),

  group_refund_initiated: (order, share) => ({
    title: `Refund of ${money(share.refundAmountPaise ?? share.amountPaise)} started`,
    body: `${turfOf(order)}, ${playDate(order)} was not completed. Your money reaches your account in 5-7 business days.`,
    data: orderData(order, { refundId: share.refundId ?? null }),
  }),

  /** Before the game. */
  booking_reminder: (order, _share, { startsAt }) => ({
    title: `Game at ${indiaTime(startsAt).split(',')[0]} 🏟️`,
    body: `${turfOf(order)}, ${playDate(order)} · ${slotsOf(order)}. See you on the field!`,
    data: orderData(order),
  }),

  /** The turf owner: a new confirmed booking. */
  owner_new_booking: (order) => ({
    title: `New booking: ${turfOf(order)}`,
    body:
      `${order.userDetails?.fullName || order.shares[0]?.name || 'A player'} · ${playDate(order)} · ${slotsOf(order)}` +
      ` · ${money(order.amountPaise)}`,
    data: { screen: 'owner_booking', orderId: order.id, turfId: order.turfId },
  }),
};

// ---- coaching trials -------------------------------------------------------------------------

const trialData = (t, screen = 'trial') => ({ screen, trialId: t.id });

export const trialPush = {
  trial_booked_customer: (t) => ({
    title: 'Trial booked ✅',
    body: `With Coach ${t.coachName}, ${formatIst(t.start)} · ${placeOf(t)}.`,
    data: trialData(t),
  }),
  trial_booked_coach: (t) => ({
    title: `New trial: ${t.studentName}`,
    body: `${formatIst(t.start)} (${t.durationMinutes} min) · ${placeOf(t)}.`,
    data: trialData(t, 'coach_trial'),
  }),
  trial_proposed: (t) => ({
    title: `Coach ${t.coachName} proposed a new time`,
    body: `${formatIst(t.proposedStart)}${t.proposalReason ? ` (${t.proposalReason})` : ''}. Open the app to accept or cancel.`,
    data: trialData(t),
  }),
  trial_changed_coach: (t, what) => ({
    title: `Trial update: ${t.studentName}`,
    body: `${what.charAt(0).toUpperCase()}${what.slice(1)}.`,
    data: trialData(t, 'coach_trial'),
  }),
  trial_cancelled: (t, refund) => ({
    title: 'Trial cancelled',
    body: `Your trial with Coach ${t.coachName} on ${formatIst(t.start)} is cancelled.${sentence(refund)}`,
    data: trialData(t),
  }),
  trial_reminder_customer: (t) => ({
    title: `Trial at ${formatIst(t.start).split(', ').pop()}`,
    body: `With Coach ${t.coachName} · ${placeOf(t)}. See you there!`,
    data: trialData(t),
  }),
  trial_reminder_coach: (t) => ({
    title: `Trial at ${formatIst(t.start).split(', ').pop()}: ${t.studentName}`,
    body: `${placeOf(t)}.`,
    data: trialData(t, 'coach_trial'),
  }),
  trial_completed_customer: (t) => ({
    title: `How was your trial with Coach ${t.coachName}?`,
    body: "See the coach's plans. The coach will contact you to join.",
    data: { ...trialData(t), coachId: t.coachId },
  }),
  trial_outcome_reminder_coach: (t) => ({
    title: `Mark the trial with ${t.studentName}`,
    body: `${formatIst(t.start)}: completed or no-show?`,
    data: trialData(t, 'coach_trial'),
  }),
};

// ---- coaching plans --------------------------------------------------------------------------

const planData = (e, screen = 'enrollment') => ({ screen, enrollmentId: e.id });

export const planPush = {
  plan_purchased_customer: (e, p) => ({
    title: 'Payment received ✅',
    body: `${e.planName} with Coach ${e.coachName}. Total paid ${rupees(p.total)}.`,
    data: planData(e),
  }),
  plan_new_student_coach: (e) => ({
    title: `New student: ${e.studentName}`,
    body: `${e.planName}, starts ${e.startDate ?? 'soon'}.`,
    data: planData(e, 'coach_enrollment'),
  }),
  plan_renewal_reminder: (e) => ({
    title: `Your plan ends on ${e.endDate ?? 'soon'}`,
    body: `Renew ${e.planName} with Coach ${e.coachName} to keep your place.`,
    data: planData(e),
  }),
  plan_payment_failed: (e, p) => ({
    title: "Payment didn't go through",
    body: `${rupees(p.total)} for ${e.planName}. No money was taken; please try again.`,
    data: planData(e),
  }),
  plan_refunded: (e, p) => ({
    title: `Refund of ${rupees(p.refundAmount ?? p.total)} started`,
    body: `We could not complete ${e.planName}. The money reaches your account in 5-7 business days.`,
    data: planData(e),
  }),
  plan_session_cancelled: (e, x) => ({
    title: 'Session cancelled',
    body: `Coach ${e.coachName} can't take the ${x.when} session${x.reason ? ` (${x.reason})` : ''}. You'll get an extra session.`,
    data: planData(e),
  }),
  plan_makeup_scheduled: (e, x) => ({
    title: 'Extra session scheduled',
    body: `${x.when} with Coach ${e.coachName} · ${placeOf(e)}.`,
    data: planData(e),
  }),
  plan_cancelled: (e, x) => ({
    title: 'Plan cancelled',
    body: `${e.planName} with Coach ${e.coachName} is cancelled.${sentence(x.refundText)}`,
    data: planData(e),
  }),
  plan_student_left_coach: (e) => ({
    title: `${e.studentName} left ${e.planName}`,
    body: 'The plan was cancelled.',
    data: planData(e, 'coach_enrollment'),
  }),
};

// ---- Fill My Squad (find a player) -----------------------------------------------------------

const when = (view) =>
  [view.date, view.from && view.to ? `${view.from}-${view.to}` : null].filter(Boolean).join(', ');

export const squadPush = {
  /**
   * The player: a captain invited them. Only points to the in-app list (Fill My Squad >
   * Invites), where they accept or reject; no contact details are shared yet.
   * `view` = an invite or listing view (India date and times).
   */
  squad_invite: (view, captainName) => ({
    title: `${firstName(captainName) === 'A teammate' ? 'A captain' : firstName(captainName)} invited you to play ⚽`,
    body: `${view.sport} on ${when(view)}${view.area ? ` in ${view.area}` : ''}. Open Fill My Squad to accept or decline.`,
    data: { screen: 'squad_invites', inviteId: view.inviteId, listingId: view.listingId },
  }),
  /** The captain: the player accepted; their phone and WhatsApp are now shown in the app. */
  squad_invite_accepted: (view) => ({
    title: `${firstName(view.playerName)} accepted your invite ✅`,
    body: `${view.sport} on ${when(view)}. Their phone and WhatsApp are now in Players I picked.`,
    data: { screen: 'squad_picked', inviteId: view.inviteId, listingId: view.listingId },
  }),
  /** The captain: the player declined. */
  squad_invite_rejected: (view) => ({
    title: `${firstName(view.playerName)} can't make it`,
    body: `They declined your invite for ${view.sport} on ${when(view)}. Browse other available players.`,
    data: { screen: 'squad_browse', inviteId: view.inviteId, listingId: view.listingId },
  }),
  /** The player: the captain reported the outcome. */
  squad_outcome: (view, { outcome, rating, points, captainName }) =>
    outcome === 'played'
      ? {
          title: points ? `Thanks for playing! +${points} points` : 'Thanks for playing!',
          body: `${firstName(captainName)} marked you as played for ${view.sport} on ${view.date}${rating ? ` and rated you ${rating}/5` : ''}.`,
          data: { screen: 'squad_listing', listingId: view.id },
        }
      : {
          title: 'Marked as no-show',
          body: `${firstName(captainName)} reported you didn't play ${view.sport} on ${view.date}. This lowers your reliability score.`,
          data: { screen: 'squad_listing', listingId: view.id },
        },
  /** The captain, after the game: report whether the player showed up. */
  squad_report_reminder: (view) => ({
    title: `Did ${firstName(view.name)} show up?`,
    body: `Report and rate ${view.name} for your ${view.sport} game. It helps other captains.`,
    data: { screen: 'squad_picked', listingId: view.id },
  }),
};

// ---- tournaments -----------------------------------------------------------------------------

export const tournamentPush = {
  tournament_registered: (p) => ({
    title: `${p.teamName} is registered! 🏆`,
    body: `${p.tournamentName}. Fee paid ${rupees(p.amount)}.`,
    data: { screen: 'tournament', tournamentId: p.tournamentId ?? null, teamId: p.teamId ?? null },
  }),
  /** The turf owner (Partner App): a team registered for a tournament at their turf. */
  owner_tournament_registration: (p) => ({
    title: `New team for ${p.tournamentName}`,
    body:
      `${p.teamName}${p.captainName ? ` (captain ${p.captainName})` : ''} registered` +
      `${p.amount ? ` and paid ${rupees(p.amount)}` : ''}.` +
      (p.registeredTeams && p.maxTeams ? ` ${p.registeredTeams}/${p.maxTeams} teams.` : ''),
    data: {
      screen: 'owner_tournament',
      tournamentId: p.tournamentId ?? null,
      teamId: p.teamId ?? null,
    },
  }),
  tournament_reminder: (p) => ({
    title: `${p.tournamentName} starts ${p.when}`,
    body: `Team ${p.teamName}${p.venue ? ` · ${p.venue}` : ''}. Good luck!`,
    data: { screen: 'tournament', tournamentId: p.tournamentId, teamId: p.teamId ?? null },
  }),
};

/** Any automatic refund (a booking or registration that could not be completed). */
export const refundPush = (p) => ({
  title: `Refund of ${rupees(p.amount)} started`,
  body: `We could not complete your ${p.what}: ${p.reason}. The money reaches your account in 5-7 business days.`,
  data: { screen: p.screen ?? 'payments', paymentId: p.paymentId ?? null },
});
