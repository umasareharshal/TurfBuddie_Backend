/**
 * Coupon + loyalty-point discounts for a turf booking. One code path for the cart preview,
 * the checkout and Split 'n Pay, so the price shown is the price charged.
 *
 *   load      reads the player's points account and the coupon (run it before a transaction's
 *             first write: Firestore reads must come first)
 *   quote     prices the booking (pure); reports coupon / points problems instead of throwing
 *   reserve   checkout started: reserves the points and the coupon use until the slot hold
 *             expires (BOOKING_HOLD_MINUTES). Nothing is deducted or counted yet.
 *   settle*   payment confirmed (turf checkout: on verify / webhook; split: when the LAST
 *             member pays): deducts the points and records the coupon use, once.
 *   release   refund / cancellation / expired split group: drops the reservations.
 *             Abandoned checkouts need nothing: an expired reservation stops counting.
 */
import { config } from '#src/config/index.js';
import { BadRequestError } from '#src/core/errors/index.js';
import { evaluateCoupon, normalizeCouponCode } from '#src/modules/coupons/coupon.model.js';
import { couponsRepository } from '#src/modules/coupons/coupons.repository.js';
import { loyaltyRepository } from '#src/modules/loyalty/loyalty.repository.js';

import { heldPoints, pruneHolds } from './holds.js';
import { priceBooking } from './pricing.js';

/**
 * @typedef {object} DiscountContext
 * @property {string} userUid
 * @property {string | null} code   normalized coupon code, or null
 * @property {{ exists: boolean, balance: number, holds: object }} account
 * @property {object | null} coupon  normalized coupon (with `id`), or null when unknown
 * @property {number} userRedemptions confirmed uses of the coupon by this player
 */

/** True when the player asked for any discount (so a transaction must re-check it). */
export const wantsDiscount = ({ couponCode, pointsToUse, redeemPoints }) =>
  Boolean(couponCode) || pointsToUse > 0 || Boolean(redeemPoints);

export const discounts = {
  /**
   * @param {{ userUid: string, couponCode?: string | null, tx?: object, withRedemptions?: boolean }} input
   * @returns {Promise<DiscountContext>}
   */
  async load({ userUid, couponCode = null, tx, withRedemptions = true }) {
    const code = couponCode ? normalizeCouponCode(couponCode) : null;
    const [account, coupon, userRedemptions] = await Promise.all([
      loyaltyRepository.getAccount(userUid, { tx }),
      code ? couponsRepository.findByCode(code, { tx }) : null,
      code && withRedemptions ? couponsRepository.countRedemptions(code, userUid, { tx }) : 0,
    ]);
    return { userUid, code, account, coupon, userRedemptions };
  },

  /**
   * Prices a selection with the requested discounts.
   * `pointsToUse` = exact points chosen; `redeemPoints: true` (without pointsToUse) = use as
   * many available points as the booking allows. `ref` = the checkout's own hold (ignored
   * when counting reservations).
   * @param {DiscountContext} ctx
   * @param {{ slotPrice: number, slotCount: number, turfId: string, pointsToUse?: number | null,
   *           redeemPoints?: boolean, ref?: string | null, now?: Date }} input
   */
  quote(
    ctx,
    {
      slotPrice,
      slotCount,
      turfId,
      pointsToUse = null,
      redeemPoints = false,
      ref = null,
      now = new Date(),
    },
  ) {
    const perRupee = config.payments.loyaltyPointsPerRupee;
    const { balance, holds } = ctx.account;
    const available = Math.max(0, balance - heldPoints(holds, now, ref));
    const requested = pointsToUse ?? (redeemPoints ? available : 0);
    const problems = {};
    if (requested > available) {
      problems.points = available
        ? `You have only ${available} loyalty points available`
        : 'You have no loyalty points available';
    }
    const offered = Math.min(requested, available);

    const subtotal = Math.round(slotPrice * slotCount);
    let couponCheck = null;
    if (ctx.code) {
      couponCheck = evaluateCoupon(ctx.coupon, {
        subtotal,
        turfId,
        userUid: ctx.userUid,
        userRedemptions: ctx.userRedemptions,
        now,
        ref,
      });
      if (!couponCheck.ok) problems.coupon = couponCheck.message;
    }

    const pricing = priceBooking({
      slotPrice,
      slotCount,
      redeemPoints: offered > 0,
      pointsBalance: offered,
      coupon: couponCheck?.ok ? { ...ctx.coupon, code: ctx.code } : null,
    });
    const maxUsablePoints =
      Math.min(Math.floor(available / perRupee), subtotal - pricing.couponDiscount) * perRupee;

    return {
      pricing,
      problems,
      coupon: ctx.code
        ? {
            code: ctx.code,
            applied: Boolean(couponCheck?.ok),
            discount: pricing.couponDiscount,
            description: ctx.coupon?.description ?? null,
            message: couponCheck?.ok ? null : couponCheck?.message,
          }
        : null,
      loyalty: {
        balance,
        available,
        requested,
        used: pricing.pointsToRedeem,
        discount: pricing.loyaltyDiscount,
        maxUsablePoints: Math.max(0, maxUsablePoints),
        pointsPerRupee: perRupee,
      },
    };
  },

  /** Throws the first coupon / points problem of a quote (checkout and cart writes). */
  assertUsable(quote) {
    const message = quote.problems.coupon ?? quote.problems.points;
    if (message) throw new BadRequestError(message);
  },

  /**
   * Inside the checkout transaction: the discount must still be what the player was shown
   * (another checkout may have reserved the same points or the last coupon use meanwhile).
   */
  assertUnchanged(shown, fresh) {
    discounts.assertUsable(fresh);
    if (
      fresh.pricing.total !== shown.pricing.total ||
      fresh.pricing.pointsToRedeem !== shown.pricing.pointsToRedeem
    ) {
      throw new BadRequestError(
        'Your discount changed while checking out. Please review your cart and try again.',
      );
    }
  },

  /** Writes only. Reserves the points and the coupon use of `pricing` under `ref`. */
  async reserve(tx, ctx, { ref, pricing, expiresAt, now = new Date() }) {
    const until = expiresAt instanceof Date ? expiresAt.toISOString() : expiresAt;
    if (pricing.pointsToRedeem > 0) {
      const holds = pruneHolds(ctx.account.holds, now, {
        add: { [ref]: { points: pricing.pointsToRedeem, expiresAt: until } },
      });
      await loyaltyRepository.setHolds(ctx.userUid, holds, { tx });
    }
    if (pricing.couponCode && ctx.coupon) {
      const holds = pruneHolds(ctx.coupon.holds, now, {
        add: { [ref]: { userUid: ctx.userUid, expiresAt: until } },
      });
      await couponsRepository.setHolds(ctx.code, holds, { tx });
    }
  },

  /**
   * Writes only. Payment confirmed: deducts `redeem` points (at most the balance), adds
   * `credit` points and drops the reservation. @returns {{ redeemed: number, credited: number }}
   */
  async settleLoyalty(tx, ctx, { ref, redeem = 0, credit = 0, now = new Date() }) {
    const { account } = ctx;
    const redeemed = Math.min(Math.max(0, redeem), account.balance);
    const hadHold = Object.hasOwn(account.holds, ref);
    if (redeemed || credit || hadHold) {
      await loyaltyRepository.saveAccount(
        ctx.userUid,
        {
          balance: account.balance - redeemed + credit,
          holds: pruneHolds(account.holds, now, { drop: ref }),
        },
        { tx },
      );
    }
    return { redeemed, credited: credit };
  },

  /**
   * Writes only. Payment confirmed: counts the coupon use once (`ref` keys the redemption).
   * A use whose reservation expired before payment is still honoured (the player paid the
   * discounted price) but flagged `overLimit` when the coupon ran out meanwhile.
   */
  async settleCoupon(tx, ctx, { ref, discount, turfId, paymentId, now = new Date(), log }) {
    if (!ctx.code) return;
    const { coupon } = ctx;
    if (!coupon) {
      log?.warn({ code: ctx.code, ref }, 'Coupon was deleted before the payment was confirmed');
      return;
    }
    const overLimit = coupon.usageLimit > 0 && (coupon.usedCount ?? 0) >= coupon.usageLimit;
    if (overLimit) {
      log?.warn({ code: ctx.code, ref }, 'Coupon used beyond its limit (reservation had expired)');
    }
    await couponsRepository.redeem(
      ctx.code,
      {
        holds: pruneHolds(coupon.holds, now, { drop: ref }),
        redemption: {
          userUid: ctx.userUid,
          ref,
          discount,
          turfId,
          paymentId,
          ...(overLimit && { overLimit: true }),
        },
      },
      { tx },
    );
  },

  /** Writes only. Drops the reservations of `ref` (refund, cancelled or expired split). */
  async release(tx, ctx, { ref, now = new Date() }) {
    if (Object.hasOwn(ctx.account.holds, ref)) {
      await loyaltyRepository.setHolds(
        ctx.userUid,
        pruneHolds(ctx.account.holds, now, { drop: ref }),
        { tx },
      );
    }
    if (ctx.coupon && Object.hasOwn(ctx.coupon.holds ?? {}, ref)) {
      await couponsRepository.setHolds(ctx.code, pruneHolds(ctx.coupon.holds, now, { drop: ref }), {
        tx,
      });
    }
  },
};
