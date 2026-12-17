import { fromSnapshot } from '#src/core/db/entity.js';
import { deleteDoc, readDoc, setDoc } from '#src/core/db/transaction.js';
import { validateWrite } from '#src/core/db/write-validation.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

import { cartWriteSchema, normalizeCart } from './cart.model.js';

const carts = () => collection(COLLECTIONS.CARTS);

export const cartsRepository = {
  async findByUser(userUid, { tx } = {}) {
    return fromSnapshot(await readDoc(carts().doc(userUid), tx), normalizeCart);
  },

  /** Creates or replaces the player's cart. */
  async save(userUid, data, { tx } = {}) {
    const valid = validateWrite(cartWriteSchema, { ...data, userUid }, 'cart');
    await setDoc(carts().doc(userUid), valid, tx);
  },

  async delete(userUid, { tx } = {}) {
    await deleteDoc(carts().doc(userUid), tx);
  },

  /**
   * Checkout started (POST /api/orders): the cart for that selection lives at least until
   * `until` (the slot hold), so the player still sees it while the payment is in progress.
   */
  async keepUntil(userUid, { turfId, monthSlot }, until) {
    const cart = await cartsRepository.findByUser(userUid);
    if (!cart || cart.turfId !== turfId || cart.monthSlot !== monthSlot) return;
    if (cart.expiresAt && cart.expiresAt.getTime() >= until.getTime()) return;
    await cartsRepository.save(userUid, { ...cart.raw, expiresAt: until.toISOString() });
  },

  /** After a payment: removes the cart only when it is for the booking just paid. */
  async deleteIfFor(userUid, { turfId, monthSlot }) {
    const cart = await cartsRepository.findByUser(userUid);
    if (cart && cart.turfId === turfId && cart.monthSlot === monthSlot) {
      await cartsRepository.delete(userUid);
    }
  },
};
