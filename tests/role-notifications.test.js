/**
 * Role-based pushes (src/modules/notifications/role-notifications.js): who gets each event
 * (player, owner, coach, admins), the once-keys that stop repeats, and the cases that send
 * nothing. pushNotifications and the admins directory are fakes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ sent: [], admins: [] }));

vi.mock('#src/modules/notifications/push-notifications.js', () => ({
  pushNotifications: {
    async send(event, recipients, message, options = {}) {
      const to = recipients.filter(Boolean);
      if (to.length) state.sent.push({ event, to, message, once: options.once ?? null });
      return to.map(() => ({ status: 'sent' }));
    },
  },
}));
vi.mock('#src/modules/admins/admins.repository.js', () => ({
  adminsRepository: { list: async () => state.admins },
}));

const { roleNotifications } = await import('#src/modules/notifications/role-notifications.js');

const OWNER = 'owner1';
const ADMIN_A = 'adminA';
const ADMIN_B = 'adminB';
const base = {
  turfId: 'turf1',
  turfName: 'Balaji Turf',
  ownerId: OWNER,
  date: '2026-12-21',
  timeSlots: ['6 PM - 7 PM'],
};

beforeEach(() => {
  state.sent.length = 0;
  state.admins = [
    { id: ADMIN_A, uid: ADMIN_A },
    { id: ADMIN_B, uid: ADMIN_B },
  ];
});

describe('role notifications', () => {
  it('offline booking by the owner: the registered customer and every admin', async () => {
    await roleNotifications.offlineBookingCreated({
      ...base,
      bookingId: 'off_1',
      amount: 1200,
      paymentStatus: 'pay_at_venue',
      customerName: 'Walk In',
      customerUid: 'player1',
      actorRole: 'owner',
      actorUid: OWNER,
    });
    const byOnce = Object.fromEntries(state.sent.map((s) => [s.once, s]));
    expect(byOnce.offline_booking_off_1_customer.to).toEqual([{ uid: 'player1', role: 'user' }]);
    expect(byOnce.offline_booking_off_1_customer.message.body).toMatch(/Pay ₹1,200 at the venue/);
    expect(byOnce.offline_booking_off_1_staff.to).toEqual([
      { uid: ADMIN_A, role: 'admin' },
      { uid: ADMIN_B, role: 'admin' },
    ]);
    expect(byOnce.offline_booking_off_1_staff.message.body).toMatch(/^The turf owner booked/);
  });

  it('admin actions go to the owner (owner app), never back to the admin who did it', async () => {
    await roleNotifications.slotsChanged('disabled', {
      ...base,
      reason: 'Maintenance',
      actorRole: 'admin',
      actorUid: ADMIN_A,
    });
    expect(state.sent).toEqual([
      expect.objectContaining({
        event: 'turf_slots_disabled',
        to: [{ uid: OWNER, kind: 'owner', role: 'owner' }],
      }),
    ]);
    expect(state.sent[0].message.body).toMatch(/TurfBuddie admin closed .*Maintenance/);

    state.sent.length = 0;
    await roleNotifications.slotsChanged('enabled', {
      ...base,
      actorRole: 'owner',
      actorUid: OWNER,
    });
    expect(state.sent[0].to.map((r) => r.uid)).toEqual([ADMIN_A, ADMIN_B]);

    state.sent.length = 0;
    await roleNotifications.slotsChanged('enabled', { ...base, timeSlots: [], actorRole: 'owner' });
    expect(state.sent).toEqual([]);
  });

  it('slot bookings: player and owner on confirmation; owner only when the player cancels', async () => {
    const booking = {
      id: 'tb1',
      turfId: 'turf1',
      turfName: 'Balaji Turf',
      court: 'Court 1',
      ownerId: OWNER,
      userUid: 'player1',
      customerName: 'Asha',
      start: new Date('2026-12-21T12:30:00Z'),
      amount: 800,
      refundAmount: 800,
      cancelledBy: 'customer',
    };
    await roleNotifications.turfBookingConfirmed(booking);
    expect(state.sent.map((s) => [s.event, s.to[0].uid, s.once])).toEqual([
      ['turf_booking_confirmed', 'player1', 'turf_booking_confirmed_tb1'],
      ['owner_turf_booking', OWNER, 'owner_turf_booking_tb1'],
    ]);

    state.sent.length = 0;
    await roleNotifications.turfBookingCancelled(booking, null);
    expect(state.sent.map((s) => s.event)).toEqual([
      'turf_booking_cancelled',
      'owner_turf_booking_cancelled',
    ]);
    expect(state.sent[0].message.body).toMatch(/Refund of ₹800 started/);

    state.sent.length = 0;
    await roleNotifications.turfBookingCancelled({ ...booking, cancelledBy: 'owner' }, 'Rain');
    expect(state.sent.map((s) => s.event)).toEqual(['turf_booking_cancelled']);
  });

  it('refund completed (payments platform and Orders API), once per refund', async () => {
    await roleNotifications.refundCompleted({
      userUid: 'player1',
      paymentId: 'pay1',
      refundId: 'rf1',
      amountPaise: 50050,
    });
    await roleNotifications.orderRefundCompleted(
      { id: 'order1', userUid: 'player1' },
      { index: 1, uid: null, phone: '+919000000002', razorpayPaymentId: 'pay_2' },
      { refundId: 'rfnd_2', amountPaise: 30000 },
    );
    expect(state.sent).toEqual([
      expect.objectContaining({
        event: 'refund_completed',
        to: [{ uid: 'player1', role: 'user' }],
        once: 'refund_completed_rf1',
      }),
      expect.objectContaining({
        to: [{ uid: null, phone: '+919000000002', role: 'user' }],
        once: 'refund_completed_rfnd_2',
      }),
    ]);
    expect(state.sent[0].message.title).toBe('Refund of ₹500.5 completed');
    expect(state.sent[1].message.data).toEqual({
      screen: 'order',
      orderId: 'order1',
      refundId: 'rfnd_2',
    });
  });

  it('account deletion: admins on a request, the account holder on each status', async () => {
    const request = {
      id: 'coach1',
      uid: 'coach1',
      role: 'coach',
      name: 'Coach K',
      status: 'pending',
    };
    await roleNotifications.accountDeletionRequested(request);
    await roleNotifications.accountDeletionStatus(request);
    await roleNotifications.accountDeletionStatus({
      ...request,
      role: 'owner',
      status: 'rejected',
      adminNote: 'Unpaid dues',
    });
    expect(state.sent.map((s) => [s.event, s.to.map((r) => `${r.uid}:${r.role}`), s.once])).toEqual(
      [
        [
          'account_deletion_requested',
          [`${ADMIN_A}:admin`, `${ADMIN_B}:admin`],
          'account_deletion_requested_coach1',
        ],
        ['account_deletion_status', ['coach1:coach'], 'account_deletion_coach1_pending'],
        ['account_deletion_status', ['coach1:owner'], 'account_deletion_coach1_rejected'],
      ],
    );
    expect(state.sent[2].message.body).toBe('Unpaid dues');
  });
});
