// The repository-text check (scripts/check-repo-text.mjs): this repository passes it, and a tracked line that cites a
// planning document fails it. The planted words are put together at run time, so this file passes the check itself.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const REPO = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const CHECK = join(REPO, 'scripts', 'check-repo-text.mjs');

function check(root: string): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, [CHECK, root], { encoding: 'utf8' });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

/** A git repository in a temporary folder with `files` tracked. */
function repoWith(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'repo-text-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  git('add', '.');
  return root;
}

test('this repository passes: its tracked text holds no planning reference', () => {
  const r = check(REPO);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^repository text: \d+ tracked files, no planning references\n$/);
});

test('planted planning references fail the check, each with its file and line; npm integrity hashes and listed upstream text pass', () => {
  const step = `P${7}.${3}`;
  const question = `Q${11}`;
  const role = `${'coordi'}nator`;
  const decision = `${'decis'}ion-${4}`;
  const requirement = `${'FR'}-${15}`;
  const plain = {
    'package-lock.json': '{ "integrity": "sha512-P4/62zrgfH33CneE3Dn4WhJVA22YUU0eR51wKIan4NVRvwsA0YnPTwWGpNbpuacSujmSFLvyzpyuR30+fbq2Ew==" }\n',
    'page/vendor/passport/src/wallet/recovery.ts': `// the interim incumbent; [CRYPTO-MEMO ${'Q'}5] fixes the final requirements.\n`,
    'src/a.ts': 'export const a = 1; // P-256 and p256 are curves\n',
  };
  const clean = repoWith(plain);
  const planted = repoWith({ ...plain, 'src/b.ts': `const b = 2;\n// Added in ${step}, see ${question} in the ${role}'s notes.\n/** The ${decision} tuple. */\n// Loopback only (${requirement}).\n` });
  try {
    const ok = check(clean);
    assert.equal(ok.status, 0, ok.out);
    const bad = check(planted);
    assert.equal(bad.status, 1, bad.out);
    assert.match(bad.out, new RegExp(`^src/b\\.ts:2: \\[plan step, question number, ${role}\\] // Added in ${step.replace('.', '\\.')}`, 'm'));
    assert.match(bad.out, /^src\/b\.ts:3: \[spec decision\] \/\*\* The /m);
    assert.match(bad.out, /^src\/b\.ts:4: \[spec requirement\] \/\/ Loopback only /m);
    assert.equal(bad.out.split('\n').filter((l) => /^\S+:\d+: /.test(l)).length, 3, 'only the planted lines');
  } finally {
    rmSync(clean, { recursive: true, force: true });
    rmSync(planted, { recursive: true, force: true });
  }
});
