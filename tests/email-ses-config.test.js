import { afterEach, describe, expect, it, vi } from 'vitest';

// Production settings checks for EMAIL_DELIVERY=ses. Only the SES messages are asserted, so
// other production settings (present or not on this machine) do not matter.
describe('EMAIL_DELIVERY=ses settings in production', { timeout: 30_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  const loadConfig = async (env) => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('EMAIL_DELIVERY', 'ses');
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    vi.resetModules();
    try {
      await import('#src/config/env.js');
      return '';
    } catch (err) {
      return err.message;
    }
  };

  it('requires the AWS key of the sending user and a sender address', async () => {
    const message = await loadConfig({
      AWS_ACCESS_KEY_ID: '',
      AWS_SECRET_ACCESS_KEY: '',
      EMAIL_FROM: '',
      SMTP_FROM: '',
    });
    expect(message).toContain(
      'AWS_ACCESS_KEY_ID is required in production with EMAIL_DELIVERY=ses',
    );
    expect(message).toContain(
      'AWS_SECRET_ACCESS_KEY is required in production with EMAIL_DELIVERY=ses',
    );
    expect(message).toContain('EMAIL_FROM (an address verified in SES) is required');
  });

  it('accepts them once set', async () => {
    const message = await loadConfig({
      AWS_ACCESS_KEY_ID: 'test-access-key-id',
      AWS_SECRET_ACCESS_KEY: 'example-not-a-real-secret',
      EMAIL_FROM: 'noreply@example.com',
    });
    expect(message).not.toContain('EMAIL_DELIVERY=ses');
    expect(message).not.toContain('EMAIL_FROM');
  });
});
