/**
 * Registering a variant's signing, headlessly.
 *
 * For each target that needs its own bundle id: make sure the id exists, make
 * sure its capabilities are on, then create a fresh provisioning profile over
 * the local development certificate and every enabled device, and install it
 * where Xcode looks for it.
 *
 * Idempotent by design. An existing bundle id is success. An existing profile
 * of the same name is reused while it is active and still covers the bundle
 * id, the certificate and every enabled device; otherwise it is recreated.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  ASC_BASE,
  asArray,
  connect,
  describeAscError,
  type AscClient,
  type AscDocument,
  type AscResponse,
  type AscResource,
} from './asc.js';
import type { Boundary } from './boundary.js';
import { capabilitiesFor } from './capabilities.js';
import { resolveTargets, type ResolvedTarget } from './bundle-ids.js';
import { labelPrefixFor, type Config, type TargetConfig } from './config.js';
import { fail, type Project } from './project.js';
import { ascEntityName, bundleIdFor } from './variant.js';
import { targetEntitlements } from './xcodeproject.js';

/** Where Xcode reads installed profiles from. */
export const profileDirectory = (boundary: Boundary): string =>
  join(boundary.homedir(), 'Library', 'MobileDevice', 'Provisioning Profiles');

export interface ProvisionedProfile {
  target: string;
  bundleId: string;
  profileName: string;
  /** Absolute path of the installed `.mobileprovision`. */
  installedAt: string;
  uuid: string;
}

export interface ProvisionOptions {
  suffix: string;
  displayName: string;
  /** `IOS_APP_DEVELOPMENT` for a cabled install, `IOS_APP_ADHOC` for OTA. */
  profileType?: string;
}

/** The response's rows, or a failure naming what could not be done. */
function rowsOr(
  result: AscResponse<AscDocument>,
  what: string,
  ...expected: number[]
): AscResource[] {
  if (!expected.includes(result.status)) {
    fail(`could not ${what}: ${result.status} ${describeAscError(result.body)}`);
  }
  return asArray(result.body.data);
}

/**
 * The rows whose `attribute` is exactly `value`, across every page. Apple's
 * filters match by prefix, so an app's own id also returns each extension's and
 * variant's, and the exact row can sit past the first page. Null on a 404.
 */
async function exactRows(
  client: AscClient,
  path: string,
  attribute: string,
  value: string,
  what: string,
): Promise<AscResource[] | null> {
  const rows: AscResource[] = [];
  let next: string | undefined = path;
  for (let page = 0; next && page < 20; page += 1) {
    const result: AscResponse<AscDocument> = await client.request<AscDocument>('GET', next);
    if (page === 0 && result.status === 404) return null;
    rows.push(...rowsOr(result, what, 200).filter((row) => row.attributes[attribute] === value));
    next = result.body.links?.next?.replace(ASC_BASE, '');
  }
  return rows;
}

/** The row id of a registered bundle id, or null when Apple has none. */
export async function findBundleId(client: AscClient, identifier: string): Promise<string | null> {
  const rows = await exactRows(
    client,
    `/v1/bundleIds?filter[identifier]=${encodeURIComponent(identifier)}&limit=200`,
    'identifier',
    identifier,
    `look up the bundle id ${identifier}`,
  );
  return rows?.[0]?.id ?? null;
}

/** Register the bundle id if it is not there already, and return its row id. */
export async function ensureBundleId(
  client: AscClient,
  identifier: string,
  name: string,
): Promise<string> {
  const existing = await findBundleId(client, identifier);
  if (existing) return existing;

  const created = await client.request<AscDocument>('POST', '/v1/bundleIds', {
    data: {
      type: 'bundleIds',
      attributes: { identifier, name, platform: 'IOS' },
    },
  });
  const row = rowsOr(created, `register the bundle id ${identifier}`, 201)[0];
  if (!row) fail(`App Store Connect registered ${identifier} but returned no id`);
  return row.id;
}

export async function ensureCapabilities(
  client: AscClient,
  bundleRowId: string,
  capabilities: string[],
): Promise<void> {
  for (const capability of capabilities) {
    const result = await client.request<AscDocument>('POST', '/v1/bundleIdCapabilities', {
      data: {
        type: 'bundleIdCapabilities',
        attributes: { capabilityType: capability },
        relationships: { bundleId: { data: { type: 'bundleIds', id: bundleRowId } } },
      },
    });
    // 409 means it is already enabled, or implied by another capability.
    rowsOr(result, `enable ${capability}`, 200, 201, 409);
  }
}

/**
 * Which certificate kind a profile type is allowed to embed.
 *
 * Apple enforces the pairing and rejects a mismatch with a 409 that reads
 * "There are no current certificates on this team matching the provided
 * certificate IDs compatible with <TYPE> profiles" — which sounds like a
 * missing certificate rather than the wrong KIND of one.
 */
export function certificateTypeFor(profileType: string): 'DEVELOPMENT' | 'DISTRIBUTION' {
  return profileType === 'IOS_APP_DEVELOPMENT' ? 'DEVELOPMENT' : 'DISTRIBUTION';
}

/** SHA-1 thumbprints of every codesigning identity whose key is in this keychain. */
export function localSigningThumbprints(boundary: Boundary): Set<string> {
  const output = boundary.exec.runSync('security', [
    'find-identity',
    '-v',
    '-p',
    'codesigning',
  ]).stdout;
  const thumbprints = new Set<string>();
  for (const match of output.matchAll(/\b([0-9A-F]{40})\b/g)) thumbprints.add(match[1]!);
  return thumbprints;
}

/** The SHA-1 thumbprint `security find-identity` prints for a base64 DER certificate. */
export const thumbprint = (base64: string): string =>
  createHash('sha1').update(Buffer.from(base64, 'base64')).digest('hex').toUpperCase();

export interface LocalCertificate {
  /** The App Store Connect row id. */
  id: string;
  /** SHA-1 thumbprint, which `xcodebuild` accepts as a signing identity. */
  sha1: string;
}

/** An App Store export has no development fallback to suggest. */
const APP_STORE_CERTIFICATE_ADVICE =
  '\n  An App Store export needs an Apple Distribution certificate with its private key in\n' +
  "  this keychain. jetbridge never creates one: import the team's existing certificate\n" +
  '  (.p12) into this keychain, then re-run.';

/**
 * The certificate whose private key is actually in this keychain.
 * The account may hold certificates belonging to other machines; signing with
 * one of those fails at build time with an error that names nothing useful.
 */
export async function localCertificateId(
  boundary: Boundary,
  client: AscClient,
  certificateType: 'DEVELOPMENT' | 'DISTRIBUTION' = 'DEVELOPMENT',
): Promise<string> {
  return (await localCertificate(boundary, client, certificateType)).id;
}

export async function localCertificate(
  boundary: Boundary,
  client: AscClient,
  certificateType: 'DEVELOPMENT' | 'DISTRIBUTION',
  options: { appStore?: boolean } = {},
): Promise<LocalCertificate> {
  const identities = localSigningThumbprints(boundary);
  const certificates = await client.request<AscDocument>(
    'GET',
    `/v1/certificates?filter[certificateType]=${certificateType}&limit=50`,
  );
  // By thumbprint, not name: two certificates can share a display name while only one key is here.
  const match = rowsOr(certificates, 'list signing certificates', 200).find((certificate) => {
    const content = certificate.attributes.certificateContent;
    return typeof content === 'string' && identities.has(thumbprint(content));
  });
  if (!match) {
    const message = `no App Store Connect ${certificateType.toLowerCase()} certificate matches a signing identity in this keychain.`;
    if (options.appStore) fail(message + APP_STORE_CERTIFICATE_ADVICE);
    const distribution = certificateType === 'DISTRIBUTION';
    fail(
      `${message}\n` +
        '  Create one in Xcode once (Settings › Accounts › Manage Certificates), or import the\n' +
        "  existing certificate's private key into this keychain." +
        (distribution
          ? '\n  A distribution certificate is only needed for ota.exportMethod "ad-hoc" or\n' +
            '  "enterprise". Set it to "development" to sign with the certificate you already\n' +
            '  have — the build still installs over the air on every registered device.'
          : ''),
    );
  }
  return { id: match.id, sha1: thumbprint(match.attributes.certificateContent as string) };
}

export async function enabledDeviceIds(client: AscClient): Promise<string[]> {
  const devices = await client.request<AscDocument>(
    'GET',
    '/v1/devices?filter[platform]=IOS&filter[status]=ENABLED&limit=200',
  );
  return rowsOr(devices, 'list registered devices', 200).map((device) => device.id);
}

export async function requireDeviceIds(client: AscClient): Promise<string[]> {
  const deviceIds = await enabledDeviceIds(client);
  if (deviceIds.length === 0) {
    fail(
      'no enabled iOS devices are registered on this team, so a profile would install nowhere.\n' +
        '  Register the device once (plug it in and build from Xcode), then re-run.',
    );
  }
  return deviceIds;
}

/**
 * A `.mobileprovision` is a CMS envelope wrapping a plist. Only the UUID is
 * needed, and it is the filename Xcode expects — so the embedded plist is
 * sliced out and read rather than pulling in a CMS parser.
 */
export function profileUuid(contents: Uint8Array): string {
  const text = Buffer.from(contents).toString('binary');
  const start = text.indexOf('<?xml');
  const end = text.indexOf('</plist>');
  if (start === -1 || end === -1)
    fail('the profile App Store Connect returned has no plist inside');
  const plist = text.slice(start, end + '</plist>'.length);
  const uuid = /<key>UUID<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
  if (!uuid) fail('the profile App Store Connect returned carries no UUID');
  return uuid;
}

/** A profile expiring sooner than this is recreated rather than reused. */
const PROFILE_EXPIRY_MARGIN_MS = 7 * 24 * 60 * 60 * 1000;

interface ProfileOptions {
  name: string;
  bundleRowId: string;
  certificateId: string;
  deviceIds: string[];
  profileType: string;
}

async function linkedIds(client: AscClient, path: string): Promise<string[] | null> {
  const result = await client.request<AscDocument>('GET', path);
  // A further page means the set is larger than one read: treat it as unknown.
  if (result.status !== 200 || result.body.links?.next) return null;
  return asArray(result.body.data).map((row) => row.id);
}

/** Whether an existing profile already signs what this run would create it for. */
export async function profileStillValid(
  client: AscClient,
  row: AscResource,
  options: ProfileOptions,
  now: Date,
): Promise<boolean> {
  const { profileState, profileType, expirationDate, profileContent } = row.attributes;
  if (profileState !== 'ACTIVE' || profileType !== options.profileType) return false;
  if (typeof profileContent !== 'string') return false;
  const expires = Date.parse(String(expirationDate));
  if (!(expires - now.getTime() > PROFILE_EXPIRY_MARGIN_MS)) return false;

  const base = `/v1/profiles/${row.id}/relationships`;
  const bundle = await linkedIds(client, `${base}/bundleId`);
  if (!bundle?.includes(options.bundleRowId)) return false;
  const certificates = await linkedIds(client, `${base}/certificates?limit=200`);
  if (!certificates?.includes(options.certificateId)) return false;
  if (options.deviceIds.length === 0) return true;
  const devices = await linkedIds(client, `${base}/devices?limit=200`);
  return devices !== null && options.deviceIds.every((id) => devices.includes(id));
}

function installProfile(
  boundary: Boundary,
  encoded: string,
): { uuid: string; installedAt: string } {
  const contents = Buffer.from(encoded, 'base64');
  const uuid = profileUuid(contents);
  const installedAt = join(profileDirectory(boundary), `${uuid}.mobileprovision`);
  boundary.fs.write(installedAt, new Uint8Array(contents));
  return { uuid, installedAt };
}

export async function ensureProfile(
  boundary: Boundary,
  client: AscClient,
  options: ProfileOptions,
  now = new Date(),
): Promise<{ uuid: string; installedAt: string }> {
  const named =
    (await exactRows(
      client,
      `/v1/profiles?filter[name]=${encodeURIComponent(options.name)}&limit=200`,
      'name',
      options.name,
      `look up the profile "${options.name}"`,
    )) ?? [];
  for (const row of named) {
    if (await profileStillValid(client, row, options, now)) {
      boundary.log.step(`reusing profile ${options.name}`);
      return installProfile(boundary, row.attributes.profileContent as string);
    }
  }
  for (const row of named) {
    await client.request('DELETE', `/v1/profiles/${row.id}`);
  }

  const created = await client.request<AscDocument>('POST', '/v1/profiles', {
    data: {
      type: 'profiles',
      attributes: { name: options.name, profileType: options.profileType },
      relationships: {
        bundleId: { data: { type: 'bundleIds', id: options.bundleRowId } },
        certificates: { data: [{ type: 'certificates', id: options.certificateId }] },
        // An App Store profile names no devices.
        ...(options.deviceIds.length > 0
          ? { devices: { data: options.deviceIds.map((id) => ({ type: 'devices', id })) } }
          : {}),
      },
    },
  });
  const row = rowsOr(created, `create the profile "${options.name}"`, 201)[0];
  const encoded = row?.attributes.profileContent;
  if (typeof encoded !== 'string') fail(`the profile "${options.name}" came back empty`);
  return installProfile(boundary, encoded);
}

/** `<base>.<slug>` for the app; the app's id plus one segment for an extension. */
export function targetBundleId(target: ResolvedTarget, suffix: string, config: Config): string {
  const appId = bundleIdFor(suffix, config);
  return target.bundleIdSuffix ? `${appId}.${target.bundleIdSuffix}` : appId;
}

/**
 * The App Store Connect entity name for a target. Derived from the home-screen
 * label so there is one spelling of the convention — the extension gets the
 * app's name plus its own, which is what makes a list of bundle ids readable.
 */
export function targetEntityName(target: ResolvedTarget, displayName: string): string {
  return ascEntityName(target.bundleIdSuffix ? `${displayName} ${target.name}` : displayName);
}

export function profileNameFor(target: ResolvedTarget, suffix: string, config: Config): string {
  const prefix = labelPrefixFor(config);
  return `${prefix} ${suffix} ${target.bundleIdSuffix ?? 'app'}`;
}

/**
 * Register everything a variant needs and install its profiles. Returns one
 * entry per target, in configuration order, for the build to sign against.
 */
export async function provisionVariant(
  boundary: Boundary,
  project: Project,
  options: ProvisionOptions,
): Promise<ProvisionedProfile[]> {
  const { config } = project;
  const targets = resolveTargets(boundary, project);
  if (targets.length === 0) {
    fail(
      'a variant build needs at least one entry in variant.targets — the app itself, and any ' +
        'extension that ships inside it.',
    );
  }
  if (!options.suffix) fail('provisionVariant needs a variant slug');

  const client = connect(boundary, config);
  const profileType = options.profileType ?? 'IOS_APP_DEVELOPMENT';

  // Read once for the run: every target's entitlements come out of one parse of
  // the project file.
  const shipping = targetEntitlements(boundary, project);

  const registered: Array<{ target: TargetConfig; bundleId: string; rowId: string }> = [];
  for (const target of targets) {
    const bundleId = targetBundleId(target, options.suffix, config);
    boundary.log.step(`provisioning ${bundleId}`);
    const rowId = await ensureBundleId(
      client,
      bundleId,
      targetEntityName(target, options.displayName),
    );
    await ensureCapabilities(
      client,
      rowId,
      capabilitiesFor(boundary, project, target, shipping[target.name]?.rootRelative),
    );
    registered.push({ target, bundleId, rowId });
  }

  // One certificate and one device list for every profile in the run: they are
  // the same answer each time, and each lookup is a round trip to Apple. The
  // certificate KIND has to match the profile type, or Apple rejects the pair.
  const certificateId = await localCertificateId(boundary, client, certificateTypeFor(profileType));
  const deviceIds = await requireDeviceIds(client);

  const profiles: ProvisionedProfile[] = [];
  for (const { target, bundleId, rowId } of registered) {
    const profileName = profileNameFor(target, options.suffix, config);
    const { uuid, installedAt } = await ensureProfile(boundary, client, {
      name: profileName,
      bundleRowId: rowId,
      certificateId,
      deviceIds,
      profileType,
    });
    profiles.push({ target: target.name, bundleId, profileName, installedAt, uuid });
  }
  return profiles;
}
