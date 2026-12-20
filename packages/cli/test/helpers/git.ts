import type { StubbedCommand } from './fake-boundary.js';

/** `git ls-remote --heads origin` output for the given branch names. */
export const lsRemote = (branches: string[]): string =>
  branches.map((branch, index) => `${String(index).repeat(40)}\trefs/heads/${branch}`).join('\n');

/** The checkout test `liveBranchSlugs` runs first. */
export const IN_REPO: StubbedCommand = {
  match: ['git', 'rev-parse', '--is-inside-work-tree'],
  stdout: 'true\n',
};
