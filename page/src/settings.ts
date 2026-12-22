// The page's settings: the user's proof server, the relay and the Midnight network. The page's host gives the site's
// values (`GET /host/config`, from the stack's config); the user may change any of them in the Settings card, and only
// the values that differ from the site's are kept, in localStorage. So a page opened fresh needs no setting at all,
// and a change on the site reaches every browser that did not change that setting itself.

export interface Settings {
  /** The user's proof server. */
  proofServer: string;
  /** The relay that adds the fee and submits. */
  relayUrl: string;
  /** The Midnight network id: `preprod`, `preview`, or `undeployed` for a local network. */
  networkId: string;
}

/** What the page uses when neither the site nor the user sets a value. */
export const DEFAULTS: Settings = {
  proofServer: 'http://localhost:6300',
  relayUrl: '',
  networkId: 'preprod',
};

/** The site's values, as the page's host gives them: only those it has. */
export type SiteSettings = Partial<Settings>;

/** The settings an open session uses: a change to one of them reloads the page after Save. */
export const SESSION_SETTINGS = ['proofServer', 'relayUrl', 'networkId'] as const satisfies readonly (keyof Settings)[];

/** Whether `a` and `b` differ in a setting the open session uses. */
export const sessionSettingsDiffer = (a: Settings, b: Settings): boolean => SESSION_SETTINGS.some((k) => a[k] !== b[k]);

/** The user's own values: those that differ from the site's. */
const KEY = 'umbra-evm:my-settings';
/** Earlier pages kept every value here, and a relay token in the tab's storage: neither is read any more. */
const OLD_KEYS = { local: 'umbra-evm:settings', session: 'umbra-evm:relay-token' };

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

/** The values the site gives, over the defaults. */
export const siteBase = (site: SiteSettings): Settings => ({ ...DEFAULTS, ...site });

/** The user's own values (those that differ from the site's), as kept in this browser. */
export function myOverrides(): Partial<Settings> {
  try {
    localStorage.removeItem(OLD_KEYS.local);
    sessionStorage.removeItem(OLD_KEYS.session);
  } catch {
    // Storage the page cannot use holds nothing old either.
  }
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(saved).filter(([k, v]) => k in DEFAULTS && typeof v === 'string')) as Partial<Settings>;
  } catch {
    return {};
  }
}

/** The settings in use: the user's values over the site's, over the defaults. */
export const loadSettings = (site: SiteSettings): Settings => ({ ...siteBase(site), ...myOverrides() });

/**
 * Checks `next` and keeps the values that differ from the site's; throws with the setting's name on a bad value.
 * Returns the settings now in use.
 */
export function saveSettings(next: Settings, site: SiteSettings): Settings {
  const checked: Settings = {
    proofServer: httpUrl(next.proofServer, 'Proof server'),
    relayUrl: httpUrl(next.relayUrl, 'Relay', true),
    networkId: next.networkId.trim(),
  };
  if (!/^[a-z0-9-]{1,32}$/.test(checked.networkId)) throw new Error('Network: lower-case letters, digits and "-"');
  const base = siteBase(site);
  const mine = Object.fromEntries(SESSION_SETTINGS.filter((k) => checked[k] !== base[k]).map((k) => [k, checked[k]]));
  if (Object.keys(mine).length === 0) localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, JSON.stringify(mine));
  return checked;
}

/** Forgets the user's own values: the site's are used again. */
export function resetSettings(): void {
  localStorage.removeItem(KEY);
}

/**
 * The site's values from the page's host (`GET /host/config`), or none: any answer but a 200 with JSON, or an error
 * (a development server answers every path with the page).
 */
export async function hostSettings(fetchFn: typeof fetch = (u, i) => globalThis.fetch(u, i)): Promise<SiteSettings> {
  try {
    const res = await fetchFn('/host/config', { cache: 'no-store' });
    if (res.status !== 200 || !/^application\/json\b/i.test(res.headers.get('content-type') ?? '')) return {};
    const body = (await res.json()) as Record<string, unknown>;
    const values: SiteSettings = {};
    for (const key of SESSION_SETTINGS) {
      const v = body?.[key];
      if (typeof v === 'string' && v !== '') values[key] = v;
    }
    return values;
  } catch {
    return {};
  }
}

/**
 * The relay's network when it is not the page's, else undefined. A Passport device and its privacy keys are derived
 * with the page's network id, so an account made or restored under another network than the relay's (and the page
 * host's indexer) is enrolled under the wrong id. `relayNetwork` is the relay's `/status` networkId; a relay that does
 * not say is taken to agree.
 */
export function otherRelayNetwork(configured: string, relayNetwork: unknown): string | undefined {
  return typeof relayNetwork === 'string' && relayNetwork !== '' && relayNetwork !== configured ? relayNetwork : undefined;
}

/** The Settings card's closed line: the network, and whose values are in use. */
export const configSummary = (s: Settings, mine: boolean): string =>
  `${s.networkId} · ${s.relayUrl ? '' : 'no relay · '}${mine ? 'your own settings' : 'this site\'s settings'}`;
