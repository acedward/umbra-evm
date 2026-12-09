// The page's settings: the user's proof server, the relay, the mock UmbraDB, the Midnight network and the UmbraDB
// indexer. Kept in localStorage; the relay's bearer token, when there is one, only in sessionStorage (it ends with the
// tab).

export interface Settings {
  /** The user's proof server. */
  proofServer: string;
  /** The relay that adds the fee and submits. */
  relayUrl: string;
  /** The mock UmbraDB (API keys, registrations, JSON-RPC). Empty: no registration. */
  umbraUrl: string;
  /** The Midnight network id: `preprod`, or `undeployed` for a local network. */
  networkId: string;
  /** The UmbraDB indexer's URL. Saved with the others; the page calls nothing with it. */
  umbraIndexerUrl: string;
}

export const DEFAULTS: Settings = {
  proofServer: 'http://localhost:6300',
  relayUrl: '',
  umbraUrl: '',
  networkId: 'preprod',
  umbraIndexerUrl: 'https://preprod-umbradb.zkdojo.com',
};

/** The settings an open session uses: a change to one of them reloads the page after Save. */
export const SESSION_SETTINGS = ['proofServer', 'relayUrl', 'umbraUrl', 'networkId'] as const satisfies readonly (keyof Settings)[];

/** Whether `a` and `b` differ in a setting the open session uses. */
export const sessionSettingsDiffer = (a: Settings, b: Settings): boolean => SESSION_SETTINGS.some((k) => a[k] !== b[k]);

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
    umbraIndexerUrl: httpUrl(next.umbraIndexerUrl, 'UmbraDB indexer', true),
  };
  if (!/^[a-z0-9-]{1,32}$/.test(checked.networkId)) throw new Error('Network: lower-case letters, digits and "-"');
  localStorage.setItem(KEY, JSON.stringify(checked));
  return checked;
}

/** A test stack's values, as the page's host offers them; only those it has. */
export type TestValues = Partial<Pick<Settings, (typeof SESSION_SETTINGS)[number]>>;

/** Each test value's Config field. */
export const TEST_VALUE_FIELDS = { proofServer: 'cfgProof', relayUrl: 'cfgRelay', umbraUrl: 'cfgUmbra', networkId: 'cfgNetwork' } as const;

/**
 * The test stack's values from the page's host (`GET /host/test-config`), or undefined when it has none: any answer
 * but a 200 with JSON (the host answers 204 when it has none), or an error (a development server answers every path
 * with the page).
 */
export async function hostTestValues(fetchFn: typeof fetch = (u, i) => globalThis.fetch(u, i)): Promise<TestValues | undefined> {
  try {
    const res = await fetchFn('/host/test-config', { cache: 'no-store' });
    if (res.status !== 200 || !/^application\/json\b/i.test(res.headers.get('content-type') ?? '')) return undefined;
    const body = (await res.json()) as Record<string, unknown>;
    const values: TestValues = {};
    for (const key of Object.keys(TEST_VALUE_FIELDS) as (keyof TestValues)[]) {
      const v = body?.[key];
      if (typeof v === 'string' && v !== '') values[key] = v;
    }
    return Object.keys(values).length > 0 ? values : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The relay's network when it is not Config's, else undefined. A Passport device and its privacy keys are derived
 * with Config's network id, so an account made or restored under another network than the relay's (and the page
 * host's indexer) is enrolled under the wrong id. `relayNetwork` is the relay's `/status` networkId; a relay that does
 * not say is taken to agree.
 */
export function otherRelayNetwork(configured: string, relayNetwork: unknown): string | undefined {
  return typeof relayNetwork === 'string' && relayNetwork !== '' && relayNetwork !== configured ? relayNetwork : undefined;
}

/** The Config card's closed line: the network, and whether the relay and UmbraDB are set. */
export const configSummary = (s: Settings): string =>
  `${s.networkId} · relay ${s.relayUrl ? 'set' : 'not set'} · UmbraDB ${s.umbraUrl ? 'set' : 'not set'}`;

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
