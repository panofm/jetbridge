/**
 * Over-the-air delivery: archive, export an .ipa, upload it to a bucket, and
 * print a URL the phone can open in Safari.
 *
 * This is the path for when the phone is not on the desk. Everything it shares
 * with the cabled install — variant naming, provisioning, the entitlement swap
 * — is imported, not repeated. What is genuinely different is here: the archive
 * verb, the export, the metadata read back out of the archive, and the bucket.
 *
 * The order of the last two steps is the load-bearing part. The manifest is
 * fetched over HTTPS BEFORE any URL is printed, because a bucket that accepts
 * the upload and then serves 403 is the common misconfiguration and iOS reports
 * it only as "Cannot connect".
 */
import { join } from 'node:path';
import {
  appStoreArchiveHint,
  appStoreExportMethod,
  appStoreSigning,
  configuredBundleIds,
  installedXcode,
  provisionAppStore,
} from './app-store.js';
import { requireCredentials } from './asc.js';
import { fillTemplate, readTemplate } from './assets.js';
import type { Boundary } from './boundary.js';
import { resolveTargets, type ResolvedTarget } from './bundle-ids.js';
import {
  authArgs,
  buildNumber,
  buildNumberDetail,
  generateProject,
  requireToolchain,
  runHook,
  explainBuildFailure,
} from './build.js';
import type { Config, OtaConfig } from './config.js';
import { assertVariantEntitlements, withEntitlementSwap } from './entitlements.js';
import { gitStamp, projectRepository, stampSetting, type GitStamp } from './git.js';
import {
  escapeHtml,
  itmsServicesUrl,
  renderExportOptionsPlist,
  renderManifestPlist,
} from './manifest.js';
import { plistString, readPlistFile } from './plist.js';
import { fail, type Project } from './project.js';
import { certificateTypeFor, provisionVariant, targetBundleId } from './provision.js';
import { signSettings, variantSettings, type SigningProfiles } from './signing.js';
import {
  bucketOf,
  createStore,
  credentials,
  objectKey,
  projectToken,
  publicUrl,
  verifyReachable,
  type ObjectStore,
  type S3Factory,
} from './storage.js';
import { publisherToken, publishToServer, type PublishedRecord } from './publisher.js';
import { bundleIdFor } from './variant.js';
import { derivedDataPath, scratchPath } from './wired.js';
import { assertConfiguration } from './xcodeproject.js';
import {
  archivedBundles,
  assertVersions,
  ipaBundles,
  stampArchive,
  type RequestedVersions,
} from './versions.js';

/**
 * The profile a signed export needs.
 *
 * Every one of these installs over the air on the devices its profile names.
 * They differ in the CERTIFICATE they require, which is the whole reason the
 * choice is exposed: a development profile signs with the certificate every
 * developer already has, while ad hoc and in-house need a distribution
 * certificate the team may not have issued. An App Store profile installs on no
 * device at all.
 */
const PROFILE_TYPES: Record<OtaConfig['exportMethod'], string> = {
  development: 'IOS_APP_DEVELOPMENT',
  'ad-hoc': 'IOS_APP_ADHOC',
  enterprise: 'IOS_APP_INHOUSE',
  'app-store': 'IOS_APP_STORE',
};

const IPA_NAME = 'app.ipa';
const REGISTRY_NAME = 'builds.json';

// ─── build metadata ──────────────────────────────────────────────────────────

export interface BuildMetadata {
  appName: string;
  bundleId: string;
  version: string;
  build: string;
  versionTag: string;
  teamId: string;
  /** Certificate type only. The page is URL-gated, not secret — no serial. */
  signedBy: string;
  archs: string;
  minIos: string;
  sdk: string;
  xcodeBuild: string;
  configuration: string;
  branch: string;
  commit: string;
  dirty: boolean;
  variantBadge: string;
  /** `YYYY-MM-DD HH:MM:SS UTC`, from the boundary clock. */
  builtAt: string;
}

/** `Apple Distribution: Dev Eloper (ABCDE12345)` → `Apple Distribution`. */
const certificateType = (identity: string): string => identity.split(':')[0]!.trim() || 'unknown';

/** `YYYY-MM-DD HH:MM:SS UTC`. UTC, not local: a build page is read by other people. */
export const utcStamp = (unixSeconds: number): string =>
  new Date(unixSeconds * 1000).toISOString().replace('T', ' ').replace(/\..+$/, ' UTC');

/** Branch, short SHA and whether the tree was dirty. Absent git is not an error. */
export async function gitProvenance(
  boundary: Boundary,
  root: string,
): Promise<{ branch: string; commit: string; dirty: boolean }> {
  const git = async (...args: string[]): Promise<string> => {
    const result = await boundary.exec.run('git', ['-C', root, ...args], { allowFail: true });
    return result.ok ? result.stdout.trim() : '';
  };
  const branch = await git('rev-parse', '--abbrev-ref', 'HEAD');
  return {
    branch: branch === 'HEAD' || branch === '' ? 'detached HEAD' : branch,
    commit: (await git('rev-parse', '--short', 'HEAD')) || '—',
    // A dirty tree means the .ipa matches no commit. The page says so rather
    // than printing a SHA that quietly misrepresents what is installing.
    dirty: (await git('status', '--porcelain')) !== '',
  };
}

/**
 * Everything the install page claims, read back out of the archive that
 * produced the .ipa — so the page cannot describe a build that was not made.
 */
export async function archiveMetadata(
  boundary: Boundary,
  project: Project,
  options: { archivePath: string; suffix: string; configuration: string },
): Promise<BuildMetadata> {
  const archivePlist = join(options.archivePath, 'Info.plist');
  if (!boundary.fs.exists(archivePlist)) {
    fail(
      `the archive at ${options.archivePath} has no Info.plist — the archive step did not finish`,
    );
  }
  const archive = readPlistFile(boundary, archivePlist);
  if (!archive) {
    fail(
      `could not read ${archivePlist}.\n` +
        '  Check it with `plutil -p` — the bundle id and version of the build are read from it.',
    );
  }
  const properties = 'ApplicationProperties';

  const applicationPath = plistString(archive, `${properties}.ApplicationPath`, '');
  const appPlist = applicationPath
    ? join(options.archivePath, 'Products', applicationPath, 'Info.plist')
    : '';
  // The app's plist only supplies fields that already have a fallback, so an
  // unreadable one costs a row on the page, never the publish.
  const app =
    (appPlist && boundary.fs.exists(appPlist) ? readPlistFile(boundary, appPlist) : null) ?? {};

  const version = plistString(archive, `${properties}.CFBundleShortVersionString`, '0.0.0');
  const build = plistString(archive, `${properties}.CFBundleVersion`, '0');
  const provenance = await gitProvenance(boundary, project.root);

  return {
    appName: plistString(
      app,
      'CFBundleDisplayName',
      plistString(app, 'CFBundleName', project.config.variant.displayName),
    ),
    bundleId: plistString(
      archive,
      `${properties}.CFBundleIdentifier`,
      project.config.project.baseBundleId,
    ),
    version,
    build,
    versionTag: `v${version} · build ${build}`,
    teamId: plistString(archive, `${properties}.Team`, project.config.project.teamId),
    signedBy: certificateType(plistString(archive, `${properties}.SigningIdentity`, 'unknown')),
    archs: plistString(archive, `${properties}.Architectures`, 'arm64'),
    minIos: plistString(app, 'MinimumOSVersion', '—'),
    sdk: plistString(app, 'DTPlatformVersion', '—'),
    xcodeBuild: plistString(app, 'DTXcodeBuild', '—'),
    configuration: options.configuration,
    ...provenance,
    variantBadge: options.suffix ? `variant · ${options.suffix}` : 'plain',
    builtAt: utcStamp(boundary.now()),
  };
}

// ─── the registry and the pages ──────────────────────────────────────────────

/**
 * One row per uploaded build, kept in the bucket. It is the source of truth for
 * the index page, which is why the page can be rebuilt from bucket state alone
 * without re-archiving anything.
 */
export interface BuildRecord {
  /** `<bundleId>-<build>`: unique per variant and version, and a key segment. */
  buildId: string;
  appName: string;
  bundleId: string;
  version: string;
  build: string;
  versionTag: string;
  variantBadge: string;
  branch: string;
  commit: string;
  dirty: boolean;
  ipaSizeLabel: string;
  ipaSizeBytes: number;
  builtAt: string;
  /** ISO instant of the upload — the sort key. */
  uploadedAt: string;
}

export const buildIdFor = (meta: BuildMetadata): string => `${meta.bundleId}-${meta.build}`;

export const megabytes = (bytes: number): string => `${Math.floor(bytes / 1024 / 1024)} MB`;

const brandTitle = (config: Config, ota: OtaConfig): string =>
  ota.branding.title ?? config.variant.displayName;

/** Six-digit hex, so it drops straight into the template's CSS variable. */
const brandAccent = (ota: OtaConfig): string => ota.branding.accent ?? '#f4f0e6';

/** One card. Every developer-controlled value is escaped on the way in. */
function renderRow(record: BuildRecord, manifestUrl: string): string {
  const x = escapeHtml;
  const commit = record.dirty ? `${record.commit} (dirty)` : record.commit;
  return `    <div class="build">
      <div class="top">
        <span class="title">${x(record.appName)}</span>
        <span class="badge">${x(record.variantBadge)}</span>
      </div>
      <dl>
        <dt>Bundle</dt><dd>${x(record.bundleId)}</dd>
        <dt>Version</dt><dd>${x(record.version)} <span class="dim">· build ${x(record.build)}</span></dd>
        <dt>Branch</dt><dd>${x(record.branch)}</dd>
        <dt>Commit</dt><dd>${x(commit)}</dd>
        <dt>Size</dt><dd>${x(record.ipaSizeLabel)}</dd>
        <dt>Built</dt><dd>${x(record.builtAt)}</dd>
      </dl>
      <a class="install-btn" href="${x(itmsServicesUrl(manifestUrl))}">Install ${x(record.versionTag)}</a>
    </div>`;
}

export interface IndexOptions {
  config: Config;
  ota: OtaConfig;
  token: string;
  generatedAt: string;
}

/** The rolling page, newest first. Pure: no bucket, no clock. */
export function renderIndexPage(records: BuildRecord[], options: IndexOptions): string {
  const sorted = sortRecords(records);
  const rows = sorted.length
    ? sorted
        .map((record) =>
          renderRow(
            record,
            publicUrl(
              options.ota,
              objectKey(options.ota, options.token, 'builds', record.buildId, 'manifest.plist'),
            ),
          ),
        )
        .join('\n')
    : '    <p class="empty">No builds uploaded yet.</p>';

  return fillTemplate(readTemplate('index-page.html'), {
    BRAND_TITLE: escapeHtml(brandTitle(options.config, options.ota)),
    ACCENT: brandAccent(options.ota),
    BUILD_COUNT: String(sorted.length),
    ROWS: rows,
    GENERATED_AT: escapeHtml(options.generatedAt),
  });
}

/** The per-build page: the spec sheet plus one install link. Pure. */
export function renderInstallPage(
  meta: BuildMetadata,
  options: { config: Config; ota: OtaConfig; manifestUrl: string; ipaSizeLabel: string },
): string {
  const x = escapeHtml;
  return fillTemplate(readTemplate('install-page.html'), {
    BRAND_TITLE: x(brandTitle(options.config, options.ota)),
    ACCENT: brandAccent(options.ota),
    APP_NAME: x(meta.appName),
    VARIANT_BADGE: x(meta.variantBadge),
    BUNDLE_ID: x(meta.bundleId),
    VERSION: x(meta.version),
    BUILD: x(meta.build),
    GIT_BRANCH: x(meta.branch),
    GIT_COMMIT: x(meta.dirty ? `${meta.commit} (dirty)` : meta.commit),
    CONFIGURATION: x(meta.configuration),
    ARCHS: x(meta.archs),
    IPA_SIZE: x(options.ipaSizeLabel),
    MIN_IOS: x(meta.minIos),
    SDK: x(meta.sdk),
    XCODE_BUILD: x(meta.xcodeBuild),
    SIGNED_BY: x(meta.signedBy),
    TEAM_ID: x(meta.teamId),
    BUILT_AT: x(meta.builtAt),
    INSTALL_HREF: x(itmsServicesUrl(options.manifestUrl)),
  });
}

const sortRecords = (records: BuildRecord[]): BuildRecord[] =>
  [...records].sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));

/**
 * Fold a build into the registry: a rebuild of the same version replaces its
 * own row rather than appearing twice, then the oldest fall off the end.
 */
export function mergeRecords(
  existing: BuildRecord[],
  record: BuildRecord,
  maxBuilds: number,
): BuildRecord[] {
  const kept = existing.filter((row) => row.buildId !== record.buildId);
  return sortRecords([record, ...kept]).slice(0, maxBuilds);
}

async function readRegistry(store: ObjectStore, key: string): Promise<BuildRecord[]> {
  const text = await store.getText(key);
  if (!text) return [];
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as BuildRecord[]) : [];
  } catch {
    // A corrupt registry must not block a publish: the page is rebuilt from
    // what uploads now, and the bad object is overwritten by this run.
    return [];
  }
}

// ─── archive and export ──────────────────────────────────────────────────────

export interface ArchiveRequest {
  configuration: string;
  suffix: string;
  displayName: string;
  profiles: SigningProfiles;
  archivePath: string;
  buildNumber: string;
  /** `MARKETING_VERSION`; the project's own when absent. */
  marketingVersion?: string;
  /** Sign manually against `profiles` even without a variant: an App Store archive. */
  manual?: boolean;
  /** `JETBRIDGE_SIGN_IDENTITY`, for a project that reads it into `CODE_SIGN_IDENTITY`. */
  signIdentity?: string;
  /** Let xcodebuild create profiles. Off for an App Store archive. */
  provisioningUpdates?: boolean;
  /** Drop `-quiet` from the archive, so the whole log streams out. */
  verbose?: boolean;
  /** Decides which signing identity the archive must use. */
  profileType: string;
  /** Where compiled output is cached between runs. */
  derivedDataPath: string;
  gitSha?: string;
}

export function archiveArgs(
  boundary: Boundary,
  project: Project,
  request: ArchiveRequest,
): string[] {
  const { config } = project;
  return [
    'archive',
    ...project.xcodebuildTarget(),
    '-scheme',
    config.project.scheme,
    '-configuration',
    request.configuration,
    '-destination',
    'generic/platform=iOS',
    '-archivePath',
    request.archivePath,
    // Without this the archive lands in Xcode's shared DerivedData, where it
    // competes with the GUI and with every other variant — so an archive
    // recompiles from cold even when the same variant was just built. The
    // cabled path has always passed it; the archive not doing so was the
    // slowest thing in the tool.
    '-derivedDataPath',
    request.derivedDataPath,
    `CURRENT_PROJECT_VERSION=${request.buildNumber}`,
    ...(request.marketingVersion ? [`MARKETING_VERSION=${request.marketingVersion}`] : []),
    ...(request.gitSha ? [`JETBRIDGE_GIT_SHA=${request.gitSha}`] : []),
    ...variantSettings(request.suffix, request.displayName),
    ...signSettings(
      request.manual ?? Boolean(request.suffix),
      request.profiles,
      resolveTargets(boundary, project),
    ),
    ...(request.signIdentity ? [`JETBRIDGE_SIGN_IDENTITY=${request.signIdentity}`] : []),
    // Deliberately NOT setting CODE_SIGN_IDENTITY here, even though an ad hoc
    // profile needs a distribution one. A build setting on the xcodebuild
    // command line applies to EVERY target in the build, including each Swift
    // package dependency — and they answer with "Signing for
    // "GoogleUtilities_…" requires a development team", one line per package.
    // Scoping a setting to a single target is not something a command line can
    // express, so the identity belongs to the project's own configuration and
    // `ota.exportMethod` has to agree with it.
    ...(request.provisioningUpdates === false
      ? []
      : ['-allowProvisioningUpdates', ...authArgs(boundary, config)]),
    ...(request.verbose ? [] : ['-quiet']),
  ];
}

/**
 * `-allowProvisioningUpdates` on the export too, not only the archive: it lets
 * xcodebuild refresh a profile that went stale because a certificate was
 * rotated or a device was registered after it was minted. Without it the export
 * fails with "profile doesn't include signing certificate" and the only fix is
 * Xcode's Organizer by hand. An App Store export names every profile, so it
 * runs without it and xcodebuild cannot create anything on the account.
 */
export function exportArgs(
  boundary: Boundary,
  config: Config,
  options: ExportPaths & { provisioningUpdates?: boolean },
): string[] {
  return [
    '-exportArchive',
    '-archivePath',
    options.archivePath,
    '-exportOptionsPlist',
    options.optionsPlist,
    '-exportPath',
    options.exportDir,
    ...(options.provisioningUpdates === false
      ? []
      : ['-allowProvisioningUpdates', ...authArgs(boundary, config)]),
    '-quiet',
  ];
}

interface ExportPaths {
  archivePath: string;
  exportDir: string;
  optionsPlist: string;
}

/** The bundle id → profile name map an export plist needs for a variant. */
export function exportProfileMap(
  targets: ResolvedTarget[],
  config: Config,
  suffix: string,
  profiles: SigningProfiles,
): Record<string, string> {
  if (!suffix) return {};
  const map: Record<string, string> = {};
  for (const target of targets) {
    const profile = profiles.byTarget[target.name];
    if (profile) map[targetBundleId(target, suffix, config)] = profile;
  }
  return map;
}

/**
 * The one failure this step has that names the wrong thing.
 *
 * An ad hoc profile embeds a distribution certificate, so a project whose
 * configuration signs with "Apple Development" can never match it — and Xcode
 * blames the profile. jetbridge cannot fix it by passing an identity, because a
 * build setting on the command line reaches every Swift package target too and
 * they fail demanding a development team. So the project's configuration and
 * `ota.exportMethod` have to agree, and the person needs to be told which knob
 * that is.
 */
export function signingIdentityHint(profileType: string, output: string): string {
  const mismatched =
    certificateTypeFor(profileType) === 'DISTRIBUTION' &&
    /doesn't include signing certificate/i.test(output);
  if (!mismatched) return '';
  return (
    `\n\n  This build signs with a development identity, but ota.exportMethod is set to a` +
    `\n  distribution one, so no profile can ever match it. Either set ota.exportMethod to` +
    `\n  "development" — it still installs over the air on every registered device — or` +
    `\n  configure that build configuration to sign with an Apple Distribution identity.`
  );
}

async function runArchive(
  boundary: Boundary,
  project: Project,
  request: ArchiveRequest,
): Promise<void> {
  await boundary.report.run('archive', 'archived', async (step) => {
    step.detail(buildNumberDetail(request.buildNumber));
    step.data({ buildNumber: request.buildNumber, configuration: request.configuration });
    const result = await boundary.exec.run('xcodebuild', archiveArgs(boundary, project, request), {
      cwd: project.root,
      allowFail: true,
    });
    if (!result.ok) {
      const output = `${result.stdout}\n${result.stderr}`;
      fail(
        `xcodebuild archive failed:\n${explainBuildFailure(result.stdout, result.stderr)}` +
          (request.profileType === PROFILE_TYPES['app-store']
            ? appStoreArchiveHint(output)
            : signingIdentityHint(request.profileType, output)),
      );
    }
    if (!boundary.fs.exists(request.archivePath)) {
      fail(
        `the archive reported success but produced nothing at ${request.archivePath}.\n` +
          '  Check that the scheme is shared and archives from Xcode.',
      );
    }
  });
}

/** Export the .ipa and return its path. The filename is the product's, not ours. */
async function runExport(
  boundary: Boundary,
  project: Project,
  options: ExportPaths & { provisioningUpdates?: boolean },
): Promise<string> {
  return boundary.report.run('export', 'exported .ipa', async () => {
    const result = await boundary.exec.run(
      'xcodebuild',
      exportArgs(boundary, project.config, options),
      { cwd: project.root, allowFail: true },
    );
    if (!result.ok) {
      fail(
        `xcodebuild -exportArchive failed:\n${explainBuildFailure(result.stdout, result.stderr)}`,
      );
    }
    const produced = boundary.fs
      .readdir(options.exportDir)
      .filter((name) => name.endsWith('.ipa'))
      .sort();
    const ipa = produced[0];
    if (!ipa) {
      fail(
        `the export produced no .ipa in ${options.exportDir}.\n` +
          '  Check that ota.exportMethod matches a certificate this machine holds.',
      );
    }
    return join(options.exportDir, ipa);
  });
}

// ─── the flow ────────────────────────────────────────────────────────────────

export interface OtaOptions {
  /** Stream the full xcodebuild log instead of the quiet one. */
  verbose?: boolean;
  /** Build somewhere other than the per-variant cache. */
  derivedData?: string;
  suffix: string;
  displayName: string;
  configuration?: string;
  /** Overrides the stamp read from the checkout. */
  gitSha?: string;
  /** CFBundleShortVersionString for the app and every bundle in it. */
  marketingVersion?: string;
  /** CFBundleVersion for the app and every bundle in it. Defaults to the clock. */
  buildNumber?: string;
  /** Injected by tests. Production uses the AWS SDK client. */
  s3?: S3Factory;
}

export interface OtaResult {
  /** The publisher's own id for the build. Empty when publishing to a bucket. */
  publishId: string;
  /** Empty for an App Store build whose publisher returned none. */
  installUrl: string;
  indexUrl: string;
  manifestUrl: string;
  record: BuildRecord;
  builds: number;
}

/** The `ota` block, or a message saying exactly what to add. */
function requireOta(project: Project): OtaConfig {
  const ota = project.config.ota;
  if (!ota) {
    fail(
      'this project has no "ota" block in its config, so there is nowhere to publish to.\n' +
        '  Add ota.storage (bucket, region, publicBaseUrl) or ota.publisher (url, token) and re-run.',
    );
  }
  return ota;
}

export async function otaInstall(
  boundary: Boundary,
  project: Project,
  options: OtaOptions,
): Promise<OtaResult> {
  const { config } = project;
  const ota = requireOta(project);
  const configuration = options.configuration ?? config.configurations.archive;
  assertConfiguration(boundary, project, configuration);

  const appStore = ota.exportMethod === 'app-store';
  if (appStore && options.suffix) {
    fail("an App Store build is the project's own app, never a variant. Drop --suffix.");
  }

  // Before the slow steps: an unset bucket credential must not cost an archive
  // and an export to discover, and a variant entitlements path that points
  // nowhere must not cost a registered bundle id.
  if (ota.publisher) publisherToken(boundary, ota.publisher);
  else credentials(boundary, ota);
  if (options.suffix) assertVariantEntitlements(boundary, project);
  if (appStore) requireCredentials(boundary, config);

  const report = boundary.report;
  await requireToolchain(boundary, project, ['xcodebuild']);

  const bundleId = bundleIdFor(options.suffix, config);
  report.start({
    command: 'link',
    data: {
      destination: 'ota',
      bundleId,
      displayName: options.displayName,
      configuration,
      suffix: options.suffix,
    },
    title: [options.displayName, bundleId, configuration],
    rows: [
      ota.storage
        ? {
            label: 'bucket',
            text: `${ota.storage.bucket} (${ota.storage.region}) → ${ota.storage.publicBaseUrl}`,
            event: 'bucket',
            data: {
              bucket: ota.storage.bucket,
              region: ota.storage.region,
              publicBaseUrl: ota.storage.publicBaseUrl,
            },
          }
        : {
            label: 'publisher',
            text: ota.publisher!.url,
            event: 'publisher',
            data: { url: ota.publisher!.url },
          },
      {
        label: 'signing',
        text: appStore
          ? "app-store profiles for the project's own bundle ids, from Apple"
          : options.suffix
            ? `${ota.exportMethod} profiles for this variant, from Apple`
            : `${ota.exportMethod}, against the project's own signing`,
        event: 'signing',
        data: {
          decision: options.suffix || appStore ? 'provision' : 'project',
          method: ota.exportMethod,
        },
      },
    ],
  });

  const work = join(scratchPath(boundary, options.suffix), 'ota');
  boundary.fs.rm(work, { recursive: true });
  boundary.fs.mkdirp(work);
  const archivePath = join(work, `${config.project.scheme}.xcarchive`);
  const exportDir = join(work, 'export');
  const requested: RequestedVersions = {
    ...(options.marketingVersion ? { marketingVersion: options.marketingVersion } : {}),
    ...(options.buildNumber ? { buildNumber: options.buildNumber } : {}),
  };

  // Before provisioning, not after: provisioning READS the project to work out
  // each target's bundle id, and it is the step that mutates the Apple account.
  await generateProject(boundary, project);

  // Before the archive, so a project that reads JETBRIDGE_PROFILE_* signs the
  // archive with these profiles, and a missing certificate fails fast.
  const appStoreSetup = appStore
    ? await report.run('provision', 'provisioned', async (step) => {
        const signing = await appStoreSigning(boundary, project);
        const configured = configuredBundleIds(boundary, project, configuration);
        const made = await provisionAppStore(
          boundary,
          signing,
          configured.map((entry) => entry.bundleId),
        );
        step.data({ profiles: made.map((profile) => profile.name) });
        step.detail(made.map((profile) => profile.name).join(' + ') || 'after the archive');
        const byTarget = Object.fromEntries(
          configured.map((entry, index) => [entry.target.name, made[index]!.name]),
        );
        return { signing, byTarget };
      })
    : null;
  const signing = appStoreSetup?.signing ?? null;

  // Ad hoc profiles, not development ones: a development profile signs an app
  // that installs down a cable and refuses to install over the air.
  const profiles: SigningProfiles = options.suffix
    ? await report.run('provision', 'provisioned', async (step) => {
        const provisioned = await provisionVariant(boundary, project, {
          suffix: options.suffix,
          displayName: options.displayName,
          profileType: PROFILE_TYPES[ota.exportMethod],
        });
        step.data({ profiles: provisioned.map((profile) => profile.profileName) });
        step.detail(provisioned.map((profile) => profile.profileName).join(' + '));
        return {
          byTarget: Object.fromEntries(provisioned.map((p) => [p.target, p.profileName])),
        };
      })
    : { byTarget: appStoreSetup?.byTarget ?? {} };

  await runHook(boundary, project, 'preBuild');

  const stamp = gitStamp(boundary, project.root);
  // The swap is restored the moment the archive returns. The export, the upload
  // and the preflight that follow do not need it, and a hang in any of them
  // would otherwise leave the working tree dirty.
  const request: ArchiveRequest = {
    configuration,
    suffix: options.suffix,
    // An App Store build keeps the project's own name.
    displayName: appStore ? '' : options.displayName,
    derivedDataPath: derivedDataPath(boundary, options.suffix, options.derivedData),
    profiles,
    archivePath,
    buildNumber: options.buildNumber ?? buildNumber(boundary),
    ...(options.marketingVersion ? { marketingVersion: options.marketingVersion } : {}),
    verbose: options.verbose,
    profileType: PROFILE_TYPES[ota.exportMethod],
    gitSha: options.gitSha ?? stampSetting(stamp),
    ...(signing ? { provisioningUpdates: false } : {}),
    // Style and identity together: one without the other is a signing conflict.
    ...(signing && Object.keys(profiles.byTarget).length > 0
      ? { manual: true, signIdentity: signing.certificate.sha1 }
      : {}),
  };
  await withEntitlementSwap(
    boundary,
    project,
    { suffix: options.suffix, backupPath: join(work, 'project.pbxproj.orig'), configuration },
    () => runArchive(boundary, project, request),
  );

  const patched = await stampArchive(boundary, archivePath, requested);
  if (patched.length > 0) {
    report.note(`set the version in ${patched.length} Info.plist(s) that spell it out`);
  }

  const optionsPlist = join(work, 'exportOptions.plist');
  if (signing) {
    const archived = archivedBundles(boundary, archivePath).map((path) => {
      const values = readPlistFile(boundary, join(path, 'Info.plist'));
      const id = values ? plistString(values, 'CFBundleIdentifier', '') : '';
      if (!id) fail(`could not read the bundle id of ${path}`);
      return id;
    });
    // A bundle the config does not list, such as an extension, is found here.
    if (archived.some((id) => !signing.profiles.has(id))) {
      await report.run('provision', 'provisioned', () =>
        provisionAppStore(boundary, signing, archived),
      );
    }
    const made = await provisionAppStore(boundary, signing, archived);
    boundary.fs.write(
      optionsPlist,
      renderExportOptionsPlist({
        teamId: config.project.teamId,
        method: appStoreExportMethod(await installedXcode(boundary)),
        provisioningProfiles: Object.fromEntries(made.map((p) => [p.bundleId, p.uuid])),
        signingCertificate: signing.certificate.sha1,
        appStore: true,
      }),
    );
  } else {
    boundary.fs.write(
      optionsPlist,
      renderExportOptionsPlist({
        teamId: config.project.teamId,
        method: ota.exportMethod,
        provisioningProfiles: exportProfileMap(
          resolveTargets(boundary, project),
          config,
          options.suffix,
          profiles,
        ),
      }),
    );
  }
  const ipa = await runExport(boundary, project, {
    archivePath,
    exportDir,
    optionsPlist,
    provisioningUpdates: !signing,
  });

  const meta = await archiveMetadata(boundary, project, {
    archivePath,
    suffix: options.suffix,
    configuration,
  });
  if (appStore || requested.marketingVersion || requested.buildNumber) {
    const app = assertVersions(await ipaBundles(boundary, ipa, join(work, 'ipa')), requested);
    // The .ipa is what Apple judges, so the record says what it holds.
    Object.assign(meta, {
      bundleId: app.bundleId || meta.bundleId,
      version: app.version,
      build: app.build,
      versionTag: `v${app.version} · build ${app.build}`,
    });
  }
  if (meta.dirty) report.warn('the working tree is dirty — this .ipa matches no commit');

  await runHook(boundary, project, 'postBuild');

  const published = await publish(boundary, project, { ota, ipa, meta, s3: options.s3 });
  await runHook(boundary, project, 'postLink', postLinkEnv(published, stamp));
  report.done(true, {
    builds: published.builds,
    bundleId: appStore ? published.record.bundleId : bundleId,
  });
  return published;
}

/**
 * What a `postLink` hook reads: the build that was just published, and where.
 * The link is live by then — `publish` has fetched the manifest back.
 */
export const postLinkEnv = (
  published: OtaResult,
  stamp: GitStamp | null,
): Record<string, string> => ({
  JETBRIDGE_INSTALL_URL: published.installUrl,
  JETBRIDGE_MANIFEST_URL: published.manifestUrl,
  JETBRIDGE_INDEX_URL: published.indexUrl,
  JETBRIDGE_PUBLISH_ID: published.publishId,
  JETBRIDGE_BUNDLE_ID: published.record.bundleId,
  JETBRIDGE_VERSION: published.record.version,
  JETBRIDGE_BUILD_NUMBER: published.record.build,
  JETBRIDGE_BRANCH: published.record.branch,
  JETBRIDGE_GIT_COMMIT: stamp?.sha ?? '',
  JETBRIDGE_GIT_DIRTY: stamp?.dirty ? 'true' : 'false',
});

/**
 * Upload the .ipa, its manifest and its page; fold the build into the registry;
 * rebuild the index; and only then confirm the manifest is actually reachable.
 */
export async function publish(
  boundary: Boundary,
  project: Project,
  options: { ota: OtaConfig; ipa: string; meta: BuildMetadata; s3?: S3Factory },
): Promise<OtaResult> {
  const { config } = project;
  const { ota, meta } = options;
  if (ota.publisher) return publishThroughServer(boundary, project, options);
  const token = projectToken(boundary, config.project.baseBundleId);
  const store = createStore(boundary, ota, options.s3);

  const buildId = buildIdFor(meta);
  const key = (...segments: string[]): string => objectKey(ota, token, ...segments);
  const buildKey = (...segments: string[]): string => key('builds', buildId, ...segments);

  const ipaBytes = boundary.fs.size(options.ipa);
  const ipaSizeLabel = megabytes(ipaBytes);

  const manifestUrl = publicUrl(ota, buildKey('manifest.plist'));
  const record: BuildRecord = {
    buildId,
    appName: meta.appName,
    bundleId: meta.bundleId,
    version: meta.version,
    build: meta.build,
    versionTag: meta.versionTag,
    variantBadge: meta.variantBadge,
    branch: meta.branch,
    commit: meta.commit,
    dirty: meta.dirty,
    ipaSizeLabel,
    ipaSizeBytes: ipaBytes,
    builtAt: meta.builtAt,
    uploadedAt: new Date(boundary.now() * 1000).toISOString(),
  };

  const { bucket } = bucketOf(ota);
  const merged = await boundary.report.run('upload', 'uploaded', async (step) => {
    step.detail(`${ipaSizeLabel} → ${bucket}/${buildKey(IPA_NAME)}`);
    step.data({ bytes: ipaBytes, key: buildKey(IPA_NAME), bucket });

    // One icon at the prefix root, referenced by every manifest, so the tile
    // that appears while installing is the app's icon and not a grey
    // placeholder.
    const iconPath = config.project.appIcon ? project.path(config.project.appIcon) : '';
    const iconUrl =
      iconPath && boundary.fs.exists(iconPath) ? publicUrl(ota, key('icon.png')) : undefined;
    if (iconUrl) {
      await store.put(key('icon.png'), boundary.fs.readBytes(iconPath), 'image/png');
    }

    await store.put(
      buildKey(IPA_NAME),
      boundary.fs.readBytes(options.ipa),
      'application/octet-stream',
    );
    await store.put(
      buildKey('manifest.plist'),
      renderManifestPlist({
        bundleId: meta.bundleId,
        bundleVersion: meta.version,
        title: meta.appName,
        ipaUrl: publicUrl(ota, buildKey(IPA_NAME)),
        ...(iconUrl ? { displayImageUrl: iconUrl, fullSizeImageUrl: iconUrl } : {}),
      }),
      'text/xml',
    );
    await store.put(
      buildKey('index.html'),
      renderInstallPage(meta, { config, ota, manifestUrl, ipaSizeLabel }),
      'text/html; charset=utf-8',
    );

    const rows = mergeRecords(await readRegistry(store, key(REGISTRY_NAME)), record, ota.maxBuilds);
    await store.put(key(REGISTRY_NAME), JSON.stringify(rows, null, 2), 'application/json');
    await store.put(
      key('index.html'),
      renderIndexPage(rows, { config, ota, token, generatedAt: utcStamp(boundary.now()) }),
      'text/html; charset=utf-8',
    );
    return rows;
  });

  // Last, and never earlier: a printed URL that 403s costs a build cycle to
  // diagnose from the phone, where the only symptom is "Cannot connect".
  await boundary.report.run('verify', 'verified', () =>
    verifyReachable(boundary, ota, manifestUrl),
  );

  const installUrl = publicUrl(ota, buildKey('index.html'));
  const indexUrl = publicUrl(ota, key('index.html'));
  boundary.report.emit('link', { installUrl, indexUrl, manifestUrl, builds: merged.length });
  boundary.report.note('');
  boundary.report.note(`install  ${installUrl}`);
  boundary.report.note(`builds   ${indexUrl}`);
  return { publishId: '', installUrl, indexUrl, manifestUrl, record, builds: merged.length };
}

/**
 * The same build, handed to a server that keeps the list and serves the
 * manifest itself. Only the reachability check stays here: a link that 403s
 * reads on the phone as "Cannot connect", whoever serves it.
 */
async function publishThroughServer(
  boundary: Boundary,
  project: Project,
  options: { ota: OtaConfig; ipa: string; meta: BuildMetadata },
): Promise<OtaResult> {
  const { config } = project;
  const { ota, meta } = options;
  const publisher = ota.publisher!;
  const ipaBytes = boundary.fs.size(options.ipa);
  const ipaSizeLabel = megabytes(ipaBytes);
  const sent: PublishedRecord = {
    buildId: buildIdFor(meta),
    appName: meta.appName,
    bundleId: meta.bundleId,
    version: meta.version,
    build: meta.build,
    versionTag: meta.versionTag,
    variantBadge: meta.variantBadge,
    branch: meta.branch,
    commit: meta.commit,
    dirty: meta.dirty,
    builtAt: meta.builtAt,
    ipaSizeBytes: ipaBytes,
    commitSha: gitStamp(boundary, project.root)?.sha ?? '',
    repository: projectRepository(boundary, project),
    method: ota.exportMethod,
  };
  const record: BuildRecord = {
    ...sent,
    ipaSizeLabel,
    uploadedAt: new Date(boundary.now() * 1000).toISOString(),
  };
  const iconPath = config.project.appIcon ? project.path(config.project.appIcon) : '';

  const outcome = await boundary.report.run('upload', 'uploaded', async (step) => {
    step.detail(`${ipaSizeLabel} → ${publisher.url}`);
    step.data({ bytes: ipaBytes, publisher: publisher.url });
    return publishToServer(boundary, publisher, {
      record: sent,
      ipa: boundary.fs.readBytes(options.ipa),
      ...(iconPath && boundary.fs.exists(iconPath)
        ? { icon: boundary.fs.readBytes(iconPath) }
        : {}),
    });
  });

  // An App Store build installs on no phone, so there is no manifest to fetch.
  if (ota.exportMethod !== 'app-store') {
    await boundary.report.run('verify', 'verified', () =>
      verifyReachable(boundary, ota, outcome.manifestUrl),
    );
  }

  const { id: publishId, installUrl, indexUrl, manifestUrl } = outcome;
  const builds = outcome.builds ?? 1;
  boundary.report.emit('link', { publishId, installUrl, indexUrl, manifestUrl, builds });
  boundary.report.note('');
  boundary.report.note(`build    ${publishId}`);
  if (installUrl) boundary.report.note(`install  ${installUrl}`);
  if (indexUrl) boundary.report.note(`builds   ${indexUrl}`);
  return { publishId, installUrl, indexUrl, manifestUrl, record, builds };
}

/**
 * Rebuild the index page from the bucket alone — no build, no archive. For when
 * the page was clobbered, the registry was hand-edited, or the branding
 * changed and every page should say the new thing.
 */
export async function reindex(
  boundary: Boundary,
  project: Project,
  options: { s3?: S3Factory } = {},
): Promise<{ indexUrl: string; builds: number }> {
  const ota = requireOta(project);
  if (ota.publisher) {
    fail("reindex rebuilds a bucket's index page. With ota.publisher, the server keeps the list.");
  }
  const token = projectToken(boundary, project.config.project.baseBundleId);
  const store = createStore(boundary, ota, options.s3);

  const records = await readRegistry(store, objectKey(ota, token, REGISTRY_NAME));
  const page = renderIndexPage(records, {
    config: project.config,
    ota,
    token,
    generatedAt: utcStamp(boundary.now()),
  });
  await store.put(objectKey(ota, token, 'index.html'), page, 'text/html; charset=utf-8');

  const indexUrl = publicUrl(ota, objectKey(ota, token, 'index.html'));
  boundary.report.emit('reindex', { indexUrl, builds: records.length });
  return { indexUrl, builds: records.length };
}
