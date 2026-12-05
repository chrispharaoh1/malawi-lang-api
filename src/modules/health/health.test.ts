import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { storage } from '../../lib/storage.js';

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

describe('GET /health/ready', () => {
  afterEach(() => vi.restoreAllMocks());

  it('checks the database, the job queue and storage', async () => {
    const res = await request(app).get('/health/ready');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({
      status: 'ready',
      // No queue and no Redis in tests: reported, not counted against readiness.
      checks: { database: 'up', redis: 'not_configured', queue: 'not_configured', storage: 'up' },
    });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('is 503 not_ready when storage does not answer', async () => {
    vi.spyOn(storage(), 'headObject').mockRejectedValueOnce(new Error('unreachable'));
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ status: 'not_ready', checks: { storage: 'down' } });
    // No error details are exposed.
    expect(JSON.stringify(res.body)).not.toContain('unreachable');
  });
});

describe('GET /version', () => {
  it('returns the version, the commit (null when not set) and the API version', async () => {
    const res = await request(app).get('/api/v1/version');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      name: expect.any(String),
      version: expect.stringMatching(/^\d+\.\d+\.\d+/),
      commit: null,
      api_version: 'v1',
    });
  });
});
