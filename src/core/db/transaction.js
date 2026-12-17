import { getDb } from '#src/infrastructure/firebase.js';

/**
 * Runs `work(tx)` in a Firestore transaction. Repository methods accept `{ tx }` in their
 * options, so a service can combine several repository calls atomically:
 *
 *   await runTransaction(async (tx) => {
 *     const order = await pendingOrdersRepository.findById(orderId, { tx });   // reads first
 *     await bookingsRepository.append(order.turfId, [booking], { tx });         // then writes
 *     await pendingOrdersRepository.delete(orderId, { tx });
 *   });
 *
 * Firestore rule: every read in a transaction must happen before its first write.
 *
 * @template T
 * @param {(tx: import('firebase-admin/firestore').Transaction) => Promise<T>} work
 * @returns {Promise<T>}
 */
export function runTransaction(work) {
  return getDb().runTransaction(work);
}

/** Reads a document inside the transaction when one is given, otherwise directly. */
export function readDoc(ref, tx) {
  return tx ? tx.get(ref) : ref.get();
}

/** Runs a query inside the transaction when one is given, otherwise directly. */
export function readQuery(query, tx) {
  return tx ? tx.get(query) : query.get();
}

export async function setDoc(ref, data, tx, options = {}) {
  if (tx) tx.set(ref, data, options);
  else await ref.set(data, options);
}

export async function updateDoc(ref, data, tx) {
  if (tx) tx.update(ref, data);
  else await ref.update(data);
}

export async function deleteDoc(ref, tx) {
  if (tx) tx.delete(ref);
  else await ref.delete();
}
