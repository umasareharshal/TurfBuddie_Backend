/** FCM data values must be strings; null / undefined are left out. */
export function toDataPayload(data = {}) {
  return Object.fromEntries(
    Object.entries(data ?? {})
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]),
  );
}
