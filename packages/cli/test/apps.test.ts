/**
 * Uninstalling deletes the app's data, so what a dry run does not run, the
 * protection of the plain build, and the abort on an unreachable remote are
 * pinned against a fake device.
 */
import { describe, expect, it } from 'vitest';
import { listApps, pruneApps, removeApps, renderTable, variantSlug } from '../src/apps.js';
import { projectFrom } from '../src/project.js';
import { fakeBoundary, type FakeBoundary, type StubbedCommand } from './helpers/fake-boundary.js';
import { testConfig } from './helpers/config.js';
import { PROJECT_FILES } from './helpers/pbxproj.js';

const config = testConfig({
  variant: {
    displayName: 'Acme Dev',
    targets: [{ name: 'Acme' }, { name: 'Upload Widget', bundleIdSuffix: 'uploadwidget' }],
  },
});
const project = projectFrom('/w/jetbridge.config.json', config);
const SCRATCH = '/home/dev/Library/Caches/jetbridge/.scratch/.apps';

const phone = (id: string, name: string) => ({
  identifier: id,
  deviceProperties: { name },
  hardwareProperties: { deviceType: 'iPhone', udid: `UDID-${id}` },
  connectionProperties: { transportType: 'wired', pairingState: 'paired' },
});

const app = (bundleIdentifier: string, name = bundleIdentifier, removable = true) => ({
  bundleIdentifier,
  name,
  version: '1.0',
  bundleVersion: '7',
  removable,
});

const PHONE_APPS = [
  app('io.acme.app.dev', 'Acme Dev'),
  app('io.acme.app.dev.uploadwidget', 'Acme Dev Upload Widget'),
  app('io.acme.app.dev.wave', 'Acme Wave'),
  app('io.acme.app.dev.seededfeed', 'Acme Seeded Feed'),
  app('io.acme.app.dev.wave.uploadwidget', 'Acme Wave Upload Widget'),
  app('io.acme.app', 'Acme'),
  app('com.example.other', 'Other'),
];

const lsRemote = (branches: string[]): string =>
  branches.map((branch, index) => `${String(index).repeat(40)}\trefs/heads/${branch}`).join('\n');

const IN_REPO: StubbedCommand = {
  match: ['git', 'rev-parse', '--is-inside-work-tree'],
  stdout: 'true\n',
};

function deviceBoundary(
  options: {
    commands?: StubbedCommand[];
    apps?: Record<string, unknown[]>;
    json?: boolean;
  } = {},
): FakeBoundary {
  const apps = options.apps ?? { PHONE: PHONE_APPS };
  const devices = Object.keys(apps).map((id) => phone(id, `Dev ${id}`));
  return fakeBoundary({
    homedir: '/home/dev',
    cwd: '/w',
    json: options.json ?? false,
    files: {
      ...PROJECT_FILES,
      [`${SCRATCH}/devices.json`]: JSON.stringify({ result: { devices } }),
      ...Object.fromEntries(
        Object.entries(apps).map(([id, list]) => [
          `${SCRATCH}/apps-${id}.json`,
          JSON.stringify({ result: { apps: list } }),
        ]),
      ),
    },
    commands: [
      ...(options.commands ?? []),
      { match: ['xcrun', 'devicectl', 'list', 'devices'] },
      { match: ['xcrun', 'devicectl', 'device', 'info', 'apps'] },
      { match: ['xcrun', 'devicectl', 'device', 'uninstall', 'app'] },
    ],
  });
}

const uninstalls = (boundary: FakeBoundary): string[] =>
  boundary.commandLines().filter((line) => line.includes('devicectl device uninstall'));

describe('variantSlug', () => {
  const protectedIds = new Set(['io.acme.app.dev', 'io.acme.app.dev.uploadwidget']);

  it.each([
    ['io.acme.app.dev.wave', 'wave'],
    ['io.acme.app.dev', null],
    ['io.acme.app.dev.uploadwidget', null],
    ['io.acme.app.dev.wave.uploadwidget', null],
    ['io.acme.app', null],
    ['io.acme.app.devwave', null],
  ])('%s → %s', (identifier, slug) => {
    expect(variantSlug(identifier, config, protectedIds)).toBe(slug);
  });
});

describe('listApps', () => {
  it('lists only variants, across every reachable device', async () => {
    const boundary = deviceBoundary({ apps: { A: PHONE_APPS, B: [app('io.acme.app.dev.wave')] } });
    const output = await listApps(boundary, project);
    expect(output.split('\n')).toEqual([
      expect.stringMatching(/^DEVICE\s+SLUG\s+NAME\s+VERSION$/),
      expect.stringMatching(/^Dev A\s+seededfeed\s+Acme Seeded Feed\s+1\.0 \(7\)$/),
      expect.stringMatching(/^Dev A\s+wave\s+Acme Wave/),
      expect.stringMatching(/^Dev B\s+wave/),
    ]);
  });

  it('still works when the Xcode project has not been generated', async () => {
    const boundary = fakeBoundary({
      homedir: '/home/dev',
      cwd: '/w',
      files: {
        [`${SCRATCH}/devices.json`]: JSON.stringify({
          result: { devices: [phone('PHONE', 'Dev PHONE')] },
        }),
        [`${SCRATCH}/apps-PHONE.json`]: JSON.stringify({
          // An extension is never an installed app, which is what makes the fallback safe.
          result: { apps: PHONE_APPS.filter((a) => !a.bundleIdentifier.endsWith('.uploadwidget')) },
        }),
      },
      commands: [
        { match: ['xcrun', 'devicectl', 'list', 'devices'] },
        { match: ['xcrun', 'devicectl', 'device', 'info', 'apps'] },
      ],
    });
    const output = await listApps(boundary, project);
    expect(
      output
        .split('\n')
        .slice(1)
        .map((line) => line.split(/\s{2,}/)[1]),
    ).toEqual(['seededfeed', 'wave']);
  });

  it('skips simulators, which cannot list their apps this way', async () => {
    const boundary = deviceBoundary();
    const devices = JSON.parse(boundary.fs.read(`${SCRATCH}/devices.json`));
    devices.result.devices.push({
      ...phone('SIM', 'Sim'),
      hardwareProperties: { deviceType: 'iPhone', reality: 'simulated' },
    });
    boundary.fs.write(`${SCRATCH}/devices.json`, JSON.stringify(devices));
    await listApps(boundary, project);
    expect(boundary.findCall('info', 'apps', 'SIM')).toBeUndefined();
  });

  it('asks devicectl for every app, not just developer ones', async () => {
    const boundary = deviceBoundary();
    await listApps(boundary, project);
    expect(boundary.findCall('devicectl', 'info', 'apps')!.args).toContain('--include-all-apps');
  });

  it('prints a bare array with --json', async () => {
    const boundary = deviceBoundary({ json: true });
    const output = await listApps(boundary, project, { json: true });
    expect(JSON.parse(output).map((row: { slug: string }) => row.slug)).toEqual([
      'seededfeed',
      'wave',
    ]);
  });

  it('fails clearly when the device cannot be read', async () => {
    const boundary = deviceBoundary({
      commands: [
        { match: ['devicectl', 'device', 'info', 'apps'], code: 1, stderr: 'device is locked' },
      ],
    });
    await expect(listApps(boundary, project)).rejects.toThrow(
      /could not list the apps on Dev PHONE[\s\S]*locked/,
    );
  });

  it('renders a header with nothing to list', () => {
    expect(renderTable([])).toMatch(/^DEVICE\s+SLUG\s+NAME\s+VERSION$/);
  });
});

describe('removeApps', () => {
  it('is a dry run by default', async () => {
    const boundary = deviceBoundary();
    const result = await removeApps(boundary, project, { suffixes: ['wave'] });
    expect(result).toEqual({ removed: ['Dev PHONE: wave'], dryRun: true });
    expect(uninstalls(boundary)).toEqual([]);
  });

  it('uninstalls by bundle id with -y', async () => {
    const boundary = deviceBoundary();
    await removeApps(boundary, project, { suffixes: ['wave'], yes: true });
    expect(uninstalls(boundary)).toEqual([
      'xcrun devicectl device uninstall app --device PHONE io.acme.app.dev.wave',
    ]);
  });

  it('refuses a slug that is not installed, before uninstalling anything', async () => {
    const boundary = deviceBoundary();
    await expect(
      removeApps(boundary, project, { suffixes: ['wave', 'nope'], yes: true }),
    ).rejects.toThrow(/no variant "nope" is installed[\s\S]*seededfeed, wave/);
    expect(uninstalls(boundary)).toEqual([]);
  });

  it('cannot reach the plain build or its extension', async () => {
    const boundary = deviceBoundary();
    await expect(
      removeApps(boundary, project, { suffixes: ['uploadwidget'], yes: true }),
    ).rejects.toThrow(/no variant "uploadwidget"/);
    expect(uninstalls(boundary)).toEqual([]);
  });

  it('reports a failed uninstall and still tries the rest', async () => {
    const boundary = deviceBoundary({
      commands: [{ match: ['uninstall', 'app', 'io.acme.app.dev.seededfeed'], code: 1 }],
    });
    await expect(
      removeApps(boundary, project, { suffixes: ['seededfeed', 'wave'], yes: true }),
    ).rejects.toThrow(/1 of 2 uninstalls failed: Dev PHONE: seededfeed/);
    expect(uninstalls(boundary)).toHaveLength(2);
  });
});

describe('pruneApps', () => {
  it('uninstalls variants whose branch is gone, keeping live ones', async () => {
    const boundary = deviceBoundary({
      commands: [IN_REPO, { match: ['git', 'ls-remote'], stdout: lsRemote(['main', 'wave']) }],
    });
    await pruneApps(boundary, project, { yes: true });
    expect(uninstalls(boundary)).toEqual([
      'xcrun devicectl device uninstall app --device PHONE io.acme.app.dev.seededfeed',
    ]);
  });

  it('--all takes every variant and never asks git', async () => {
    const boundary = deviceBoundary();
    await pruneApps(boundary, project, { all: true, yes: true });
    expect(uninstalls(boundary)).toEqual([
      'xcrun devicectl device uninstall app --device PHONE io.acme.app.dev.seededfeed',
      'xcrun devicectl device uninstall app --device PHONE io.acme.app.dev.wave',
    ]);
    expect(boundary.findCall('git')).toBeUndefined();
  });

  it('ABORTS when the remote cannot be reached, before reading the device', async () => {
    const boundary = deviceBoundary({
      commands: [
        IN_REPO,
        { match: ['git', 'ls-remote'], code: 128, stderr: 'Could not resolve host' },
      ],
    });
    await expect(pruneApps(boundary, project, { yes: true })).rejects.toThrow(
      /could not reach the git remote/,
    );
    expect(boundary.findCall('devicectl')).toBeUndefined();
  });

  it('skips an app iOS says cannot be removed', async () => {
    const boundary = deviceBoundary({
      apps: { PHONE: [app('io.acme.app.dev.wave', 'Wave', false)] },
    });
    await pruneApps(boundary, project, { all: true, yes: true });
    expect(uninstalls(boundary)).toEqual([]);
  });

  it('only touches the device asked for', async () => {
    const boundary = deviceBoundary({ apps: { A: PHONE_APPS, B: PHONE_APPS } });
    await pruneApps(boundary, project, { all: true, device: 'Dev B', yes: true });
    expect(uninstalls(boundary).every((line) => line.includes('--device B '))).toBe(true);
    expect(uninstalls(boundary)).toHaveLength(2);
  });

  it('emits the plan on the machine channel', async () => {
    const boundary = deviceBoundary({ json: true });
    await pruneApps(boundary, project, { all: true });
    const plan = boundary.events().find((event) => event.event === 'plan');
    expect(plan).toMatchObject({ dryRun: true, apps: [{ slug: 'seededfeed' }, { slug: 'wave' }] });
  });
});
