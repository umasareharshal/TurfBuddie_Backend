import { afterEach, describe, expect, it, vi } from 'vitest';

// Each test re-imports the config: the first import of the app modules can be slow.
describe('DEPLOY_ENV label', { timeout: 30_000 }, () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('is not shown by /health when unset', async () => {
    vi.stubEnv('DEPLOY_ENV', '');
    vi.resetModules();
    const { healthService } = await import('#src/modules/health/health.service.js');
    const status = healthService.getStatus();
    expect(status.status).toBe('ok');
    expect(status).not.toHaveProperty('deployment');
  });

  it('is shown by /health next to NODE_ENV when set', async () => {
    vi.stubEnv('DEPLOY_ENV', 'dev');
    vi.resetModules();
    const { healthService } = await import('#src/modules/health/health.service.js');
    const { config } = await import('#src/config/index.js');
    expect(config.deployEnv).toBe('dev');
    expect(healthService.getStatus()).toMatchObject({
      status: 'ok',
      env: 'test',
      deployment: 'dev',
    });
  });

  it('refuses a value that is not a simple name', async () => {
    vi.stubEnv('DEPLOY_ENV', 'Prod Server!');
    vi.resetModules();
    await expect(import('#src/config/index.js')).rejects.toThrow(/DEPLOY_ENV/);
  });
});
