// Reuses: git diff/show and contract.ts TEST_FILE. Glue: an attempt may not pass by removing or switching off tests that existed when its task started.
import { TEST_FILE } from './contract.ts';
import { git } from './worktree.ts';

const NAMES = [
  /(?<![.\w])(?:test|it)(?:\.(?:skip|only|todo))?\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g, // JS/TS: the second group is the name
  /^\s*(?:async\s+)?def\s+()(test\w*)/gm, // Python
  /#\[(?:\w+::)?test\]\s*(?:#\[[^\]]*\]\s*)*(?:pub\s+)?(?:async\s+)?fn\s+()(\w+)/g, // Rust
];
const OFF = /\b(?:test|it|describe)\.(?:skip|only|todo)\b|\bx(?:it|describe)\s*\(|\{\s*(?:skip|todo|only)\s*:|@(?:pytest\.mark\.(?:skip|skipif|xfail)|unittest\.skip)|\bpytest\.skip\s*\(|#\[ignore/g;
const names = (text: string) => NAMES.flatMap((re) => [...text.matchAll(re)].map((m) => m[2]));

/** Messages for tests of base that head no longer has (by name, so a move is fine), and for new skip/only/todo markers. Assertions are not inspected. */
export function testsWeakened(cwd: string, base: string, head: string): string[] {
  const from = git(cwd, ['merge-base', base, head]).stdout.trim() || base;
  const before: string[] = [], now: string[] = [];
  let offBefore = 0, offNow = 0;
  const read = (ref: string, path: string) => (TEST_FILE.test(path) ? git(cwd, ['show', ref + ':' + path]).stdout : '');
  for (const line of git(cwd, ['diff', '--name-status', '-M', from, head]).stdout.split('\n').filter(Boolean)) {
    const [status, a, b = a] = line.split('\t');
    const old = status === 'A' ? '' : read(from, a), cur = status === 'D' ? '' : read(head, b);
    before.push(...names(old)); now.push(...names(cur));
    offBefore += old.match(OFF)?.length ?? 0; offNow += cur.match(OFF)?.length ?? 0;
  }
  const left = [...now];
  const gone = before.filter((n) => { const i = left.indexOf(n); if (i < 0) return true; left.splice(i, 1); return false; });
  const out: string[] = [];
  if (gone.length) out.push('tests that existed at the task start were removed or renamed: ' + gone.slice(0, 8).join(', ') + '. Restore them under the same names and fix the code instead');
  if (offNow > offBefore) out.push('tests were newly skipped, focused or todo-marked: run every test and fix the code instead');
  return out;
}
