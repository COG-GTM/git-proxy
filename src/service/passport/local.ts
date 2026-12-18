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

import bcrypt from 'bcryptjs';
import { randomBytes } from 'crypto';
import { IVerifyOptions, Strategy as LocalStrategy } from 'passport-local';
import type { PassportStatic } from 'passport';
import * as db from '../../db';
import { serverConfig } from '../../config/env';
import type { DefaultLocalUser } from './types';
export const type = 'local';

const BOOTSTRAP_ADMIN_MIN_PASSWORD_LENGTH = 8;

// Publicly documented credentials: only seeded in development/test, rejected everywhere else.
const DEV_LOCAL_USERS: DefaultLocalUser[] = [
  {
    username: 'admin',
    password: 'admin',
    email: 'admin@place.com',
    admin: true,
  },
  {
    username: 'user',
    password: 'user',
    email: 'user@place.com',
    admin: false,
  },
];

const BOOTSTRAP_ADMIN = DEV_LOCAL_USERS[0];

export const isDevOrTestEnvironment = (): boolean =>
  process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test';

const isKnownDefaultCredentialAttempt = (username: string, password: string): boolean =>
  DEV_LOCAL_USERS.some(
    (defaultUser) =>
      defaultUser.username.toLowerCase() === username.toLowerCase() &&
      defaultUser.password === password,
  );

const generatePassword = (): string => randomBytes(18).toString('base64url');

/**
 * Resolve the password for the bootstrap admin account: GIT_PROXY_ADMIN_PASSWORD when set,
 * otherwise a random one that is printed once to the service log.
 * @return {{ password: string, generated: boolean }} the password and whether it was generated
 */
const resolveBootstrapAdminPassword = (): { password: string; generated: boolean } => {
  const configured = serverConfig.GIT_PROXY_ADMIN_PASSWORD;
  if (configured === undefined || configured === '') {
    return { password: generatePassword(), generated: true };
  }
  if (
    configured.trim().length < BOOTSTRAP_ADMIN_MIN_PASSWORD_LENGTH ||
    isKnownDefaultCredentialAttempt(BOOTSTRAP_ADMIN.username, configured)
  ) {
    throw new Error(
      `GIT_PROXY_ADMIN_PASSWORD must be at least ${BOOTSTRAP_ADMIN_MIN_PASSWORD_LENGTH} characters and must not be a published default password`,
    );
  }
  return { password: configured, generated: false };
};

const logBootstrapAdminPassword = (password: string, generated: boolean) => {
  if (!generated) {
    console.log(
      `Bootstrap admin account "${BOOTSTRAP_ADMIN.username}" uses the password from GIT_PROXY_ADMIN_PASSWORD and must change it on first login.`,
    );
    return;
  }
  console.log(
    [
      '='.repeat(72),
      `Generated bootstrap password for the "${BOOTSTRAP_ADMIN.username}" account: ${password}`,
      'It is shown only once and must be changed on first login.',
      'Set GIT_PROXY_ADMIN_PASSWORD to choose it yourself.',
      '='.repeat(72),
    ].join('\n'),
  );
};

// Dynamic import to always get the current db module instance
// This is necessary for test environments where modules may be reset
const getDb = () => import('../../db/index.js');

export const configure = async (passport: PassportStatic): Promise<PassportStatic> => {
  passport.use(
    new LocalStrategy(
      async (
        username: string,
        password: string,
        done: (err: unknown, user?: Partial<db.User>, info?: IVerifyOptions) => void,
      ) => {
        try {
          const dbModule = await getDb();
          const user = await dbModule.findUser(username);
          if (!user) {
            return done(null, undefined, { message: 'Incorrect username.' });
          }

          if (!isDevOrTestEnvironment() && isKnownDefaultCredentialAttempt(username, password)) {
            console.warn(
              `service.passport.local: rejected login with a published default password, username=${user.username}`,
            );
            return done(null, undefined, { message: 'Incorrect password.' });
          }

          const passwordCorrect = await bcrypt.compare(password, user.password ?? '');
          if (!passwordCorrect) {
            return done(null, undefined, { message: 'Incorrect password.' });
          }

          return done(null, user);
        } catch (error: unknown) {
          return done(error);
        }
      },
    ),
  );

  passport.serializeUser((user: Partial<db.User>, done) => {
    done(null, user.username);
  });

  passport.deserializeUser(async (username: string, done) => {
    try {
      const dbModule = await getDb();
      const user = await dbModule.findUser(username);
      if (!user) return done(null, user);
      // The session user is exposed to every request handler; keep the password hash out of it.
      const { password: _password, ...sessionUser } = user;
      done(null, sessionUser);
    } catch (error: unknown) {
      done(error, null);
    }
  });

  return passport;
};

/**
 * Replace a published default password left over from an earlier release with an unpublished one.
 * The admin account gets the bootstrap password; other accounts get a random password that is
 * not shown, so an administrator has to set a new one.
 */
const rotateLegacyDefaultPassword = async (defaultUser: DefaultLocalUser) => {
  const user = await db.findUser(defaultUser.username);
  if (!user?.password || !(await bcrypt.compare(defaultUser.password, user.password))) {
    return;
  }

  const isBootstrapAdmin = defaultUser.username === BOOTSTRAP_ADMIN.username;
  const { password, generated } = isBootstrapAdmin
    ? resolveBootstrapAdminPassword()
    : { password: generatePassword(), generated: false };

  await db.updateUser({
    username: user.username,
    password: await bcrypt.hash(password, 10),
    mustChangePassword: true,
  });
  console.warn(
    `service.passport.local: account "${user.username}" still had its published default password; it has been replaced and must be changed on next login.`,
  );
  if (isBootstrapAdmin) {
    logBootstrapAdminPassword(password, generated);
  }
};

/**
 * Seed local accounts. In development and test the documented admin/admin and user/user accounts
 * are created. Elsewhere only the admin account is created, with GIT_PROXY_ADMIN_PASSWORD or a
 * random password, and it must be changed on first login.
 */
export const createDefaultAdmin = async () => {
  if (isDevOrTestEnvironment()) {
    for (const u of DEV_LOCAL_USERS) {
      const user = await db.findUser(u.username);
      if (!user) {
        await db.createUser(u.username, u.password, u.email, u.admin, '', false);
      }
    }
    return;
  }

  for (const u of DEV_LOCAL_USERS) {
    await rotateLegacyDefaultPassword(u);
  }

  const admin = await db.findUser(BOOTSTRAP_ADMIN.username);
  if (admin) {
    return;
  }

  const { password, generated } = resolveBootstrapAdminPassword();
  await db.createUser(
    BOOTSTRAP_ADMIN.username,
    password,
    BOOTSTRAP_ADMIN.email,
    BOOTSTRAP_ADMIN.admin,
    '',
    true,
  );
  logBootstrapAdminPassword(password, generated);
};
