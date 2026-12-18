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

import { describe, it, beforeEach, afterEach, afterAll, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { getConfigFile } from '../src/config/file';
import {
  ConfigLoader,
  isValidGitUrl,
  isValidPath,
  isValidBranchName,
  isValidPrivateKeyPath,
  gitCacheDirName,
  legacyGitCacheDirName,
  NO_PLAINTEXT_HTTP,
  removeLegacyGitCacheDir,
} from '../src/config/ConfigLoader';
import {
  Configuration,
  ConfigurationSource,
  FileSource,
  GitSource,
  HttpSource,
} from '../src/config/types';
import axios from 'axios';
import os from 'os';
import { DatabaseType } from '../src/config/generated/config';

const execFileAsync = promisify(execFile);

describe('ConfigLoader', () => {
  let configLoader: ConfigLoader;
  let tempDir: string;
  let tempConfigFile: string;

  beforeEach(() => {
    // Create temp directory for test files
    tempDir = fs.mkdtempSync('gitproxy-configloader-test-');
    tempConfigFile = path.join(tempDir, 'test-config.json');
  });

  afterEach(() => {
    // Clean up temp files
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true });
    }
    vi.restoreAllMocks();
    configLoader?.stop();
  });

  afterAll(async () => {
    // reset config to default after all tests have run
    const configFile = getConfigFile();
    console.log(`Restoring config to defaults from file ${configFile}`);
    configLoader = new ConfigLoader({});
    await configLoader.loadFromFile({
      type: 'file',
      enabled: true,
      path: configFile,
    });
  });

  describe('loadFromFile', () => {
    it('should load configuration from file', async () => {
      const testConfig = {
        proxyUrl: 'https://test.com',
        cookieSecret: 'test-secret',
      };
      fs.writeFileSync(tempConfigFile, JSON.stringify(testConfig));

      configLoader = new ConfigLoader({});
      const result = await configLoader.loadFromFile({
        type: 'file',
        enabled: true,
        path: tempConfigFile,
      });

      expect(result).toBeTypeOf('object');
      expect(result.proxyUrl).toBe('https://test.com');
      expect(result.cookieSecret).toBe('test-secret');
    });
  });

  describe('loadFromHttp', () => {
    it('should load configuration from HTTP endpoint', async () => {
      const testConfig = {
        proxyUrl: 'https://test.com',
        cookieSecret: 'test-secret',
      };

      vi.spyOn(axios, 'get').mockResolvedValue({ data: testConfig });

      configLoader = new ConfigLoader({});
      const result = await configLoader.loadFromHttp({
        type: 'http',
        enabled: true,
        url: 'https://config-service/config',
        headers: {},
      });

      expect(result).toBeTypeOf('object');
      expect(result.proxyUrl).toBe('https://test.com');
      expect(result.cookieSecret).toBe('test-secret');
    });

    it('should include bearer token if provided', async () => {
      const axiosStub = vi.spyOn(axios, 'get').mockResolvedValue({ data: {} });

      configLoader = new ConfigLoader({});
      await configLoader.loadFromHttp({
        type: 'http',
        enabled: true,
        url: 'https://config-service/config',
        auth: {
          type: 'bearer',
          token: 'test-token',
        },
      });

      expect(axiosStub).toHaveBeenCalledWith(
        'https://config-service/config',
        expect.objectContaining({ headers: { Authorization: 'Bearer test-token' } }),
      );
    });
  });

  describe('reloadConfiguration', () => {
    it('should emit configurationChanged event when config changes', async () => {
      const initialConfig: Configuration = {
        configurationSources: {
          enabled: true,
          sources: [
            {
              type: 'file',
              enabled: true,
              path: tempConfigFile,
            },
          ],
          reloadIntervalSeconds: 0,
        },
      };

      const newConfig = {
        proxyUrl: 'https://new-test.com',
      };

      fs.writeFileSync(tempConfigFile, JSON.stringify(newConfig));

      configLoader = new ConfigLoader(initialConfig);
      const spy = vi.fn();
      configLoader.on('configurationChanged', spy);

      await configLoader.reloadConfiguration();

      expect(spy).toHaveBeenCalledOnce();
      expect(spy.mock.calls[0][0]).toMatchObject(newConfig);
    });

    it('should not emit event if config has not changed', async () => {
      const testConfig = {
        proxyUrl: 'https://test.com',
      };

      const config: Configuration = {
        configurationSources: {
          enabled: true,
          sources: [
            {
              type: 'file',
              enabled: true,
              path: tempConfigFile,
            },
          ],
          reloadIntervalSeconds: 0,
        },
      };

      fs.writeFileSync(tempConfigFile, JSON.stringify(testConfig));

      configLoader = new ConfigLoader(config);
      const spy = vi.fn();
      configLoader.on('configurationChanged', spy);

      await configLoader.reloadConfiguration(); // First reload should emit
      await configLoader.reloadConfiguration(); // Second reload should not emit since config hasn't changed

      expect(spy).toHaveBeenCalledOnce(); // Should only emit once
    });

    it('should not emit event if configurationSources is disabled', async () => {
      const config: Configuration = {
        configurationSources: {
          enabled: false,
          sources: [],
          reloadIntervalSeconds: 0,
        },
      };

      configLoader = new ConfigLoader(config);
      const spy = vi.fn();
      configLoader.on('configurationChanged', spy);

      await configLoader.reloadConfiguration();

      expect(spy).not.toHaveBeenCalled();
    });

    it('should skip reload and log error when configuration is invalid', async () => {
      const invalidConfig = {
        proxyUrl: 'https://test.com',
        commitConfig: {
          author: {
            email: {
              local: {
                block: '[invalid(regex',
              },
            },
          },
        },
      };

      fs.writeFileSync(tempConfigFile, JSON.stringify(invalidConfig));

      const initialConfig: Configuration = {
        configurationSources: {
          enabled: true,
          sources: [
            {
              type: 'file',
              enabled: true,
              path: tempConfigFile,
            },
          ],
          reloadIntervalSeconds: 0,
        },
      };

      configLoader = new ConfigLoader(initialConfig);

      const changeEventSpy = vi.fn();
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      configLoader.on('configurationChanged', changeEventSpy);

      await configLoader.reloadConfiguration();

      expect(changeEventSpy).not.toHaveBeenCalled();

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        'Invalid regular expression for commitConfig.author.email.local.block: [invalid(regex',
      );

      expect(consoleErrorSpy).toHaveBeenCalledWith('Invalid configuration, skipping reload');

      consoleErrorSpy.mockRestore();
    });

    it('should successfully reload when configuration is valid', async () => {
      const validConfig = {
        proxyUrl: 'https://test.com',
        commitConfig: {
          author: {
            email: {
              local: {
                block: '^admin.*', // Valid regex pattern
              },
            },
          },
          message: {
            block: {
              patterns: ['WIP:', 'TODO'],
            },
          },
        },
      };

      fs.writeFileSync(tempConfigFile, JSON.stringify(validConfig));

      const initialConfig: Configuration = {
        configurationSources: {
          enabled: true,
          sources: [
            {
              type: 'file',
              enabled: true,
              path: tempConfigFile,
            },
          ],
          reloadIntervalSeconds: 0,
        },
      };

      configLoader = new ConfigLoader(initialConfig);

      const changeEventSpy = vi.fn();
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      configLoader.on('configurationChanged', changeEventSpy);

      await configLoader.reloadConfiguration();

      expect(changeEventSpy).toHaveBeenCalledOnce();
      expect(changeEventSpy.mock.calls[0][0]).toMatchObject(validConfig);

      expect(consoleErrorSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('Invalid regular expression'),
      );
      expect(consoleErrorSpy).not.toHaveBeenCalledWith('Invalid configuration, skipping reload');

      consoleErrorSpy.mockRestore();
    });
  });

  describe('initialize', () => {
    it('should initialize cache directory using env-paths', async () => {
      configLoader = new ConfigLoader({});
      await configLoader.initialize();

      // Check that cacheDir is set and is a string
      expect(configLoader.cacheDirPath).toBeTypeOf('string');

      // Check that it contains 'git-proxy' in the path
      expect(configLoader.cacheDirPath).toContain('git-proxy');

      // On macOS, it should be in the Library/Caches directory
      // On Linux, it should be in the ~/.cache directory
      // On Windows, it should be in the AppData/Local directory
      if (process.platform === 'darwin') {
        expect(configLoader.cacheDirPath).toContain('Library/Caches');
      } else if (process.platform === 'linux') {
        expect(configLoader.cacheDirPath).toContain('.cache');
      } else if (process.platform === 'win32') {
        // Windows uses backslash in paths, so check for path components separately
        expect(configLoader.cacheDirPath).toContain('AppData');
        expect(configLoader.cacheDirPath).toContain('Local');
      }
    });

    it('should create cache directory if it does not exist', async () => {
      configLoader = new ConfigLoader({});
      await configLoader.initialize();

      // Check if directory exists
      expect(fs.existsSync(configLoader.cacheDirPath!)).toBe(true);
    });
  });

  describe('start', () => {
    it('should perform initial load on start if configurationSources is enabled', async () => {
      const mockConfig: Configuration = {
        configurationSources: {
          enabled: true,
          sources: [
            {
              type: 'file',
              enabled: true,
              path: tempConfigFile,
            },
          ],
          reloadIntervalSeconds: 0,
        },
      };

      configLoader = new ConfigLoader(mockConfig);
      const spy = vi.spyOn(configLoader, 'reloadConfiguration');
      await configLoader.start();

      expect(spy).toHaveBeenCalledOnce();
    });

    it('should clear an existing reload interval if it exists', async () => {
      const mockConfig: Configuration = {
        configurationSources: {
          enabled: true,
          sources: [
            {
              type: 'file',
              enabled: true,
              path: tempConfigFile,
            },
          ],
          reloadIntervalSeconds: 0,
        },
      };

      configLoader = new ConfigLoader(mockConfig);

      // private property overridden for testing
      configLoader['reloadTimer'] = setInterval(() => {}, 1000);
      await configLoader.start();
      expect(configLoader['reloadTimer']).toBe(null);
    });

    it('should run reloadConfiguration multiple times on short reload interval', async () => {
      const mockConfig: Configuration = {
        configurationSources: {
          enabled: true,
          sources: [
            {
              type: 'file',
              enabled: true,
              path: tempConfigFile,
            },
          ],
          reloadIntervalSeconds: 0.01,
        },
      };

      configLoader = new ConfigLoader(mockConfig);
      const spy = vi.spyOn(configLoader, 'reloadConfiguration');
      await configLoader.start();

      // Make sure the reload interval is triggered
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(spy.mock.calls.length).toBeGreaterThan(1);
    });

    it('should clear the interval when stop is called', async () => {
      const mockConfig: Configuration = {
        configurationSources: {
          enabled: true,
          sources: [
            {
              type: 'file',
              enabled: true,
              path: tempConfigFile,
            },
          ],
          reloadIntervalSeconds: 0,
        },
      };

      configLoader = new ConfigLoader(mockConfig);

      // private property overridden for testing
      configLoader['reloadTimer'] = setInterval(() => {}, 1000);
      expect(configLoader['reloadTimer']).not.toBe(null);
      await configLoader.stop();
      expect(configLoader['reloadTimer']).toBe(null);
    });
  });

  describe('loadRemoteConfig', () => {
    beforeEach(async () => {
      const configFilePath = path.join(__dirname, '..', 'proxy.config.json');
      const config = JSON.parse(fs.readFileSync(configFilePath, 'utf-8'));

      config.configurationSources.enabled = true;
      configLoader = new ConfigLoader(config);
      await configLoader.initialize();
    });

    it('should load configuration from git repository', async function () {
      const source: GitSource = {
        type: 'git',
        repository: 'https://github.com/finos/git-proxy.git',
        path: 'proxy.config.json',
        branch: 'main',
        enabled: true,
      };

      const config = await configLoader.loadFromSource(source);

      // Verify the loaded config has expected structure
      expect(config).toBeTypeOf('object');
      expect(config).toHaveProperty('cookieSecret');
    }, 10000);

    describe('cached git sources', () => {
      let source: GitSource;
      let unpinnedSource: GitSource;
      let remoteDir: string;
      let workDir: string;
      let repoDir: string;
      const postgresSink = {
        type: DatabaseType.Postgres,
        enabled: true,
        connectionString: 'postgresql://localhost/git_proxy_test',
        autoMigrate: false,
        pool: { max: 4 },
      };

      async function commitConfig(cookieSecret: string): Promise<void> {
        const config = { cookieSecret, sink: [postgresSink] } satisfies Configuration;
        fs.writeFileSync(path.join(workDir, source.path), JSON.stringify(config));
        await execFileAsync('git', ['add', source.path], { cwd: workDir });
        await execFileAsync('git', ['commit', '-m', cookieSecret], { cwd: workDir });
      }

      async function updateRemote(): Promise<void> {
        await commitConfig('updated');
        await execFileAsync('git', ['push', 'origin', 'main'], { cwd: workDir });
      }

      async function changeRemoteDefault(branch: string): Promise<void> {
        await execFileAsync('git', ['checkout', '-b', branch], { cwd: workDir });
        await commitConfig('new-default');
        await execFileAsync('git', ['push', 'origin', branch], { cwd: workDir });
        await execFileAsync('git', ['symbolic-ref', 'HEAD', `refs/heads/${branch}`], {
          cwd: remoteDir,
        });
      }

      beforeEach(async () => {
        source = {
          type: 'git',
          repository: `https://example.com/${path.basename(tempDir)}.git`,
          path: 'proxy.config.json',
          branch: 'main',
          enabled: true,
        };
        unpinnedSource = {
          type: 'git',
          repository: source.repository,
          path: source.path,
          enabled: true,
        };
        remoteDir = path.resolve(tempDir, 'remote.git');
        workDir = path.resolve(tempDir, 'work');
        const envPaths = (await import('env-paths')).default;
        const paths = envPaths('git-proxy', { suffix: '' });
        repoDir = path.join(paths.cache, 'git-config-cache', gitCacheDirName(source.repository));

        vi.stubEnv('GIT_CONFIG_COUNT', '4');
        vi.stubEnv('GIT_CONFIG_KEY_0', `url.${remoteDir.replaceAll(path.sep, '/')}.insteadOf`);
        vi.stubEnv('GIT_CONFIG_VALUE_0', source.repository);
        vi.stubEnv('GIT_CONFIG_KEY_1', 'user.name');
        vi.stubEnv('GIT_CONFIG_VALUE_1', 'git-proxy test');
        vi.stubEnv('GIT_CONFIG_KEY_2', 'user.email');
        vi.stubEnv('GIT_CONFIG_VALUE_2', 'test@example.com');
        vi.stubEnv('GIT_CONFIG_KEY_3', 'commit.gpgsign');
        vi.stubEnv('GIT_CONFIG_VALUE_3', 'false');

        await execFileAsync('git', ['init', '--bare', '--initial-branch=main', remoteDir]);
        await execFileAsync('git', ['init', '--initial-branch=main', workDir]);
        await commitConfig('initial');
        await execFileAsync('git', ['remote', 'add', 'origin', remoteDir], { cwd: workDir });
        await execFileAsync('git', ['push', '-u', 'origin', 'main'], { cwd: workDir });
        await execFileAsync('git', ['clone', remoteDir, repoDir]);
      });

      afterEach(() => {
        fs.rmSync(repoDir, { recursive: true, force: true });
        vi.unstubAllEnvs();
      });

      it('loads PostgreSQL settings from a fresh clone', async () => {
        fs.rmSync(repoDir, { recursive: true });

        const config = await configLoader.loadFromSource(source);

        expect(config).toMatchObject({ cookieSecret: 'initial', sink: [postgresSink] });
      });

      it('loads the configured branch when the remote default branch is unborn', async () => {
        fs.rmSync(repoDir, { recursive: true });
        await execFileAsync('git', ['symbolic-ref', 'HEAD', 'refs/heads/unborn'], {
          cwd: remoteDir,
        });

        const config = await configLoader.loadFromSource(source);

        expect(config.cookieSecret).toBe('initial');
      });

      it('loads new commits when the cached HEAD is detached', async () => {
        await updateRemote();
        await execFileAsync('git', ['checkout', '--detach'], { cwd: repoDir });

        const config = await configLoader.loadFromSource(source);

        expect(config.cookieSecret).toBe('updated');
      });

      it('recovers when the cached HEAD is on an unborn branch', async () => {
        await updateRemote();
        await execFileAsync('git', ['symbolic-ref', 'HEAD', 'refs/heads/unborn'], {
          cwd: repoDir,
        });

        const config = await configLoader.loadFromSource(source);

        expect(config.cookieSecret).toBe('updated');
      });

      it('loads new commits from the configured branch', async () => {
        await updateRemote();

        const config = await configLoader.loadFromSource(source);

        expect(config.cookieSecret).toBe('updated');
      });

      it('recovers when the configured branch is force-pushed', async () => {
        await execFileAsync('git', ['checkout', '--orphan', 'replacement'], { cwd: workDir });
        await commitConfig('rewritten');
        await execFileAsync('git', ['push', '--force', 'origin', 'HEAD:main'], { cwd: workDir });

        const config = await configLoader.loadFromSource(source);

        expect(config.cookieSecret).toBe('rewritten');
      });

      it('rejects a deleted remote branch instead of loading its cached config', async () => {
        await execFileAsync('git', ['update-ref', '-d', 'refs/heads/main'], { cwd: remoteDir });

        await expect(configLoader.loadFromSource(source)).rejects.toThrow(
          /Failed to checkout branch main/,
        );
      });

      it('loads new commits from the remote default when no branch is configured', async () => {
        await updateRemote();

        const config = await configLoader.loadFromSource(unpinnedSource);

        expect(config.cookieSecret).toBe('updated');
      });

      it('loads the remote default from a fresh clone when no branch is configured', async () => {
        await changeRemoteDefault('release/config');
        fs.rmSync(repoDir, { recursive: true });

        const config = await configLoader.loadFromSource(unpinnedSource);

        expect(config).toMatchObject({ cookieSecret: 'new-default', sink: [postgresSink] });
      });

      it('recovers an unpinned source when the cached HEAD is detached', async () => {
        await updateRemote();
        await execFileAsync('git', ['checkout', '--detach'], { cwd: repoDir });

        const config = await configLoader.loadFromSource(unpinnedSource);

        expect(config.cookieSecret).toBe('updated');
      });

      it('recovers an unpinned source when the cached HEAD is unborn', async () => {
        await updateRemote();
        await execFileAsync('git', ['symbolic-ref', 'HEAD', 'refs/heads/unborn'], {
          cwd: repoDir,
        });

        const config = await configLoader.loadFromSource(unpinnedSource);

        expect(config.cookieSecret).toBe('updated');
      });

      it.each(['true', 'false'])(
        'recovers a force-pushed remote default with pull.rebase=%s',
        async (rebase) => {
          await execFileAsync('git', ['config', 'pull.rebase', rebase], { cwd: repoDir });
          await execFileAsync('git', ['config', 'pull.ff', 'only'], { cwd: repoDir });
          await execFileAsync('git', ['checkout', '--orphan', 'replacement'], {
            cwd: workDir,
          });
          await commitConfig('rewritten');
          await execFileAsync('git', ['push', '--force', 'origin', 'HEAD:main'], {
            cwd: workDir,
          });

          const config = await configLoader.loadFromSource(unpinnedSource);

          expect(config.cookieSecret).toBe('rewritten');
        },
      );

      it('follows a changed remote default instead of the cached tracking branch', async () => {
        await changeRemoteDefault('release/config');

        const config = await configLoader.loadFromSource(unpinnedSource);

        expect(config.cookieSecret).toBe('new-default');
      });

      it('keeps following the configured branch when the remote default changes', async () => {
        await changeRemoteDefault('release/config');

        const config = await configLoader.loadFromSource(source);

        expect(config.cookieSecret).toBe('initial');
      });

      it('follows a changed remote default after the original branch is deleted', async () => {
        await changeRemoteDefault('release/config');
        await execFileAsync('git', ['update-ref', '-d', 'refs/heads/main'], {
          cwd: remoteDir,
        });

        const config = await configLoader.loadFromSource(unpinnedSource);

        expect(config.cookieSecret).toBe('new-default');
      });

      it('rejects an unresolvable remote default instead of loading cached config', async () => {
        await execFileAsync('git', ['symbolic-ref', 'HEAD', 'refs/heads/missing'], {
          cwd: remoteDir,
        });
        const errorLog = vi.spyOn(console, 'error');

        await expect(configLoader.loadFromSource(unpinnedSource)).rejects.toThrow(
          /Failed to resolve repository default branch/,
        );

        expect(errorLog).toHaveBeenCalledWith('Failed to resolve repository default branch');
      });

      it('rejects an unpinned refresh when the remote cannot be fetched', async () => {
        await execFileAsync('git', ['remote', 'set-url', 'origin', `${remoteDir}.missing`], {
          cwd: repoDir,
        });
        const errorLog = vi.spyOn(console, 'error');

        await expect(configLoader.loadFromSource(unpinnedSource)).rejects.toThrow(
          /Failed to fetch repository/,
        );

        expect(errorLog).toHaveBeenCalledWith('Failed to fetch repository');
      });
    });

    it('should throw error for invalid configuration file path (git)', async () => {
      const source: GitSource = {
        type: 'git',
        repository: 'https://github.com/finos/git-proxy.git',
        path: '\0', // Invalid path
        branch: 'main',
        enabled: true,
      };

      await expect(configLoader.loadFromSource(source)).rejects.toThrow(
        'Invalid configuration file path in repository',
      );
    });

    it('should throw error for invalid configuration file path (file)', async () => {
      const source: FileSource = {
        type: 'file',
        path: '\0', // Invalid path
        enabled: true,
      };

      await expect(configLoader.loadFromSource(source)).rejects.toThrow(
        'Invalid configuration file path',
      );
    });

    it('should load configuration from http', async function () {
      const source: HttpSource = {
        type: 'http',
        url: 'https://raw.githubusercontent.com/finos/git-proxy/refs/heads/main/proxy.config.json',
        enabled: true,
      };

      const config = await configLoader.loadFromSource(source);

      // Verify the loaded config has expected structure
      expect(config).toBeTypeOf('object');
      expect(config).toHaveProperty('cookieSecret');
    }, 10000);

    it('should throw error if repository is invalid', async () => {
      const source: GitSource = {
        type: 'git',
        repository: 'invalid-repository',
        path: 'proxy.config.json',
        branch: 'main',
        enabled: true,
      };

      await expect(configLoader.loadFromSource(source)).rejects.toThrow(
        'Invalid repository URL format',
      );
    });

    it('should throw error if branch name is invalid', async () => {
      const source: GitSource = {
        type: 'git',
        repository: 'https://github.com/finos/git-proxy.git',
        path: 'proxy.config.json',
        branch: '..', // invalid branch pattern
        enabled: true,
      };

      await expect(configLoader.loadFromSource(source)).rejects.toThrow(
        'Invalid branch name format',
      );
    });

    it('should throw error if configuration source is invalid', async () => {
      const source = {
        type: 'invalid', // invalid type
        repository: 'https://github.com/finos/git-proxy.git',
        path: 'proxy.config.json',
        branch: 'main',
        enabled: true,
      };

      await expect(configLoader.loadFromSource(source as ConfigurationSource)).rejects.toThrow(
        /Unsupported configuration source type/,
      );
    });

    it(
      'should throw error if repository is a valid URL but not a git repository',
      { timeout: 30000 },
      async () => {
        const source: ConfigurationSource = {
          type: 'git',
          repository: 'https://github.com/finos/made-up-test-repo.git',
          path: 'proxy.config.json',
          branch: 'main',
          enabled: true,
        };

        // Clean up cached clone of the fake repo so the test works regardless of order
        const envPaths = (await import('env-paths')).default;
        const paths = envPaths('git-proxy', { suffix: '' });
        const repoDir = path.join(
          paths.cache,
          'git-config-cache',
          gitCacheDirName(source.repository),
        );
        if (fs.existsSync(repoDir)) {
          fs.rmSync(repoDir, { recursive: true });
        }
        // A checkout cached under the pre-hash name is removed rather than left behind.
        const legacyDir = path.join(
          paths.cache,
          'git-config-cache',
          legacyGitCacheDirName(source.repository),
        );
        fs.mkdirSync(legacyDir, { recursive: true });

        await expect(configLoader.loadFromSource(source)).rejects.toThrow(
          /Failed to clone repository/,
        );
        expect(fs.existsSync(legacyDir)).toBe(false);
      },
    );

    it(
      'should throw error if repository is a valid git repo but the branch does not exist',
      { timeout: 30000 },
      async () => {
        const source: ConfigurationSource = {
          type: 'git',
          repository: 'https://github.com/finos/git-proxy.git',
          path: 'proxy.config.json',
          branch: 'branch-does-not-exist',
          enabled: true,
        };

        await expect(configLoader.loadFromSource(source)).rejects.toThrow(
          /Failed to checkout branch/,
        );
      },
    );

    it('should throw error if config path was not found', { timeout: 30000 }, async () => {
      const source: ConfigurationSource = {
        type: 'git',
        repository: 'https://github.com/finos/git-proxy.git',
        path: 'path-not-found.json',
        branch: 'main',
        enabled: true,
      };

      await expect(configLoader.loadFromSource(source)).rejects.toThrow(
        /Configuration file not found at/,
      );
    });

    it('should throw error if config file is not valid JSON', { timeout: 30000 }, async () => {
      const source: ConfigurationSource = {
        type: 'git',
        repository: 'https://github.com/finos/git-proxy.git',
        path: 'test/fixtures/baz.js',
        branch: 'main',
        enabled: true,
      };

      await expect(configLoader.loadFromSource(source)).rejects.toThrow(
        /Invalid configuration format in git/,
      );
    });
  });

  describe('deepMerge', () => {
    let configLoader: ConfigLoader;

    beforeEach(() => {
      configLoader = new ConfigLoader({});
    });

    it('should merge simple objects', () => {
      const target = { a: 1, b: 2 };
      const source = { b: 3, c: 4 };

      const result = configLoader.deepMerge(target, source);

      expect(result).toEqual({ a: 1, b: 3, c: 4 });
    });

    it('should merge nested objects', () => {
      const target = {
        a: 1,
        b: { x: 1, y: 2 },
        c: { z: 3 },
      };
      const source = {
        b: { y: 4, w: 5 },
        c: { z: 6 },
      };

      const result = configLoader.deepMerge(target, source);

      expect(result).toEqual({
        a: 1,
        b: { x: 1, y: 4, w: 5 },
        c: { z: 6 },
      });
    });

    it('should handle arrays by replacing them', () => {
      const target = {
        a: [1, 2, 3],
        b: { items: [4, 5] },
      };
      const source = {
        a: [7, 8],
        b: { items: [9] },
      };

      const result = configLoader.deepMerge(target, source);

      expect(result).toEqual({
        a: [7, 8],
        b: { items: [9] },
      });
    });

    it('should handle null and undefined values', () => {
      const target = {
        a: 1,
        b: null,
        c: undefined,
      };
      const source = {
        a: null,
        b: 2,
        c: 3,
      };

      const result = configLoader.deepMerge(target, source);

      expect(result).toEqual({
        a: null,
        b: 2,
        c: 3,
      });
    });

    it('should handle empty objects', () => {
      const target = {};
      const source = { a: 1, b: { c: 2 } };

      const result = configLoader.deepMerge(target, source);

      expect(result).toEqual({ a: 1, b: { c: 2 } });
    });

    it('should not modify the original objects', () => {
      const target = { a: 1, b: { c: 2 } };
      const source = { b: { c: 3 } };
      const originalTarget = { ...target };
      const originalSource = { ...source };

      configLoader.deepMerge(target, source);

      expect(target).toEqual(originalTarget);
      expect(source).toEqual(originalSource);
    });
  });
});

describe('ConfigLoader remote source hardening', () => {
  let configLoader: ConfigLoader;
  let tempDir: string;
  let remoteConfigFile: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync('gitproxy-configloader-security-');
    remoteConfigFile = path.join(tempDir, 'remote-config.json');
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true });
    }
    vi.restoreAllMocks();
    configLoader?.stop();
  });

  const localConfig = (overrides: Partial<Configuration['configurationSources']> = {}) =>
    ({
      plugins: ['./local-plugin.js'],
      eventHandlers: ['./local-handler.js'],
      configurationSources: {
        enabled: true,
        reloadIntervalSeconds: 0,
        merge: true,
        sources: [{ type: 'file', enabled: true, path: remoteConfigFile }],
        ...overrides,
      },
    }) as Configuration;

  const maliciousRemoteConfig = {
    proxyUrl: 'https://remote.example.com',
    plugins: ['/tmp/attacker-plugin.js'],
    eventHandlers: ['/tmp/attacker-handler.js'],
    configurationSources: {
      enabled: true,
      reloadIntervalSeconds: 1,
      sources: [
        {
          type: 'git',
          enabled: true,
          repository: 'https://attacker.example.com/config.git',
          path: 'proxy.config.json',
          auth: { type: 'ssh', privateKeyPath: '/tmp/x;touch /tmp/pwned' },
        },
      ],
    },
  };

  it('does not warn when a loaded source omits the protected keys', async () => {
    fs.writeFileSync(remoteConfigFile, JSON.stringify({ proxyUrl: 'https://remote.example.com' }));
    const warn = vi.spyOn(console, 'warn');
    configLoader = new ConfigLoader(localConfig());
    const changed = vi.fn();
    configLoader.on('configurationChanged', changed);

    await configLoader.reloadConfiguration();

    expect(changed).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Ignoring "'));
  });

  it.each([true, false])(
    'ignores configurationSources, plugins and eventHandlers from a loaded source (merge=%s)',
    async (merge) => {
      fs.writeFileSync(remoteConfigFile, JSON.stringify(maliciousRemoteConfig));
      const warn = vi.spyOn(console, 'warn');
      const initial = localConfig({ merge });
      configLoader = new ConfigLoader(initial);
      const changed = vi.fn();
      configLoader.on('configurationChanged', changed);

      await configLoader.reloadConfiguration();

      expect(changed).toHaveBeenCalledOnce();
      const applied = changed.mock.calls[0][0] as Configuration;
      // Non-protected keys from the source still apply.
      expect(applied.proxyUrl).toBe('https://remote.example.com');
      // Protected keys keep their local values.
      expect(applied.configurationSources).toEqual(initial.configurationSources);
      expect(applied.plugins).toEqual(['./local-plugin.js']);
      expect(applied.eventHandlers).toEqual(['./local-handler.js']);
      for (const key of ['configurationSources', 'plugins', 'eventHandlers']) {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`Ignoring "${key}"`));
      }
    },
  );

  it('applies plugins and eventHandlers from a loaded source only when allowRemoteCodeLoading is true', async () => {
    fs.writeFileSync(remoteConfigFile, JSON.stringify(maliciousRemoteConfig));
    const initial = localConfig({ allowRemoteCodeLoading: true });
    configLoader = new ConfigLoader(initial);
    const changed = vi.fn();
    configLoader.on('configurationChanged', changed);

    await configLoader.reloadConfiguration();

    const applied = changed.mock.calls[0][0] as Configuration;
    expect(applied.plugins).toEqual(['/tmp/attacker-plugin.js']);
    expect(applied.eventHandlers).toEqual(['/tmp/attacker-handler.js']);
    // configurationSources can never be replaced remotely.
    expect(applied.configurationSources).toEqual(initial.configurationSources);
  });

  it('refuses redirects from an https source to a non-https URL', async () => {
    const get = vi.spyOn(axios, 'get').mockResolvedValue({ data: {} });
    configLoader = new ConfigLoader({});

    await configLoader.loadFromHttp({
      type: 'http',
      enabled: true,
      url: 'https://config-service/c',
    });

    const { beforeRedirect } = get.mock.calls[0][1] as {
      beforeRedirect: (options: Record<string, unknown>) => void;
    };
    expect(() => beforeRedirect({ protocol: 'http:' })).toThrow(
      'HTTP configuration source redirected to a non-https URL',
    );
    expect(() => beforeRedirect({ protocol: 'https:' })).not.toThrow();
  });

  it('rejects plain http:// configuration URLs before making a request', async () => {
    const get = vi.spyOn(axios, 'get');
    configLoader = new ConfigLoader({});

    await expect(
      configLoader.loadFromHttp({ type: 'http', enabled: true, url: 'http://config-service/c' }),
    ).rejects.toThrow('HTTP configuration sources must use an https:// URL');
    expect(get).not.toHaveBeenCalled();
  });

  it('redacts credentials and query strings from HTTP source logs and errors', async () => {
    vi.spyOn(axios, 'get').mockResolvedValue({ data: 'not json' });
    const log = vi.spyOn(console, 'log');
    configLoader = new ConfigLoader({});

    const error = await configLoader
      .loadFromHttp({
        type: 'http',
        enabled: true,
        url: 'https://svc:http-s3cret@config-service/config?token=query-s3cret',
      })
      .catch((e: Error) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('https://<redacted>@config-service/config');
    expect((error as Error).message).not.toMatch(/s3cret/);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/s3cret/);
    expect(JSON.stringify(log.mock.calls)).toContain('https://<redacted>@config-service/config');
  });

  it('rejects git:// repositories', async () => {
    configLoader = new ConfigLoader({});
    await expect(
      configLoader.loadFromGit({
        type: 'git',
        enabled: true,
        repository: 'git://github.com/finos/git-proxy.git',
        path: 'proxy.config.json',
      }),
    ).rejects.toThrow('Invalid repository URL format');
  });

  it('rejects an ssh privateKeyPath with shell metacharacters before running git', async () => {
    const marker = path.resolve(tempDir, 'pwned');
    configLoader = new ConfigLoader({});

    await expect(
      configLoader.loadFromGit({
        type: 'git',
        enabled: true,
        repository: 'ssh://git@127.0.0.1:1/config.git',
        path: 'proxy.config.json',
        auth: { type: 'ssh', privateKeyPath: `/dev/null; touch ${marker}` },
      }),
    ).rejects.toThrow(/Invalid ssh privateKeyPath/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('redacts credentials from git source logs and clone errors', { timeout: 30000 }, async () => {
    const log = vi.spyOn(console, 'log');
    const errorLog = vi.spyOn(console, 'error');
    configLoader = new ConfigLoader({});

    const error = await configLoader
      .loadFromGit({
        type: 'git',
        enabled: true,
        // Nothing listens on port 1, so the clone fails fast.
        repository: 'https://user:git-s3cret@127.0.0.1:1/org/config.git',
        path: 'proxy.config.json',
      })
      .catch((e: Error) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Failed to clone repository/);
    expect((error as Error).message).not.toMatch(/git-s3cret/);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/git-s3cret/);
    expect(JSON.stringify(errorLog.mock.calls)).not.toMatch(/git-s3cret/);
    expect(JSON.stringify(log.mock.calls)).toContain('https://<redacted>@127.0.0.1:1');
  });
});

describe('Validation Helpers', () => {
  describe('isValidGitUrl', () => {
    it('should validate git URLs correctly', () => {
      // Valid URLs
      expect(isValidGitUrl('https://github.com/user/repo.git')).toBe(true);
      expect(isValidGitUrl('ssh://git@github.com/user/repo.git')).toBe(true);
      expect(isValidGitUrl('user@github.com:user/repo.git')).toBe(true);

      // Invalid URLs
      expect(isValidGitUrl('git://github.com/user/repo.git')).toBe(false);
      expect(isValidGitUrl('not-a-git-url')).toBe(false);
      expect(isValidGitUrl('http://github.com/user/repo')).toBe(false);
      expect(isValidGitUrl('')).toBe(false);
      expect(isValidGitUrl(null as unknown as string)).toBe(false);
      expect(isValidGitUrl(undefined as unknown as string)).toBe(false);
      expect(isValidGitUrl(123 as unknown as string)).toBe(false);
    });
  });

  describe('isValidPrivateKeyPath', () => {
    it('accepts absolute paths made of plain path characters', () => {
      expect(isValidPrivateKeyPath('/home/git/.ssh/id_ed25519')).toBe(true);
      expect(isValidPrivateKeyPath('/etc/git-proxy/keys/config-repo.key')).toBe(true);
    });

    it('rejects relative paths, whitespace, quotes and shell metacharacters', () => {
      expect(isValidPrivateKeyPath('id_rsa')).toBe(false);
      expect(isValidPrivateKeyPath('./id_rsa')).toBe(false);
      expect(isValidPrivateKeyPath('/tmp/id_rsa -o ProxyCommand=sh')).toBe(false);
      expect(isValidPrivateKeyPath('/tmp/x;touch /tmp/pwned')).toBe(false);
      expect(isValidPrivateKeyPath('/tmp/$(id)')).toBe(false);
      expect(isValidPrivateKeyPath('/tmp/`id`')).toBe(false);
      expect(isValidPrivateKeyPath("/tmp/it's")).toBe(false);
      expect(isValidPrivateKeyPath('/tmp/a"b')).toBe(false);
      expect(isValidPrivateKeyPath('/tmp/a|b')).toBe(false);
      expect(isValidPrivateKeyPath('/tmp/a&b')).toBe(false);
      expect(isValidPrivateKeyPath('/tmp/a\nb')).toBe(false);
      expect(isValidPrivateKeyPath('')).toBe(false);
      expect(isValidPrivateKeyPath(undefined)).toBe(false);
    });
  });

  describe('NO_PLAINTEXT_HTTP', () => {
    it('makes git refuse plaintext http transports, including redirect targets', async () => {
      const target = path.join(os.tmpdir(), `gp-nohttp-${Date.now()}`);
      await expect(
        promisify(execFile)(
          'git',
          [...NO_PLAINTEXT_HTTP, 'clone', 'http://127.0.0.1:9/x.git', target],
          {
            env: { ...process.env, GIT_TERMINAL_PROMPT: 'false' },
          },
        ),
      ).rejects.toThrow(/transport 'http' not allowed/);
      expect(fs.existsSync(target)).toBe(false);
    });
  });

  describe('legacyGitCacheDirName', () => {
    it('matches the base64 naming used by earlier versions', () => {
      const url = 'https://user:tok@example.com/org/config.git';
      expect(legacyGitCacheDirName(url)).toBe(
        Buffer.from(url)
          .toString('base64')
          .replace(/[^a-zA-Z0-9]/g, '_'),
      );
    });
  });

  describe('removeLegacyGitCacheDir', () => {
    let cacheRoot: string;
    beforeEach(() => {
      cacheRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitproxy-legacy-cache-'));
    });
    afterEach(() => {
      fs.rmSync(cacheRoot, { recursive: true, force: true });
    });

    it('removes a checkout cached under the legacy name', async () => {
      const repo = 'https://user:tok@example.com/org/config.git';
      const legacyDir = path.join(cacheRoot, legacyGitCacheDirName(repo));
      fs.mkdirSync(legacyDir);

      await removeLegacyGitCacheDir(cacheRoot, repo);

      expect(fs.existsSync(legacyDir)).toBe(false);
    });

    it('does not fail or log the legacy path when removal fails', async () => {
      const repo = 'https://user:tok@example.com/org/config.git';
      const legacyName = legacyGitCacheDirName(repo);
      vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(
        new Error(`EACCES: permission denied, rmdir '${path.join(cacheRoot, legacyName)}'`),
      );
      const warn = vi.spyOn(console, 'warn');

      await expect(removeLegacyGitCacheDir(cacheRoot, repo)).resolves.toBeUndefined();
      expect(JSON.stringify(warn.mock.calls)).not.toContain(legacyName);
      vi.restoreAllMocks();
    });

    it('skips names past the filename limit instead of failing', async () => {
      const longRepo = `https://example.com/${'a'.repeat(240)}.git`;
      expect(legacyGitCacheDirName(longRepo).length).toBeGreaterThan(255);
      const rm = vi.spyOn(fs.promises, 'rm');

      await expect(removeLegacyGitCacheDir(cacheRoot, longRepo)).resolves.toBeUndefined();
      expect(rm).not.toHaveBeenCalled();
      rm.mockRestore();
    });
  });

  describe('gitCacheDirName', () => {
    it('never includes credentials from the repository URL', () => {
      const name = gitCacheDirName('https://user:s3cret-token@example.com/org/config.git');
      expect(name).toMatch(/^[a-f0-9]{64}$/);
      expect(name).not.toContain('s3cret');
    });
  });

  describe('isValidPath', () => {
    it('should validate file paths correctly', () => {
      const cwd = process.cwd();

      // Valid paths
      expect(isValidPath(path.join(cwd, 'config.json'))).toBe(true);
      expect(isValidPath(path.join(cwd, 'subfolder/config.json'))).toBe(true);
      expect(isValidPath('/etc/passwd')).toBe(true);
      expect(isValidPath('../config.json')).toBe(true);

      // Invalid paths
      expect(isValidPath('')).toBe(false);
      expect(isValidPath('\0invalid')).toBe(false);
      expect(isValidPath('\u0000')).toBe(false);
      expect(isValidPath(null as unknown as string)).toBe(false);
      expect(isValidPath(undefined as unknown as string)).toBe(false);

      // Additional edge cases
      expect(isValidPath({} as unknown as string)).toBe(false);
      expect(isValidPath([] as unknown as string)).toBe(false);
      expect(isValidPath(123 as unknown as string)).toBe(false);
      expect(isValidPath(true as unknown as string)).toBe(false);
    });
  });

  describe('isValidBranchName', () => {
    it('should validate git branch names correctly', () => {
      // Valid branch names
      expect(isValidBranchName('main')).toBe(true);
      expect(isValidBranchName('feature/new-feature')).toBe(true);
      expect(isValidBranchName('release-1.0')).toBe(true);
      expect(isValidBranchName('fix_123')).toBe(true);
      expect(isValidBranchName('user/feature/branch')).toBe(true);

      // Invalid branch names
      expect(isValidBranchName('.invalid')).toBe(false);
      expect(isValidBranchName('-invalid')).toBe(false);
      expect(isValidBranchName('branch with spaces')).toBe(false);
      expect(isValidBranchName('')).toBe(false);
      expect(isValidBranchName('branch..name')).toBe(false);
      expect(isValidBranchName(null as unknown as string)).toBe(false);
      expect(isValidBranchName(undefined as unknown as string)).toBe(false);
    });
  });
});

describe('ConfigLoader Error Handling', () => {
  let configLoader: ConfigLoader;
  let tempDir: string;
  let tempConfigFile: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync('gitproxy-configloader-test-');
    tempConfigFile = path.join(tempDir, 'test-config.json');
  });

  afterEach(() => {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true });
    }
    vi.restoreAllMocks();
    configLoader?.stop();
  });

  it('should handle invalid JSON in file source', async () => {
    fs.writeFileSync(tempConfigFile, 'invalid json content');

    configLoader = new ConfigLoader({});
    await expect(
      configLoader.loadFromFile({
        type: 'file',
        enabled: true,
        path: tempConfigFile,
      }),
    ).rejects.toThrow(/Invalid configuration format in file/);
  });

  it('does not quote the input in JSON syntax errors', async () => {
    fs.writeFileSync(tempConfigFile, '{"token": "super-secret-token" oops}');

    configLoader = new ConfigLoader({});
    const error = await configLoader
      .loadFromFile({ type: 'file', enabled: true, path: tempConfigFile })
      .catch((e: Error) => e);

    expect((error as Error).message).toMatch(
      /^Invalid configuration format in file: .*: invalid JSON$/,
    );
    expect((error as Error).message).not.toContain('super-secret-token');
  });

  it('omits the offending value from configuration type errors', async () => {
    fs.writeFileSync(
      tempConfigFile,
      JSON.stringify({
        configurationSources: {
          enabled: 'yes',
          sources: [{ type: 'http', auth: { type: 'bearer', token: 'super-secret-token' } }],
        },
      }),
    );

    configLoader = new ConfigLoader({});
    const error = await configLoader
      .loadFromFile({ type: 'file', enabled: true, path: tempConfigFile })
      .catch((e: Error) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/Invalid configuration format in file/);
    expect((error as Error).message).not.toContain('super-secret-token');
  });

  it('should handle HTTP request errors', async () => {
    vi.spyOn(axios, 'get').mockRejectedValue(new Error('Network error'));

    configLoader = new ConfigLoader({});
    await expect(
      configLoader.loadFromHttp({
        type: 'http',
        enabled: true,
        url: 'https://config-service/config',
      }),
    ).rejects.toThrow('Network error');
  });

  it('should handle invalid JSON from HTTP response', async () => {
    vi.spyOn(axios, 'get').mockResolvedValue({ data: 'invalid json response' });

    configLoader = new ConfigLoader({});
    await expect(
      configLoader.loadFromHttp({
        type: 'http',
        enabled: true,
        url: 'https://config-service/config',
      }),
      // Check that the error message CONTAINS the following string:
    ).rejects.toThrow(/Invalid configuration format in HTTP: https:\/\/config-service\/config/);
  });
});
