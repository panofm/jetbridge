/**
 * The project's own bundle ids, signed by named profiles over the team's
 * distribution certificate: every App Store export, and an ad hoc link whose
 * project cannot sign itself.
 *
 * Nothing here creates a certificate or registers a bundle id. A shipping app's
 * identifiers already exist, and its certificate belongs to the team, so a
 * missing one is reported rather than made.
 */
import { connect, type AscClient } from './asc.js';
import type { Boundary } from './boundary.js';
import { fail, type Project } from './project.js';
import {
  ensureProfile,
  findBundleId,
  localCertificate,
  requireDeviceIds,
  type LocalCertificate,
} from './provision.js';
import { projectFacts, resolvedBundleId } from './xcodeproject.js';

/**
 * Both names start with two capitalized words, so `bundles prune` (which matches
 * `<prefix> <lowercase slug> `) never takes one for a variant's profile.
 */
export const appStoreProfileName = (bundleId: string): string => `App Store ${bundleId}`;
export const adHocProfileName = (bundleId: string): string => `Ad Hoc ${bundleId}`;

/** `Xcode 16.2` → `[16, 2]`; null when the output names no version. */
export function parseXcodeVersion(output: string): [number, number] | null {
  const match = /^Xcode (\d+)(?:\.(\d+))?/m.exec(output);
  return match ? [Number(match[1]), Number(match[2] ?? 0)] : null;
}

/** Xcode 15.3 renamed `app-store` to `app-store-connect` and still accepts the old name. */
export function appStoreExportMethod(version: [number, number] | null): string {
  if (!version) return 'app-store';
  const [major, minor] = version;
  return major > 15 || (major === 15 && minor >= 3) ? 'app-store-connect' : 'app-store';
}

export async function installedXcode(boundary: Boundary): Promise<[number, number] | null> {
  const result = await boundary.exec.run('xcodebuild', ['-version'], { allowFail: true });
  return result.ok ? parseXcodeVersion(result.stdout) : null;
}

const SIGNED_PRODUCT =
  /^com\.apple\.product-type\.(application|app-extension|extensionkit-extension|watchkit2-extension)/;

/**
 * The bundle id of every app and extension target in `configuration`, where the
 * project file spells it out. An id set only in an xcconfig is not seen here;
 * that target archives with its own signing.
 */
export function projectBundleIds(
  boundary: Boundary,
  project: Project,
  configuration: string,
): string[] {
  const facts = projectFacts(boundary, project);
  if (!facts) return [];
  const found = new Set<string>();
  for (const target of facts.targets) {
    if (!SIGNED_PRODUCT.test(target.productType ?? '')) continue;
    const bundleId = resolvedBundleId(facts, target, configuration);
    if (bundleId && /^[A-Za-z0-9.-]+$/.test(bundleId)) found.add(bundleId);
  }
  return [...found];
}

/** Xcode's `:c99extidentifier` of a bundle id: `io.acme-app` → `io_acme_app`. */
export const signingKey = (bundleId: string): string =>
  bundleId.replace(/[^A-Za-z0-9_]/g, '_').replace(/^[0-9]/, '_');

/**
 * Archive settings that sign each provisioned bundle with its named profile
 * and leave every other target, Swift packages included, at its own values.
 */
export function ownIdArchiveSettings(profiles: OwnIdProfile[], identity: string): string[] {
  const scoped = (setting: string, prefix: string): string =>
    `${setting}=$(${prefix}_$(PRODUCT_BUNDLE_IDENTIFIER:c99extidentifier):default=$(inherited))`;
  return [
    ...profiles.flatMap(({ bundleId, uuid }) => [
      `JETBRIDGE_STORE_STYLE_${signingKey(bundleId)}=Manual`,
      `JETBRIDGE_STORE_IDENTITY_${signingKey(bundleId)}=${identity}`,
      `JETBRIDGE_STORE_PROFILE_${signingKey(bundleId)}=${uuid}`,
    ]),
    scoped('CODE_SIGN_STYLE', 'JETBRIDGE_STORE_STYLE'),
    scoped('CODE_SIGN_IDENTITY', 'JETBRIDGE_STORE_IDENTITY'),
    scoped('PROVISIONING_PROFILE_SPECIFIER', 'JETBRIDGE_STORE_PROFILE'),
  ];
}

export interface OwnIdProfile {
  bundleId: string;
  name: string;
  uuid: string;
}

export interface OwnIdSigning {
  client: AscClient;
  certificate: LocalCertificate;
  profileType: 'IOS_APP_STORE' | 'IOS_APP_ADHOC';
  profileName: (bundleId: string) => string;
  /** Empty for an App Store profile, which names no devices. */
  deviceIds: string[];
  /** Bundle id → profile, so a bundle id is provisioned once per run. */
  profiles: Map<string, OwnIdProfile>;
}

/** The distribution certificate this keychain can sign with, or a failure saying so. */
export async function appStoreSigning(boundary: Boundary, project: Project): Promise<OwnIdSigning> {
  const client = connect(boundary, project.config);
  const certificate = await localCertificate(boundary, client, 'DISTRIBUTION', { appStore: true });
  return {
    client,
    certificate,
    profileType: 'IOS_APP_STORE',
    profileName: appStoreProfileName,
    deviceIds: [],
    profiles: new Map(),
  };
}

/** The same for an ad hoc link, whose profiles name every enabled device. */
export async function adHocSigning(boundary: Boundary, project: Project): Promise<OwnIdSigning> {
  const client = connect(boundary, project.config);
  const certificate = await localCertificate(boundary, client, 'DISTRIBUTION');
  return {
    client,
    certificate,
    profileType: 'IOS_APP_ADHOC',
    profileName: adHocProfileName,
    deviceIds: await requireDeviceIds(client),
    profiles: new Map(),
  };
}

/**
 * A profile for each bundle id, reusing a matching one. With `skipUnregistered`,
 * an id Apple does not know is left out instead of failing.
 */
export async function provisionOwnIds(
  boundary: Boundary,
  signing: OwnIdSigning,
  bundleIds: string[],
  options: { skipUnregistered?: boolean } = {},
): Promise<OwnIdProfile[]> {
  const profiles: OwnIdProfile[] = [];
  for (const bundleId of bundleIds) {
    let profile = signing.profiles.get(bundleId);
    if (!profile) {
      const rowId = await findBundleId(signing.client, bundleId);
      if (!rowId) {
        if (options.skipUnregistered) continue;
        fail(
          `${bundleId} is not registered with Apple, so no profile can sign it.\n` +
            '  Register it under Identifiers on developer.apple.com, then re-run.',
        );
      }
      const name = signing.profileName(bundleId);
      const { uuid } = await ensureProfile(boundary, signing.client, {
        name,
        bundleRowId: rowId,
        certificateId: signing.certificate.id,
        deviceIds: signing.deviceIds,
        profileType: signing.profileType,
      });
      profile = { bundleId, name, uuid };
      signing.profiles.set(bundleId, profile);
    }
    profiles.push(profile);
  }
  return profiles;
}

/** What to change when an archive with named profiles cannot sign. Empty for unrelated failures. */
export function ownIdArchiveHint(output: string): string {
  if (
    !/doesn't include signing certificate|No profiles for|requires a provisioning profile|No signing certificate/i.test(
      output,
    )
  ) {
    return '';
  }
  return (
    '\n\n  jetbridge signs this archive with its own profiles only for app and extension' +
    '\n  targets whose bundle id project.pbxproj spells out and Apple has registered. Any' +
    "\n  other target signs with the project's own settings, and xcodebuild may not create" +
    '\n  profiles or certificates for it.'
  );
}
