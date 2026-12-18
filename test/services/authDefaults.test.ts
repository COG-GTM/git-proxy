/**
 * Copyright 2026 GitProxy Contributors
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *   http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Express } from 'express';
import * as config from '../../src/config';
import { Service } from '../../src/service';
import { Proxy } from '../../src/proxy';

const getSessionCookie = (res: request.Response): string | undefined =>
  (res.headers['set-cookie'] as unknown as string[] | undefined)?.find((c) =>
    c.startsWith('connect.sid='),
  );

describe('service authentication and session defaults', () => {
  let app: Express;
  let adminCookie: string;
  const originalAllowedOrigins = process.env.ALLOWED_ORIGINS;

  beforeAll(async () => {
    vi.spyOn(config, 'getUIPort').mockReturnValue(0);
    app = await Service.start(new Proxy());

    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: 'admin', password: 'admin' });
    expect(res.status).toBe(200);
    adminCookie = getSessionCookie(res)!.split(';')[0];
  });

  afterEach(() => {
    if (originalAllowedOrigins === undefined) {
      delete process.env.ALLOWED_ORIGINS;
    } else {
      process.env.ALLOWED_ORIGINS = originalAllowedOrigins;
    }
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await Service.stop();
  });

  describe('API routes without JWT API authentication', () => {
    it.each(['/api/v1/push', '/api/v1/repo', '/api/v1/user'])(
      'rejects unauthenticated GET %s with 401',
      async (path) => {
        const res = await request(app).get(path);
        expect(res.status).toBe(401);
        expect(res.body.message).toBe('Not logged in');
      },
    );

    it.each(['/api/v1/push', '/api/v1/repo', '/api/v1/user'])(
      'allows GET %s with a logged-in session',
      async (path) => {
        const res = await request(app).get(path).set('Cookie', adminCookie);
        expect(res.status).toBe(200);
      },
    );

    it('allows anonymous reads only when allowAnonymousApiReads is explicitly enabled', async () => {
      const spy = vi.spyOn(config, 'getAllowAnonymousApiReads').mockReturnValue(true);
      try {
        const read = await request(app).get('/api/v1/repo');
        expect(read.status).toBe(200);

        const write = await request(app).post('/api/v1/repo').send({ url: 'https://x/y.git' });
        expect(write.status).toBe(401);
        expect(write.body.message).toBe('Not logged in');
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('CORS', () => {
    it('never allows credentials for a wildcard origin', async () => {
      process.env.ALLOWED_ORIGINS = '*';
      const res = await request(app).get('/api/v1/healthcheck').set('Origin', 'https://evil.test');

      expect(res.headers['access-control-allow-origin']).toBe('*');
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('does not reflect an arbitrary origin on a wildcard preflight', async () => {
      process.env.ALLOWED_ORIGINS = '*';
      const res = await request(app)
        .options('/api/v1/repo')
        .set('Origin', 'https://evil.test')
        .set('Access-Control-Request-Method', 'GET');

      expect(res.headers['access-control-allow-origin']).toBe('*');
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('allows credentials for an explicitly listed origin', async () => {
      process.env.ALLOWED_ORIGINS = 'https://ui.example.com';
      const res = await request(app)
        .get('/api/v1/healthcheck')
        .set('Origin', 'https://ui.example.com');

      expect(res.headers['access-control-allow-origin']).toBe('https://ui.example.com');
      expect(res.headers['access-control-allow-credentials']).toBe('true');
    });

    it('does not allow an unlisted origin', async () => {
      process.env.ALLOWED_ORIGINS = 'https://ui.example.com';
      const res = await request(app).get('/api/v1/healthcheck').set('Origin', 'https://evil.test');

      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  describe('session cookie', () => {
    it('sets SameSite=Lax and HttpOnly by default', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ username: 'admin', password: 'admin' });

      const cookie = getSessionCookie(res);
      expect(cookie).toBeDefined();
      expect(cookie).toMatch(/SameSite=Lax/);
      expect(cookie).toMatch(/HttpOnly/);
    });
  });

  describe('trust proxy and login rate limiting', () => {
    it('does not trust X-Forwarded-For by default', () => {
      expect(app.get('trust proxy')).toBe(false);
    });

    it('blocks repeated failed logins even when X-Forwarded-For changes, and logs it', async () => {
      const warnSpy = vi.spyOn(console, 'warn');
      const { limit } = config.getLoginRateLimit();
      const username = 'rate-limit-target';

      for (let i = 0; i < limit; i++) {
        const res = await request(app)
          .post('/api/auth/login')
          .set('X-Forwarded-For', `203.0.113.${i}`)
          .send({ username, password: `guess-${i}` });
        expect(res.status).toBe(401);
      }

      const blocked = await request(app)
        .post('/api/auth/login')
        .set('X-Forwarded-For', '198.51.100.77')
        .send({ username, password: 'another-guess' });
      expect(blocked.status).toBe(429);
      expect(blocked.body.message).toBe('Too many failed login attempts, please try again later');
      const warnings = warnSpy.mock.calls.flat().join('\n');
      expect(warnings).toContain('too many failed login attempts');
      expect(warnings).toContain(`username="${username}"`);
      // The logged client address is the socket address, not the forged header.
      expect(warnings).not.toContain('198.51.100.77');

      // The limit is per username, so other accounts can still log in from the same address.
      const other = await request(app)
        .post('/api/auth/login')
        .send({ username: 'admin', password: 'admin' });
      expect(other.status).toBe(200);
    });

    it('counts query-string usernames against the same account as body usernames', async () => {
      const { limit } = config.getLoginRateLimit();
      const username = 'query-limit-target';

      for (let i = 0; i < limit; i++) {
        const req = request(app).post('/api/auth/login');
        const res =
          i % 2 === 0
            ? await req.send({ username, password: `guess-${i}` })
            : await req.query({ username }).send({ password: `guess-${i}` });
        expect(res.status).toBe(401);
      }

      const blocked = await request(app)
        .post('/api/auth/login')
        .query({ username })
        .send({ password: 'another-guess' });
      expect(blocked.status).toBe(429);
    });

    it('bounds the username part of the limiter key', async () => {
      const { limit } = config.getLoginRateLimit();
      const prefix = 'x'.repeat(200);

      for (let i = 0; i < limit; i++) {
        const res = await request(app)
          .post('/api/auth/login')
          .send({ username: `${prefix}${i}`, password: 'guess' });
        expect(res.status).toBe(401);
      }

      const blocked = await request(app)
        .post('/api/auth/login')
        .send({ username: `${prefix}-other`, password: 'guess' });
      expect(blocked.status).toBe(429);
    });

    it('does not count successful logins towards the limit', async () => {
      const { limit } = config.getLoginRateLimit();
      for (let i = 0; i < limit + 2; i++) {
        const res = await request(app)
          .post('/api/auth/login')
          .send({ username: 'user', password: 'user' });
        expect(res.status).toBe(200);
      }
    });
  });
});
