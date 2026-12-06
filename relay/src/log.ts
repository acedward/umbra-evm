// JSON-lines log on stdout. Every line passes through `redact`, which removes each registered secret (the bearer
// token, the indexer URLs, values named in RELAY_REDACT_VARS such as a Blockfrost project id) wherever it appears,
// including inside error messages that quote a URL. The mnemonic and the seed are never handed to the logger.

const secrets = new Set<string>();

/** Registers a value that must never appear in a log line. Short values are refused: they would redact ordinary text. */
export function registerSecret(value: string | undefined): void {
  if (value === undefined) return;
  const v = value.trim();
  if (v.length < 8) throw new Error('a secret registered for redaction must be at least 8 characters');
  secrets.add(v);
}

export function redact(text: string): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join('[redacted]');
  return out;
}

function jsonSafe(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  return value;
}

export type Level = 'info' | 'warn' | 'error';

export function log(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields }, jsonSafe);
  process.stdout.write(redact(line) + '\n');
}

export function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
