#!/usr/bin/env node
// Fails when a tracked file cites a planning document instead of stating what the code does: a plan step (the letter
// P and a number, as in a step list), a question number (the letter Q and a number), a numbered spec decision, a spec
// requirement number (FR and a number), a sub-plan, a questions file or a coordinator. The page's test suite runs it.
//
//   node scripts/check-repo-text.mjs [repository root]
//
// The root defaults to this script's repository. Prints every hit as `file:line: text` and exits 1, or prints the
// number of files checked and exits 0. Binary files and this script are not read.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = 'scripts/check-repo-text.mjs';

const PATTERNS = [
  { name: 'plan step', re: /\bP\d+(?:\.\d+)?\b/ },
  { name: 'question number', re: /\bQ\d+\b/ },
  { name: 'spec decision', re: /\bdecisions?[- ]\d+\b/i },
  { name: 'spec requirement', re: /\bFR-\d+\b/ },
  { name: 'sub-plan', re: /\bsub-?plans?\b/i },
  { name: 'questions file', re: /\bquestions? files?\b/i },
  { name: 'coordinator', re: /\bcoordinators?\b/i },
];

// Text that matches a pattern but cites no planning document, by file. Passport's own source, vendored unchanged,
// refers to its design memo's items.
const ALLOWED = [
  ['page/vendor/passport/src/wallet/recovery.ts', '[CRYPTO-MEMO Q4]'],
  ['page/vendor/passport/src/wallet/recovery.ts', '[CRYPTO-MEMO Q5]'],
];

// npm's integrity hashes are base64, which can hold a capital P or Q and digits between word boundaries.
const INTEGRITY = /\bsha(?:1|256|384|512)-[A-Za-z0-9+/]+=*/g;

function trackedFiles(root) {
  return execFileSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
}

function hitsIn(file, text) {
  const allowed = ALLOWED.filter(([f]) => f === file).map(([, t]) => t);
  const out = [];
  text.split('\n').forEach((line, i) => {
    let rest = line.replace(INTEGRITY, '');
    for (const t of allowed) rest = rest.split(t).join('');
    const found = PATTERNS.filter((p) => p.re.test(rest)).map((p) => p.name);
    if (found.length) out.push(`${file}:${i + 1}: [${found.join(', ')}] ${line.trim()}`);
  });
  return out;
}

const root = resolve(process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '..'));
const files = trackedFiles(root).filter((f) => f !== SELF);
const hits = [];
let read = 0;
for (const file of files) {
  let bytes;
  try {
    bytes = readFileSync(join(root, file));
  } catch {
    continue; // listed but not in the working tree (deleted, not yet committed)
  }
  if (bytes.includes(0)) continue;
  read += 1;
  hits.push(...hitsIn(file, bytes.toString('utf8')));
}
if (hits.length) {
  process.stdout.write(`${hits.join('\n')}\n${hits.length} lines cite a plan step, a question, a spec decision or requirement, a sub-plan, a questions file or a coordinator; state what the code does instead.\n`);
  process.exit(1);
}
process.stdout.write(`repository text: ${read} tracked files, no planning references\n`);
