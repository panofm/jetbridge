/**
 * `ota.publisher` hands the build to a server instead of a bucket. The server is
 * a stub here; what is asserted is the protocol in docs/publisher.md.
 */
import { describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { repositoryOf } from '../src/git.js';
import { publish, reindex, type BuildMetadata } from '../src/ota.js';
import { JetbridgeError, projectFrom } from '../src/project.js';
import { testConfig } from './helpers/config.js';
import { fakeBoundary, type StubbedRequest } from './helpers/fake-boundary.js';

const PUBLISHER = 'https://figura.test/v1/ota/builds';
const MANIFEST = 'https://api.figura.test/ota/tok123/manifest.plist';
const IPA = '/tmp/work/export/Acme.ipa';

const config = testConfig({
  project: { appIcon: 'assets/icon.png' },
  ota: { publisher: { url: PUBLISHER, token: '${FIGURA_TOKEN}' } },
});
const project = projectFrom('/w/jetbridge.config.json', config);
const ota = config.ota!;

const meta: BuildMetadata = {
  appName: 'Acme',
  bundleId: 'io.acme.app.dev',
  version: '1.4.0',
  build: '1721000100',
  versionTag: '1.4.0 (1721000100)',
  teamId: 'ABCDE12345',
  signedBy: 'Apple Development',
  archs: 'arm64',
  minIos: '17.0',
  sdk: 'iphoneos18.0',
  xcodeBuild: '16A242d',
  configuration: 'Release',
  branch: 'main',
  commit: 'ab12cd3',
  dirty: false,
  variantBadge: '',
  builtAt: '2024-07-14 23:35:00 UTC',
};

// The stub matches the first substring, so the more specific URLs come first.
const serverStubs = (overrides: StubbedRequest[] = []): StubbedRequest[] => [
  ...overrides,
  {
    method: 'POST',
    url: '/complete',
    body: {
      installUrl: 'https://figura.test/ota/tok123',
      manifestUrl: MANIFEST,
      indexUrl: 'https://figura.test/app/acme/builds',
      builds: 7,
      id: 'bld_abc123def456',
    },
  },
  {
    method: 'POST',
    url: PUBLISHER,
    status: 201,
    body: {
      id: 'b1',
      ipaUpload: {
        url: 'https://s3.test/ipa?sig=1',
        headers: { 'Content-Type': 'application/octet-stream' },
      },
      iconUpload: { url: 'https://s3.test/icon?sig=2', headers: { 'Content-Type': 'image/png' } },
      completeUrl: `${PUBLISHER}/b1/complete`,
    },
  },
  { method: 'PUT', url: 'https://s3.test/', status: 200 },
  { method: 'HEAD', url: MANIFEST, status: 200 },
];

const boundaryWith = (requests: StubbedRequest[], env = { FIGURA_TOKEN: 'fig_secret' }) =>
  fakeBoundary({
    env,
    commands: [
      { match: ['git', 'rev-parse', 'HEAD'], stdout: `${'ab12cd3'.padEnd(40, '0')}\n` },
      { match: ['git', 'status', '--porcelain'], stdout: '' },
      {
        match: ['git', 'remote', 'get-url', 'origin'],
        stdout: 'https://x-token:s3cret@github.com/acme/app.git\n',
      },
    ],
    files: { [IPA]: 'ipa-bytes', '/w/assets/icon.png': 'PNG' },
    requests,
  });

const failure = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(JetbridgeError);
    return (error as Error).message;
  }
  throw new Error('expected a failure');
};

describe('publishing through a server', () => {
  it('registers the build, uploads to the URLs it was given, then completes', async () => {
    const boundary = boundaryWith(serverStubs());
    const result = await publish(boundary, project, { ota, ipa: IPA, meta });

    expect(boundary.requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      `POST ${PUBLISHER}`,
      'PUT https://s3.test/ipa?sig=1',
      'PUT https://s3.test/icon?sig=2',
      `POST ${PUBLISHER}/b1/complete`,
      `HEAD ${MANIFEST}`,
    ]);
    const [start, ipa, icon, complete] = boundary.requests;
    expect(start!.headers.authorization).toBe('Bearer fig_secret');
    expect(JSON.parse(String(start!.body))).toEqual({
      record: {
        buildId: 'io.acme.app.dev-1721000100',
        appName: 'Acme',
        bundleId: 'io.acme.app.dev',
        version: '1.4.0',
        build: '1721000100',
        versionTag: '1.4.0 (1721000100)',
        variantBadge: '',
        branch: 'main',
        commit: 'ab12cd3',
        dirty: false,
        builtAt: '2024-07-14 23:35:00 UTC',
        ipaSizeBytes: 9,
        commitSha: 'ab12cd3'.padEnd(40, '0'),
        repository: 'github.com/acme/app',
        method: 'development',
      },
      icon: true,
    });
    // The presigned URL carries its own auth: the token must not travel to it.
    expect(ipa!.headers).toEqual({ 'Content-Type': 'application/octet-stream' });
    expect(new TextDecoder().decode(ipa!.body as Uint8Array)).toBe('ipa-bytes');
    expect(icon!.headers).toEqual({ 'Content-Type': 'image/png' });
    expect(complete!.headers.authorization).toBe('Bearer fig_secret');

    expect(result.installUrl).toBe('https://figura.test/ota/tok123');
    expect(result.manifestUrl).toBe(MANIFEST);
    expect(result.indexUrl).toBe('https://figura.test/app/acme/builds');
    expect(result.builds).toBe(7);
    expect(result.publishId).toBe('bld_abc123def456');
    expect(result.record.ipaSizeBytes).toBe(9);
  });

  it('skips the icon when the project has none', async () => {
    const noIcon = testConfig({ ota: { publisher: { url: PUBLISHER, token: '${FIGURA_TOKEN}' } } });
    const boundary = boundaryWith(serverStubs());
    await publish(boundary, projectFrom('/w/jetbridge.config.json', noIcon), {
      ota: noIcon.ota!,
      ipa: IPA,
      meta,
    });
    expect(JSON.parse(String(boundary.requests[0]!.body)).icon).toBe(false);
    expect(boundary.requests.filter((r) => r.method === 'PUT')).toHaveLength(1);
  });

  it('names the variable when the token is not set', async () => {
    const boundary = boundaryWith(serverStubs(), {} as { FIGURA_TOKEN: string });
    const message = await failure(() => publish(boundary, project, { ota, ipa: IPA, meta }));
    expect(message).toContain('FIGURA_TOKEN');
    expect(boundary.requests).toHaveLength(0);
  });

  it("quotes the server's own error", async () => {
    const boundary = boundaryWith(
      serverStubs([
        { method: 'POST', url: PUBLISHER, status: 413, body: { error: 'ipa exceeds 2 GiB' } },
      ]),
    );
    const message = await failure(() => publish(boundary, project, { ota, ipa: IPA, meta }));
    expect(message).toContain('HTTP 413');
    expect(message).toContain('ipa exceeds 2 GiB');
  });

  it('refuses a response it cannot read', async () => {
    const boundary = boundaryWith(
      serverStubs([{ method: 'POST', url: PUBLISHER, status: 201, body: { id: 'b1' } }]),
    );
    const message = await failure(() => publish(boundary, project, { ota, ipa: IPA, meta }));
    expect(message).toContain('does not understand');
  });

  it('still checks that the phone can fetch the manifest', async () => {
    const boundary = boundaryWith(serverStubs([{ method: 'HEAD', url: MANIFEST, status: 403 }]));
    const message = await failure(() => publish(boundary, project, { ota, ipa: IPA, meta }));
    expect(message).toContain('HTTP 403');
    expect(message).toContain(PUBLISHER);
  });

  it('has no bucket index to rebuild', async () => {
    const message = await failure(() => reindex(boundaryWith([]), project));
    expect(message).toContain('ota.publisher');
  });
});

describe('publishing an App Store build', () => {
  const appStore = testConfig({
    project: { appIcon: 'assets/icon.png' },
    ota: { exportMethod: 'app-store', publisher: { url: PUBLISHER, token: '${FIGURA_TOKEN}' } },
  });
  const appStoreProject = projectFrom('/w/jetbridge.config.json', appStore);
  const release = { ...meta, bundleId: 'io.acme.app', version: '1.4.0', build: '42' };
  const completeWithout = (...dropped: string[]): StubbedRequest => {
    const body: Record<string, unknown> = {
      id: 'bld_abc123def456',
      installUrl: 'https://figura.test/ota/tok123',
      manifestUrl: MANIFEST,
      indexUrl: 'https://figura.test/app/acme/builds',
    };
    for (const key of dropped) delete body[key];
    return { method: 'POST', url: '/complete', body };
  };

  it('tells the server the method, and the bundle id and versions the .ipa carries', async () => {
    const boundary = boundaryWith(serverStubs([completeWithout()]));
    await publish(boundary, appStoreProject, { ota: appStore.ota!, ipa: IPA, meta: release });
    const record = JSON.parse(String(boundary.requests[0]!.body)).record;
    expect(record).toMatchObject({
      method: 'app-store',
      bundleId: 'io.acme.app',
      version: '1.4.0',
      build: '42',
    });
  });

  it('fetches no manifest, because nothing installs it', async () => {
    const boundary = boundaryWith(serverStubs([completeWithout()]));
    await publish(boundary, appStoreProject, { ota: appStore.ota!, ipa: IPA, meta: release });
    expect(boundary.requests.some((r) => r.method === 'HEAD')).toBe(false);
  });

  it('accepts a server that returns no install, manifest or index URL', async () => {
    const boundary = boundaryWith(
      serverStubs([completeWithout('installUrl', 'manifestUrl', 'indexUrl')]),
    );
    const result = await publish(boundary, appStoreProject, {
      ota: appStore.ota!,
      ipa: IPA,
      meta: release,
    });
    expect(result).toMatchObject({
      publishId: 'bld_abc123def456',
      installUrl: '',
      manifestUrl: '',
      indexUrl: '',
    });
  });

  it('still wants every URL for a build a phone installs', async () => {
    const boundary = boundaryWith(serverStubs([completeWithout('manifestUrl')]));
    const message = await failure(() => publish(boundary, project, { ota, ipa: IPA, meta }));
    expect(message).toContain('does not understand');
  });
});

describe('the repository a build names', () => {
  it('reads ssh and https remotes, and drops credentials', () => {
    expect(repositoryOf('git@github.com:acme/app.git')).toBe('github.com/acme/app');
    expect(repositoryOf('https://x-token:s3cret@github.com/acme/app.git')).toBe(
      'github.com/acme/app',
    );
    expect(repositoryOf('ssh://git@gitlab.example.com/team/app')).toBe(
      'gitlab.example.com/team/app',
    );
    expect(repositoryOf('/local/path')).toBe('');
  });
});

describe('the publisher config', () => {
  const base = {
    configVersion: 1,
    project: {
      iosDir: 'ios',
      xcodeproj: 'Acme.xcodeproj',
      scheme: 'Acme',
      teamId: 'ABCDE12345',
      baseBundleId: 'io.acme.app.dev',
    },
    variant: { displayName: 'Acme Dev' },
  };
  const storage = { bucket: 'b', publicBaseUrl: 'https://b.example.com' };

  it('takes the token from a default variable name', () => {
    const result = parseConfig({ ...base, ota: { publisher: { url: PUBLISHER } } });
    expect(result.ok && result.config.ota?.publisher?.token).toBe('${JETBRIDGE_PUBLISH_TOKEN}');
  });

  it('wants exactly one of a bucket and a publisher', () => {
    expect(parseConfig({ ...base, ota: {} }).ok).toBe(false);
    expect(parseConfig({ ...base, ota: { storage, publisher: { url: PUBLISHER } } }).ok).toBe(
      false,
    );
    expect(parseConfig({ ...base, ota: { storage } }).ok).toBe(true);
  });

  it('refuses a plain-http publisher, which would send the token in the clear', () => {
    expect(parseConfig({ ...base, ota: { publisher: { url: 'http://figura.test/x' } } }).ok).toBe(
      false,
    );
  });
});
