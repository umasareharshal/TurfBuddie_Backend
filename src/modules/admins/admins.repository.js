/**
 * `admins` is written by the web app's scripts/create-admin.mjs. Admin access itself is
 * granted by the Firebase Auth custom claim `admin: true`; this collection is a directory.
 */
import { z } from 'zod';

import { fromQuery, fromSnapshot } from '#src/core/db/entity.js';
import { fields } from '#src/core/db/fields.js';
import { readDoc, readQuery } from '#src/core/db/transaction.js';
import { COLLECTIONS, collection } from '#src/infrastructure/collections.js';

const adminReadSchema = z.object({
  uid: fields.string(),
  name: fields.string(),
  email: fields.string(),
  phone: fields.string(),
  createdAt: fields.date(), // epoch millis in older docs
  grantedAt: fields.date(),
});

export const normalizeAdmin = (data) => adminReadSchema.parse(data);

const admins = () => collection(COLLECTIONS.ADMINS);

export const adminsRepository = {
  async findById(uid, { tx } = {}) {
    return fromSnapshot(await readDoc(admins().doc(uid), tx), normalizeAdmin);
  },

  async list({ tx } = {}) {
    return fromQuery(await readQuery(admins(), tx), normalizeAdmin);
  },
};
