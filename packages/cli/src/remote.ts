/**
 * Build on another Mac, sign here.
 *
 * The build host compiles with signing off and never holds a key: this Mac
 * signs the product with its own identity and the variant's profiles, so the
 * install is exactly what a local build would have signed.
 */
import { isAbsolute, join, relative } from 'node:path';
import { z } from 'zod';
import type { Boundary, CommandResult } from './boundary.js';
import { buildBase, productPath, type BuildRequest } from './build.js';
import { liveBranchSlugs, type RemovalResult } from './bundles.js';
import { fail, type Project } from './project.js';
import { formatTable } from './reporter.js';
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

/** Runs a script on the host; the caller reads the exit code. */
const hostShell =
  (boundary: Boundary, buildHost: BuildHost) =>
  (script: string): Promise<CommandResult> =>
    boundary.exec.run('ssh', [...sshOptions(buildHost), buildHost.host, script], {
      allowFail: true,
    });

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
  const ssh = hostShell(boundary, buildHost);
  const rsyncShell = ['ssh', ...sshOptions(buildHost)].map(quote).join(' ');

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

/* -------------------------------------------------------------------------- */
/* trees on the host: ls, rm, prune                                            */
/* -------------------------------------------------------------------------- */

/** A tree's folder is named by `sanitizeSuffix`, which makes nothing but this. */
const TREE_SLUG = /^[a-z0-9]+$/;

export interface HostTree {
  slug: string;
  /** Relative to the host's home. */
  path: string;
  /** Size on disk, as `du -sk` reports it. */
  kb: number;
}

const formatSize = (kb: number): string =>
  kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`;

/**
 * This project's trees on the host. Only folders named like a slug are trees; anything else in
 * the project's folder is reported and left out, so no command here can delete it.
 */
async function readHostTrees(
  boundary: Boundary,
  project: Project,
  buildHost: BuildHost,
): Promise<HostTree[]> {
  const folder = hostProjectDirectory(project);
  // `find`, not a glob: the host's login shell may be zsh, where a glob that matches nothing
  // is an error rather than an empty list.
  const listed = await hostShell(
    boundary,
    buildHost,
  )(
    `[ -d ${quote(folder)} ] || exit 0\ncd ${quote(folder)} && find . -mindepth 1 -maxdepth 1 -type d -exec du -sk {} +`,
  );
  if (!listed.ok) {
    fail(
      `could not list this project's trees on --build-host ${buildHost.host}; nothing was deleted:\n` +
        listed.stderr.trim().split('\n').slice(-5).join('\n'),
    );
  }
  const trees: HostTree[] = [];
  for (const line of listed.stdout.split('\n')) {
    const match = /^(\d+)\s+\.\/(.+)$/.exec(line.trim());
    if (!match) continue;
    const [, kb, name] = match as unknown as [string, string, string];
    if (!TREE_SLUG.test(name)) {
      boundary.report.note(`left alone: ${folder}/${name} is not named like a variant`);
      continue;
    }
    trees.push({ slug: name, path: hostDirectory(project, name), kb: Number(kb) });
  }
  return trees.sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * The listing, in the shape of `bundles ls`: a table on stdout, or with `--json` one array and
 * nothing else. Returned too, so the shape is testable without scraping a stream.
 */
export async function listHostTrees(
  boundary: Boundary,
  project: Project,
  buildHost: BuildHost,
  options: { json?: boolean } = {},
): Promise<string> {
  const trees = await readHostTrees(boundary, project, buildHost);
  if (trees.length === 0 && !options.json) {
    boundary.log.info(`no trees of ${project.config.project.baseBundleId} on ${buildHost.host}.`);
  }
  const output = options.json
    ? JSON.stringify(trees, null, 2)
    : formatTable(
        ['SLUG', 'SIZE'],
        trees.map((tree) => [tree.slug, formatSize(tree.kb)]),
      );
  boundary.report.write(output);
  return output;
}

/** The shared tail of `rm` and `prune`: print the plan, then stop or delete. */
async function removeSelectedTrees(
  boundary: Boundary,
  buildHost: BuildHost,
  selected: Array<{ tree: HostTree; reason?: string }>,
  yes: boolean,
): Promise<RemovalResult> {
  const { report } = boundary;
  const { host } = buildHost;
  report.note(yes ? `deleting on ${host}:` : `would delete on ${host}:`);
  for (const { tree, reason } of selected) {
    report.note(`  ${tree.path}  ${formatSize(tree.kb)}${reason ? `  (${reason})` : ''}`);
  }
  report.emit('plan', {
    dryRun: !yes,
    host,
    trees: selected.map(({ tree, reason }) => ({ ...tree, ...(reason ? { reason } : {}) })),
  });

  const slugs = selected.map(({ tree }) => tree.slug);
  if (!yes) {
    report.warn(`dry run — nothing was deleted. Re-run with -y to remove ${slugs.length} tree(s).`);
    report.done(true, { removed: 0, dryRun: true, slugs });
    return { slugs, dryRun: true };
  }

  const ssh = hostShell(boundary, buildHost);
  for (const { tree } of selected) {
    await report.run('remove', tree.slug, async (step) => {
      step.detail(tree.path);
      step.data({ slug: tree.slug, path: tree.path });
      const removed = await ssh(`rm -rf -- ${quote(tree.path)}`);
      if (!removed.ok) fail(`${tree.path} was not deleted on ${host}:\n${removed.stderr.trim()}`);
    });
  }
  report.done(true, { removed: slugs.length, dryRun: false, slugs });
  return { slugs, dryRun: false };
}

/** Remove these trees by name. Asks the git remote nothing, so it works offline. */
export async function removeHostTrees(
  boundary: Boundary,
  project: Project,
  buildHost: BuildHost,
  options: { suffixes: string[]; yes?: boolean },
): Promise<RemovalResult> {
  if (options.suffixes.length === 0) {
    fail(
      'name at least one tree to remove.\n' +
        '  `jetbridge host ls` shows what the build host holds; `host prune` removes the stale ones.',
    );
  }
  boundary.report.start({
    command: 'host rm',
    data: { host: buildHost.host, slugs: options.suffixes, yes: Boolean(options.yes) },
    title: ['host rm', options.suffixes.join(', ')],
  });

  const trees = await readHostTrees(boundary, project, buildHost);
  const selected = options.suffixes.map((slug) => {
    const tree = trees.find((candidate) => candidate.slug === slug);
    if (!tree) {
      fail(
        `no tree "${slug}" on ${buildHost.host} — nothing was deleted.\n` +
          `  On the host: ${trees.map((candidate) => candidate.slug).join(', ') || '(none)'}`,
      );
    }
    return { tree };
  });
  return removeSelectedTrees(boundary, buildHost, selected, Boolean(options.yes));
}

/**
 * Remove this project's trees on the build host whose branch is gone from the remote: the rule
 * `bundles prune` uses, so nothing here picks an age or a size. The shared compilation cache and
 * other projects' trees are never touched.
 */
export async function pruneHostTrees(
  boundary: Boundary,
  project: Project,
  buildHost: BuildHost,
  options: { yes?: boolean } = {},
): Promise<RemovalResult> {
  const { host } = buildHost;
  boundary.report.start({
    command: 'host prune',
    data: { host, yes: Boolean(options.yes) },
    title: ['host prune', host],
  });

  // Before ssh: an unreachable remote is the answer either way, and reading it as "every
  // branch is gone" would take every tree with it.
  const live = await liveBranchSlugs(boundary, project, 'jetbridge host rm <slug>');
  const trees = await readHostTrees(boundary, project, buildHost);

  const stale = trees.filter((tree) => !live.has(tree.slug));
  boundary.report.note(
    `${trees.length} tree(s) on ${host}, ${trees.length - stale.length} with a branch still on the remote.`,
  );
  if (stale.length === 0) {
    boundary.report.note('nothing to prune.');
    boundary.report.done(true, { removed: 0, dryRun: false, slugs: [] });
    return { slugs: [], dryRun: false };
  }

  return removeSelectedTrees(
    boundary,
    buildHost,
    stale.map((tree) => ({ tree, reason: 'no branch on the remote maps to this slug' })),
    Boolean(options.yes),
  );
}
