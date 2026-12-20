import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BuildRequest } from '../src/build.js';
import { projectFrom } from '../src/project.js';
import {
  SHARED_CACHE_SETTINGS,
  hostBuildArgs,
  includeRules,
  signedEntitlements,
  sshOptions,
  syncedFiles,
} from '../src/remote.js';
import { testConfig } from './helpers/config.js';
import { fakeBoundary } from './helpers/fake-boundary.js';

const project = projectFrom('/w/jetbridge.config.json', testConfig());

describe('hostBuildArgs', () => {
  it('builds unsigned and carries no credentials to the host', () => {
    const request: BuildRequest = {
      configuration: 'Debug',
      suffix: 'wave',
      displayName: 'Acme Wave',
      profiles: { byTarget: { Acme: 'Acme wave app' } },
      derivedDataPath: '/home/dev/Library/Caches/jetbridge/wave',
      destination: 'generic/platform=iOS',
      buildNumber: '1700000000',
    };
    const args = hostBuildArgs(project, request).join(' ');
    expect(args).toContain('CODE_SIGNING_ALLOWED=NO');
    expect(args).not.toMatch(
      /authenticationKey|allowProvisioningUpdates|JETBRIDGE_PROFILE|\/home\/dev/,
    );
  });
});

describe('SHARED_CACHE_SETTINGS', () => {
  it("expands, in the host's shell, to whole settings that map this tree's own paths", () => {
    // A mapping split into two arguments, or left unexpanded, keeps the tree's path in every
    // cache key, so no other tree ever hits: the build still succeeds, just cold.
    const tree = realpathSync(mkdtempSync(join(tmpdir(), 'jetbridge-tree-')));
    mkdirSync(join(tree, 'src'));
    const run = spawnSync('sh', ['-c', `printf '%s\\n' ${SHARED_CACHE_SETTINGS}`], {
      cwd: join(tree, 'src'),
      env: { HOME: '/home/builder', PATH: process.env.PATH },
      encoding: 'utf8',
    });
    expect(run.stdout.trim().split('\n')).toEqual([
      'COMPILATION_CACHE_ENABLE_CACHING=YES',
      'COMPILATION_CACHE_CAS_PATH=/home/builder/.jetbridge/cache',
      'COMPILATION_CACHE_LIMIT_SIZE=5G',
      'SWIFT_ENABLE_PREFIX_MAPPING=YES',
      'CLANG_ENABLE_PREFIX_MAPPING=YES',
      `SWIFT_OTHER_PREFIX_MAPPINGS=${tree}/src=/^src ${tree}/DD=/^dd`,
      `CLANG_OTHER_PREFIX_MAPPINGS=${tree}/src=/^src ${tree}/DD=/^dd`,
    ]);
  });
});

describe('syncedFiles', () => {
  it('sends ignored files only from inside the iOS directory, without build output', () => {
    const boundary = fakeBoundary({
      commands: [
        { match: ['git', 'ls-files', '-c'], stdout: 'ios/App.swift\0README.md\0' },
        {
          match: ['git', 'ls-files', '-i', '--', 'ios'],
          stdout: 'ios/Acme.xcodeproj/project.pbxproj\0ios/build/Acme.app/Acme\0',
        },
      ],
    });
    expect(syncedFiles(boundary, project)).toEqual([
      'ios/App.swift',
      'README.md',
      'ios/Acme.xcodeproj/project.pbxproj',
    ]);
  });
});

describe('includeRules', () => {
  it('includes each file and its directories, and ends the last rule in a newline', () => {
    // openrsync ignores an unterminated last line, so the last file never reached the host.
    expect(includeRules(['ios/App.swift', 'ios/generated/links.json'])).toBe(
      '/ios/\n/ios/App.swift\n/ios/generated/\n/ios/generated/links.json\n',
    );
  });
});

describe('signedEntitlements', () => {
  const file =
    '<plist version="1.0"><dict><key>keychain-access-groups</key><array>' +
    '<string>$(AppIdentifierPrefix)$(HOST_BUNDLE_IDENTIFIER)</string></array></dict></plist>';

  it('expands build settings and adds what Xcode takes from the profile', () => {
    expect(
      signedEntitlements(
        file,
        { HOST_BUNDLE_IDENTIFIER: 'io.acme.app' },
        'TEAM123456',
        'io.acme.app.share',
      ),
    ).toEqual({
      'keychain-access-groups': ['TEAM123456.io.acme.app'],
      'application-identifier': 'TEAM123456.io.acme.app.share',
      'com.apple.developer.team-identifier': 'TEAM123456',
      'get-task-allow': true,
    });
  });

  it('refuses a setting the build does not define instead of signing a wrong value', () => {
    expect(() => signedEntitlements(file, {}, 'TEAM123456', 'io.acme.app.share')).toThrow(
      /HOST_BUNDLE_IDENTIFIER/,
    );
  });
});

describe('sshOptions', () => {
  it("uses only the given key, so agent keys cannot exhaust the host's auth attempts", () => {
    expect(sshOptions({ host: 'builder', key: '/k/id' })).toEqual([
      '-o',
      'BatchMode=yes',
      '-i',
      '/k/id',
      '-o',
      'IdentitiesOnly=yes',
    ]);
  });
});
