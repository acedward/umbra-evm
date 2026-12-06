// SCALE compact integers, the form in which the indexer reports the DUST Merkle roots (the wallet SDK writes them with
// its `leBigintToHex`).

/** Decodes a SCALE compact integer written in hex; undefined when the text is not one. */
export function scaleCompactHex(hex: string): bigint | undefined {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) return undefined;
  const b = Buffer.from(hex, 'hex');
  const mode = b[0]! & 0b11;
  if (mode === 0) return b.length === 1 ? BigInt(b[0]! >> 2) : undefined;
  if (mode === 1) return b.length === 2 ? BigInt(b.readUInt16LE(0) >> 2) : undefined;
  if (mode === 2) return b.length === 4 ? BigInt(b.readUInt32LE(0) >>> 2) : undefined;
  const len = (b[0]! >> 2) + 4;
  if (b.length !== len + 1) return undefined;
  let n = 0n;
  for (let i = len; i >= 1; i--) n = (n << 8n) | BigInt(b[i]!);
  return n;
}
