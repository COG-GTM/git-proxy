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

import { brotliCompressSync, deflateSync, gzipSync } from 'zlib';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Express } from 'express';
import * as config from '../src/config';
import { Service } from '../src/service';
import { Proxy } from '../src/proxy';

describe('service request body encoding', () => {
  let app: Express;
  const credentials = JSON.stringify({ username: 'admin', password: 'admin' });

  beforeAll(async () => {
    vi.spyOn(config, 'getUIPort').mockReturnValue(0);
    app = await Service.start(new Proxy());
  });

  afterAll(async () => {
    await Service.stop();
    vi.restoreAllMocks();
  });

  it.each([
    ['br', brotliCompressSync],
    ['gzip', gzipSync],
    ['deflate', deflateSync],
  ])(
    'rejects %s-encoded JSON bodies with 415 before authentication',
    async (encoding, compress) => {
      for (const method of ['get', 'post'] as const) {
        const res = await request(app)
          [method]('/api/auth/login')
          .set('Content-Type', 'application/json')
          .set('Content-Encoding', encoding)
          .send(compress(Buffer.from(credentials)));
        expect(res.status).toBe(415);
      }
    },
  );

  it('rejects br-encoded urlencoded bodies with 415', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .set('Content-Encoding', 'br')
      .send(brotliCompressSync(Buffer.from('username=admin&password=admin')));
    expect(res.status).toBe(415);
  });

  it('still accepts uncompressed JSON bodies', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send(credentials);
    expect(res.status).toBe(200);
  });
});
