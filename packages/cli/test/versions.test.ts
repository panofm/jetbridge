/**
 * App Store Connect rejects an upload whose extensions disagree with the app on
 * version or build. These pin which bundles count, and what is read back.
 */
import { describe, expect, it } from 'vitest';
import { archivedBundles, assertVersions, ipaBundles, stampArchive } from '../src/versions.js';
import { JetbridgeError } from '../src/project.js';
import { fakeBoundary } from './helpers/fake-boundary.js';

const ARCHIVE = '/tmp/Acme.xcarchive';
const APP = `${ARCHIVE}/Products/Applications/Acme.app`;

const plist = (id: string, version: string, build: string): string =>
  `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string>` +
  `<key>CFBundleShortVersionString</key><string>${version}</string>` +
  `<key>CFBundleVersion</key><string>${build}</string></dict></plist>`;

describe('archivedBundles', () => {
  it('walks the app and what it nests, and leaves frameworks alone', () => {
    const boundary = fakeBoundary({
      files: {
        [`${APP}/Info.plist`]: '',
        [`${APP}/PlugIns/Share.appex/Info.plist`]: '',
        [`${APP}/Extensions/Intents.appex/Info.plist`]: '',
        [`${APP}/Watch/Acme Watch.app/Info.plist`]: '',
        [`${APP}/Watch/Acme Watch.app/PlugIns/Complication.appex/Info.plist`]: '',
        [`${APP}/Frameworks/Kit.framework/Info.plist`]: '',
        [`${APP}/Frameworks/Kit.framework/PlugIns/Hidden.appex/Info.plist`]: '',
      },
    });
    expect(archivedBundles(boundary, ARCHIVE).map((path) => path.slice(APP.length))).toEqual([
      '',
      '/PlugIns/Share.appex',
      '/Extensions/Intents.appex',
      '/Watch/Acme Watch.app',
      '/Watch/Acme Watch.app/PlugIns/Complication.appex',
    ]);
  });

  it('fails when the archive holds no app', () => {
    expect(() => archivedBundles(fakeBoundary(), ARCHIVE)).toThrow(/expected one app/);
  });
});

describe('stampArchive', () => {
  it('touches nothing when no version was requested', async () => {
    const boundary = fakeBoundary({ files: { [`${APP}/Info.plist`]: plist('a', '1', '1') } });
    expect(await stampArchive(boundary, ARCHIVE, {})).toEqual([]);
    expect(boundary.calls).toEqual([]);
  });

  it('names the plist it could not change', async () => {
    const boundary = fakeBoundary({
      files: { [`${APP}/Info.plist`]: plist('a', '1.0', '1') },
      commands: [{ match: ['plutil'], code: 1, stderr: 'Permission denied' }],
    });
    await expect(stampArchive(boundary, ARCHIVE, { buildNumber: '2' })).rejects.toThrow(
      /CFBundleVersion in .*Acme\.app\/Info\.plist:\nPermission denied/,
    );
  });
});

describe('ipaBundles', () => {
  it('extracts each bundle plist by its literal name', async () => {
    const boundary = fakeBoundary({
      commands: [
        {
          match: ['unzip', '-Z1'],
          stdout: 'Payload/Acme.app/Info.plist\nPayload/Acme.app/PlugIns/W[1].appex/Info.plist\n',
        },
        { match: ['unzip', '-o'] },
      ],
    });
    const run = boundary.exec.run;
    boundary.exec.run = async (command, args, options) => {
      if (args[0] === '-o') {
        boundary.fs.write('/s/Payload/Acme.app/Info.plist', plist('io.acme.app', '1.0', '5'));
        boundary.fs.write(
          '/s/Payload/Acme.app/PlugIns/W[1].appex/Info.plist',
          plist('io.acme.app.w', '1.0', '5'),
        );
      }
      return run(command, args, options);
    };
    expect(await ipaBundles(boundary, '/e/Acme.ipa', '/s')).toEqual([
      { path: 'Payload/Acme.app', bundleId: 'io.acme.app', version: '1.0', build: '5' },
      {
        path: 'Payload/Acme.app/PlugIns/W[1].appex',
        bundleId: 'io.acme.app.w',
        version: '1.0',
        build: '5',
      },
    ]);
    expect(boundary.findCall('unzip', '-o')!.args).toContain(
      'Payload/Acme.app/PlugIns/W[[]1].appex/Info.plist',
    );
  });

  it('refuses an archive with no app in its Payload', async () => {
    const boundary = fakeBoundary({
      commands: [{ match: ['unzip', '-Z1'], stdout: 'Payload/Kit.framework/Info.plist\n' }],
    });
    await expect(ipaBundles(boundary, '/e/Acme.ipa', '/s')).rejects.toThrow(JetbridgeError);
  });
});

describe('assertVersions', () => {
  const bundles = [
    { path: 'Payload/Acme.app', bundleId: 'io.acme.app', version: '1.4.0', build: '42' },
    { path: 'Payload/Acme.app/PlugIns/W.appex', bundleId: 'w', version: '1.4.0', build: '41' },
  ];

  it('holds the extensions to the app when nothing was requested', () => {
    expect(() => assertVersions(bundles, {})).toThrow(/W\.appex: 1\.4\.0 \(41\)/);
  });

  it('holds every bundle, the app included, to what was requested', () => {
    expect(() => assertVersions([bundles[0]!], { buildNumber: '43' })).toThrow(
      /Payload\/Acme\.app: 1\.4\.0 \(42\)/,
    );
  });

  it("returns the app's values when they agree", () => {
    expect(assertVersions([bundles[0]!], { marketingVersion: '1.4.0' })).toBe(bundles[0]);
  });
});
