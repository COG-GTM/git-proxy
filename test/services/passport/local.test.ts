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

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import * as db from '../../../src/db';
import { createDefaultAdmin, ADMIN_PASSWORD_ENV } from '../../../src/service/passport/local';

const clearUsers = async () => {
  for (const user of await db.getUsers()) {
    await db.deleteUser(user.username);
  }
};

const passwordMatches = async (username: string, password: string) => {
  const user = await db.findUser(username);
  return !!user?.password && bcrypt.compare(password, user.password);
};

describe('createDefaultAdmin', () => {
  const originalEnv = process.env[ADMIN_PASSWORD_ENV];
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    await clearUsers();
    delete process.env[ADMIN_PASSWORD_ENV];
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (originalEnv === undefined) {
      delete process.env[ADMIN_PASSWORD_ENV];
    } else {
      process.env[ADMIN_PASSWORD_ENV] = originalEnv;
    }
    await clearUsers();
  });

  it('does not seed admin/admin or user/user on a fresh database', async () => {
    await createDefaultAdmin();

    const admin = await db.findUser('admin');
    expect(admin?.admin).toBe(true);
    expect(await passwordMatches('admin', 'admin')).toBe(false);
    expect(await db.findUser('user')).toBeNull();
  });

  it('generates a random admin password and logs it once', async () => {
    await createDefaultAdmin();

    const message = logSpy.mock.calls.map((c) => String(c[0])).find((m) => m.includes('generated'));
    const generated = message?.match(/generated password: (\S+)/)?.[1];
    expect(generated).toBeDefined();
    expect(generated!.length).toBeGreaterThanOrEqual(20);
    expect(await passwordMatches('admin', generated!)).toBe(true);

    logSpy.mockClear();
    await createDefaultAdmin();
    expect(logSpy.mock.calls.some((c) => String(c[0]).includes('generated'))).toBe(false);
    expect(await passwordMatches('admin', generated!)).toBe(true);
  });

  it('generates a different password on each fresh database', async () => {
    await createDefaultAdmin();
    const first = (await db.findUser('admin'))!.password!;
    await clearUsers();
    await createDefaultAdmin();
    const second = (await db.findUser('admin'))!.password!;
    const extract = (call: unknown[]) => String(call[0]).match(/generated password: (\S+)/)?.[1];
    const passwords = logSpy.mock.calls.map(extract).filter(Boolean);
    expect(passwords).toHaveLength(2);
    expect(passwords[0]).not.toEqual(passwords[1]);
    expect(first).not.toEqual(second);
  });

  it(`uses ${ADMIN_PASSWORD_ENV} without logging it`, async () => {
    const envPassword = `env-${Math.random().toString(36).slice(2)}-pw`;
    process.env[ADMIN_PASSWORD_ENV] = envPassword;

    await createDefaultAdmin();

    expect(await passwordMatches('admin', envPassword)).toBe(true);
    const logged = logSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).not.toContain(envPassword);
  });

  it(`rejects a ${ADMIN_PASSWORD_ENV} longer than 72 bytes`, async () => {
    process.env[ADMIN_PASSWORD_ENV] = 'a'.repeat(73);
    await expect(createDefaultAdmin()).rejects.toThrow(ADMIN_PASSWORD_ENV);
    expect(await db.findUser('admin')).toBeNull();
  });

  it(`rejects a ${ADMIN_PASSWORD_ENV} shorter than 8 characters`, async () => {
    process.env[ADMIN_PASSWORD_ENV] = 'admin';
    await expect(createDefaultAdmin()).rejects.toThrow(ADMIN_PASSWORD_ENV);
    expect(await db.findUser('admin')).toBeNull();
  });

  it('does not recreate a deleted admin account while another admin exists', async () => {
    await db.createUser('alice', 'alice-password', 'alice@example.com', 'alice', true);

    await createDefaultAdmin();

    expect(await db.findUser('admin')).toBeNull();
  });

  it('does not recreate admin when getUsers omits password hashes (MongoDB)', async () => {
    await db.createUser('alice', 'alice-password', 'alice@example.com', 'alice', true);
    const admins = (await db.getUsers({ admin: true })).map(({ password, ...rest }) => rest);
    const spy = vi.spyOn(db, 'getUsers').mockResolvedValue(admins as never);

    await createDefaultAdmin();

    spy.mockRestore();
    expect(await db.findUser('admin')).toBeNull();
  });

  it('creates the initial admin when the only admins have no local password', async () => {
    await db.createUser('oidc-admin', '', 'oidc-admin@example.com', 'oidc-admin', true, 'oidc-1');

    await createDefaultAdmin();

    expect(await db.findUser('admin')).not.toBeNull();
  });

  it('warns when an existing account still uses a legacy default password', async () => {
    await db.createUser('admin', 'admin', 'admin@place.com', 'none', true);
    await db.createUser('user', 'user', 'user@place.com', 'none', false);

    await createDefaultAdmin();

    const warnings = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warnings.some((w) => w.includes('"admin"'))).toBe(true);
    expect(warnings.some((w) => w.includes('"user"'))).toBe(true);
  });

  it('does not warn when the admin password has been changed', async () => {
    await db.createUser('admin', 'a-strong-password', 'admin@place.com', 'none', true);

    await createDefaultAdmin();

    expect(warnSpy).not.toHaveBeenCalled();
  });
});
