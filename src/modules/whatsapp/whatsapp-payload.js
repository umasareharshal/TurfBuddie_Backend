/**
 * Reads a HelloTick webhook body. HelloTick has shipped several shapes:
 *   { event, data: { from, text, ... } }
 *   { event, data: { value: { contacts: [...], messages: [...] } } }      (WhatsApp Cloud API)
 *   { event, data: { data: { value: { ... } } } }
 */
const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const first = (list) => (Array.isArray(list) && list.length ? (list[0] ?? {}) : undefined);

function unwrap(data) {
  let current = data && typeof data === 'object' ? data : {};
  for (let i = 0; i < 3; i += 1) {
    const inner = current.value ?? current.data;
    if (!inner || typeof inner !== 'object' || inner === current) break;
    current = inner;
  }
  return current;
}

function textOf(d) {
  const direct = str(d.text) ?? str(d.body) ?? str(d.message);
  if (direct) return direct;
  const m = first(d.messages);
  if (!m) return undefined;
  if (typeof m.text === 'string') return str(m.text);
  return (
    str(m.text?.body) ??
    str(m.button?.text) ??
    str(m.interactive?.button_reply?.title) ??
    str(m.interactive?.list_reply?.title)
  );
}

/**
 * @returns {{ event: string | null, from?: string, text?: string, messageId?: string, type: string }}
 */
export function parseWebhook(body) {
  const event = str(body?.event) ?? null;
  const d = unwrap(body?.data);
  const message = first(d.messages);
  const contact = first(d.contacts);
  const from =
    str(d.from) ??
    str(message?.from) ??
    str(message?.phone) ??
    str(contact?.input) ??
    str(contact?.wa_id) ??
    str(contact?.phone) ??
    str(d.chat?.contact?.phone) ??
    str(d.chat?.phone) ??
    str(d.phone);
  return {
    event,
    from,
    text: textOf(d),
    messageId: str(message?.id) ?? str(d.id),
    type: str(message?.type) ?? str(d.type) ?? 'text',
  };
}
