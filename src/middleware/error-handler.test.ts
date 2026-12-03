import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { app } from '../app.js';

describe('unknown routes', () => {
  it('return 404 in the standard error shape', async () => {
    const res = await request(app).get('/api/v1/this-route-does-not-exist');

    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route GET /api/v1/this-route-does-not-exist not found',
        details: null,
        request_id: res.headers['x-request-id'],
      },
    });
  });
});
