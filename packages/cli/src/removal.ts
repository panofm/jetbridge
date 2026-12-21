/**
 * How jetbridge deletes anything, for every `rm` and `prune`.
 *
 * A dry run is the DEFAULT: the plan is printed, nothing is sent, and the command succeeds.
 * `yes` executes. Nothing here ever prompts: an agent or a piped session has no terminal to
 * answer with, and the absence of `yes` is already an unambiguous answer.
 */
import { fail } from './project.js';
import type { Fields, Reporter, Step } from './reporter.js';

export interface RemovalResult {
  /** Slugs that were, or would have been, removed. */
  slugs: string[];
  /** True when nothing was sent — the default. */
  dryRun: boolean;
}

/** One command group's words: `bundles` removes variants, `trees` removes trees. */
export interface RemovalKind {
  noun: string;
  group: string;
  /** What the group's `ls` shows, for the hint when no name is given. */
  listing: string;
}

/** `rm` with no names; refused before anything is read. */
export function requireNames(kind: RemovalKind, names: string[]): void {
  if (names.length > 0) return;
  fail(
    `name at least one ${kind.noun} to remove.\n` +
      `  \`jetbridge ${kind.group} ls\` shows ${kind.listing}; \`${kind.group} prune\` removes the stale ones.`,
  );
}

/** `rm`'s selection: every name must match, or nothing is deleted. */
export function selectNamed<T>(
  names: string[],
  candidates: T[],
  slugOf: (candidate: T) => string,
  missing: { what: (name: string) => string; known: string },
): T[] {
  return names.map((name) => {
    const found = candidates.find((candidate) => slugOf(candidate) === name);
    if (found === undefined) {
      fail(
        `${missing.what(name)} — nothing was deleted.\n` +
          `  ${missing.known}: ${candidates.map(slugOf).join(', ') || '(none)'}`,
      );
    }
    return found;
  });
}

/** Print the plan, then stop, or delete each item in its own step. */
export async function executeRemoval<T>(
  report: Reporter,
  kind: RemovalKind,
  removal: {
    /** Where the deletion lands, after "deleting": `from the Apple Developer account`. */
    where: string;
    items: T[];
    slug: (item: T) => string;
    describe: (item: T) => string;
    /** The `plan` event, apart from `dryRun`. */
    plan: Fields;
    remove: (item: T, step: Step) => Promise<void>;
  },
  yes: boolean,
): Promise<RemovalResult> {
  // Only `prune` can select nothing: `rm` refuses a name that matches nothing.
  if (removal.items.length === 0) {
    report.note('nothing to prune.');
    report.done(true, { removed: 0, dryRun: false, slugs: [] });
    return { slugs: [], dryRun: false };
  }

  report.note(yes ? `deleting ${removal.where}:` : `would delete ${removal.where}:`);
  for (const item of removal.items) report.note(removal.describe(item));
  report.emit('plan', { dryRun: !yes, ...removal.plan });

  const slugs = removal.items.map(removal.slug);
  if (!yes) {
    report.warn(
      `dry run — nothing was deleted. Re-run with -y to remove ${slugs.length} ${kind.noun}(s).`,
    );
    report.done(true, { removed: 0, dryRun: true, slugs });
    return { slugs, dryRun: true };
  }

  for (const item of removal.items) {
    await report.run('remove', removal.slug(item), (step) => removal.remove(item, step));
  }
  report.done(true, { removed: slugs.length, dryRun: false, slugs });
  return { slugs, dryRun: false };
}
