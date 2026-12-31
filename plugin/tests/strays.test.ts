import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, withoutStrays } from '../src/worktree.ts';

test('withoutStrays removes only the untracked files the wrapped call created (uv.lock from a sensor run)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dl-strays-'));
  try {
    git(dir, ['init', '-q', '-b', 'main']);
    writeFileSync(join(dir, 'README.md'), '# x\n'); git(dir, ['add', '-A']); git(dir, ['commit', '-q', '-m', 'init']);
    writeFileSync(join(dir, 'notes.txt'), 'the user had this before');
    const r = withoutStrays(dir, () => { writeFileSync(join(dir, 'uv.lock'), 'lock'); writeFileSync(join(dir, 'README.md'), '# changed\n'); return 7; });
    assert.equal(r, 7);
    assert.equal(existsSync(join(dir, 'uv.lock')), false);
    assert.equal(existsSync(join(dir, 'notes.txt')), true);
    assert.equal(existsSync(join(dir, 'README.md')), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
