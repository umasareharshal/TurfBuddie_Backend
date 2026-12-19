import { afterEach, describe, expect, it, vi } from 'vitest';

const createTransport = vi.fn(() => ({
  sendMail: vi.fn(async () => ({ messageId: '<test@local>' })),
}));

vi.mock('nodemailer', () => ({
  default: { createTransport, getTestMessageUrl: () => false },
}));

// The config is read at import: each test sets the SMTP settings, then re-imports.
describe('mailer', { timeout: 30_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    createTransport.mockClear();
  });

  const loadWithSmtp = async (port) => {
    vi.stubEnv('EMAIL_DELIVERY', 'smtp');
    vi.stubEnv('SMTP_HOST', 'smtp.example.com');
    vi.stubEnv('SMTP_PORT', String(port));
    vi.stubEnv('SMTP_USER', 'mailer@example.com');
    vi.stubEnv('SMTP_PASSWORD', 'not-a-real-password');
    vi.stubEnv('SMTP_FROM', 'mailer@example.com');
    vi.resetModules();
    return import('#src/infrastructure/mailer.js');
  };

  it('gives up on the SMTP server after 10 seconds per step', async () => {
    const { sendEmail, SMTP_TIMEOUTS } = await loadWithSmtp(587);
    await sendEmail({ to: 'a@example.com', subject: 'Hi', html: '<p>Hi</p>', text: 'Hi' });

    expect(SMTP_TIMEOUTS).toEqual({
      dnsTimeout: 10_000,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 10_000,
    });
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(createTransport.mock.calls[0][0]).toMatchObject({
      host: 'smtp.example.com',
      port: 587,
      secure: false,
      ...SMTP_TIMEOUTS,
    });
  });

  it('uses SSL on port 465, with the same timeouts', async () => {
    const { sendEmail, SMTP_TIMEOUTS } = await loadWithSmtp(465);
    await sendEmail({ to: 'a@example.com', subject: 'Hi', html: '<p>Hi</p>', text: 'Hi' });

    expect(createTransport.mock.calls[0][0]).toMatchObject({
      port: 465,
      secure: true,
      ...SMTP_TIMEOUTS,
    });
  });
});
