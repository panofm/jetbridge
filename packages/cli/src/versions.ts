/**
 * The marketing version and build number an export must carry, in the app and
 * in every bundle App Store Connect checks against it.
 *
 * The build settings reach every target whose Info.plist reads
 * `$(MARKETING_VERSION)` / `$(CURRENT_PROJECT_VERSION)`. A plist that spells the
 * values out is patched in the archive before export, and the exported .ipa is
 * read back, because that is the file Apple judges.
 */
import { join } from 'node:path';
import type { Boundary } from './boundary.js';
import { plistString, readPlistFile } from './plist.js';
import { fail } from './project.js';

/** One to three dot-separated integers: what App Store Connect accepts for both keys. */
export const VERSION_PATTERN = /^\d+(\.\d+){0,2}$/;

export interface RequestedVersions {
  marketingVersion?: string;
  buildNumber?: string;
}

export interface BundleVersions {
  /** Relative to the archive's `Products` directory, or the .ipa's root. */
  path: string;
  bundleId: string;
  version: string;
  build: string;
}

/** Where an app nests the bundles that ship with it. Frameworks keep their own versions. */
const NESTED = ['PlugIns', 'Extensions', 'Watch', 'AppClips'];

const VERSION_KEYS = [
  ['CFBundleShortVersionString', 'marketingVersion'],
  ['CFBundleVersion', 'buildNumber'],
] as const;

/** The app and every bundle nested in it, as archived, app first. */
export function archivedBundles(boundary: Boundary, archivePath: string): string[] {
  const applications = join(archivePath, 'Products', 'Applications');
  const apps = boundary.fs.exists(applications)
    ? boundary.fs.readdir(applications).filter((name) => name.endsWith('.app'))
    : [];
  if (apps.length !== 1) {
    fail(`expected one app in ${applications}, found ${apps.length}`);
  }
  const bundles: string[] = [];
  const visit = (directory: string): void => {
    bundles.push(directory);
    for (const folder of NESTED) {
      const nested = join(directory, folder);
      if (!boundary.fs.exists(nested)) continue;
      for (const name of boundary.fs.readdir(nested)) {
        if (name.endsWith('.appex') || name.endsWith('.app')) visit(join(nested, name));
      }
    }
  };
  visit(join(applications, apps[0]!));
  return bundles;
}

function readBundle(boundary: Boundary, plistPath: string, path: string): BundleVersions {
  const values = readPlistFile(boundary, plistPath);
  if (!values) fail(`could not read ${plistPath}`);
  return {
    path,
    bundleId: plistString(values, 'CFBundleIdentifier', ''),
    version: plistString(values, 'CFBundleShortVersionString', ''),
    build: plistString(values, 'CFBundleVersion', ''),
  };
}

async function plutilReplace(
  boundary: Boundary,
  path: string,
  key: string,
  value: string,
): Promise<void> {
  const result = await boundary.exec.run('plutil', ['-replace', key, '-string', value, path], {
    allowFail: true,
  });
  if (!result.ok) fail(`could not set ${key} in ${path}:\n${result.stderr.trim()}`);
}

/**
 * Write the requested values into every archived bundle that disagrees, and
 * into the archive's own record of them. The export re-signs every bundle, so
 * an edited Info.plist ships sealed. Returns the bundles that were patched.
 */
export async function stampArchive(
  boundary: Boundary,
  archivePath: string,
  requested: RequestedVersions,
): Promise<string[]> {
  if (!requested.marketingVersion && !requested.buildNumber) return [];
  const products = join(archivePath, 'Products');
  const patched: string[] = [];
  for (const bundle of archivedBundles(boundary, archivePath)) {
    const plist = join(bundle, 'Info.plist');
    const found = readBundle(boundary, plist, bundle.slice(products.length + 1));
    let changed = false;
    for (const [key, field] of VERSION_KEYS) {
      const value = requested[field];
      const current = key === 'CFBundleVersion' ? found.build : found.version;
      if (value === undefined || current === value) continue;
      await plutilReplace(boundary, plist, key, value);
      changed = true;
    }
    if (changed) patched.push(found.path);
  }
  const archivePlist = join(archivePath, 'Info.plist');
  for (const [key, field] of VERSION_KEYS) {
    const value = requested[field];
    if (value !== undefined) {
      await plutilReplace(boundary, archivePlist, `ApplicationProperties.${key}`, value);
    }
  }
  return patched;
}

/** `Payload/A.app/Info.plist`, and the same under each nested bundle; never a framework's. */
const IPA_BUNDLE_PLIST =
  /^Payload\/[^/]+\.app(\/(PlugIns|Extensions|Watch|AppClips)\/[^/]+\.(appex|app))*\/Info\.plist$/;

/** unzip reads its member arguments as patterns. */
const literalMember = (name: string): string => name.replace(/[[*?]/g, '[$&]');

/** The versions every bundle in an .ipa reports, app first. */
export async function ipaBundles(
  boundary: Boundary,
  ipa: string,
  scratch: string,
): Promise<BundleVersions[]> {
  const listing = await boundary.exec.run('unzip', ['-Z1', ipa], { allowFail: true });
  if (!listing.ok) fail(`could not list ${ipa}:\n${listing.stderr.trim()}`);
  const members = listing.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => IPA_BUNDLE_PLIST.test(line))
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  if (!members[0] || members[0].split('/').length !== 3) {
    fail(`${ipa} holds no Payload/<app>.app/Info.plist`);
  }

  boundary.fs.rm(scratch, { recursive: true });
  boundary.fs.mkdirp(scratch);
  const extracted = await boundary.exec.run(
    'unzip',
    ['-o', '-q', ipa, ...members.map(literalMember), '-d', scratch],
    { allowFail: true },
  );
  if (!extracted.ok) fail(`could not read the Info.plists in ${ipa}:\n${extracted.stderr.trim()}`);
  return members.map((member) =>
    readBundle(boundary, join(scratch, member), member.replace(/\/Info\.plist$/, '')),
  );
}

/**
 * Every bundle must report the requested values, or the app's own where none
 * was requested. Returns the app's.
 */
export function assertVersions(
  bundles: BundleVersions[],
  requested: RequestedVersions,
): BundleVersions {
  const app = bundles[0]!;
  const version = requested.marketingVersion ?? app.version;
  const build = requested.buildNumber ?? app.build;
  const wrong = bundles.filter((bundle) => bundle.version !== version || bundle.build !== build);
  if (wrong.length > 0) {
    fail(
      `the exported .ipa does not carry version ${version} (${build}) in every bundle, ` +
        'and App Store Connect rejects a mismatch:\n' +
        wrong.map((b) => `  ${b.path}: ${b.version || '—'} (${b.build || '—'})`).join('\n'),
    );
  }
  return app;
}
