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
  listHostTrees,
  pruneHostTrees,
  removeHostTrees,
  signedEntitlements,
  sshOptions,
  syncedFiles,
} from '../src/remote.js';
import { testConfig } from './helpers/config.js';
import { fakeBoundary, type FakeBoundary, type StubbedCommand } from './helpers/fake-boundary.js';
import { IN_REPO, lsRemote } from './helpers/git.js';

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

describe('host trees', () => {
  const buildHost = { host: 'builder@mac' };
  const folder = `.jetbridge/builds/${project.config.project.baseBundleId}`;
  const rm = (slug: string) => `rm -rf -- '${folder}/${slug}'`;
  /** A host holding these folders, as `du -sk` lists them, beside a remote with `main` and `wave`. */
  const onHost = (folders: string[], listing: Partial<StubbedCommand> = {}) =>
    fakeBoundary({
      commands: [
        IN_REPO,
        { match: ['git', 'ls-remote'], stdout: lsRemote(['main', 'wave']) },
        ...folders.map((name) => ({ match: ['ssh', buildHost.host, rm(name)] })),
        {
          match: ['ssh', buildHost.host],
          stdout: folders.map((name) => `4194304\t./${name}\n`).join(''),
          ...listing,
        },
      ],
    });
  const removals = (boundary: FakeBoundary) =>
    boundary.calls.filter((call) => call.args.some((arg) => arg.startsWith('rm ')));

  it('lists only folders named like a variant, with their size', async () => {
    const boundary = onHost(['wave', 'Notes.d']);
    expect(await listHostTrees(boundary, project, buildHost)).toBe('SLUG  SIZE\nwave  4.0 GB');
  });

  it('prune is a dry run by default', async () => {
    const boundary = onHost(['wave', 'old']);
    await expect(pruneHostTrees(boundary, project, buildHost)).resolves.toEqual({
      slugs: ['old'],
      dryRun: true,
    });
    expect(removals(boundary)).toEqual([]);
  });

  it('prune removes only the trees whose branch is gone, never a folder not named like a variant', async () => {
    const boundary = onHost(['wave', 'old', 'Notes.d']);
    await pruneHostTrees(boundary, project, buildHost, { yes: true });
    expect(removals(boundary).map((call) => call.args.at(-1))).toEqual([rm('old')]);
  });

  it('prune sends nothing to the host when the git remote is unreachable', async () => {
    const boundary = fakeBoundary({
      commands: [IN_REPO, { match: ['git', 'ls-remote'], code: 128, stderr: 'no network' }],
      defaultCommandResult: { code: 0 },
    });
    await expect(pruneHostTrees(boundary, project, buildHost, { yes: true })).rejects.toThrow(
      /could not reach the git remote[\s\S]*trees rm <slug>/,
    );
    expect(boundary.calls.filter((call) => call.command === 'ssh')).toEqual([]);
  });

  it('deletes nothing when the host cannot be listed', async () => {
    const boundary = onHost(['old'], { code: 255, stdout: '', stderr: 'Connection refused' });
    await expect(pruneHostTrees(boundary, project, buildHost, { yes: true })).rejects.toThrow(
      /nothing was deleted/,
    );
    expect(removals(boundary)).toEqual([]);
  });

  it('rm removes the named tree and asks the git remote nothing', async () => {
    const boundary = onHost(['wave', 'old']);
    await removeHostTrees(boundary, project, buildHost, { suffixes: ['wave'], yes: true });
    expect(removals(boundary).map((call) => call.args.at(-1))).toEqual([rm('wave')]);
    expect(boundary.calls.filter((call) => call.command === 'git')).toEqual([]);
  });

  it('rm refuses a name with no tree on the host, deleting nothing', async () => {
    const boundary = onHost(['wave', 'Notes.d']);
    await expect(
      removeHostTrees(boundary, project, buildHost, { suffixes: ['wave', 'notes'], yes: true }),
    ).rejects.toThrow(/no tree "notes"[\s\S]*nothing was deleted/);
    expect(removals(boundary)).toEqual([]);
  });
});
