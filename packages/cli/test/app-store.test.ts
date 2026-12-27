/**
 * `ota.exportMethod: "app-store"`, and an ad hoc link whose project cannot sign
 * itself, sign the project's own bundle ids with named profiles. Apple,
 * xcodebuild and the server are fakes; what is asserted is every request and
 * command line.
 */
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  adHocProfileName,
  appStoreExportMethod,
  appStoreProfileName,
  parseXcodeVersion,
  projectBundleIds,
  signingKey,
} from '../src/app-store.js';
import type { CommandResult, RunOptions } from '../src/boundary.js';
import { groupVariants } from '../src/bundles.js';
import { otaInstall } from '../src/ota.js';
import { JetbridgeError, projectFrom } from '../src/project.js';
import { thumbprint } from '../src/provision.js';
import { testConfig } from './helpers/config.js';
import {
  fakeBoundary,
  type FakeBoundary,
  type StubbedCommand,
  type StubbedRequest,
} from './helpers/fake-boundary.js';
import { PBXPROJ, PBXPROJ_PATH, PROJECT_FILES } from './helpers/pbxproj.js';

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const KEY_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const PUBLISHER = 'https://figura.test/v1/ota/builds';
const DIST_DER = Buffer.from('der-distribution').toString('base64');
const DIST_SHA1 = thumbprint(DIST_DER);
const WORK = '/home/dev/Library/Caches/jetbridge/.scratch/default/ota';
const ARCHIVE = `${WORK}/Acme.xcarchive`;
const APP = `${ARCHIVE}/Products/Applications/Acme.app`;
const WIDGET = `${APP}/PlugIns/Upload Widget.appex`;
const WATCH = `${APP}/Watch/Acme Watch.app`;

const config = testConfig({
  variant: { displayName: 'Acme Dev', targets: [{ name: 'Acme' }, { name: 'Upload Widget' }] },
  ota: { exportMethod: 'app-store', publisher: { url: PUBLISHER, token: '${FIGURA_TOKEN}' } },
});
const project = projectFrom('/w/jetbridge.config.json', config);

const plist = (values: Record<string, string>): string =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>${Object.entries(values)
    .map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
    .join('')}</dict></plist>\n`;

const bundle = (id: string, version: string, build: string): string =>
  plist({ CFBundleIdentifier: id, CFBundleShortVersionString: version, CFBundleVersion: build });

/** A profile as Apple returns it: a CMS envelope around a plist naming its UUID. */
const profileContent = (uuid: string): string =>
  Buffer.from(
    `\x30\x82CMS<?xml version="1.0"?><plist version="1.0"><dict><key>UUID</key><string>${uuid}</string></dict></plist>SIG`,
    'binary',
  ).toString('base64');

const appleStubs = (overrides: StubbedRequest[] = []): StubbedRequest[] => [
  ...overrides,
  {
    method: 'GET',
    url: '/v1/certificates?filter[certificateType]=DISTRIBUTION',
    body: {
      data: [{ id: 'DIST', type: 'certificates', attributes: { certificateContent: DIST_DER } }],
    },
  },
  {
    method: 'GET',
    url: 'filter[identifier]=io.acme.app.uploadwidget&',
    body: { data: [{ id: 'WIDGET_ROW', attributes: { identifier: 'io.acme.app.uploadwidget' } }] },
  },
  {
    method: 'GET',
    url: 'filter[identifier]=io.acme.app&',
    body: { data: [{ id: 'APP_ROW', attributes: { identifier: 'io.acme.app' } }] },
  },
  { method: 'GET', url: '/v1/profiles?filter', body: { data: [] } },
  {
    method: 'POST',
    url: '/v1/profiles',
    status: 201,
    body: { data: { id: 'P1', attributes: { profileContent: profileContent('UUID-1') } } },
  },
];

const publisherStubs: StubbedRequest[] = [
  { method: 'POST', url: '/complete', body: { id: 'bld_abc123def456' } },
  {
    method: 'POST',
    url: PUBLISHER,
    status: 201,
    body: {
      id: 'b1',
      ipaUpload: { url: 'https://s3.test/ipa?sig=1', headers: {} },
      completeUrl: `${PUBLISHER}/b1/complete`,
    },
  },
  { method: 'PUT', url: 'https://s3.test/', status: 200 },
];

const commandStubs: StubbedCommand[] = [
  { match: ['command', '-v', 'xcodebuild'], stdout: '/usr/bin/xcodebuild' },
  { match: ['security', 'find-identity'], stdout: `1) ${DIST_SHA1} "Apple Distribution: Acme"` },
  { match: ['xcodebuild', '-version'], stdout: 'Xcode 16.2\nBuild version 16C5032a\n' },
  { match: ['xcodebuild', 'archive'] },
  { match: ['xcodebuild', '-exportArchive'] },
  { match: ['plutil', '-replace'] },
  {
    match: ['unzip', '-Z1'],
    stdout: [
      'Payload/',
      'Payload/Acme.app/Acme',
      'Payload/Acme.app/Info.plist',
      'Payload/Acme.app/Frameworks/Kit.framework/Info.plist',
      'Payload/Acme.app/PlugIns/Upload Widget.appex/Info.plist',
      'Symbols/ABC.symbols',
    ].join('\n'),
  },
  { match: ['unzip', '-o'] },
  { match: ['git', '--abbrev-ref'], stdout: 'main\n' },
  { match: ['git', '--short'], stdout: 'ab12cd3\n' },
  { match: ['git', 'rev-parse', 'HEAD'], stdout: `${'ab12cd3'.padEnd(40, '0')}\n` },
  { match: ['git', 'status'], stdout: '' },
  { match: ['git', 'remote'], stdout: 'git@github.com:acme/app.git\n' },
];

/** What the .ipa reports. The default is what a correct export holds. */
interface Shipped {
  appBuild?: string;
  widgetVersion?: string;
  widgetBuild?: string;
}

/**
 * The fake runs the commands; this gives three of them the files they would
 * leave behind, so the steps after them read real input.
 */
function releaseBoundary(
  options: {
    requests?: StubbedRequest[];
    shipped?: Shipped;
    watch?: boolean;
    files?: Record<string, string>;
  } = {},
): FakeBoundary {
  const boundary = fakeBoundary({
    homedir: '/home/dev',
    now: 1_760_000_000,
    env: { ASC_API_KEY_ID: 'KEY1', ASC_API_ISSUER_ID: 'ISSUER1', FIGURA_TOKEN: 'fig_secret' },
    files: {
      ...(options.files ?? PROJECT_FILES),
      '/home/dev/.appstoreconnect/private_keys/AuthKey_KEY1.p8': KEY_PEM,
    },
    commands: commandStubs,
    requests: [...(options.requests ?? appleStubs()), ...publisherStubs],
  });
  const run = boundary.exec.run;
  const argAfter = (args: string[], flag: string): string => args[args.indexOf(flag) + 1]!;
  boundary.exec.run = async (command: string, args: string[], opts?: RunOptions) => {
    const result: CommandResult = await run(command, args, opts);
    if (command === 'xcodebuild' && args[0] === 'archive') {
      boundary.fs.write(`${ARCHIVE}/Info.plist`, plist({ Name: 'Acme' }));
      boundary.fs.write(`${APP}/Info.plist`, bundle('io.acme.app', '1.4.0', '42'));
      // A plist that spells its versions out, so the build settings never reach it.
      boundary.fs.write(`${WIDGET}/Info.plist`, bundle('io.acme.app.uploadwidget', '1.0', '7'));
      boundary.fs.write(`${APP}/Frameworks/Kit.framework/Info.plist`, bundle('io.kit', '9.9', '1'));
      if (options.watch) {
        boundary.fs.write(`${WATCH}/Info.plist`, bundle('io.acme.app.watch', '1.4.0', '42'));
      }
    }
    if (command === 'xcodebuild' && args[0] === '-exportArchive') {
      boundary.fs.write(`${argAfter(args, '-exportPath')}/Acme.ipa`, 'ipa-bytes');
    }
    if (command === 'unzip' && args[0] === '-o') {
      const into = argAfter(args, '-d');
      const shipped = options.shipped ?? {};
      boundary.fs.write(
        `${into}/Payload/Acme.app/Info.plist`,
        bundle('io.acme.app', '1.4.0', shipped.appBuild ?? '42'),
      );
      boundary.fs.write(
        `${into}/Payload/Acme.app/PlugIns/Upload Widget.appex/Info.plist`,
        bundle(
          'io.acme.app.uploadwidget',
          shipped.widgetVersion ?? '1.4.0',
          shipped.widgetBuild ?? '42',
        ),
      );
    }
    return result;
  };
  return boundary;
}

const release = (boundary: FakeBoundary, extra: Record<string, unknown> = {}) =>
  otaInstall(boundary, project, {
    suffix: '',
    displayName: 'Acme Dev',
    marketingVersion: '1.4.0',
    buildNumber: '42',
    ...extra,
  });

const xcodebuild = (boundary: FakeBoundary, verb: string): string[] =>
  boundary.calls.find((call) => call.command === 'xcodebuild' && call.args[0] === verb)?.args ?? [];

const appleRequests = (boundary: FakeBoundary) =>
  boundary.requests.filter((request) => request.url.includes('api.appstoreconnect.apple.com'));

describe('the Xcode an App Store export is named for', () => {
  it('reads the version xcodebuild prints', () => {
    expect(parseXcodeVersion('Xcode 16.2\nBuild version 16C5032a')).toEqual([16, 2]);
    expect(parseXcodeVersion('Xcode 26\nBuild version 17A324')).toEqual([26, 0]);
    expect(parseXcodeVersion('xcode-select: error')).toBeNull();
  });

  it('says app-store-connect from Xcode 15.3, and app-store before it or when unsure', () => {
    expect(appStoreExportMethod([15, 3])).toBe('app-store-connect');
    expect(appStoreExportMethod([26, 0])).toBe('app-store-connect');
    expect(appStoreExportMethod([15, 2])).toBe('app-store');
    expect(appStoreExportMethod([14, 3])).toBe('app-store');
    expect(appStoreExportMethod(null)).toBe('app-store');
  });
});

describe('the bundle ids an App Store build signs', () => {
  it('reads every app and extension id from the archive configuration, whatever the config lists', () => {
    const bare = projectFrom('/w/jetbridge.config.json', testConfig());
    const boundary = fakeBoundary({ files: PROJECT_FILES });
    expect(projectBundleIds(boundary, bare, 'Release')).toEqual([
      'io.acme.app',
      'io.acme.app.uploadwidget',
    ]);
    expect(projectBundleIds(boundary, bare, 'Debug')).toEqual([
      'io.acme.app.dev',
      'io.acme.app.dev.uploadwidget',
    ]);
  });

  it("keys each id the way Xcode's c99extidentifier does", () => {
    // What xcodebuild 27 printed for these two.
    expect(signingKey('io.acme-app.9x')).toBe('io_acme_app_9x');
    expect(signingKey('9io.acme')).toBe('_io_acme');
  });

  it('names its profiles so that bundles prune never takes one for a variant', () => {
    // The closest a variant can come: label prefix "App", slug "store".
    const variants = groupVariants(
      [{ id: 'R1', identifier: 'io.acme.app.dev.store', name: 'App Store' }],
      [
        { id: 'P1', name: appStoreProfileName('io.acme.app'), createdDate: '' },
        { id: 'P2', name: 'App store app', createdDate: '' },
      ],
      testConfig({ variant: { displayName: 'App Dev' } }),
      new Set(),
    );
    expect(variants[0]!.profiles.map((profile) => profile.id)).toEqual(['P2']);

    const adHoc = groupVariants(
      [{ id: 'R1', identifier: 'io.acme.app.dev.hoc', name: 'Ad Hoc' }],
      [
        { id: 'P1', name: adHocProfileName('io.acme.app'), createdDate: '' },
        { id: 'P2', name: 'Ad hoc app', createdDate: '' },
      ],
      testConfig({ variant: { displayName: 'Ad Dev' } }),
      new Set(),
    );
    expect(adHoc[0]!.profiles.map((profile) => profile.id)).toEqual(['P2']);
  });
});

describe('an App Store link', () => {
  it('provisions App Store profiles over the distribution certificate, and registers nothing', async () => {
    const boundary = releaseBoundary();
    await release(boundary);

    const mutations = appleRequests(boundary).filter((request) => request.method !== 'GET');
    expect(mutations.map((request) => new URL(request.url).pathname)).toEqual([
      '/v1/profiles',
      '/v1/profiles',
    ]);
    const bodies = mutations.map(
      (request) =>
        JSON.parse(String(request.body)) as {
          data: { attributes: { name: string; profileType: string }; relationships: object };
        },
    );
    expect(bodies.map((body) => body.data.attributes)).toEqual([
      { name: 'App Store io.acme.app', profileType: 'IOS_APP_STORE' },
      { name: 'App Store io.acme.app.uploadwidget', profileType: 'IOS_APP_STORE' },
    ]);
    for (const body of bodies) {
      expect(body.data.relationships).toEqual({
        bundleId: { data: { type: 'bundleIds', id: expect.stringMatching(/_ROW$/) } },
        certificates: { data: [{ type: 'certificates', id: 'DIST' }] },
      });
    }
    expect(appleRequests(boundary).some((request) => request.url.includes('/v1/devices'))).toBe(
      false,
    );
  });

  it('archives with the requested versions and the profiles, letting xcodebuild create nothing', async () => {
    const boundary = releaseBoundary();
    await release(boundary);

    const archive = xcodebuild(boundary, 'archive');
    expect(archive).toEqual(
      expect.arrayContaining([
        '-configuration',
        'Release',
        'CURRENT_PROJECT_VERSION=42',
        'MARKETING_VERSION=1.4.0',
        'JETBRIDGE_STORE_STYLE_io_acme_app=Manual',
        `JETBRIDGE_STORE_IDENTITY_io_acme_app=${DIST_SHA1}`,
        'JETBRIDGE_STORE_PROFILE_io_acme_app=UUID-1',
        'JETBRIDGE_STORE_STYLE_io_acme_app_uploadwidget=Manual',
        `JETBRIDGE_STORE_IDENTITY_io_acme_app_uploadwidget=${DIST_SHA1}`,
        'JETBRIDGE_STORE_PROFILE_io_acme_app_uploadwidget=UUID-1',
        'CODE_SIGN_STYLE=$(JETBRIDGE_STORE_STYLE_$(PRODUCT_BUNDLE_IDENTIFIER:c99extidentifier):default=$(inherited))',
        'CODE_SIGN_IDENTITY=$(JETBRIDGE_STORE_IDENTITY_$(PRODUCT_BUNDLE_IDENTIFIER:c99extidentifier):default=$(inherited))',
        'PROVISIONING_PROFILE_SPECIFIER=$(JETBRIDGE_STORE_PROFILE_$(PRODUCT_BUNDLE_IDENTIFIER:c99extidentifier):default=$(inherited))',
      ]),
    );
    // Unscoped, these reach every Swift package target.
    expect(archive.filter((arg) => /^(CODE_SIGN_\w+|PROVISIONING_\w+)=[^$]/.test(arg))).toEqual([]);
    expect(archive.some((arg) => /^JETBRIDGE_(SIGN_STYLE|PROFILE_)/.test(arg))).toBe(false);
    for (const args of [archive, xcodebuild(boundary, '-exportArchive')]) {
      expect(args).not.toContain('-allowProvisioningUpdates');
      expect(args).not.toContain('-authenticationKeyPath');
    }
    expect(archive.some((arg) => arg.startsWith('JETBRIDGE_SUFFIX='))).toBe(false);
    expect(archive.some((arg) => arg.startsWith('JETBRIDGE_DISPLAY_NAME='))).toBe(false);
  });

  it('exports manually for App Store Connect, every bundle against its profile', async () => {
    const boundary = releaseBoundary();
    await release(boundary);

    const options = boundary.fs.read(`${WORK}/exportOptions.plist`);
    expect(options).toContain('<key>method</key>\n    <string>app-store-connect</string>');
    expect(options).toContain('<key>signingStyle</key>\n    <string>manual</string>');
    expect(options).toContain(`<key>signingCertificate</key>\n    <string>${DIST_SHA1}</string>`);
    expect(options).toContain('<key>io.acme.app</key>\n        <string>UUID-1</string>');
    expect(options).toContain(
      '<key>io.acme.app.uploadwidget</key>\n        <string>UUID-1</string>',
    );
    expect(options).not.toContain('io.kit');
  });

  it('writes the versions into a plist that spells them out, and nowhere else', async () => {
    const boundary = releaseBoundary();
    await release(boundary);

    expect(
      boundary.calls
        .filter((call) => call.command === 'plutil')
        .map((call) => call.args.slice(1).join(' ')),
    ).toEqual([
      `CFBundleShortVersionString -string 1.4.0 ${WIDGET}/Info.plist`,
      `CFBundleVersion -string 42 ${WIDGET}/Info.plist`,
      `ApplicationProperties.CFBundleShortVersionString -string 1.4.0 ${ARCHIVE}/Info.plist`,
      `ApplicationProperties.CFBundleVersion -string 42 ${ARCHIVE}/Info.plist`,
    ]);
  });

  it('publishes what the .ipa carries, with the method, and fetches no manifest', async () => {
    const boundary = releaseBoundary();
    const result = await release(boundary);

    const started = boundary.requests.find(
      (request) => request.method === 'POST' && request.url === PUBLISHER,
    );
    expect(JSON.parse(String(started!.body)).record).toMatchObject({
      method: 'app-store',
      bundleId: 'io.acme.app',
      version: '1.4.0',
      build: '42',
      versionTag: 'v1.4.0 · build 42',
    });
    expect(boundary.requests.some((request) => request.method === 'HEAD')).toBe(false);
    expect(result).toMatchObject({
      publishId: 'bld_abc123def456',
      installUrl: '',
      manifestUrl: '',
    });
  });

  it('refuses to publish an .ipa whose extension reports another version', async () => {
    const boundary = releaseBoundary({ shipped: { widgetBuild: '7' } });
    await expect(release(boundary)).rejects.toThrow(/PlugIns\/Upload Widget\.appex: 1\.4\.0 \(7\)/);
    expect(boundary.requests.some((request) => request.url.startsWith(PUBLISHER))).toBe(false);
  });

  it('checks the distribution certificate before it archives anything', async () => {
    const boundary = releaseBoundary({
      requests: appleStubs([
        {
          method: 'GET',
          url: '/v1/certificates?filter[certificateType]=DISTRIBUTION',
          body: { data: [] },
        },
      ]),
    });
    await expect(release(boundary)).rejects.toThrow(/Apple Distribution certificate/);
    expect(xcodebuild(boundary, 'archive')).toEqual([]);
  });

  it('names an archived bundle id Apple does not have, instead of registering it', async () => {
    const boundary = releaseBoundary({
      requests: appleStubs([
        { method: 'GET', url: 'filter[identifier]=io.acme.app.uploadwidget&', body: { data: [] } },
      ]),
    });
    await expect(release(boundary)).rejects.toThrow(
      /io\.acme\.app\.uploadwidget is not registered with Apple/,
    );
    // Before the archive it is only skipped: a target outside the scheme may never ship.
    expect(xcodebuild(boundary, 'archive').some((arg) => arg.includes('uploadwidget='))).toBe(
      false,
    );
    expect(xcodebuild(boundary, '-exportArchive')).toEqual([]);
    expect(
      appleRequests(boundary).some(
        (request) => request.method === 'POST' && request.url.includes('/v1/bundleIds'),
      ),
    ).toBe(false);
  });

  it('exports a bundle the project file does not name with a profile made after the archive', async () => {
    const boundary = releaseBoundary({
      watch: true,
      requests: appleStubs([
        {
          method: 'GET',
          url: 'filter[identifier]=io.acme.app.watch&',
          body: { data: [{ id: 'WATCH_ROW', attributes: { identifier: 'io.acme.app.watch' } }] },
        },
      ]),
    });
    await release(boundary);

    expect(xcodebuild(boundary, 'archive').some((arg) => arg.includes('watch'))).toBe(false);
    expect(boundary.fs.read(`${WORK}/exportOptions.plist`)).toContain(
      '<key>io.acme.app.watch</key>',
    );
  });

  it('stamps the build number it chose when none was given', async () => {
    const built = String(1_760_000_000);
    const boundary = releaseBoundary({ shipped: { appBuild: built, widgetBuild: built } });
    await release(boundary, { buildNumber: undefined });

    expect(xcodebuild(boundary, 'archive')).toContain(`CURRENT_PROJECT_VERSION=${built}`);
    const stamped = boundary.calls
      .filter((call) => call.command === 'plutil' && call.args[1] === 'CFBundleVersion')
      .map((call) => call.args.slice(3).join(' '));
    expect(stamped).toEqual([`${built} ${APP}/Info.plist`, `${built} ${WIDGET}/Info.plist`]);
  });

  it('is never a variant', async () => {
    const boundary = releaseBoundary();
    await expect(release(boundary, { suffix: 'wave' })).rejects.toThrow(JetbridgeError);
    expect(boundary.calls).toEqual([]);
  });
});

describe('a plain ad hoc link', () => {
  const adHoc = projectFrom(
    '/w/jetbridge.config.json',
    testConfig({
      variant: { displayName: 'Acme Dev', targets: [{ name: 'Acme' }, { name: 'Upload Widget' }] },
      ota: { exportMethod: 'ad-hoc', publisher: { url: PUBLISHER, token: '${FIGURA_TOKEN}' } },
    }),
  );

  /** The wiring docs/adopting.md asks for, with a distribution identity in Release. */
  const signedWith = (style: string, identity: string): Record<string, string> => ({
    [`/w/${PBXPROJ_PATH}`]: PBXPROJ.replace(
      /PRODUCT_BUNDLE_IDENTIFIER = io\.acme\.app(\.uploadwidget)?;/g,
      `$&
				CODE_SIGN_IDENTITY = "${identity}";
				CODE_SIGN_STYLE = "$(JETBRIDGE_SIGN_STYLE)";
				JETBRIDGE_SIGN_STYLE = ${style};`,
    ),
  });

  const MANIFEST = 'https://figura.test/ota/tok123/manifest.plist';
  const requests = (devices = [{ id: 'D1' }, { id: 'D2' }]): StubbedRequest[] => [
    ...appleStubs([{ method: 'GET', url: '/v1/devices?', body: { data: devices } }]),
    {
      method: 'POST',
      url: '/complete',
      body: {
        id: 'bld_abc123def456',
        installUrl: 'https://figura.test/ota/tok123',
        indexUrl: 'https://figura.test/ota',
        manifestUrl: MANIFEST,
      },
    },
    { method: 'HEAD', url: MANIFEST, status: 200 },
  ];

  const link = (boundary: FakeBoundary) =>
    otaInstall(boundary, adHoc, { suffix: '', displayName: 'Acme Dev' });

  const conflicted = () =>
    releaseBoundary({
      requests: requests(),
      files: signedWith('Automatic', 'Apple Distribution'),
    });

  it('signs with ad hoc profiles when the project pairs automatic signing with a distribution identity', async () => {
    const boundary = conflicted();
    const result = await link(boundary);

    const created = appleRequests(boundary)
      .filter((request) => request.method !== 'GET')
      .map((request) => ({
        path: new URL(request.url).pathname,
        ...(JSON.parse(String(request.body)) as {
          data: { attributes: object; relationships: object };
        }),
      }));
    expect(created.map((request) => request.path)).toEqual(['/v1/profiles', '/v1/profiles']);
    expect(created.map((request) => request.data.attributes)).toEqual([
      { name: 'Ad Hoc io.acme.app', profileType: 'IOS_APP_ADHOC' },
      { name: 'Ad Hoc io.acme.app.uploadwidget', profileType: 'IOS_APP_ADHOC' },
    ]);
    for (const request of created) {
      expect(request.data.relationships).toMatchObject({
        certificates: { data: [{ type: 'certificates', id: 'DIST' }] },
        devices: {
          data: [
            { type: 'devices', id: 'D1' },
            { type: 'devices', id: 'D2' },
          ],
        },
      });
    }

    const archive = xcodebuild(boundary, 'archive');
    expect(archive).toEqual(
      expect.arrayContaining([
        'JETBRIDGE_DISPLAY_NAME=Acme Dev',
        'JETBRIDGE_STORE_STYLE_io_acme_app=Manual',
        `JETBRIDGE_STORE_IDENTITY_io_acme_app=${DIST_SHA1}`,
        'JETBRIDGE_STORE_PROFILE_io_acme_app=UUID-1',
        'JETBRIDGE_STORE_STYLE_io_acme_app_uploadwidget=Manual',
      ]),
    );
    for (const args of [archive, xcodebuild(boundary, '-exportArchive')]) {
      expect(args).not.toContain('-allowProvisioningUpdates');
    }

    const options = boundary.fs.read(`${WORK}/exportOptions.plist`);
    expect(options).toContain('<key>method</key>\n    <string>ad-hoc</string>');
    expect(options).toContain('<key>signingStyle</key>\n    <string>manual</string>');
    expect(options).toContain('<key>io.acme.app.uploadwidget</key>');
    expect(options).not.toContain('manageAppVersionAndBuildNumber');
    expect(result.installUrl).toBe('https://figura.test/ota/tok123');
  });

  it.each([
    ['automatic signing with a development identity', 'Automatic', 'Apple Development'],
    ['manual signing', 'Manual', 'Apple Distribution'],
  ])("leaves a project's own signing alone: %s", async (_name, style, identity) => {
    const boundary = releaseBoundary({
      requests: requests(),
      files: signedWith(style, identity),
    });
    await link(boundary);

    expect(appleRequests(boundary)).toEqual([]);
    const archive = xcodebuild(boundary, 'archive');
    expect(archive).toContain('-allowProvisioningUpdates');
    expect(archive.some((arg) => arg.startsWith('CODE_SIGN'))).toBe(false);
    expect(boundary.fs.read(`${WORK}/exportOptions.plist`)).toContain('<string>automatic</string>');
  });

  it('fails before the archive when no device is registered', async () => {
    const boundary = releaseBoundary({
      requests: requests([]),
      files: signedWith('Automatic', 'Apple Distribution'),
    });
    await expect(link(boundary)).rejects.toThrow(/no enabled iOS devices/);
    expect(xcodebuild(boundary, 'archive')).toEqual([]);
  });
});
