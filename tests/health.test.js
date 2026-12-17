import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '#src/app.js';

const app = createApp();

describe('health', () => {
  it.each(['/health', '/api/health'])('GET %s returns ok', async (path) => {
    const res = await request(app).get(path);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('ok');
    expect(res.headers['x-request-id']).toBeDefined();
  });
});

describe('error handling', () => {
  it('returns 404 in the standard error format for unknown routes', async () => {
    const res = await request(app).get('/api/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
  });

  it('returns 400 for malformed JSON', async () => {
    const res = await request(app)
      .post('/api/health')
      .set('Content-Type', 'application/json')
      .send('{"bad json"');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });
});
