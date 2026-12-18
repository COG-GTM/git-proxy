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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import bcrypt from 'bcryptjs';

type DbStub = {
  findUser: ReturnType<typeof vi.fn>;
  createUser: ReturnType<typeof vi.fn>;
  updateUser: ReturnType<typeof vi.fn>;
};

const makeDbStub = (users: Record<string, Record<string, unknown>> = {}): DbStub => ({
  findUser: vi.fn().mockImplementation(async (username: string) => users[username] ?? null),
  createUser: vi.fn().mockResolvedValue(undefined),
  updateUser: vi.fn().mockResolvedValue(undefined),
});

describe('local auth defaults', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalAdminPassword = process.env.GIT_PROXY_ADMIN_PASSWORD;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  const loadLocal = async (dbStub: DbStub) => {
    vi.doMock('../../../src/db', () => dbStub);
    return import('../../../src/service/passport/local');
  };

  beforeEach(() => {
    vi.resetModules();
    delete process.env.GIT_PROXY_ADMIN_PASSWORD;
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.resetModules();
    process.env.NODE_ENV = originalNodeEnv;
    if (originalAdminPassword === undefined) {
      delete process.env.GIT_PROXY_ADMIN_PASSWORD;
    } else {
      process.env.GIT_PROXY_ADMIN_PASSWORD = originalAdminPassword;
    }
  });

  it.each(['production', undefined, 'staging'])(
    'creates only the admin account with a random password when NODE_ENV=%s',
    async (nodeEnv) => {
      if (nodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = nodeEnv;
      }
      const dbStub = makeDbStub();
      const { createDefaultAdmin } = await loadLocal(dbStub);

      await createDefaultAdmin();

      expect(dbStub.createUser).toHaveBeenCalledTimes(1);
      const [username, password, email, isAdmin, oidcId, mustChangePassword] =
        dbStub.createUser.mock.calls[0];
      expect(username).toBe('admin');
      expect(password).not.toBe('admin');
      expect(password.length).toBeGreaterThanOrEqual(20);
      expect(email).toBe('admin@place.com');
      expect(isAdmin).toBe(true);
      expect(oidcId).toBe('');
      expect(mustChangePassword).toBe(true);
      expect(dbStub.createUser).not.toHaveBeenCalledWith(
        'user',
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
      );
      // The generated password is shown once so the operator can sign in.
      expect(logSpy.mock.calls.flat().join('\n')).toContain(password);
    },
  );

  it('generates a different admin password on every bootstrap', async () => {
    process.env.NODE_ENV = 'production';
    const first = makeDbStub();
    await (await loadLocal(first)).createDefaultAdmin();
    vi.resetModules();
    const second = makeDbStub();
    await (await loadLocal(second)).createDefaultAdmin();

    expect(first.createUser.mock.calls[0][1]).not.toBe(second.createUser.mock.calls[0][1]);
  });

  it('uses GIT_PROXY_ADMIN_PASSWORD for the bootstrap admin and does not log it', async () => {
    process.env.NODE_ENV = 'production';
    process.env.GIT_PROXY_ADMIN_PASSWORD = 'operator-chosen-pass';
    const dbStub = makeDbStub();
    const { createDefaultAdmin } = await loadLocal(dbStub);

    await createDefaultAdmin();

    expect(dbStub.createUser).toHaveBeenCalledWith(
      'admin',
      'operator-chosen-pass',
      'admin@place.com',
      true,
      '',
      true,
    );
    expect(logSpy.mock.calls.flat().join('\n')).not.toContain('operator-chosen-pass');
  });

  it.each(['admin', 'short', ' '.repeat(10)])(
    'rejects a weak or published GIT_PROXY_ADMIN_PASSWORD (%s)',
    async (weakPassword) => {
      process.env.NODE_ENV = 'production';
      process.env.GIT_PROXY_ADMIN_PASSWORD = weakPassword;
      const dbStub = makeDbStub();
      const { createDefaultAdmin } = await loadLocal(dbStub);

      await expect(createDefaultAdmin()).rejects.toThrow(/GIT_PROXY_ADMIN_PASSWORD/);
      expect(dbStub.createUser).not.toHaveBeenCalled();
    },
  );

  it('does not recreate or change an existing admin with a non-default password', async () => {
    process.env.NODE_ENV = 'production';
    const dbStub = makeDbStub({
      admin: { username: 'admin', password: await bcrypt.hash('a-real-password', 4) },
    });
    const { createDefaultAdmin } = await loadLocal(dbStub);

    await createDefaultAdmin();

    expect(dbStub.createUser).not.toHaveBeenCalled();
    expect(dbStub.updateUser).not.toHaveBeenCalled();
  });

  it('rotates published default passwords left by earlier releases and logs the reset', async () => {
    process.env.NODE_ENV = 'production';
    const dbStub = makeDbStub({
      admin: { username: 'admin', password: await bcrypt.hash('admin', 4) },
      user: { username: 'user', password: await bcrypt.hash('user', 4) },
    });
    const { createDefaultAdmin } = await loadLocal(dbStub);

    await createDefaultAdmin();

    expect(dbStub.createUser).not.toHaveBeenCalled();
    expect(dbStub.updateUser).toHaveBeenCalledTimes(2);
    for (const [update] of dbStub.updateUser.mock.calls) {
      expect(update.mustChangePassword).toBe(true);
      expect(await bcrypt.compare(update.username, update.password)).toBe(false);
    }
    const warnings = warnSpy.mock.calls.flat().join('\n');
    expect(warnings).toContain('account "admin" still had its published default password');
    expect(warnings).toContain('account "user" still had its published default password');
  });

  it.each(['test', 'development'])(
    'creates the documented admin and user accounts when NODE_ENV=%s',
    async (nodeEnv) => {
      process.env.NODE_ENV = nodeEnv;
      const dbStub = makeDbStub();
      const { createDefaultAdmin } = await loadLocal(dbStub);

      await createDefaultAdmin();

      expect(dbStub.createUser).toHaveBeenCalledWith(
        'admin',
        'admin',
        'admin@place.com',
        true,
        '',
        false,
      );
      expect(dbStub.createUser).toHaveBeenCalledWith(
        'user',
        'user',
        'user@place.com',
        false,
        '',
        false,
      );
    },
  );
});

describe('local auth login hardening', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  let verifyCallback:
    | ((
        username: string,
        password: string,
        done: (err: unknown, user?: unknown, info?: unknown) => void,
      ) => Promise<void>)
    | undefined;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  const configureWithUser = async (storedPassword: string) => {
    const dbStub = makeDbStub({
      admin: {
        username: 'admin',
        password: await bcrypt.hash(storedPassword, 4),
        email: 'admin@place.com',
        scmIdentities: {},
        admin: true,
        mustChangePassword: false,
      },
    });
    vi.doMock('../../../src/db', () => dbStub);
    vi.doMock('passport-local', () => ({
      Strategy: class {
        constructor(
          callback: (
            username: string,
            password: string,
            done: (err: unknown, user?: unknown, info?: unknown) => void,
          ) => Promise<void>,
        ) {
          verifyCallback = callback;
        }
      },
    }));

    const { configure } = await import('../../../src/service/passport/local');
    await configure({ use: vi.fn(), serializeUser: vi.fn(), deserializeUser: vi.fn() } as any);
    expect(verifyCallback).toBeDefined();
    return dbStub;
  };

  beforeEach(() => {
    vi.resetModules();
    verifyCallback = undefined;
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.resetModules();
    process.env.NODE_ENV = originalNodeEnv;
  });

  it('rejects the published admin/admin credentials outside development/test and logs it', async () => {
    process.env.NODE_ENV = 'production';
    await configureWithUser('admin');

    const done = vi.fn();
    await verifyCallback!('admin', 'admin', done);

    expect(done).toHaveBeenCalledWith(null, undefined, { message: 'Incorrect password.' });
    expect(warnSpy.mock.calls.flat().join('\n')).toContain(
      'rejected login with a published default password, username=admin',
    );
  });

  it('accepts a correct non-default password outside development/test', async () => {
    process.env.NODE_ENV = 'production';
    await configureWithUser('a-real-password');

    const done = vi.fn();
    await verifyCallback!('admin', 'a-real-password', done);

    const [err, user, info] = done.mock.calls[0];
    expect(err).toBeNull();
    expect(info).toBeUndefined();
    expect((user as { username: string }).username).toBe('admin');
  });

  it('rejects an incorrect password', async () => {
    process.env.NODE_ENV = 'production';
    await configureWithUser('a-real-password');

    const done = vi.fn();
    await verifyCallback!('admin', 'wrong-password', done);

    expect(done).toHaveBeenCalledWith(null, undefined, { message: 'Incorrect password.' });
  });

  it('still accepts admin/admin in the test environment', async () => {
    process.env.NODE_ENV = 'test';
    await configureWithUser('admin');

    const done = vi.fn();
    await verifyCallback!('admin', 'admin', done);

    expect((done.mock.calls[0][1] as { username: string }).username).toBe('admin');
  });
});

describe('local auth session deserialization', () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  const configureWithUser = async (user: unknown) => {
    vi.resetModules();
    let deserialize:
      ((username: string, done: (err: unknown, user?: unknown) => void) => unknown) | undefined;
    const dbStub = {
      findUser: vi.fn().mockResolvedValue(user),
      createUser: vi.fn(),
      updateUser: vi.fn(),
    };
    const passportStub = {
      use: vi.fn(),
      serializeUser: vi.fn(),
      deserializeUser: vi.fn((fn) => {
        deserialize = fn;
      }),
    };
    vi.doMock('../../../src/db', () => dbStub);
    const { configure } = await import('../../../src/service/passport/local');
    await configure(passportStub as any);
    expect(deserialize).toBeDefined();
    const done = vi.fn();
    await deserialize!('alice', done);
    return { done, dbStub };
  };

  it('restores the session user without the password hash', async () => {
    const { done, dbStub } = await configureWithUser({
      username: 'alice',
      password: '$2a$10$hashed',
      email: 'alice@example.com',
      admin: false,
    });

    expect(dbStub.findUser).toHaveBeenCalledWith('alice');
    expect(done).toHaveBeenCalledWith(null, {
      username: 'alice',
      email: 'alice@example.com',
      admin: false,
    });
    expect(done.mock.calls[0][1]).not.toHaveProperty('password');
  });

  it('returns no user when the account no longer exists', async () => {
    const { done } = await configureWithUser(null);
    expect(done).toHaveBeenCalledWith(null, null);
  });
});
