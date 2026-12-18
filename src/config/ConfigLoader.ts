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

import * as fs from 'fs';
import * as path from 'path';
import axios from 'axios';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import envPaths from 'env-paths';
import { GitProxyConfig } from './generated/config';
import { Configuration, ConfigurationSource, FileSource, HttpSource, GitSource } from './types';
import { loadConfig, validateConfig } from './validators';
import { getErrorMessage, handleErrorAndLog } from '../utils/errors';
import { redactUrlCredentials } from '../utils/redact';

const execFileAsync = promisify(execFile);

// Stops git from following an https:// redirect to plaintext http://.
export const NO_PLAINTEXT_HTTP = ['-c', 'protocol.http.allow=never'];

// Add path validation helper
function isValidPath(filePath: string): boolean {
  if (!filePath || typeof filePath !== 'string') return false;

  // Check for null bytes and other control characters
  if (/[\0]/.test(filePath)) return false;

  try {
    path.resolve(filePath);
    return true;
  } catch (error: unknown) {
    return false;
  }
}

// Add URL validation helper
function isValidGitUrl(url: string): boolean {
  // Allow https:// or ssh:// URLs, and scp-style URLs (user@host:path).
  // Unauthenticated, unencrypted git:// is rejected.
  const validUrlPattern = /^(https:\/\/|ssh:\/\/|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}:)/;
  return typeof url === 'string' && validUrlPattern.test(url);
}

function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * The private key path is interpolated into GIT_SSH_COMMAND, which git runs
 * through a shell, so only allow absolute paths made of plain path characters.
 */
function isValidPrivateKeyPath(keyPath: unknown): keyPath is string {
  return (
    typeof keyPath === 'string' &&
    path.isAbsolute(keyPath) &&
    /^[A-Za-z0-9._\-/\\:]+$/.test(keyPath)
  );
}

/** Cache directory name for a Git source; hashed so credentials in the URL never reach disk paths or logs. */
function gitCacheDirName(repository: string): string {
  return createHash('sha256').update(repository).digest('hex');
}

// Earlier versions named the cache dir after the base64 URL, which embeds any credentials.
function legacyGitCacheDirName(repository: string): string {
  return Buffer.from(repository)
    .toString('base64')
    .replace(/[^a-zA-Z0-9]/g, '_');
}

async function removeLegacyGitCacheDir(cacheRoot: string, repository: string): Promise<void> {
  const legacyName = legacyGitCacheDirName(repository);
  // Names past the usual 255-byte filename limit could never have been created.
  if (legacyName.length > 255) return;
  const legacyDir = path.join(cacheRoot, legacyName);
  if (path.dirname(legacyDir) !== cacheRoot) return;
  try {
    await fs.promises.rm(legacyDir, { recursive: true, force: true });
  } catch {
    // Best effort: the error text would include the credential-bearing legacy path.
    console.warn('Could not remove a legacy git configuration cache directory');
  }
}

// Keys a loaded (file/HTTP/Git) configuration source may never set: only the
// local startup configuration decides where configuration comes from.
const ALWAYS_PROTECTED_REMOTE_KEYS = ['configurationSources'] as const;
// Keys that load and run code in the GitProxy process; ignored in loaded
// sources unless configurationSources.allowRemoteCodeLoading is true.
const CODE_LOADING_REMOTE_KEYS = ['plugins', 'eventHandlers'] as const;

type RemoteConfiguration = Omit<GitProxyConfig, 'configurationSources'>;

function stripProtectedRemoteKeys(
  config: GitProxyConfig,
  sourceType: string,
  allowRemoteCodeLoading = false,
): RemoteConfiguration {
  const protectedKeys: readonly string[] = allowRemoteCodeLoading
    ? ALWAYS_PROTECTED_REMOTE_KEYS
    : [...ALWAYS_PROTECTED_REMOTE_KEYS, ...CODE_LOADING_REMOTE_KEYS];
  const sanitized: Record<string, unknown> = { ...config };
  for (const key of protectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(sanitized, key)) continue;
    // The config parser adds omitted optional keys as undefined; only warn on real values.
    const wasSet = sanitized[key] !== undefined;
    delete sanitized[key];
    if (wasSet) {
      console.warn(
        `Ignoring "${key}" from ${sourceType} configuration source: it can only be set in the local configuration`,
      );
    }
  }
  return sanitized as RemoteConfiguration;
}

function throwRedacted(error: unknown, message: string): never {
  const safeMessage = redactUrlCredentials(message);
  console.error(safeMessage);
  throw new Error(`${safeMessage}: ${redactUrlCredentials(getErrorMessage(error))}`);
}

// Add branch name validation helper
function isValidBranchName(branch: string): boolean {
  if (typeof branch !== 'string') return false;

  // Check for consecutive dots
  if (branch.includes('..')) return false;

  // Check other branch name rules
  // Branch names can contain alphanumeric, -, _, /, and .
  // Cannot start with - or .
  // Cannot contain consecutive dots
  // Cannot contain control characters or spaces
  const validBranchPattern = /^[a-zA-Z0-9][a-zA-Z0-9_/.-]*$/;
  return validBranchPattern.test(branch);
}

export class ConfigLoader extends EventEmitter {
  private config: Configuration;
  private reloadTimer: NodeJS.Timeout | null;
  private isReloading: boolean;
  private cacheDir: string | null;

  constructor(initialConfig: Configuration) {
    super();
    this.config = initialConfig;
    this.reloadTimer = null;
    this.isReloading = false;
    this.cacheDir = null;
  }

  get cacheDirPath(): string | null {
    return this.cacheDir;
  }

  async initialize(): Promise<boolean> {
    // Get cache directory path
    const paths = envPaths('git-proxy');
    this.cacheDir = paths.cache;

    // Create cache directory if it doesn't exist
    if (!fs.existsSync(this.cacheDir)) {
      try {
        fs.mkdirSync(this.cacheDir, { recursive: true });
        console.log(`Created cache directory at ${this.cacheDir}`);
        return true;
      } catch (error: unknown) {
        handleErrorAndLog(error, 'Failed to create cache directory');
        return false;
      }
    }
    console.log(`Using cache directory at ${this.cacheDir}`);
    return true;
  }

  async start(): Promise<void> {
    const { configurationSources } = this.config;
    if (!configurationSources?.enabled) {
      console.log('Configuration sources are disabled');
      return;
    }

    console.log('Configuration sources are enabled');
    console.log(
      `Sources: ${JSON.stringify(configurationSources.sources.filter((s: ConfigurationSource) => s.enabled).map((s: ConfigurationSource) => s.type))}`,
    );

    // Clear any existing interval before starting a new one
    if (this.reloadTimer) {
      clearInterval(this.reloadTimer);
      this.reloadTimer = null;
    }

    // Start periodic reload if interval is set
    if (configurationSources.reloadIntervalSeconds > 0) {
      console.log(
        `Setting reload interval to ${configurationSources.reloadIntervalSeconds} seconds`,
      );
      this.reloadTimer = setInterval(
        () => this.reloadConfiguration(),
        configurationSources.reloadIntervalSeconds * 1000,
      );
    }

    // Do initial load
    await this.reloadConfiguration();
  }

  stop(): void {
    if (this.reloadTimer) {
      clearInterval(this.reloadTimer);
      this.reloadTimer = null;
    }
  }

  async reloadConfiguration(): Promise<void> {
    if (this.isReloading) {
      console.log('Configuration reload already in progress, skipping');
      return;
    }
    this.isReloading = true;
    console.log('Starting configuration reload');

    try {
      const { configurationSources } = this.config;
      if (!configurationSources?.enabled) {
        console.log('Configuration sources are disabled, skipping reload');
        return;
      }

      const enabledSources = configurationSources.sources.filter(
        (source: ConfigurationSource) => source.enabled,
      );
      const allowRemoteCodeLoading = configurationSources.allowRemoteCodeLoading === true;
      console.log(`Found ${enabledSources.length} enabled configuration sources`);

      const loadedConfigs = await Promise.all(
        enabledSources.map(async (source: ConfigurationSource) => {
          try {
            console.log(`Loading configuration from ${source.type} source`);
            const loaded = await this.loadFromSource(source);
            return stripProtectedRemoteKeys(loaded, source.type, allowRemoteCodeLoading);
          } catch (error: unknown) {
            handleErrorAndLog(error, `Error loading from ${source.type} source`);
            return null;
          }
        }),
      );

      // Filter out null results from failed loads
      const nonNullConfigs = loadedConfigs.filter(
        (config): config is RemoteConfiguration => config !== null,
      );

      if (nonNullConfigs.length === 0) {
        console.log('All loaded configurations are empty, skipping reload');
        return;
      }

      // Use merge strategy based on configuration
      const shouldMerge = configurationSources.merge ?? true; // Default to true for backward compatibility
      console.log(`Using ${shouldMerge ? 'merge' : 'override'} strategy for configuration`);

      const newConfig = shouldMerge
        ? nonNullConfigs.reduce<Configuration>(
            (acc, curr) => {
              return this.deepMerge(acc, curr) as Configuration;
            },
            { ...this.config },
          )
        : ({ ...this.config, ...nonNullConfigs[nonNullConfigs.length - 1] } as Configuration); // Use last config for override

      if (!validateConfig(newConfig)) {
        console.error('Invalid configuration, skipping reload');
        return;
      }

      // Emit change event if config changed and is valid
      if (JSON.stringify(newConfig) !== JSON.stringify(this.config)) {
        console.log('Configuration has changed, updating and emitting change event');
        this.config = newConfig;
        this.emit('configurationChanged', this.config);
      } else {
        console.log('Configuration has not changed, no update needed');
      }
    } catch (error: unknown) {
      handleErrorAndLog(error, 'Error reloading configuration');
      this.emit('configurationError', error);
    } finally {
      this.isReloading = false;
    }
  }

  async loadFromSource(source: ConfigurationSource): Promise<GitProxyConfig> {
    let exhaustiveCheck: never;
    switch (source.type) {
      case 'file':
        return this.loadFromFile(source as FileSource);
      case 'http':
        return this.loadFromHttp(source as HttpSource);
      case 'git':
        return this.loadFromGit(source as GitSource);
      default:
        exhaustiveCheck = source;
        throw new Error(`Unsupported configuration source type: ${exhaustiveCheck}`);
    }
  }

  async loadFromFile(source: FileSource): Promise<GitProxyConfig> {
    const configPath = path.resolve(process.cwd(), source.path);
    if (!isValidPath(configPath)) {
      throw new Error('Invalid configuration file path');
    }
    console.log(`Loading configuration from file: ${configPath}`);
    return loadConfig(`file: ${configPath}`, async () => fs.promises.readFile(configPath, 'utf8'));
  }

  async loadFromHttp(source: HttpSource): Promise<GitProxyConfig> {
    if (!source.url || !isHttpsUrl(source.url)) {
      throw new Error('HTTP configuration sources must use an https:// URL');
    }
    const safeUrl = redactUrlCredentials(source.url);
    console.log(`Loading configuration from HTTP: ${safeUrl}`);
    const headers = {
      ...source.headers,
      ...(source.auth?.type === 'bearer' ? { Authorization: `Bearer ${source.auth.token}` } : {}),
    };

    return loadConfig(`HTTP: ${safeUrl}`, async () => {
      const response = await axios.get(source.url, {
        headers,
        beforeRedirect: (options) => {
          if (options.protocol !== 'https:') {
            throw new Error('HTTP configuration source redirected to a non-https URL');
          }
        },
      });
      return typeof response.data === 'string' ? response.data : JSON.stringify(response.data);
    });
  }

  async loadFromGit(source: GitSource): Promise<GitProxyConfig> {
    // Validate inputs
    if (!source.repository || !isValidGitUrl(source.repository)) {
      throw new Error('Invalid repository URL format');
    }
    const safeRepository = redactUrlCredentials(source.repository);
    console.log(`Loading configuration from Git: ${safeRepository}`);
    if (source.auth?.type === 'ssh' && !isValidPrivateKeyPath(source.auth.privateKeyPath)) {
      throw new Error(
        'Invalid ssh privateKeyPath: must be an absolute path without whitespace, quotes or shell metacharacters',
      );
    }
    if (source.branch && !isValidBranchName(source.branch)) {
      throw new Error('Invalid branch name format');
    }

    // Use OS-specific cache directory
    const paths = envPaths('git-proxy', { suffix: '' });
    const tempDir = path.join(paths.cache, 'git-config-cache');

    if (!isValidPath(tempDir)) {
      throw new Error('Invalid temporary directory path');
    }

    console.log(`Creating git cache directory at ${tempDir}`);
    await fs.promises.mkdir(tempDir, { recursive: true });

    // Create a safe directory name from the repository URL
    const repoDir = path.join(tempDir, gitCacheDirName(source.repository));
    await removeLegacyGitCacheDir(tempDir, source.repository);

    if (!isValidPath(repoDir)) {
      throw new Error('Invalid repository directory path');
    }

    console.log(`Using repository directory: ${repoDir}`);

    const gitEnv = {
      ...process.env,
      // dont wait for credentials; the command should be sufficiently authed
      // https://git-scm.com/docs/git#Documentation/git.txt-codeGITTERMINALPROMPTcode
      GIT_TERMINAL_PROMPT: 'false',
      ...(source.auth?.type === 'ssh'
        ? {
            GIT_SSH_COMMAND: `ssh -i '${source.auth.privateKeyPath}'`,
          }
        : {}),
    };
    const gitOptions = { cwd: repoDir, env: gitEnv };

    if (!fs.existsSync(repoDir)) {
      console.log(`Cloning repository ${safeRepository} to ${repoDir}`);
      const execOptions = {
        cwd: process.cwd(),
        env: gitEnv,
      };

      try {
        await execFileAsync(
          'git',
          [...NO_PLAINTEXT_HTTP, 'clone', source.repository, repoDir],
          execOptions,
        );
        console.log('Repository cloned successfully');
      } catch (error: unknown) {
        throwRedacted(error, 'Failed to clone repository');
      }
    } else {
      console.log(`Fetching latest changes from ${safeRepository}`);
      try {
        await execFileAsync(
          'git',
          [...NO_PLAINTEXT_HTTP, 'fetch', '--prune', 'origin'],
          gitOptions,
        );
        console.log('Repository fetched successfully');
      } catch (error: unknown) {
        throwRedacted(error, 'Failed to fetch repository');
      }
    }

    let branch = source.branch;
    if (!branch) {
      try {
        await execFileAsync(
          'git',
          [...NO_PLAINTEXT_HTTP, 'remote', 'set-head', 'origin', '--auto'],
          gitOptions,
        );
        const { stdout } = await execFileAsync(
          'git',
          ['symbolic-ref', 'refs/remotes/origin/HEAD'],
          gitOptions,
        );
        branch = stdout.trim().slice('refs/remotes/origin/'.length);
      } catch (error: unknown) {
        return throwRedacted(error, 'Failed to resolve repository default branch');
      }
    }

    console.log(`Checking out branch: ${branch}`);
    try {
      await execFileAsync('git', ['checkout', '-f', '-B', branch, `origin/${branch}`], gitOptions);
      console.log(`Branch ${branch} checked out successfully`);
    } catch (error: unknown) {
      throwRedacted(error, `Failed to checkout branch ${branch}`);
    }

    // Read and parse config file
    const configPath = path.join(repoDir, source.path);
    if (!isValidPath(configPath)) {
      throw new Error('Invalid configuration file path in repository');
    }

    console.log(`Reading configuration file: ${configPath}`);
    if (!fs.existsSync(configPath)) {
      throw new Error(`Configuration file not found at ${configPath}`);
    }

    return loadConfig(`git: ${configPath}`, async () => fs.promises.readFile(configPath, 'utf8'));
  }

  deepMerge(target: Record<string, any>, source: Record<string, any>): Record<string, any> {
    const output = { ...target };
    if (isObject(target) && isObject(source)) {
      Object.keys(source).forEach((key) => {
        if (isObject(source[key])) {
          if (!(key in target)) {
            Object.assign(output, { [key]: source[key] });
          } else {
            output[key] = this.deepMerge(target[key], source[key]);
          }
        } else {
          Object.assign(output, { [key]: source[key] });
        }
      });
    }
    return output;
  }
}

// Helper function to check if a value is an object
function isObject(item: unknown): item is Record<string, any> {
  return item !== null && typeof item === 'object' && !Array.isArray(item);
}

export default ConfigLoader;
export {
  isValidGitUrl,
  isValidPath,
  isValidBranchName,
  isValidPrivateKeyPath,
  gitCacheDirName,
  legacyGitCacheDirName,
  removeLegacyGitCacheDir,
  stripProtectedRemoteKeys,
};
