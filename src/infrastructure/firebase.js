import fs from 'node:fs';
import path from 'node:path';

import { cert, getApps, initializeApp } from 'firebase-admin/app';
import { getAppCheck } from 'firebase-admin/app-check';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { getMessaging } from 'firebase-admin/messaging';
import { getStorage } from 'firebase-admin/storage';

import { config } from '#src/config/index.js';

/** @type {import('firebase-admin/app').App | undefined} */
let firebaseApp;
/** @type {string | undefined} */
let projectId;

function parseServiceAccount(raw) {
  const parsed = JSON.parse(raw);
  return {
    ...parsed,
    // Keys stored on one line keep "\n" as literal characters; restore real newlines.
    privateKey: (parsed.private_key ?? parsed.privateKey ?? '').replace(/\\n/g, '\n'),
    clientEmail: parsed.client_email ?? parsed.clientEmail,
    projectId: parsed.project_id ?? parsed.projectId,
  };
}

/** Reads the service account from FIREBASE_SERVICE_ACCOUNT_PATH or FIREBASE_SERVICE_ACCOUNT_KEY. */
export function loadServiceAccount() {
  const { serviceAccountKey, serviceAccountPath } = config.firebase;

  let raw;
  let source;
  if (serviceAccountPath) {
    source = 'FIREBASE_SERVICE_ACCOUNT_PATH';
    try {
      raw = fs.readFileSync(path.resolve(process.cwd(), serviceAccountPath), 'utf8');
    } catch {
      throw new Error(`${source}: cannot read file "${serviceAccountPath}"`);
    }
  } else if (serviceAccountKey) {
    source = 'FIREBASE_SERVICE_ACCOUNT_KEY';
    raw = serviceAccountKey;
  } else {
    throw new Error(
      'Firebase credentials missing: set FIREBASE_SERVICE_ACCOUNT_PATH or FIREBASE_SERVICE_ACCOUNT_KEY',
    );
  }

  try {
    return parseServiceAccount(raw);
  } catch {
    throw new Error(`${source} does not contain valid service account JSON`);
  }
}

/**
 * Lazily initialises the Firebase Admin SDK on first use,
 * so the server can boot (and unit tests can run) without credentials.
 */
export function getFirebaseApp() {
  if (firebaseApp) return firebaseApp;

  const existing = getApps()[0];
  if (existing) {
    firebaseApp = existing;
    projectId = existing.options.projectId;
    return firebaseApp;
  }

  const serviceAccount = loadServiceAccount();
  projectId = serviceAccount.projectId;

  const { storageBucket } = config.firebase;
  firebaseApp = initializeApp({
    credential: cert(serviceAccount),
    projectId,
    ...(storageBucket && { storageBucket }),
  });
  return firebaseApp;
}

/** Firebase project id of the configured credentials. */
export function getFirebaseProjectId() {
  getFirebaseApp();
  return projectId;
}

export const getDb = () => getFirestore(getFirebaseApp());
export const getAdminAuth = () => getAuth(getFirebaseApp());
export const getAdminStorage = () => getStorage(getFirebaseApp());
export const getAdminAppCheck = () => getAppCheck(getFirebaseApp());
export const getAdminMessaging = () => getMessaging(getFirebaseApp());
