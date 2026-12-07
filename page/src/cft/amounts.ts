// A confidential token's amounts as the user reads and types them: base units with the token's decimals.

/** `v` base units with `decimals` places: 97500 with 2 is "975". */
export function formatAmount(v: bigint, decimals: number): string {
  if (decimals === 0) return v.toString();
  const text = v.toString().padStart(decimals + 1, '0');
  const whole = text.slice(0, -decimals);
  const frac = text.slice(-decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

/** An amount typed by the user, in base units; undefined when it is not a number above zero with at most `decimals` places. */
export function parseAmount(text: string, decimals: number): bigint | undefined {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(text.trim());
  if (!m || (m[2] ?? '').length > decimals) return undefined;
  const v = BigInt(m[1]!) * 10n ** BigInt(decimals) + BigInt((m[2] ?? '').padEnd(decimals, '0') || '0');
  return v > 0n ? v : undefined;
}
