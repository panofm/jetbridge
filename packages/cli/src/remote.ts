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
import { liveBranchSlugs, type RemovalResult } from './bundles.js';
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

/** Where a project's variants build on the host, relative to the host's home: one tree each. */
const hostProjectDirectory = (project: Project): string =>
  `.jetbridge/builds/${project.config.project.baseBundleId}`;

/** Where a variant builds on the host, relative to the host's home. */
export const hostDirectory = (project: Project, suffix: string): string =>
  `${hostProjectDirectory(project)}/${suffix}`;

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
  /** Every variant's tree on the host uses one compilation cache. */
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

/** A build needs this much free space on the host: DerivedData for one variant, with packages. */
export const HOST_FREE_GB = 20;

/**
 * Build settings that point a tree at the host's one compilation cache, run from the tree's
 * `src`. Each tree maps its own source and DerivedData paths to fixed names: without that, a
 * cache key holds the tree's path and another tree's compile never hits it.
 */
export const SHARED_CACHE_SETTINGS = [
  'COMPILATION_CACHE_ENABLE_CACHING=YES',
  '"COMPILATION_CACHE_CAS_PATH=$HOME/.jetbridge/cache"',
  'SWIFT_ENABLE_PREFIX_MAPPING=YES',
  'CLANG_ENABLE_PREFIX_MAPPING=YES',
  '"SWIFT_OTHER_PREFIX_MAPPINGS=$PWD=/^src $(dirname "$PWD")/DD=/^dd"',
  '"CLANG_OTHER_PREFIX_MAPPINGS=$PWD=/^src $(dirname "$PWD")/DD=/^dd"',
].join(' ');

/** What the host must have before anything is copied to it; prints the Xcode it will use. */
export const preflightScript = (directory: string): string => `set -e
${SELECT_XCODE}
xcodebuild -showsdks 2>/dev/null | grep -q -- '-sdk iphoneos' || { echo "$app has no iOS platform: run xcodebuild -downloadPlatform iOS there" >&2; exit 1; }
free=$(df -k "$HOME" | awk 'NR==2 {print $4}')
[ "$free" -ge ${HOST_FREE_GB * 1024 * 1024} ] || { echo "only $((free / 1048576)) GB free in $HOME; a build needs ${HOST_FREE_GB} GB" >&2; exit 1; }
command -v rsync >/dev/null || { echo "rsync is not installed" >&2; exit 1; }
mkdir -p ${quote(`${directory}/src`)}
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
  const directory = hostDirectory(project, request.suffix);
  const options = sshOptions(buildHost);
  const ssh = (script: string) =>
    boundary.exec.run('ssh', [...options, host, script], { allowFail: true });
  const rsyncShell = ['ssh', ...options].map(quote).join(' ');

  await report.run('host', `checked ${host}`, async (step) => {
    const checked = await ssh(preflightScript(directory));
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
        `${host}:${directory}/src/`,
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
  const script = `set -e
${SELECT_XCODE}
cd ${quote(`${directory}/src`)}
xcodebuild ${hostBuildArgs(project, request).map(quote).join(' ')}${buildHost.shared ? ` ${SHARED_CACHE_SETTINGS}` : ''} 1>&2
printf '{"scheme":'; xcodebuild -showBuildSettings -json ${target} -scheme ${quote(project.config.project.scheme)} ${overrides} -sdk iphoneos
printf ',"all":'; xcodebuild -showBuildSettings -json ${target} -alltargets ${overrides} -sdk iphoneos
printf '}'`;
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
        `${host}:${directory}/DD/Build/Products/${request.configuration}-iphoneos/${app}`,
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

/** A tree's folder is named by `sanitizeSuffix`, which makes nothing but this. */
const TREE_SLUG = /^[a-z0-9]+$/;

/**
 * Remove this project's trees on the build host whose branch is gone from the remote: the rule
 * `bundles prune` uses, so nothing here picks an age or a size. A dry run unless `yes`. Only
 * folders named like a slug in this project's folder are candidates; the shared compilation
 * cache and other projects' trees are never touched.
 */
export async function pruneHostTrees(
  boundary: Boundary,
  project: Project,
  buildHost: BuildHost,
  options: { yes?: boolean } = {},
): Promise<RemovalResult> {
  const { report } = boundary;
  const { host } = buildHost;
  const yes = Boolean(options.yes);
  const folder = hostProjectDirectory(project);
  const ssh = (script: string) =>
    boundary.exec.run('ssh', [...sshOptions(buildHost), host, script], { allowFail: true });

  report.start({ command: 'host prune', data: { host, yes }, title: ['host prune', host] });

  // Before ssh: an unreachable remote is the answer either way, and reading it as "every
  // branch is gone" would take every tree with it.
  const live = await liveBranchSlugs(boundary, project, `ssh ${host} rm -rf ${folder}/<slug>`);

  // `find`, not a glob: the host's login shell may be zsh, where a glob that matches nothing
  // is an error rather than an empty list.
  const listed = await ssh(
    `[ -d ${quote(folder)} ] || exit 0\ncd ${quote(folder)} && find . -mindepth 1 -maxdepth 1 -type d`,
  );
  if (!listed.ok) {
    fail(
      `could not list the trees on --build-host ${host}, so nothing was deleted:\n` +
        listed.stderr.trim().split('\n').slice(-5).join('\n'),
    );
  }
  const names = listed.stdout
    .split('\n')
    .map((line) => line.trim().replace(/^\.\//, ''))
    .filter(Boolean);
  for (const name of names.filter((candidate) => !TREE_SLUG.test(candidate))) {
    report.note(`left alone: ${folder}/${name} is not named like a variant`);
  }
  const trees = names.filter((name) => TREE_SLUG.test(name));
  const stale = trees.filter((slug) => !live.has(slug)).sort();
  report.note(
    `${trees.length} tree(s) on ${host}, ${trees.length - stale.length} with a branch still on the remote.`,
  );
  if (stale.length === 0) {
    report.note('nothing to prune.');
    report.done(true, { removed: 0, dryRun: false, slugs: [] });
    return { slugs: [], dryRun: false };
  }

  const reason = 'no branch on the remote maps to this slug';
  report.note(yes ? `deleting on ${host}:` : `would delete on ${host}:`);
  for (const slug of stale) report.note(`  ${hostDirectory(project, slug)} (${reason})`);
  report.emit('plan', {
    dryRun: !yes,
    host,
    trees: stale.map((slug) => ({ slug, path: hostDirectory(project, slug), reason })),
  });
  if (!yes) {
    report.warn(`dry run — nothing was deleted. Re-run with -y to remove ${stale.length} tree(s).`);
    report.done(true, { removed: 0, dryRun: true, slugs: stale });
    return { slugs: stale, dryRun: true };
  }

  for (const slug of stale) {
    await report.run('remove', slug, async (step) => {
      const path = hostDirectory(project, slug);
      step.detail(path);
      step.data({ slug, path });
      const removed = await ssh(`rm -rf -- ${quote(path)}`);
      if (!removed.ok) fail(`${path} was not deleted on ${host}:\n${removed.stderr.trim()}`);
    });
  }
  report.done(true, { removed: stale.length, dryRun: false, slugs: stale });
  return { slugs: stale, dryRun: false };
}
