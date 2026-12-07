// The page's settings: the user's proof server, the relay, the mock UmbraDB and the Midnight network. Kept in
// localStorage; the relay's bearer token, when there is one, only in sessionStorage (it ends with the tab).

export interface Settings {
  /** The user's proof server. */
  proofServer: string;
  /** The relay that adds the fee and submits. */
  relayUrl: string;
  /** The mock UmbraDB (API keys, registrations, JSON-RPC). Empty: no registration. */
  umbraUrl: string;
  /** The Midnight network id: `preprod`, or `undeployed` for a local network. */
  networkId: string;
}

export const DEFAULTS: Settings = {
  proofServer: 'http://localhost:6300',
  relayUrl: '',
  umbraUrl: '',
  networkId: 'preprod',
};

const KEY = 'umbra-evm:settings';
const TOKEN_KEY = 'umbra-evm:relay-token';

/** The proof server's image and the line that starts it, as docs/proof-server.md gives them. */
export const PROOF_SERVER_IMAGE = 'midnightntwrk/proof-server:9.0.2';
export const proofServerCommand = (url: string): string => {
  const port = new URL(url).port || '6300';
  return `docker run --rm -p 127.0.0.1:${port}:6300 ${PROOF_SERVER_IMAGE}`;
};

function httpUrl(value: string, name: string, optional = false): string {
  const v = value.trim().replace(/\/+$/, '');
  if (v === '' && optional) return '';
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new Error(`${name}: not a URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error(`${name}: an http or https URL`);
  return v;
}

export function loadSettings(): Settings {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>;
    return { ...DEFAULTS, ...Object.fromEntries(Object.entries(saved).filter(([k, v]) => k in DEFAULTS && typeof v === 'string')) };
  } catch {
    return { ...DEFAULTS };
  }
}

/** Checks and saves; throws with the setting's name on a bad value. */
export function saveSettings(next: Settings): Settings {
  const checked: Settings = {
    proofServer: httpUrl(next.proofServer, 'Proof server'),
    relayUrl: httpUrl(next.relayUrl, 'Relay', true),
    umbraUrl: httpUrl(next.umbraUrl, 'UmbraDB', true),
    networkId: next.networkId.trim(),
  };
  if (!/^[a-z0-9-]{1,32}$/.test(checked.networkId)) throw new Error('Network: lower-case letters, digits and "-"');
  localStorage.setItem(KEY, JSON.stringify(checked));
  return checked;
}

export function relayToken(): string | undefined {
  try {
    return sessionStorage.getItem(TOKEN_KEY) || undefined;
  } catch {
    return undefined;
  }
}

export function setRelayToken(token: string): void {
  if (token.trim() === '') sessionStorage.removeItem(TOKEN_KEY);
  else sessionStorage.setItem(TOKEN_KEY, token.trim());
}
