/**
 * App Store export: the project's own bundle ids, signed by App Store profiles
 * over the team's distribution certificate.
 *
 * Nothing here creates a certificate or registers a bundle id. A shipping app's
 * identifiers already exist, and its certificate belongs to the team, so a
 * missing one is reported rather than made.
 */
import { connect, type AscClient } from './asc.js';
import type { Boundary } from './boundary.js';
import { resolveTargets, type ResolvedTarget } from './bundle-ids.js';
import { expandSettingRefs } from './detect.js';
import { fail, type Project } from './project.js';
import {
  ensureProfile,
  findBundleId,
  localCertificate,
  type LocalCertificate,
} from './provision.js';
import { projectFacts } from './xcodeproject.js';

export const APP_STORE_PROFILE_TYPE = 'IOS_APP_STORE';

/**
 * Starts with a capital letter, so `bundles prune` (which matches
 * `<prefix> <lowercase slug> `) never takes one for a variant's profile.
 */
export const appStoreProfileName = (bundleId: string): string => `App Store ${bundleId}`;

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

/**
 * Each configured target's bundle id in `configuration`, where the project file
 * spells it out. A target whose id comes from an xcconfig or another setting is
 * left out here and picked up from the archive instead.
 */
export function configuredBundleIds(
  boundary: Boundary,
  project: Project,
  configuration: string,
): Array<{ target: ResolvedTarget; bundleId: string }> {
  if (project.config.variant.targets.length === 0) return [];
  const facts = projectFacts(boundary, project);
  if (!facts) return [];
  const found: Array<{ target: ResolvedTarget; bundleId: string }> = [];
  for (const target of resolveTargets(boundary, project)) {
    const settings = facts.targets.find((t) => t.name === target.name)?.settings[configuration];
    const raw = settings?.PRODUCT_BUNDLE_IDENTIFIER;
    if (!raw) continue;
    const bundleId = expandSettingRefs(raw, { ...settings, JETBRIDGE_SUFFIX: '' });
    if (!bundleId.includes('$(') && !bundleId.includes('${')) found.push({ target, bundleId });
  }
  return found;
}

export interface AppStoreProfile {
  bundleId: string;
  name: string;
  uuid: string;
}

export interface AppStoreSigning {
  client: AscClient;
  certificate: LocalCertificate;
  /** Bundle id → profile, so a bundle id is provisioned once per run. */
  profiles: Map<string, AppStoreProfile>;
}

/** The distribution certificate this keychain can sign with, or a failure saying so. */
export async function appStoreSigning(
  boundary: Boundary,
  project: Project,
): Promise<AppStoreSigning> {
  const client = connect(boundary, project.config);
  const certificate = await localCertificate(boundary, client, 'DISTRIBUTION', { appStore: true });
  return { client, certificate, profiles: new Map() };
}

/** An App Store profile for each bundle id, reusing a matching one. */
export async function provisionAppStore(
  boundary: Boundary,
  signing: AppStoreSigning,
  bundleIds: string[],
): Promise<AppStoreProfile[]> {
  const profiles: AppStoreProfile[] = [];
  for (const bundleId of bundleIds) {
    let profile = signing.profiles.get(bundleId);
    if (!profile) {
      const rowId = await findBundleId(signing.client, bundleId);
      if (!rowId) {
        fail(
          `${bundleId} is not registered with Apple, so no App Store profile can sign it.\n` +
            '  Register it under Identifiers on developer.apple.com, then re-run.',
        );
      }
      const name = appStoreProfileName(bundleId);
      const { uuid } = await ensureProfile(boundary, signing.client, {
        name,
        bundleRowId: rowId,
        certificateId: signing.certificate.id,
        deviceIds: [],
        profileType: APP_STORE_PROFILE_TYPE,
      });
      profile = { bundleId, name, uuid };
      signing.profiles.set(bundleId, profile);
    }
    profiles.push(profile);
  }
  return profiles;
}

/** What to change when an App Store archive cannot sign. Empty for unrelated failures. */
export function appStoreArchiveHint(output: string): string {
  if (
    !/doesn't include signing certificate|No profiles for|requires a provisioning profile|No signing certificate/i.test(
      output,
    )
  ) {
    return '';
  }
  return (
    '\n\n  An App Store archive signs with the profiles jetbridge made only where the archive' +
    '\n  configuration reads JETBRIDGE_SIGN_STYLE, JETBRIDGE_PROFILE_<TARGET> and' +
    '\n  JETBRIDGE_SIGN_IDENTITY (see docs/adopting.md). Otherwise it signs with the' +
    "\n  project's own settings, and jetbridge does not let xcodebuild create profiles or" +
    '\n  certificates for it.'
  );
}
