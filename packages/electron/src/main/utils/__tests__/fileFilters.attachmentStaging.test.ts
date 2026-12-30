// @vitest-environment node

import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isAttachmentStagingPath, pathContainsExcludedDir, shouldExcludePath } from '../fileFilters';

describe('attachment staging path exclusions', () => {
  const root = '/workspace';

  it.each([
    '/workspace/nimbalyst-local/attachments',
    '/workspace/nimbalyst-local/attachments/session/file.txt',
    'C:\\workspace\\nimbalyst-local\\attachments\\session\\file.txt',
  ])('excludes %s', (candidate) => {
    expect(isAttachmentStagingPath(candidate)).toBe(true);
    expect(shouldExcludePath(candidate, root)).toBe(true);
    expect(pathContainsExcludedDir(candidate)).toBe(true);
  });

  it.each([
    '/workspace/nimbalyst-local/plans/plan.md',
    '/workspace/src/attachments/file.ts',
    '/workspace/attachments/file.ts',
  ])('does not hide unrelated path %s', (candidate) => {
    expect(isAttachmentStagingPath(candidate)).toBe(false);
    expect(shouldExcludePath(candidate, root)).toBe(false);
  });
});

// #1349: only folders inside the workspace count, not the ones that contain it.
describe('shouldExcludePath relative to the workspace root', () => {
  const root = path.resolve('/repo/.claude/worktrees/core');

  it.each([
    ['src/app.ts', false],
    ['dist/bundle.js', true],
    ['src/worktrees/copy.ts', true],
    ['nimbalyst-local/attachments/staged.txt', true],
    // A linked worktree session may also touch its parent project.
    ['../../../src/app.ts', false],
    ['../../../dist/bundle.js', true],
  ])('%s -> %s', (relativePath, excluded) => {
    expect(shouldExcludePath(path.join(root, relativePath), root)).toBe(excluded);
  });
});
