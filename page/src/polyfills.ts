// Node globals the Midnight packages expect. Imported first by main.ts, before any of them is evaluated.

import { Buffer } from 'buffer';

const g = globalThis as { Buffer?: unknown; global?: unknown; process?: { env: Record<string, string | undefined> } };
g.Buffer ??= Buffer;
g.global ??= globalThis;
g.process ??= { env: {} };
