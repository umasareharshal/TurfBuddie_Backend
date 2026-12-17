import { describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => {
  process.env.WHATSAPP_DELIVERY = 'hellotick';
  process.env.HELLOTICK_NOTIFICATION_TEMPLATE_LANG = 'en';
  return [];
});

vi.mock('#src/infrastructure/hellotick.js', () => ({
  hellotick: {
    sendText: async (payload) => sent.push({ kind: 'text', ...payload }),
    sendTemplate: async (payload) => sent.push({ kind: 'template', ...payload }),
  },
}));

const { parseDateArg, parseSlotRange } = await import('#src/modules/whatsapp/bot-time.js');
const { parseWebhook } = await import('#src/modules/whatsapp/whatsapp-payload.js');
const { sendWhatsAppTemplate, sendWhatsAppText } =
  await import('#src/modules/whatsapp/whatsapp-sender.js');

describe('parseSlotRange (old bot rules)', () => {
  it.each([
    ['6PM', ['6 PM']],
    ['6 pm', ['6 PM']],
    ['6:00 PM', ['6 PM']],
    ['6 PM - 7 PM', ['6 PM']],
    ['6-7 PM', ['6 PM']],
    ['6 TO 7', ['6 PM']],
    ['6 TO 8 PM', ['6 PM', '7 PM']],
    ['6 SE 8 PM', ['6 PM', '7 PM']],
    ['10 AM TO 12 PM', ['10 AM', '11 AM']],
    ['8 PM TO 9 PM', ['8 PM']],
    ['6 PM TODAY', ['6 PM']],
  ])('%s -> %j', (input, expected) => {
    expect(parseSlotRange(input)).toEqual(expected);
  });

  it.each(['6', '', 'HELLO', '5 AM', '9 PM', '13 PM', '6 TO 6'])('rejects %j', (input) => {
    expect(parseSlotRange(input)).toBeNull();
  });

  it('caps ranges with guessed AM/PM at 3 slots', () => {
    expect(parseSlotRange('7 TO 6')).toBeNull();
    expect(parseSlotRange('6 AM TO 6 PM')).toHaveLength(12); // explicit: allowed
  });
});

describe('parseDateArg (India time)', () => {
  // 2026-11-27 20:00 UTC is already 28 Nov in India.
  const now = new Date('2026-11-27T20:00:00Z');

  it('uses the date in India for today and tomorrow', () => {
    expect(parseDateArg('', now)).toEqual({ date: '2026-11-28', label: '28 Nov', isToday: true });
    expect(parseDateArg('KAL', now)).toMatchObject({ date: '2026-11-29', isToday: false });
  });

  it('reads "30APR", "5 DECEMBER" and rejects impossible dates', () => {
    expect(parseDateArg('30APR', now)).toMatchObject({ date: '2026-04-30', label: '30 Apr' });
    expect(parseDateArg('5 DECEMBER', now)).toMatchObject({ date: '2026-12-05' });
    expect(parseDateArg('31FEB', now)).toBeNull();
    expect(parseDateArg('SOMEDAY', now)).toBeNull();
  });
});

describe('parseWebhook', () => {
  it('reads the flat shape', () => {
    expect(
      parseWebhook({ event: 'message.received', data: { from: '919876543210', text: 'hi' } }),
    ).toMatchObject({ event: 'message.received', from: '919876543210', text: 'hi' });
  });

  it('reads the WhatsApp Cloud API shape, nested twice, with buttons', () => {
    const body = {
      event: 'message.received',
      data: {
        data: {
          value: {
            contacts: [{ wa_id: '919876543210' }],
            messages: [{ id: 'wamid.1', type: 'button', button: { text: 'PLAYERS' } }],
          },
        },
      },
    };
    expect(parseWebhook(body)).toMatchObject({
      from: '919876543210',
      text: 'PLAYERS',
      messageId: 'wamid.1',
      type: 'button',
    });
  });
});

describe('WhatsApp sender', () => {
  it('sends text to +91 numbers and never throws', async () => {
    sent.length = 0;
    expect(await sendWhatsAppText('98765 43210', 'Hello')).toEqual({ ok: true, messageId: null });
    expect(sent).toEqual([{ kind: 'text', phone: '+919876543210', message: 'Hello' }]);
    expect(await sendWhatsAppText('', 'Hello')).toMatchObject({ ok: false });
  });

  it('builds template body parameters in order', async () => {
    sent.length = 0;
    await sendWhatsAppTemplate('+919876543210', 'booking_confirmed', ['Asha', 'Turf A', 250]);
    expect(sent[0]).toEqual({
      kind: 'template',
      phone: '+919876543210',
      template: {
        name: 'booking_confirmed',
        language: { code: 'en' },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Asha' },
              { type: 'text', text: 'Turf A' },
              { type: 'text', text: '250' },
            ],
          },
        ],
      },
    });
  });
});
