// The name and the symbol the page gives a shielded token type (its 64-hex-character id): "Shielded" and the first 8
// hex digits, and "S" and the first 6 in capitals.

export const tokenSymbol = (colorHex: string): string => `S${colorHex.slice(0, 6).toUpperCase()}`;
export const tokenName = (colorHex: string): string => `Shielded ${colorHex.slice(0, 8)}`;
