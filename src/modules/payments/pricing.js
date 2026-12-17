/**
 * Booking price, calculated by the server only (client totals are never used). Order:
 *
 *   1. subtotal        = slot price x number of slots                  (basePrice)
 *   2. coupon          = coupon rules on the subtotal, capped at the subtotal
 *   3. loyalty         = floor(points / 2), capped at what is left after the coupon  (2 points = ₹1)
 *   4. platform fee    = slot price x PLATFORM_FEE_RATE                (once per booking, web app rule)
 *   5. total           = subtotal - coupon - loyalty + fee             (never below ₹0)
 *   6. per slot        = total / slots; owner commission = per-slot price x OWNER_COMMISSION_RATE
 *
 * Discounts never touch the platform fee, so the payable total is at least the fee. There is
 * no GST in the current pricing. Only the points actually used are redeemed (an odd point and
 * any points beyond the remaining subtotal stay on the account).
 */
import { config } from '#src/config/index.js';
import { couponDiscountFor } from '#src/modules/coupons/coupon.model.js';

const round2 = (n) => Math.round(n * 100) / 100;

/**
 * @param {{ slotPrice: number, slotCount: number, redeemPoints?: boolean, pointsBalance?: number,
 *           coupon?: { code?: string|null, type: string, value: number, maxDiscount?: number|null } | null }} input
 *   pointsBalance = the points the player offers (all available points, or the amount chosen)
 */
export function priceBooking({
  slotPrice,
  slotCount,
  redeemPoints = false,
  pointsBalance = 0,
  coupon = null,
}) {
  const { platformFeeRate, loyaltyPointsPerRupee, ownerCommissionRate } = config.payments;
  const basePrice = Math.round(slotPrice * slotCount);
  const couponDiscount = coupon ? couponDiscountFor(coupon, basePrice) : 0;
  const afterCoupon = basePrice - couponDiscount;
  const maxDiscount = redeemPoints
    ? Math.floor(Math.max(0, pointsBalance) / loyaltyPointsPerRupee)
    : 0;
  const loyaltyDiscount = Math.min(maxDiscount, afterCoupon);
  const pointsToRedeem = loyaltyDiscount * loyaltyPointsPerRupee;
  const platformFee = round2(slotPrice * platformFeeRate);
  const total = round2(Math.max(0, afterCoupon - loyaltyDiscount + platformFee));

  // Stored on each booking, like the old verify route: the paid total split over the slots.
  const pricePerSlot = round2(total / slotCount);
  const commissionPerSlot = round2(pricePerSlot * ownerCommissionRate);
  return {
    slotPrice,
    slotCount,
    basePrice,
    couponCode: couponDiscount > 0 ? (coupon.code ?? null) : null,
    couponDiscount,
    loyaltyDiscount,
    pointsToRedeem,
    discountTotal: couponDiscount + loyaltyDiscount,
    platformFee,
    total,
    perSlot: {
      price: pricePerSlot,
      commission: commissionPerSlot,
      payout: round2(pricePerSlot - commissionPerSlot),
    },
  };
}

/** Split a whole-rupee total into equal shares; the organizer (index 0) pays the remainder. */
export function splitShares(total, count) {
  const whole = Math.round(total);
  const share = Math.floor(whole / count);
  return Array.from({ length: count }, (_, i) => share + (i === 0 ? whole - share * count : 0));
}

/**
 * Splits a total in PAISE into `count` shares that add up to the exact total. Teammates pay
 * equal whole-rupee shares; the organizer (index 0) pays the rest, paise included
 * (₹1117 / 2 -> [55900, 55800]; ₹1117.50 / 2 -> [55950, 55800]).
 * @returns {number[]} paise
 */
export function splitSharesPaise(totalPaise, count) {
  const teammate = Math.floor(totalPaise / count / 100) * 100;
  return Array.from({ length: count }, (_, i) =>
    i === 0 ? totalPaise - teammate * (count - 1) : teammate,
  );
}
