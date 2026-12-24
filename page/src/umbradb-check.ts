// A check of UmbraDB's holdings against the page's own reads. The page host forwards UmbraDB's holdings-rest-api under
// /umbradb/ (PAGE_HOST_UMBRADB_URL), as UmbraDB answers no browser origin; for an UmbraDB in a TEE the calls go over
// its attested channel instead (umbradb-tee.ts), through the same transport. Each credential gets a session of its own,
// so a refused one (a token UmbraDB does not follow) leaves the others readable; each session is closed after its
// read. The credentials are the keys the page holds: the Passport account's X25519 secret, the confidential token
// account's viewing key. They go only to that UmbraDB, through the page's own host.

import { logged } from './log.ts';

/** UmbraDB's holdings area. The holdings read is the area's root, `POST /holdings`, with no trailing slash. */
const REST = '/holdings';

export interface UmbraHolding {
  source: string;
  asset: string;
  contract: string;
  kind: 'confidential' | 'shielded' | 'unshielded';
  amount: string;
  confidence: 'exact' | 'lower-bound';
  parts: Record<string, string>;
  metadata: { name: string | null; symbol: string | null; decimals: number | null } | null;
}

export interface Credential {
  source: 'passport' | 'oz-cft';
  contract: string;
  key: string;
}

/** What UmbraDB answered for one credential: its holdings at a height, or why it answered none. */
export type CredentialRead =
  | { ok: true; height: string; holdings: UmbraHolding[] }
  | { ok: false; error: string };

/** `0x` and lower-case hex, from hex with or without `0x`. */
export const hex0x = (h: string): string => `0x${h.replace(/^0x/i, '').toLowerCase()}`;

/** UmbraDB's refusal: the HTTP status, and its error code when it gave one (such as `unknown-session`). */
export class UmbraError extends Error {
  constructor(readonly status: number, readonly code: string | undefined, message: string) {
    super(message);
  }
}

/** UmbraDB's answer to one call: its HTTP status and body. */
export interface UmbraReply {
  status: number;
  text: string;
}

/** One call to UmbraDB: a POST with a JSON body, or a GET with a query. */
export type UmbraRequest =
  | { method: 'POST'; path: string; body: string }
  | { method: 'GET'; path: string; query: [string, string][] };

/** Sends one call to one of UmbraDB's routes (`path`, such as `/holdings/sessions/open`). */
export type UmbraTransport = (req: UmbraRequest) => Promise<UmbraReply>;

/** Through the page's host: `path` under `/umbradb`. */
export const hostTransport: UmbraTransport = async (req) => {
  const res = req.method === 'POST'
    ? await fetch(`/umbradb${req.path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: req.body })
    : await fetch(`/umbradb${req.path}${req.query.length ? `?${new URLSearchParams(req.query)}` : ''}`);
  return { status: res.status, text: await res.text() };
};

let transport: UmbraTransport = hostTransport;
let via = '';

/** Sends UmbraDB's calls through `t` from now on; `label` names it in the activity log (empty for the host). */
export function useUmbraTransport(t: UmbraTransport, label = ''): void {
  transport = t;
  via = label;
}

/**
 * POSTs to one of UmbraDB's routes, through the transport in use. `shown` is what the activity log shows of the body:
 * never a key or a session token.
 */
export function umbraPost<T>(path: string, body: unknown, shown: unknown): Promise<T> {
  return umbraCall<T>({ method: 'POST', path, body: JSON.stringify(body) }, shown);
}

/** GETs one of UmbraDB's public chain routes with `query`, through the transport in use; the log shows the query. */
export function umbraGet<T>(path: string, query: Record<string, string>): Promise<T> {
  return umbraCall<T>({ method: 'GET', path, query: Object.entries(query) }, query);
}

async function umbraCall<T>(req: UmbraRequest, shown: unknown): Promise<T> {
  return logged('umbra', `${req.method} UmbraDB${via ? ` (${via})` : ''} ${req.path}`, shown, async () => {
    const res = await transport(req);
    let json: T & { error?: { code?: string; message?: string } | string };
    try {
      json = JSON.parse(res.text) as typeof json;
    } catch {
      json = {} as typeof json;
    }
    if (res.status < 200 || res.status > 299) {
      const e = json.error;
      const code = typeof e === 'object' ? e?.code : undefined;
      const why = typeof e === 'string' ? e : e ? `${e.code ?? ''}${e.code && e.message ? ': ' : ''}${e.message ?? ''}` : res.text.slice(0, 200);
      throw new UmbraError(res.status, code, `${res.status} ${why}`);
    }
    return json;
  });
}

/** Opens a session with one credential, reads its holdings and closes it. */
export async function readCredential(c: Credential): Promise<CredentialRead> {
  let token: string;
  try {
    ({ token } = await umbraPost<{ token: string }>(`${REST}/sessions/open`, { credentials: [{ source: c.source, credential: { contract: hex0x(c.contract), key: hex0x(c.key) } }] },
      { credentials: [{ source: c.source, credential: { contract: hex0x(c.contract), key: '(secret)' } }] }));
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  try {
    const r = await umbraPost<{ height: string; holdings: UmbraHolding[] }>(REST, { token }, { token: '(session)' });
    return { ok: true, height: r.height, holdings: r.holdings };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    await umbraPost(`${REST}/sessions/close`, { token }, { token: '(session)' }).catch(() => undefined);
  }
}

/** What the page read, per Passport token type and per confidential token. */
export interface PageAmounts {
  passport?: { contract: string; colors: { colorHex: string; amount: bigint }[] };
  tokens: { contract: string; label: string; spendable: bigint | undefined; pending: bigint | undefined }[];
}

export interface CheckRow {
  /** The token, as the page names it. */
  what: string;
  heldIn: 'Passport account' | 'Confidential token account';
  page: string;
  umbradb: string;
  /** `match`, `differs`, or `unread` when either side has no number. */
  result: 'match' | 'differs' | 'unread';
  note?: string;
}

const amountText = (v: bigint | undefined): string => (v === undefined ? 'unreadable' : v.toString());

/** The token type a Passport holding names: UmbraDB's asset is `shielded:0x<color>` or `unshielded:0x<color>`. */
export const passportColor = (asset: string): string | undefined => /^(?:shielded|unshielded):(0x[0-9a-fA-F]{64})$/.exec(asset)?.[1]?.toLowerCase();

/**
 * The rows comparing the page's amounts with UmbraDB's, in base units. Passport: one row per token type either side
 * holds, the page's unspent sum against UmbraDB's shielded amount; an unshielded holding UmbraDB reports gets a row of
 * its own (the page reads none). Confidential tokens: spendable and incoming against UmbraDB's `spendable` and
 * `pending` parts.
 */
export function compare(
  page: PageAmounts,
  umbra: { passport?: CredentialRead; tokens: Map<string, CredentialRead> },
  name: (colorHex: string) => string,
): CheckRow[] {
  const rows: CheckRow[] = [];
  if (page.passport) {
    const r = umbra.passport;
    const pageBy = new Map(page.passport.colors.map((c) => [hex0x(c.colorHex), c.amount]));
    const umbraBy = new Map<string, UmbraHolding>();
    const unshielded: UmbraHolding[] = [];
    if (r?.ok) {
      for (const h of r.holdings) {
        const color = passportColor(h.asset);
        if (h.kind === 'unshielded') unshielded.push(h);
        else if (color) umbraBy.set(color, h);
      }
    }
    const colors = [...new Set([...pageBy.keys(), ...umbraBy.keys()])].sort();
    if (colors.length === 0 && r && !r.ok) rows.push({ what: 'all token types', heldIn: 'Passport account', page: 'nothing held', umbradb: 'not read', result: 'unread', note: r.error });
    for (const color of colors) {
      const p = pageBy.get(color) ?? 0n;
      const u = umbraBy.get(color);
      if (!r?.ok) {
        rows.push({ what: name(color), heldIn: 'Passport account', page: p.toString(), umbradb: 'not read', result: 'unread', note: r?.error });
        continue;
      }
      const ua = u ? BigInt(u.amount) : 0n;
      rows.push({
        what: name(color),
        heldIn: 'Passport account',
        page: p.toString(),
        umbradb: ua.toString(),
        result: p === ua ? 'match' : 'differs',
        note: u?.confidence === 'lower-bound' ? 'UmbraDB: a lower bound' : undefined,
      });
    }
    for (const h of unshielded) {
      const color = passportColor(h.asset);
      rows.push({ what: `${color ? name(color) : h.asset} (unshielded)`, heldIn: 'Passport account', page: 'not read by the page', umbradb: h.amount, result: 'unread', note: `UmbraDB: ${h.confidence}` });
    }
  }
  for (const t of page.tokens) {
    const r = umbra.tokens.get(hex0x(t.contract));
    const h = r?.ok ? r.holdings.find((x) => hex0x(x.contract) === hex0x(t.contract)) : undefined;
    for (const [part, label, value] of [['spendable', 'spendable', t.spendable], ['pending', 'incoming', t.pending]] as const) {
      const base = { what: `${t.label} ${label}`, heldIn: 'Confidential token account' as const, page: amountText(value) };
      if (!r?.ok) {
        rows.push({ ...base, umbradb: 'not read', result: 'unread', note: r?.error });
        continue;
      }
      const u = h?.parts[part];
      if (u === undefined || value === undefined) {
        rows.push({ ...base, umbradb: u ?? (h ? 'unreadable' : 'no holding'), result: 'unread' });
        continue;
      }
      rows.push({ ...base, umbradb: u, result: BigInt(u) === value ? 'match' : 'differs', note: h?.confidence === 'lower-bound' ? 'UmbraDB: a lower bound' : undefined });
    }
  }
  return rows;
}
