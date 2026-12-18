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

import { describe, it, expect } from 'vitest';
import { redactUrlCredentials } from '../src/utils/redact';

describe('redactUrlCredentials', () => {
  it('redacts userinfo from URLs', () => {
    expect(redactUrlCredentials('https://user:token@example.com/org/repo.git')).toBe(
      'https://<redacted>@example.com/org/repo.git',
    );
    expect(redactUrlCredentials('ssh://git@example.com/org/repo.git')).toBe(
      'ssh://<redacted>@example.com/org/repo.git',
    );
  });

  it('redacts query strings and fragments, which often carry tokens', () => {
    expect(redactUrlCredentials('https://example.com/config.json?sig=abc&token=xyz')).toBe(
      'https://example.com/config.json?<redacted>',
    );
    expect(redactUrlCredentials('https://example.com/config.json#access_token=xyz')).toBe(
      'https://example.com/config.json?<redacted>',
    );
  });

  it('redacts every URL embedded in command output', () => {
    const output =
      "Command failed: git clone https://u:p4ss@host/r.git /cache\nfatal: unable to access 'https://u:p4ss@host/r.git/': refused";
    const redacted = redactUrlCredentials(output);
    expect(redacted).not.toContain('p4ss');
    expect(redacted).toContain('git clone https://<redacted>@host/r.git /cache');
    expect(redacted).toContain("'https://<redacted>@host/r.git/'");
  });

  it('redacts the whole userinfo when the password contains @', () => {
    const redacted = redactUrlCredentials('https://user:p@ss@example.com/org/repo.git');
    expect(redacted).toBe('https://<redacted>@example.com/org/repo.git');
  });

  it('redacts a query string that follows an apostrophe in the path', () => {
    const redacted = redactUrlCredentials("https://example.com/o'brien/c.json?token=xyz");
    expect(redacted).not.toContain('xyz');
  });

  it('leaves URLs without credentials and plain text unchanged', () => {
    expect(redactUrlCredentials('https://example.com/org/repo.git')).toBe(
      'https://example.com/org/repo.git',
    );
    expect(redactUrlCredentials('git@example.com:org/repo.git')).toBe(
      'git@example.com:org/repo.git',
    );
    expect(redactUrlCredentials('no urls here')).toBe('no urls here');
  });
});
