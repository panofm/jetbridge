/**
 * Build on another Mac, sign here.
 *
 * The build host compiles with signing off and never holds a key: this Mac
 * signs the product with its own identity and the variant's profiles, so the
 * install is exactly what a local build would have signed.
 */
import { isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import type { Boundary } from './boundary.js';
import { buildBase, productPath, type BuildRequest } from './build.js';
import { fail, type Project } from './project.js';
import { localSigningThumbprints } from './provision.js';
import { parsePlist, plistString, plistXml, readPlistFile, type PlistValue } from './plist.js';
import { parseProfilePlist, variantSettings } from './signing.js';

const Settings = z.array(
  z.object({ target: z.string(), buildSettings: z.record(z.string(), z.string()) }),
);
type TargetSettings = z.infer<typeof Settings>[number];
const HostOutput = z.object({ scheme: Settings, all: Settings });

const quote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Where a build runs on the host, relative to the host's home: a tree per variant, or with
 * `shared` one tree per project for every variant and everyone who builds as that host user.
 * A tree last built from another path recompiles every Swift file, so only a shared tree lets a
 * new variant start warm.
 */
export const hostDirectory = (project: Project, suffix: string, shared: boolean): string =>
  shared
    ? `.jetbridge/host/${project.config.project.baseBundleId}`
    : `.jetbridge/builds/${project.config.project.baseBundleId}/${suffix}`;

/** A variant's own folder on the host, where its upload and its built app wait outside the lock. */
const variantFolder = (suffix: string): string => suffix || '_';

/** One build at a time in a tree; a lock whose holder died is taken over. */
const LOCK_WAIT_SECONDS = 45 * 60;

/**
 * The host's side of a build, run in the host directory: wait for the tree, copy the variant's
 * upload into it by content, build, and set the app aside for the pull.
 * The copy compares content, never times: each person's checkout stamps its files with its own
 * times, and Xcode would recompile every file whose time changed.
 */
export function hostBuildScript(options: {
  directory: string;
  variant: string;
  owner: string;
  configuration: string;
  build: string;
  settings: string;
}): string {
  const upload = quote(`upload/${options.variant}/`);
  const out = quote(`out/${options.variant}`);
  const products = quote(`DD/Build/Products/${options.configuration}-iphoneos`);
  return `set -e
${SELECT_XCODE}
cd ${quote(options.directory)}
waited=0
until shlock -f lock -p $$; do
  [ "$waited" -gt 0 ] || echo "waiting for $(cat lock.owner 2>/dev/null || echo another build) to finish building here" >&2
  [ "$waited" -lt ${LOCK_WAIT_SECONDS} ] || { echo "gave up after ${LOCK_WAIT_SECONDS / 60} minutes waiting for $(cat lock.owner 2>/dev/null || echo another build)" >&2; exit 1; }
  sleep 2
  waited=$((waited + 2))
done
root=$(pwd)
trap 'rm -f "$root/lock" "$root/lock.owner"' EXIT
trap 'exit 1' HUP INT TERM PIPE
printf '%s\\n' ${quote(options.owner)} > lock.owner
mkdir -p src
rsync -rlpc --delete ${upload} src/
cd src
${options.build} 1>&2
${options.settings}
cd ..
rm -rf ${out}
mkdir -p ${out}
find ${products} -maxdepth 1 -name '*.app' -exec cp -cR {} ${out}/ \\;`;
}

/**
 * The files the host needs: everything git does not ignore, plus the ignored
 * files a generator or hook wrote inside the iOS directory. Never the rest of
 * the ignored tree, which is where `.env` files and keys live.
 */
export function syncedFiles(boundary: Boundary, project: Project): string[] {
  const list = (args: string[]): string[] =>
    boundary.exec
      .runSync('git', ['ls-files', '-z', ...args], { cwd: project.root })
      .stdout.split('\0')
      .filter(Boolean);
  const iosDir = relative(project.root, project.iosPath()) || '.';
  return [
    ...list(['-c', '-o', '--exclude-standard']),
    ...list(['-o', '-i', '--exclude-standard', '--', iosDir]).filter(
      (path) => !/(^|\/)(build|DerivedData|xcuserdata|\.build|\.swiftpm)\//.test(path),
    ),
  ];
}

/**
 * An rsync `--include-from` file for exactly these files: each one and every
 * directory above it. Every line ends in a newline: macOS's openrsync ignores an
 * unterminated last line, which silently left the last file off the host.
 */
export function includeRules(files: string[]): string {
  const rules = new Set<string>();
  for (const file of files) {
    const parts = file.split('/');
    for (let depth = 1; depth < parts.length; depth += 1) {
      rules.add(`/${parts.slice(0, depth).join('/')}/`);
    }
    rules.add(`/${file}`);
  }
  return [...rules].map((rule) => `${rule}\n`).join('');
}

/** The host's build, unsigned: no profiles, no keys, no App Store Connect credentials. */
export function hostBuildArgs(project: Project, request: BuildRequest): string[] {
  const [flag, path] = project.xcodebuildTarget();
  return [
    ...buildBase(project, request, [flag, relative(project.root, path)], '../DD'),
    'CODE_SIGNING_ALLOWED=NO',
    ...(request.verbose ? [] : ['-quiet']),
  ];
}

/**
 * A target's entitlements as Xcode would sign them: its entitlements file with
 * build settings expanded, plus the three keys Xcode adds from the profile.
 */
export function signedEntitlements(
  file: string,
  settings: Record<string, string>,
  teamId: string,
  bundleId: string,
): Record<string, PlistValue> {
  const vars: Record<string, string> = {
    ...settings,
    AppIdentifierPrefix: `${teamId}.`,
    TeamIdentifierPrefix: `${teamId}.`,
  };
  const expanded = file.replace(/\$[({](\w+)[)}]/g, (_, name: string) => {
    const value = vars[name];
    if (value === undefined) fail(`the entitlements use $(${name}), which the build does not set`);
    return value;
  });
  return {
    ...parsePlist(expanded),
    'application-identifier': `${teamId}.${bundleId}`,
    'com.apple.developer.team-identifier': teamId,
    'get-task-allow': true,
  };
}

export interface BuildHost {
  /** An ssh destination: `host`, `user@host` or a `~/.ssh/config` alias. */
  host: string;
  /** A private key for this host only; otherwise ssh's own configuration decides. */
  key?: string;
  /** Build every variant in one tree, shared with everyone who builds as the same host user. */
  shared?: boolean;
}

/** Options every ssh and rsync call to the host shares. Never a prompt: a run is unattended. */
export const sshOptions = ({ key }: BuildHost): string[] => [
  '-o',
  'BatchMode=yes',
  ...(key ? ['-i', key, '-o', 'IdentitiesOnly=yes'] : []),
];

/** The newest Xcode in /Applications: the host's selected one may be the Command Line Tools. */
const SELECT_XCODE = `app=$(for app in /Applications/Xcode*.app; do echo "$(defaults read "$app/Contents/version" CFBundleShortVersionString) $app"; done | sort -V | tail -1 | cut -d' ' -f2-)
[ -n "$app" ] || { echo "no Xcode in /Applications" >&2; exit 1; }
export DEVELOPER_DIR="$app/Contents/Developer" PATH="/opt/homebrew/bin:$PATH"`;

/** A build needs this much free space on the host: one tree's DerivedData, with packages. */
export const HOST_FREE_GB = 20;

/** What the host must have before anything is copied to it; prints the Xcode it will use. */
export const preflightScript = (directory: string, variant: string): string => `set -e
${SELECT_XCODE}
xcodebuild -showsdks 2>/dev/null | grep -q -- '-sdk iphoneos' || { echo "$app has no iOS platform: run xcodebuild -downloadPlatform iOS there" >&2; exit 1; }
free=$(df -k "$HOME" | awk 'NR==2 {print $4}')
[ "$free" -ge ${HOST_FREE_GB * 1024 * 1024} ] || { echo "only $((free / 1048576)) GB free in $HOME; a build needs ${HOST_FREE_GB} GB" >&2; exit 1; }
command -v rsync >/dev/null || { echo "rsync is not installed" >&2; exit 1; }
command -v shlock >/dev/null || { echo "shlock is not installed" >&2; exit 1; }
mkdir -p ${quote(`${directory}/upload/${variant}`)}
basename "$app"`;

/** Build on the host, bring the app back, sign it here; returns the local `.app`. */
export async function hostBuild(
  boundary: Boundary,
  project: Project,
  request: BuildRequest,
  buildHost: BuildHost,
  scratch: string,
): Promise<string> {
  const { report } = boundary;
  const { host } = buildHost;
  const directory = hostDirectory(project, request.suffix, Boolean(buildHost.shared));
  const variant = variantFolder(request.suffix);
  const options = sshOptions(buildHost);
  const ssh = (script: string) =>
    boundary.exec.run('ssh', [...options, host, script], { allowFail: true });
  const rsyncShell = ['ssh', ...options].map(quote).join(' ');

  await report.run('host', `checked ${host}`, async (step) => {
    const checked = await ssh(preflightScript(directory, variant));
    const reason = checked.stderr.trim().split('\n').slice(-5).join('\n');
    // ssh exits 255 for its own failures; the script's checks exit 1.
    if (checked.code === 255) {
      fail(
        `cannot reach --build-host ${host} over ssh:\n${reason}\n` +
          `Check that \`ssh ${host} true\` works, or pass --build-host-ssh-key <path>.`,
      );
    }
    if (!checked.ok) fail(`--build-host ${host} cannot build this project:\n${reason}`);
    step.detail(checked.stdout.trim());
  });

  await report.run('sync', `synced to ${host}`, async () => {
    const rules = join(scratch, 'sync-rules');
    boundary.fs.write(rules, includeRules(syncedFiles(boundary, project)));
    const synced = await boundary.exec.run(
      'rsync',
      [
        '-az',
        '-e',
        rsyncShell,
        '--delete',
        '--delete-excluded',
        `--include-from=${rules}`,
        '--exclude=*',
        `${project.root}/`,
        `${host}:${directory}/upload/${variant}/`,
      ],
      { allowFail: true },
    );
    if (!synced.ok) fail(`rsync to ${host} failed:\n${synced.stderr.trim()}`);
  });

  const [flag, path] = project.xcodebuildTarget();
  const target = `${flag} ${quote(relative(project.root, path))}`;
  const overrides = [
    '-configuration',
    request.configuration,
    ...variantSettings(request.suffix, request.displayName),
  ]
    .map(quote)
    .join(' ');
  const script = hostBuildScript({
    directory,
    variant,
    owner: `${boundary.env('USER') ?? 'someone'} (${request.suffix || 'no suffix'})`,
    configuration: request.configuration,
    build: `xcodebuild ${hostBuildArgs(project, request).map(quote).join(' ')}`,
    settings: `printf '{"scheme":'; xcodebuild -showBuildSettings -json ${target} -scheme ${quote(project.config.project.scheme)} ${overrides} -sdk iphoneos
printf ',"all":'; xcodebuild -showBuildSettings -json ${target} -alltargets ${overrides} -sdk iphoneos
printf '}'`,
  });
  const settings = await report.run('build', `built on ${host}`, async () => {
    const result = await ssh(script);
    if (!result.ok)
      fail(
        `the build on ${host} failed:\n${result.stderr.trim().split('\n').slice(-20).join('\n')}`,
      );
    return HostOutput.parse(JSON.parse(result.stdout));
  });

  const app = settings.scheme.find(
    ({ buildSettings }) => buildSettings.PRODUCT_TYPE === 'com.apple.product-type.application',
  )?.buildSettings.FULL_PRODUCT_NAME;
  if (!app) fail(`the scheme ${project.config.project.scheme} builds no app`);
  const local = productPath(request, app, 'iphoneos');
  await report.run('pull', 'pulled', async () => {
    boundary.fs.mkdirp(join(local, '..'));
    const pulled = await boundary.exec.run(
      'rsync',
      [
        '-az',
        '-e',
        rsyncShell,
        '--delete',
        `${host}:${directory}/out/${variant}/${app}`,
        join(local, '..'),
      ],
      { allowFail: true },
    );
    if (!pulled.ok) fail(`rsync from ${host} failed:\n${pulled.stderr.trim()}`);
  });

  await report.run('sign', 'signed', () =>
    signApp(boundary, project, local, settings.all, request, scratch),
  );
  return local;
}

async function signApp(
  boundary: Boundary,
  project: Project,
  app: string,
  settings: TargetSettings[],
  request: BuildRequest,
  scratch: string,
): Promise<void> {
  const { teamId } = project.config.project;
  const identities = localSigningThumbprints(boundary);

  const codesign = async (path: string, identity: string, entitlements?: string) => {
    const args = ['-f', '-s', identity, '--timestamp=none', '--generate-entitlement-der'];
    const result = await boundary.exec.run(
      'codesign',
      [...args, ...(entitlements ? ['--entitlements', entitlements] : []), path],
      { allowFail: true },
    );
    if (!result.ok) fail(`codesign failed for ${path}:\n${result.stderr.trim()}`);
  };

  /** Inside out: the bundle's own frameworks and dylibs, then the bundle that seals them. */
  const sign = async (bundle: string) => {
    const bundleId = plistString(
      readPlistFile(boundary, join(bundle, 'Info.plist')) ?? {},
      'CFBundleIdentifier',
      '',
    );
    const target = settings.find(
      ({ buildSettings }) => buildSettings.PRODUCT_BUNDLE_IDENTIFIER === bundleId,
    );
    const profileFile = target && request.profiles.files?.[target.target];
    const decoded =
      profileFile && boundary.exec.runSync('security', ['cms', '-D', '-i', profileFile]);
    const profile = decoded && decoded.ok ? parseProfilePlist(decoded.stdout) : null;
    if (!target || !profileFile || !profile)
      fail(`no target or installed profile signs ${bundleId || bundle}`);
    const identity = [...profile.certificateSha1].find((sha) => identities.has(sha));
    if (!identity) fail(`no identity in this keychain matches the profile ${profile.name}`);

    const declared = target.buildSettings.CODE_SIGN_ENTITLEMENTS;
    const root = target.buildSettings.SRCROOT ?? '';
    const file = declared
      ? boundary.fs.read(
          join(project.iosPath(), isAbsolute(declared) ? relative(root, declared) : declared),
        )
      : '<plist version="1.0"><dict/></plist>';
    const entitlements = join(scratch, `${bundleId}.entitlements`);
    boundary.fs.write(
      entitlements,
      plistXml(signedEntitlements(file, target.buildSettings, teamId, bundleId)),
    );

    const copied = await boundary.exec.run(
      'cp',
      [profileFile, join(bundle, 'embedded.mobileprovision')],
      { allowFail: true },
    );
    if (!copied.ok) fail(`could not embed ${profileFile}`);
    const entries = boundary.fs.readdir(bundle);
    const nested = [
      ...entries.filter((name) => name.endsWith('.dylib')).map((name) => join(bundle, name)),
      ...(entries.includes('Frameworks')
        ? boundary.fs
            .readdir(join(bundle, 'Frameworks'))
            .map((name) => join(bundle, 'Frameworks', name))
        : []),
    ];
    await Promise.all(nested.map((path) => codesign(path, identity)));
    await codesign(bundle, identity, entitlements);
  };

  const plugins = join(app, 'PlugIns');
  const extensions = boundary.fs.exists(plugins)
    ? boundary.fs
        .readdir(plugins)
        .filter((name) => name.endsWith('.appex'))
        .map((name) => join(plugins, name))
    : [];
  await Promise.all(extensions.map(sign));
  await sign(app);
}
