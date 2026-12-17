/**
 * Phone numbers are stored in many formats ("+919876543210", "9876543210", "+91 98765 43210").
 * These helpers match the existing code (lib/auth/whatsapp-otp.ts, lib/hellotick/client.ts).
 */

/** Last 10 digits (Indian mobile number), or "" when there are fewer than 10 digits. */
export function lastTenDigits(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

/** "+91XXXXXXXXXX", or null when the number has fewer than 10 digits. */
export function toE164India(phone) {
  const ten = lastTenDigits(phone);
  return ten ? `+91${ten}` : null;
}

/**
 * Strict parser for login input: an Indian mobile number (starts with 6-9) in any common
 * format -> "+91XXXXXXXXXX", or null. Same rules as the old WhatsApp OTP routes.
 */
export function toIndianMobileE164(input) {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim().replace(/\s+/g, '');
  let e164;
  if (trimmed.startsWith('+')) {
    e164 = trimmed;
  } else {
    const digits = trimmed.replace(/\D/g, '');
    if (digits.length === 10) e164 = `+91${digits}`;
    else if (digits.length === 12 && digits.startsWith('91')) e164 = `+${digits}`;
    else e164 = `+${digits}`;
  }
  return /^\+91[6-9]\d{9}$/.test(e164) ? e164 : null;
}

/** "+91******3210" for logs. */
export function maskPhone(phone) {
  const str = String(phone ?? '');
  return str.length > 4
    ? `${str.slice(0, 3)}${'*'.repeat(Math.max(0, str.length - 7))}${str.slice(-4)}`
    : '****';
}

/** Stored variants of one number, for `where(field, 'in', variants)` lookups. */
export function phoneVariants(phone) {
  const ten = lastTenDigits(phone);
  return ten ? [ten, `91${ten}`, `+91${ten}`, `+91 ${ten}`, `0${ten}`] : [];
}
