// UmbraDB in the EVM wallet: one holdings session for the page's accounts (the Passport account and each registered
// confidential token), bound to the wallet's address. UmbraDB reads the chain itself, so the page sends it no amounts. The page's host forwards the session routes (PAGE_HOST_UMBRADB_URL), or the page sends them over an
// attested UmbraDB's channel (umbradb-tee.ts); the wallet calls the session's JSON-RPC URL itself, and that URL names
// the session. So the session is kept in this wallet's page storage and
// reused while UmbraDB still knows it and it was opened with the page's current credentials; otherwise a new one is
// opened (the old one closed), and the wallet must add the network again, with the new URL.

import { walletAction, WalletFailed, type Eip1193 } from './eip1193.ts';
import type { PageStore } from './storage.ts';
import { hex0x, umbraPost, UmbraError, type Credential } from './umbradb-check.ts';
import { teeSettings, type TeeSettings } from './umbradb-tee.ts';

const RECORD = 'umbradb-session';
/** UmbraDB's holdings area (sessions) and EVM JSON-RPC area (bind, tokens). */
const REST = '/holdings';
const EVM = '/evm-rpc';

/**
 * Why UmbraDB and MetaMask cannot show a token with these fields (`wallet_watchAsset` takes a symbol of 2 to 11
 * characters and 0 to 36 decimals), or undefined when they can.
 */
export function tokenFieldsProblem(t: { name: string; symbol: string; decimals: number }): string | undefined {
  if (t.name.length < 1 || t.name.length > 64) return 'its name is not 1 to 64 characters';
  if (t.symbol.length < 2 || t.symbol.length > 11) return 'its symbol is not 2 to 11 characters';
  if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 36) return 'its decimals are not 0 to 36';
  return undefined;
}

/** `params` of `wallet_watchAsset` (EIP-747) for one token. */
export interface WatchAssetParameter {
  type: 'ERC20';
  options: { address: string; symbol: string; decimals: number; name?: string };
}

/**
 * `params` of `wallet_watchAsset` for one token as `/evm-rpc/tokens` lists it. `name` is not in EIP-747 or MetaMask's
 * API spec, but MetaMask 13.60.0 shows the name given here and never calls the token's `name()` (tried on Midnight
 * Preview, 2026-12-10): without it, MetaMask shows only the symbol.
 */
export function watchAssetParams(token: { address: string; symbol: string; decimals: number; name?: string }): WatchAssetParameter {
  if (!/^0x[0-9a-fA-F]{40}$/.test(token.address)) throw new Error('a token address is 0x and 40 hex characters');
  if (token.symbol.length < 2 || token.symbol.length > 11) throw new Error('MetaMask takes a token symbol of 2 to 11 characters');
  if (!Number.isInteger(token.decimals) || token.decimals < 0 || token.decimals > 36) throw new Error('MetaMask takes token decimals from 0 to 36');
  const options: WatchAssetParameter['options'] = { address: token.address, symbol: token.symbol, decimals: token.decimals };
  if (token.name !== undefined && token.name !== '') options.name = token.name;
  return { type: 'ERC20', options };
}

/** The network UmbraDB answers for a session: what `wallet_addEthereumChain` adds. */
export interface UmbraNetwork {
  rpcUrl: string;
  chainId: string;
  chainName: string;
  nativeCurrency: { name: string; symbol: string; decimals: number };
}

/** One token of the session, as `/evm-rpc/tokens` lists it. */
export interface UmbraToken {
  address: string;
  asset: string;
  name: string;
  symbol: string;
  decimals: number;
}

/** The session kept for this wallet: its token, the credentials it was opened with (a digest), its network. */
interface SessionRecord {
  /** The UmbraDB the host forwarded to when the session was opened. */
  upstream: string;
  evm: string;
  /** SHA-256 of the credentials, so that a changed key or a new token opens a new session; the keys are not kept. */
  credentials: string;
  token: string;
  network: UmbraNetwork;
  /** The RPC URL last added to the wallet from this page for this session; unset until one is. */
  walletRpcUrl?: string;
}

/**
 * A session ready for the wallet: `opened` when it was opened just now (not the kept one), `fresh` when its RPC URL is
 * not the one last added to the wallet from this page.
 */
export interface UmbraSession {
  token: string;
  network: UmbraNetwork;
  opened: boolean;
  fresh: boolean;
}

/** The UmbraDB the page reaches: by its host's forward (`upstream`), or attested in a TEE (`tee` set). */
export interface HostUmbra {
  /** What names this UmbraDB in the kept session: the forwarded URL, or "attested <attestation host>". */
  upstream: string;
  tee: TeeSettings | null;
}

/** The UmbraDB the page's host forwards to or relays for, or null when there is none (or the page has no host). */
export async function hostUmbradb(fetchFn: typeof fetch = (u, i) => globalThis.fetch(u, i)): Promise<HostUmbra | null> {
  try {
    const res = await fetchFn('/host/status', { cache: 'no-store' });
    if (!res.ok) return null;
    const { umbradbUpstream, umbradbTee } = (await res.json()) as { umbradbUpstream?: unknown; umbradbTee?: unknown };
    const tee = teeSettings(umbradbTee);
    if (tee) return { upstream: `attested ${tee.attestationUrl}`, tee };
    return typeof umbradbUpstream === 'string' && umbradbUpstream !== '' ? { upstream: umbradbUpstream, tee: null } : null;
  } catch {
    return null;
  }
}

/** The RPC URL as the page shows it: the session token cut to its first 4 characters. */
export function maskedRpcUrl(network: UmbraNetwork, token: string): string {
  return network.rpcUrl.split(token).join(`${token.slice(0, 4)}…`);
}

/** The credentials as UmbraDB takes them. */
const wire = (credentials: readonly Credential[]) =>
  credentials.map((c) => ({ source: c.source, credential: { contract: hex0x(c.contract), key: hex0x(c.key) } }));

async function digestOf(credentials: readonly Credential[]): Promise<string> {
  const text = JSON.stringify(wire(credentials).sort((a, b) => (a.source + a.credential.contract < b.source + b.credential.contract ? -1 : 1)));
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** MetaMask takes an RPC URL that is https, or on localhost or 127.0.0.1. */
function acceptedRpcUrl(text: string): boolean {
  try {
    const u = new URL(text);
    return u.protocol === 'https:' || u.hostname === 'localhost' || u.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

export class UmbraWallet {
  constructor(private readonly store: PageStore, readonly upstream: string, private readonly evm: string) {}

  /**
   * The session for `credentials`, bound to the wallet's address: the kept one while UmbraDB knows it and it was
   * opened with these credentials, else a new one (the kept one closed).
   */
  async session(credentials: readonly Credential[]): Promise<UmbraSession> {
    if (credentials.length === 0) throw new Error('there is no account for UmbraDB to read: open a Passport account or register a token first');
    const digest = await digestOf(credentials);
    const kept = await this.store.record<SessionRecord>(RECORD);
    if (kept && kept.upstream === this.upstream && kept.evm === this.evm) {
      if (kept.credentials === digest) {
        try {
          const network = await this.bind(kept.token);
          if (network.rpcUrl !== kept.network.rpcUrl) await this.keep({ ...kept, network });
          return { token: kept.token, network, opened: false, fresh: network.rpcUrl !== kept.walletRpcUrl };
        } catch (e) {
          // UmbraDB forgot it (a restart, or an idle session): open another.
          if (!(e instanceof UmbraError && e.code === 'unknown-session')) throw e;
        }
      } else {
        await this.close(kept.token);
      }
    }
    const { token } = await umbraPost<{ token: string }>(`${REST}/sessions/open`, { credentials: wire(credentials) }, {
      credentials: wire(credentials).map((c) => ({ ...c, credential: { ...c.credential, key: '(secret)' } })),
    });
    const network = await this.bind(token);
    await this.keep({ upstream: this.upstream, evm: this.evm, credentials: digest, token, network });
    return { token, network, opened: true, fresh: true };
  }

  /**
   * The kept session, when it was opened with `credentials` and UmbraDB still knows it (bound again to the wallet's
   * address); undefined otherwise. It sends UmbraDB no credential: only the session's token.
   */
  async current(credentials: readonly Credential[]): Promise<UmbraSession | undefined> {
    const kept = await this.store.record<SessionRecord>(RECORD);
    if (!kept || kept.upstream !== this.upstream || kept.evm !== this.evm) return undefined;
    if (credentials.length === 0 || kept.credentials !== (await digestOf(credentials))) return undefined;
    try {
      const network = await this.bind(kept.token);
      if (network.rpcUrl !== kept.network.rpcUrl) await this.keep({ ...kept, network });
      return { token: kept.token, network, opened: false, fresh: network.rpcUrl !== kept.walletRpcUrl };
    } catch (e) {
      if (e instanceof UmbraError && e.code === 'unknown-session') return undefined;
      throw e;
    }
  }

  /** Whether this browser keeps a session opened with `credentials` (UmbraDB is not asked whether it still knows it). */
  async keptFor(credentials: readonly Credential[]): Promise<boolean> {
    const kept = await this.store.record<SessionRecord>(RECORD);
    return !!kept && kept.upstream === this.upstream && kept.evm === this.evm && credentials.length > 0
      && kept.credentials === (await digestOf(credentials));
  }

  /** Notes that the wallet was given the kept session's RPC URL, so the next `current` is not `fresh` for it. */
  async addedToWallet(rpcUrl: string): Promise<void> {
    const kept = await this.store.record<SessionRecord>(RECORD);
    if (kept && kept.upstream === this.upstream && kept.evm === this.evm) await this.keep({ ...kept, walletRpcUrl: rpcUrl });
  }

  /** The kept session's network and token, without asking UmbraDB; undefined when none is kept for this UmbraDB. */
  async kept(): Promise<{ token: string; network: UmbraNetwork } | undefined> {
    const kept = await this.store.record<SessionRecord>(RECORD);
    return kept && kept.upstream === this.upstream && kept.evm === this.evm ? { token: kept.token, network: kept.network } : undefined;
  }

  /**
   * Ends the kept session: UmbraDB closes it, so its RPC URL (in the wallet's network) answers nothing more, and the
   * page forgets it, so the next session is a new one. A session UmbraDB no longer knows is ended already. When UmbraDB
   * cannot close it, the record is kept, to try again. Returns the ended session (`closed` false when UmbraDB had
   * ended it already: a restart, or an idle session), or undefined when none was kept for this UmbraDB and address.
   */
  async end(): Promise<{ token: string; network: UmbraNetwork; closed: boolean } | undefined> {
    const kept = await this.kept();
    if (!kept) return undefined;
    let closed = false;
    try {
      // UmbraDB answers `closed: false` for a session it does not know.
      ({ closed } = await umbraPost<{ closed: boolean }>(`${REST}/sessions/close`, { token: kept.token }, { token: '(session)' }));
    } catch (e) {
      if (!(e instanceof UmbraError && e.code === 'unknown-session')) throw e;
    }
    await this.store.delete('records', RECORD);
    return { ...kept, closed: closed === true };
  }

  /** The tokens the session shows, each with UmbraDB's name, symbol and decimals. */
  async tokens(token: string): Promise<UmbraToken[]> {
    const { tokens } = await umbraPost<{ tokens: UmbraToken[] }>(`${EVM}/tokens`, { token }, { token: '(session)' });
    return tokens;
  }

  /** Binds the session to the wallet's address; UmbraDB answers the network, whose RPC URL names the session. */
  private async bind(token: string): Promise<UmbraNetwork> {
    const r = await umbraPost<Omit<UmbraNetwork, 'rpcUrl'> & { rpcUrl: string | null }>(`${EVM}/bind`, { token, address: this.evm }, { token: '(session)', address: this.evm });
    if (r.rpcUrl === null) throw new Error('UmbraDB answered no RPC URL: its holdings-evm-rpc module needs its publicUrl set');
    if (!acceptedRpcUrl(r.rpcUrl)) throw new Error('UmbraDB\'s RPC URL is not https: MetaMask would refuse it');
    return { rpcUrl: r.rpcUrl, chainId: r.chainId, chainName: r.chainName, nativeCurrency: r.nativeCurrency };
  }

  private async close(token: string): Promise<void> {
    await umbraPost(`${REST}/sessions/close`, { token }, { token: '(session)' }).catch(() => undefined);
  }

  private keep(record: SessionRecord): Promise<void> {
    return this.store.setRecord(RECORD, record);
  }
}

/** MetaMask: add the session's network (its RPC URL names the session). */
export async function addUmbraNetwork(provider: Eip1193, s: UmbraSession): Promise<void> {
  const params = [{ chainId: s.network.chainId, chainName: s.network.chainName, nativeCurrency: { ...s.network.nativeCurrency }, rpcUrls: [s.network.rpcUrl] }];
  await walletAction(provider, 'wallet_addEthereumChain', params, [{ ...params[0], rpcUrls: [maskedRpcUrl(s.network, s.token)] }]);
}

/**
 * MetaMask: switch to the session's network, which `wallet_watchAsset` adds tokens on. A wallet that does not know
 * the chain (EIP-1193 code 4902, for example after the user removed it) gets the network added first. Answers
 * whether the network was added.
 */
export async function switchToUmbra(provider: Eip1193, s: UmbraSession): Promise<boolean> {
  const params = [{ chainId: s.network.chainId }];
  try {
    await walletAction(provider, 'wallet_switchEthereumChain', params, params);
    return false;
  } catch (e) {
    if (!(e instanceof WalletFailed && e.code === 4902)) throw e;
  }
  await addUmbraNetwork(provider, s);
  await walletAction(provider, 'wallet_switchEthereumChain', params, params);
  return true;
}

/**
 * MetaMask: watch each token, with its name (MetaMask shows a name only when it is given here). A token MetaMask
 * would refuse is skipped, with the reason, and not asked for.
 */
export async function watchUmbraTokens(
  provider: Eip1193,
  tokens: readonly UmbraToken[],
  each: (t: UmbraToken, skipped?: string) => void = () => {},
): Promise<number> {
  let watched = 0;
  for (const t of tokens) {
    const problem = tokenFieldsProblem(t);
    if (problem) {
      each(t, problem);
      continue;
    }
    const params = watchAssetParams(t);
    await walletAction(provider, 'wallet_watchAsset', params, params);
    watched += 1;
    each(t);
  }
  return watched;
}
