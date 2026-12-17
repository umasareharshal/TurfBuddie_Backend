/**
 * Turns Firestore documents into entities: `{ id, ...normalizedFields }`.
 *
 * The original document data stays available as `entity.raw` (non-enumerable, so it is
 * never serialized by accident). Endpoints that must return the exact legacy response shape
 * use `toLegacyJson(entity)`.
 */

/**
 * @template T
 * @param {string} id
 * @param {object} data      raw Firestore data
 * @param {(data: object) => T} normalize
 * @returns {T & { id: string, raw: object }}
 */
export function toEntity(id, data, normalize) {
  const entity = { id, ...normalize(data ?? {}) };
  Object.defineProperty(entity, 'raw', { value: data ?? {}, enumerable: false });
  return entity;
}

/** Entity from a DocumentSnapshot, or null when the document does not exist. */
export function fromSnapshot(snapshot, normalize) {
  return snapshot.exists ? toEntity(snapshot.id, snapshot.data(), normalize) : null;
}

/** Entities from a QuerySnapshot. */
export function fromQuery(querySnapshot, normalize) {
  return querySnapshot.docs.map((doc) => toEntity(doc.id, doc.data(), normalize));
}

/** `{ id, ...rawData }`, the shape the Next.js API routes returned. */
export function toLegacyJson(entity) {
  return { id: entity.id, ...entity.raw };
}
