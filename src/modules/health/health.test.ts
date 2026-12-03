import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from '../../app.js';

describe('GET /health', () => {
  it('returns 200 with status ok and a request id header', async () => {
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(res.headers['x-request-id']).toEqual(expect.any(String));
  });

  it('is also served under /api/v1 and echoes a caller-supplied request id', async () => {
    const res = await request(app).get('/api/v1/health').set('X-Request-Id', 'test-request-123');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok' });
    expect(res.headers['x-request-id']).toBe('test-request-123');
  });
});
