import { afterEach, describe, expect, it, vi } from 'vitest';

const createTransport = vi.fn(() => ({
  sendMail: vi.fn(async () => ({ messageId: '<test@local>' })),
}));

vi.mock('nodemailer', () => ({
  default: { createTransport, getTestMessageUrl: () => false },
}));

const sesClients = [];
vi.mock('@aws-sdk/client-sesv2', () => ({
  SESv2Client: vi.fn(function SESv2Client(options) {
    this.options = options;
    sesClients.push(this);
  }),
  SendEmailCommand: vi.fn(),
}));

// The config is read at import: each test sets the SMTP settings, then re-imports.
describe('mailer', { timeout: 30_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    createTransport.mockClear();
    sesClients.length = 0;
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
  const loadWithSes = async (env = {}) => {
    vi.stubEnv('EMAIL_DELIVERY', 'ses');
    vi.stubEnv('SMTP_HOST', '');
    vi.stubEnv('SMTP_USER', '');
    vi.stubEnv('SMTP_PASSWORD', '');
    vi.stubEnv('SMTP_FROM', '');
    vi.stubEnv('EMAIL_FROM', 'noreply@example.com');
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    vi.resetModules();
    return import('#src/infrastructure/mailer.js');
  };

  it('sends through Amazon SES over HTTPS with EMAIL_DELIVERY=ses', async () => {
    const { sendEmail, isEmailConfigured } = await loadWithSes();
    const { SendEmailCommand } = await import('@aws-sdk/client-sesv2');
    expect(isEmailConfigured()).toBe(true);

    const result = await sendEmail({
      to: 'a@example.com',
      subject: 'Hi',
      html: '<p>Hi</p>',
      text: 'Hi',
    });

    expect(result.messageId).toBe('<test@local>');
    const options = createTransport.mock.calls[0][0];
    expect(options.host).toBeUndefined();
    expect(options.SES.SendEmailCommand).toBe(SendEmailCommand);
    expect(options.SES.sesClient).toBe(sesClients[0]);
    expect(sesClients[0].options).toMatchObject({
      region: 'ap-south-1',
      requestHandler: { connectionTimeout: 10_000, requestTimeout: 10_000 },
    });
    const sendMail = createTransport.mock.results[0].value.sendMail;
    expect(sendMail.mock.calls[0][0]).toMatchObject({
      from: '"TurfBuddie" <noreply@example.com>',
      to: 'a@example.com',
      subject: 'Hi',
    });
  });

  it('uses SES_REGION when set', async () => {
    const { sendEmail } = await loadWithSes({ SES_REGION: 'us-east-1' });
    await sendEmail({ to: 'a@example.com', subject: 'Hi', html: '<p>Hi</p>', text: 'Hi' });
    expect(sesClients[0].options.region).toBe('us-east-1');
  });

  it('is not configured for SES without a sender address', async () => {
    const { isEmailConfigured, sendEmail } = await loadWithSes({ EMAIL_FROM: '' });
    expect(isEmailConfigured()).toBe(false);
    await expect(
      sendEmail({ to: 'a@example.com', subject: 'Hi', html: '<p>Hi</p>', text: 'Hi' }),
    ).rejects.toThrow('Email is not configured');
  });
});
