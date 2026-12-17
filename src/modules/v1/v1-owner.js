/**
 * Owner identity on the v1 API. The bot sends the owner's email AND their WhatsApp number
 * (`owner_phone`, known to HelloTick from the conversation); the number must match a phone
 * on the owner's account. Email alone is no longer enough.
 */
import { ForbiddenError, NotFoundError } from '#src/core/errors/index.js';
import { ownersRepository } from '#src/modules/owners/owners.repository.js';
import { turfsRepository } from '#src/modules/turfs/turfs.repository.js';
import { lastTenDigits } from '#src/modules/users/phone.js';

/**
 * @param {{ email: string, ownerPhone: string, scopeVenueId: string | null }} input
 * @returns {Promise<{ ownerId: string, ownerName: string, turf: object }>}
 */
export async function resolveOwner({ email, ownerPhone, scopeVenueId }) {
  const owner = await ownersRepository.findByEmail(email);
  if (!owner) throw new NotFoundError('No owner account found with this email');

  const phonesOnFile = [owner.raw.phone, owner.raw.phoneNumber, owner.raw.mobile]
    .map(lastTenDigits)
    .filter(Boolean);
  if (phonesOnFile.length === 0) {
    throw new ForbiddenError(
      'No phone number is on file for this owner. Ask TurfBuddie support to add it.',
    );
  }
  if (!phonesOnFile.includes(lastTenDigits(ownerPhone))) {
    throw new ForbiddenError('owner_phone does not match this owner account.');
  }

  const turfs = await turfsRepository.listByOwner(owner.id);
  const turf = scopeVenueId ? turfs.find((t) => t.id === scopeVenueId) : turfs[0];
  if (!turf) {
    if (scopeVenueId && turfs.length)
      throw new ForbiddenError('This API key is not valid for this owner’s venue.');
    throw new NotFoundError('No owner account found with this email');
  }
  return { ownerId: owner.id, ownerName: owner.name || '', turf };
}
