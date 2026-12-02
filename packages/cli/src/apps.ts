/**
 * Variant apps installed on paired devices, and removing them in one go.
 *
 * iOS deletes home-screen apps one confirmation at a time; `devicectl` does
 * not ask. Uninstalling also deletes the app's data, so a dry run is the
 * default, as in `bundles`. Only `<base>.<slug>` single-segment children are
 * ever touched — the plain build and its extensions are protected.
 */
import { join } from 'node:path';
import type { Boundary } from './boundary.js';
import { liveBranchSlugs, protectedBundleIds } from './bundles.js';
import { resolveTargets as resolveBundleTargets, type ResolvedTarget } from './bundle-ids.js';
import type { Config } from './config.js';
import { pairedDevices, resolveTargets, type InstallTarget } from './devices.js';
import { JetbridgeError, fail, type Project } from './project.js';

interface DevicectlApp {
  bundleIdentifier?: string;
  name?: string;
  version?: string;
  bundleVersion?: string;
  removable?: boolean;
}

export interface InstalledVariant {
  device: { id: string; name: string };
  slug: string;
  bundleId: string;
  name: string;
  version: string;
}

/** The slug when `identifier` is a variant of this project, else null. */
export function variantSlug(
  identifier: string,
  config: Config,
  protectedIds: Set<string>,
): string | null {
  const prefix = `${config.project.baseBundleId}.`;
  if (protectedIds.has(identifier) || !identifier.startsWith(prefix)) return null;
  const slug = identifier.slice(prefix.length);
  return slug && !slug.includes('.') ? slug : null;
}

// A leading dot: no sanitized suffix can collide with it.
const scratchDir = (boundary: Boundary): string =>
  join(boundary.homedir(), 'Library', 'Caches', 'jetbridge', '.scratch', '.apps');

async function appsOn(
  boundary: Boundary,
  target: InstallTarget,
  scratch: string,
): Promise<DevicectlApp[]> {
  const jsonPath = join(scratch, `apps-${target.id}.json`);
  // --include-all-apps: an over-the-air install may not count as a "developer app".
  const result = await boundary.exec.run(
    'xcrun',
    [
      'devicectl',
      'device',
      'info',
      'apps',
      '--device',
      target.id,
      '--include-all-apps',
      '--json-output',
      jsonPath,
      '-q',
    ],
    { allowFail: true },
  );
  if (!result.ok || !boundary.fs.exists(jsonPath)) {
    fail(
      `could not list the apps on ${target.name}.\n` +
        `  ${(result.stderr || result.stdout).trim().split('\n').slice(-2).join('\n  ') || 'devicectl gave no output'}`,
    );
  }
  try {
    const parsed = JSON.parse(boundary.fs.read(jsonPath)) as { result?: { apps?: DevicectlApp[] } };
    return parsed.result?.apps ?? [];
  } catch {
    return fail(`\`devicectl device info apps\` produced output that is not JSON (${target.name})`);
  }
}

/** Extensions never list as installed apps, so an ungenerated project need not block this. */
function appTargets(boundary: Boundary, project: Project): ResolvedTarget[] {
  try {
    return resolveBundleTargets(boundary, project);
  } catch (error) {
    if (!(error instanceof JetbridgeError)) throw error;
    return project.config.variant.targets;
  }
}

export async function readInstalled(
  boundary: Boundary,
  project: Project,
  options: { device?: string } = {},
): Promise<{ targets: InstallTarget[]; installed: InstalledVariant[]; protectedIds: Set<string> }> {
  const scratch = scratchDir(boundary);
  boundary.fs.mkdirp(scratch);
  const targets = resolveTargets(
    (await pairedDevices(boundary, project.config, scratch)).filter(
      (device) => device.hardwareProperties?.reality !== 'simulated',
    ),
    options.device ?? '',
  );
  const protectedIds = protectedBundleIds(appTargets(boundary, project), project.config);
  const installed: InstalledVariant[] = [];
  for (const target of targets) {
    for (const app of await appsOn(boundary, target, scratch)) {
      const bundleId = app.bundleIdentifier ?? '';
      const slug = variantSlug(bundleId, project.config, protectedIds);
      if (!slug || app.removable === false) continue;
      installed.push({
        device: { id: target.id, name: target.name },
        slug,
        bundleId,
        name: app.name ?? '',
        version: [app.version, app.bundleVersion && `(${app.bundleVersion})`]
          .filter(Boolean)
          .join(' '),
      });
    }
  }
  installed.sort(
    (a, b) => a.device.name.localeCompare(b.device.name) || a.slug.localeCompare(b.slug),
  );
  return { targets, installed, protectedIds };
}

const COLUMNS = ['DEVICE', 'SLUG', 'NAME', 'VERSION'] as const;

export function renderTable(installed: InstalledVariant[]): string {
  const rows = installed.map((app) => [app.device.name, app.slug, app.name, app.version]);
  const widths = COLUMNS.map((heading, column) =>
    Math.max(heading.length, ...rows.map((row) => row[column]!.length)),
  );
  const line = (cells: readonly string[]): string =>
    cells
      .map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd(widths[column]!)))
      .join('  ');
  return [line(COLUMNS), ...rows.map(line)].join('\n');
}

const toRecord = (app: InstalledVariant) => ({
  device: app.device.name,
  deviceId: app.device.id,
  slug: app.slug,
  bundleId: app.bundleId,
  name: app.name,
  version: app.version,
});

export async function listApps(
  boundary: Boundary,
  project: Project,
  options: { device?: string; json?: boolean } = {},
): Promise<string> {
  const { installed } = await readInstalled(boundary, project, options);
  if (installed.length === 0 && !options.json) {
    boundary.log.info(`no variants of ${project.config.project.baseBundleId} are installed.`);
  }
  const output = options.json
    ? JSON.stringify(installed.map(toRecord), null, 2)
    : renderTable(installed);
  boundary.report.write(output);
  return output;
}

export interface UninstallResult {
  /** `device: slug` for every app that was, or would have been, removed. */
  removed: string[];
  dryRun: boolean;
}

async function uninstallSelected(
  boundary: Boundary,
  project: Project,
  selected: Array<{ app: InstalledVariant; reason?: string }>,
  protectedIds: Set<string>,
  yes: boolean,
): Promise<UninstallResult> {
  const report = boundary.report;
  const removed = selected.map(({ app }) => `${app.device.name}: ${app.slug}`);
  if (selected.length === 0) {
    report.note('nothing to uninstall.');
    report.done(true, { removed: 0, dryRun: !yes, apps: [] });
    return { removed, dryRun: !yes };
  }
  report.note(yes ? 'uninstalling, with their data:' : 'would uninstall, with their data:');
  for (const { app, reason } of selected) {
    report.note(
      `  ${app.device.name}  ${app.bundleId}  "${app.name}"${reason ? ` — ${reason}` : ''}`,
    );
  }
  report.emit('plan', {
    dryRun: !yes,
    apps: selected.map(({ app, reason }) => ({ ...toRecord(app), ...(reason ? { reason } : {}) })),
  });
  if (!yes) {
    report.warn(
      `dry run — nothing was uninstalled. Re-run with -y to remove ${selected.length} app(s).`,
    );
    report.done(true, { removed: 0, dryRun: true, apps: removed });
    return { removed, dryRun: true };
  }

  const failures: string[] = [];
  for (const { app } of selected) {
    // Re-checked at the point of no return rather than trusting the selection.
    if (variantSlug(app.bundleId, project.config, protectedIds) !== app.slug) {
      fail(
        `refusing to uninstall ${app.bundleId} — it is not a variant of this project. This is a bug.`,
      );
    }
    const step = report.begin('uninstall', `${app.device.name}: ${app.slug}`);
    step.data(toRecord(app));
    const result = await boundary.exec.run(
      'xcrun',
      ['devicectl', 'device', 'uninstall', 'app', '--device', app.device.id, app.bundleId],
      { allowFail: true },
    );
    if (result.ok) step.ok();
    else {
      step.fail();
      failures.push(`${app.device.name}: ${app.slug}`);
    }
  }
  if (failures.length > 0) {
    fail(`${failures.length} of ${selected.length} uninstalls failed: ${failures.join(', ')}`);
  }
  report.done(true, { removed: selected.length, dryRun: false, apps: removed });
  return { removed, dryRun: false };
}

export async function removeApps(
  boundary: Boundary,
  project: Project,
  options: { suffixes: string[]; device?: string; yes?: boolean },
): Promise<UninstallResult> {
  if (options.suffixes.length === 0) {
    fail('name at least one variant to uninstall. `jetbridge apps ls` shows what is installed.');
  }
  boundary.report.start({
    command: 'apps rm',
    data: { slugs: options.suffixes, yes: Boolean(options.yes) },
    title: ['apps rm', options.suffixes.join(', ')],
  });
  const { installed, protectedIds } = await readInstalled(boundary, project, options);
  for (const slug of options.suffixes) {
    if (!installed.some((app) => app.slug === slug)) {
      fail(
        `no variant "${slug}" is installed — nothing was uninstalled.\n` +
          `  Installed: ${[...new Set(installed.map((app) => app.slug))].join(', ') || '(none)'}`,
      );
    }
  }
  const wanted = new Set(options.suffixes);
  const selected = installed.filter((app) => wanted.has(app.slug)).map((app) => ({ app }));
  return uninstallSelected(boundary, project, selected, protectedIds, Boolean(options.yes));
}

export async function pruneApps(
  boundary: Boundary,
  project: Project,
  options: { all?: boolean; device?: string; yes?: boolean } = {},
): Promise<UninstallResult> {
  boundary.report.start({
    command: 'apps prune',
    data: { all: Boolean(options.all), yes: Boolean(options.yes) },
    title: ['apps prune', project.config.project.baseBundleId],
  });
  // Before touching the device: an unreachable remote must abort, never read as "every branch is gone".
  const live = options.all ? new Set<string>() : await liveBranchSlugs(boundary, project);
  const { installed, protectedIds } = await readInstalled(boundary, project, options);
  const selected = installed
    .filter((app) => !live.has(app.slug))
    .map((app) => ({
      app,
      reason: options.all ? undefined : 'no branch on the remote maps to this slug',
    }));
  boundary.report.note(
    options.all
      ? `${installed.length} variant app(s) installed.`
      : `${installed.length} variant app(s) installed, ${installed.length - selected.length} with a branch still on the remote.`,
  );
  return uninstallSelected(boundary, project, selected, protectedIds, Boolean(options.yes));
}
