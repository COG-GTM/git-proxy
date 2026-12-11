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
import crypto from 'crypto';
import { IVerifyOptions, Strategy as LocalStrategy } from 'passport-local';
import type { PassportStatic } from 'passport';
import * as db from '../../db';

export const type = 'local';

// Dynamic import to always get the current db module instance
// This is necessary for test environments where modules may be reset
const getDb = () => import('../../db');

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
      done(null, user);
    } catch (error: unknown) {
      done(error, null);
    }
  });

  return passport;
};

export const INITIAL_ADMIN_USERNAME = 'admin';
export const ADMIN_PASSWORD_ENV = 'GIT_PROXY_ADMIN_PASSWORD';
export const MIN_PASSWORD_LENGTH = 8;
// bcrypt ignores input beyond 72 bytes.
export const MAX_PASSWORD_BYTES = 72;

// Credentials seeded by earlier releases; still checked so existing installs are warned.
const LEGACY_DEFAULT_CREDENTIALS = [
  { username: 'admin', password: 'admin' },
  { username: 'user', password: 'user' },
];

/**
 * Create the initial admin account if no admin exists yet.
 *
 * The password is read from GIT_PROXY_ADMIN_PASSWORD or, when unset, randomly
 * generated and printed once. No fixed password is ever seeded.
 */
export const createDefaultAdmin = async () => {
  // Directory (AD/OIDC) admins have no local password and cannot sign in with local auth.
  // getUsers omits password hashes on some backends, so look each admin up with findUser.
  let hasLocalAdmin = false;
  for (const admin of await db.getUsers({ admin: true })) {
    if ((await db.findUser(admin.username))?.password) {
      hasLocalAdmin = true;
      break;
    }
  }
  if (!hasLocalAdmin && !(await db.findUser(INITIAL_ADMIN_USERNAME))) {
    const envPassword = process.env[ADMIN_PASSWORD_ENV];
    if (envPassword !== undefined && envPassword.length < MIN_PASSWORD_LENGTH) {
      throw new Error(
        `${ADMIN_PASSWORD_ENV} must be at least ${MIN_PASSWORD_LENGTH} characters long`,
      );
    }
    if (envPassword !== undefined && Buffer.byteLength(envPassword, 'utf8') > MAX_PASSWORD_BYTES) {
      throw new Error(`${ADMIN_PASSWORD_ENV} must be at most ${MAX_PASSWORD_BYTES} bytes long`);
    }
    const password = envPassword ?? crypto.randomBytes(18).toString('base64url');
    await db.createUser(INITIAL_ADMIN_USERNAME, password, 'admin@place.com', 'none', true);
    if (envPassword) {
      console.log(
        `Created initial admin user "${INITIAL_ADMIN_USERNAME}" with the password from ${ADMIN_PASSWORD_ENV}`,
      );
    } else {
      console.log(
        `Created initial admin user "${INITIAL_ADMIN_USERNAME}" with generated password: ${password}\n` +
          'This password is shown only once. Change it with POST /api/auth/change-password.',
      );
    }
  }

  for (const { username, password } of LEGACY_DEFAULT_CREDENTIALS) {
    const user = await db.findUser(username);
    if (user?.password && (await bcrypt.compare(password, user.password))) {
      console.warn(
        `WARNING: user "${username}" still uses its well-known default password. ` +
          'Change it with POST /api/auth/change-password or delete the account.',
      );
    }
  }
};
