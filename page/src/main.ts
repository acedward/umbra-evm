import './polyfills.ts';
import '@fontsource/bricolage-grotesque/500.css';
import '@fontsource/bricolage-grotesque/700.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/instrument-sans/400.css';
import '@fontsource/instrument-sans/500.css';
import '@fontsource/instrument-sans/600.css';
import './styles.css';

import { bytesToHex } from '../vendor/passport/src/wallet/hex.js';
import { CftSession, type KnownRecord } from './cft.ts';
import { formatAmount, parseAmount } from './cft/amounts.ts';
import { standardTokens } from './cft/standard-tokens.ts';
import { injectedProvider, type Eip1193 } from './eip1193.ts';
import { logMark, setupLog } from './log.ts';
import { CREATION_TXS, holdsAccount, holdsAnyAccount, PageError, Session, type DeploymentRecord, type Holding } from './passport.ts';
import { clearStoredKeys, pruneStoredBuilds, storedKeys } from './providers.ts';
import { shortAddress } from './short.ts';
import { tokenName, tokenSymbol } from './token-names.ts';
import {
  configSummary,
  hostSettings,
  loadSettings,
  myOverrides,
  proofServerCommand,
  resetSettings,
  saveSettings,
  sessionSettingsDiffer,
  type Settings,
  type SiteSettings,
} from './settings.ts';
import { $, actionButton, block, copyButton, copyValue, drawBalances, drawReceive, setBusy, shortValue, showShort, startOp, type ReceiveItem, type RunningOp, type Step, type TokenRow } from './ui.ts';
import { compare, hex0x, hostTransport, readCredential, UmbraError, useUmbraTransport, type CheckRow, type Credential, type CredentialRead, type PageAmounts } from './umbradb-check.ts';
import { AttestedUmbra, attestedIdentity, phaseText, reportText } from './umbradb-tee.ts';
import { addUmbraNetwork, hostUmbradb, maskedRpcUrl, switchToUmbra, UmbraWallet, watchUmbraTokens, type HostUmbra } from './umbradb-wallet.ts';

/** The site's values for the settings, from the page's host; the user's own values go over them. */
let site: SiteSettings = {};
let settings: Settings = loadSettings(site);
const settingsRead = hostSettings().then((values) => {
  site = values;
  settings = loadSettings(values);
  showSettings();
});
let session: Session | undefined;
/** The confidential token of the connected address, opened with the session. */
let cft: CftSession | undefined;
let busy = false;
/** Whether this page load watched the session's tokens in the wallet, and added its network. */
let watched = false;
let networkAdded = false;
/** The UmbraDB in a TEE, when the host relays for one: every UmbraDB call goes over its attested channel. */
let attested: AttestedUmbra | undefined;
/**
 * The UmbraDB the page's host forwards to (PAGE_HOST_UMBRADB_URL) or relays for (PAGE_HOST_TEE_*), read once at load:
 * with one, the EVM wallet card shows; without one (null), it stays hidden.
 */
const umbraUpstreamRead: Promise<HostUmbra | null> = hostUmbradb().then((u) => {
  if (u?.tee) {
    attested = new AttestedUmbra(u.tee);
    useUmbraTransport(attested.transport, 'attested');
  } else {
    useUmbraTransport(hostTransport);
  }
  return u;
});
// The page's chain reads go to UmbraDB too: a call made before the host has said which UmbraDB it reaches waits for it.
useUmbraTransport(async (req) => {
  await umbraUpstreamRead;
  return (attested?.transport ?? hostTransport)(req);
});

/** How the page reaches UmbraDB, for a step's note. */
const umbraRoute = (): string => (attested ? 'over its attested TEE channel, verified first' : 'through this page\'s host');

/**
 * With an UmbraDB in a TEE: verifies its attestation (or keeps the session verified before) ahead of any key going to
 * it, each phase in step `i`'s note. Throws when it does not verify. Returns what it established, for the note.
 */
async function verifyUmbra(op: RunningOp, i: number): Promise<string | undefined> {
  await umbraUpstreamRead;
  if (!attested) return undefined;
  op.state(i, 'reading', 'verifying');
  const report = await attested.verify((e) => op.note(i, phaseText(e)));
  return `TEE verified: ${reportText(report)}`;
}
/** Whether the start button reconnects to an account this browser holds, rather than creating one. */
let reconnects = false;

const input = (id: string) => $<HTMLInputElement>(id);

// ── Config ─────────────────────────────────────────────────────────────────

function showSettings(): void {
  input('cfgProof').value = settings.proofServer;
  input('cfgRelay').value = settings.relayUrl;
  input('cfgNetwork').value = settings.networkId;
  const mine = Object.keys(myOverrides()).length > 0;
  $('cfgSummary').textContent = configSummary(settings, mine);
  $('cfgReset').hidden = !mine;
  $('dockerLine').textContent = proofServerCommand(settings.proofServer);
}

/** Uses `next` from now on: a change to a setting the open session uses reloads the page. */
function applySettings(next: Settings, message: string): void {
  const reconnect = session !== undefined && sessionSettingsDiffer(next, settings);
  settings = next;
  showSettings();
  $('cfgMsg').textContent = reconnect ? `${message} Reloading to use them…` : message;
  if (reconnect) setTimeout(() => location.reload(), 600);
}

$('fConfig').addEventListener('submit', (e) => {
  e.preventDefault();
  try {
    applySettings(saveSettings({
      proofServer: input('cfgProof').value,
      relayUrl: input('cfgRelay').value,
      networkId: input('cfgNetwork').value,
    }, site), 'Saved.');
  } catch (err) {
    $('cfgMsg').textContent = err instanceof Error ? err.message : String(err);
  }
});
$('cfgReset').onclick = () => {
  resetSettings();
  applySettings(loadSettings(site), 'This site\'s settings are in use again.');
};
$('dockerCopy').replaceWith(Object.assign(copyButton(() => $('dockerLine').textContent ?? ''), { id: 'dockerCopy' }));

/** The Settings card's line on the proving keys kept in the browser's storage. */
async function drawStoredKeys(): Promise<void> {
  const mib = (bytes: number) => Math.round(bytes / 2 ** 20).toLocaleString('en-US');
  try {
    const s = await storedKeys();
    if (!s.stored) {
      $('cfgKeys').textContent = 'Stored proving keys: none; this page cannot use the browser\'s storage, so keys are kept in memory until a reload.';
      $<HTMLButtonElement>('cfgClearKeys').hidden = true;
      return;
    }
    const room = s.available === undefined ? 'no figure from the browser for what is available' : `${mib(s.bytes)} MiB of ${mib(s.bytes + s.available)} MiB available`;
    $('cfgKeys').textContent = `Stored proving keys: ${s.files} ${s.files === 1 ? 'file' : 'files'}, ${room}; persistent: ${s.persistent ? 'yes' : 'no'}.`;
  } catch (e) {
    $('cfgKeys').textContent = `Stored proving keys: not readable (${e instanceof Error ? e.message : String(e)}).`;
  }
}
$('cfgBox').addEventListener('toggle', () => {
  if ($<HTMLDetailsElement>('cfgBox').open) void drawStoredKeys();
});
$('cfgClearKeys').onclick = async () => {
  await clearStoredKeys();
  await drawStoredKeys();
  $('cfgMsg').textContent = 'Stored proving keys cleared: the next proof of each circuit downloads its key again.';
};
$('opDockerCopy').replaceWith(Object.assign(copyButton(() => $('opDockerLine').textContent ?? ''), { id: 'opDockerCopy' }));

// ── Busy lock ──────────────────────────────────────────────────────────────

function lock(on: boolean): void {
  busy = on;
  setBusy('#start button, #balances button, #sendCard button, #cftCard button, #evmCard button, #connect', on);
}

/** Runs one operation; its error goes on the operation card (or `fallback` when there is none). */
async function run(work: (op: { current?: RunningOp }) => Promise<void>, fallback = 'startErr'): Promise<void> {
  if (busy) return;
  for (const id of ['startErr', 'actErr', 'cftErr', 'evmErr']) $(id).hidden = true;
  lock(true);
  const ctx: { current?: RunningOp } = {};
  try {
    await work(ctx);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const docker = err instanceof PageError ? err.dockerLine : undefined;
    if (ctx.current) ctx.current.fail(message, docker);
    else {
      $(fallback).textContent = message;
      $(fallback).hidden = false;
    }
  } finally {
    lock(false);
  }
}

// ── Connect ────────────────────────────────────────────────────────────────

function wallet(): Eip1193 {
  const p = injectedProvider();
  if (!p) throw new PageError('No EVM wallet found in this browser. Install MetaMask, then reload the page.');
  return p;
}

/**
 * The start card says what its button does: "Reconnect" when this browser holds the account, else "Create account";
 * its title and text follow.
 */
function labelStart(reconnect: boolean): void {
  reconnects = reconnect;
  $('create').textContent = reconnect ? 'Reconnect' : 'Create account';
  $('startTitle').textContent = reconnect ? 'Reconnect to your Midnight account' : 'Create your Midnight account';
  $('startText').textContent = reconnect
    ? 'This browser holds your Midnight account. Reconnect with the EVM wallet that controls it: no signature, no fees.'
    : 'Create a Midnight Account with your EVM wallet. Free, no fees.';
}

/**
 * Labels the start button for the address the wallet shows this page without a prompt (`eth_accounts`). When it shows
 * none (locked, or not allowed in this tab yet): "Reconnect" if this browser holds an account of any address on this
 * network.
 */
async function labelStartFromWallet(provider: Eip1193): Promise<string | undefined> {
  await settingsRead;
  const accounts = await provider.request({ method: 'eth_accounts' }).catch(() => []);
  const evm = Array.isArray(accounts) && typeof accounts[0] === 'string' ? accounts[0] : undefined;
  const reconnect = await (evm !== undefined ? holdsAccount(evm, settings.networkId) : holdsAnyAccount(settings.networkId)).catch(() => false);
  if (!session) labelStart(reconnect);
  return evm;
}

async function connect(): Promise<Session> {
  if (session) return session;
  await settingsRead;
  const provider = wallet();
  session = await Session.open(provider, settings);
  labelStart(session.account !== undefined);
  cft = await CftSession.open(session.store, session.wallet, settings);
  provider.on?.('accountsChanged', () => location.reload());
  showShort('who', session.evm);
  $('who').hidden = false;
  $('connect').textContent = 'Connected';
  block($<HTMLButtonElement>('connect'), true, 'Connected.');
  await drawCft();
  if (!session.account) await showEarlierAttempt();
  if (session.account || cft.token) await showAccount();
  return session;
}

async function showEarlierAttempt(): Promise<void> {
  const d = await session?.deployment();
  if (!d || d.state === 'done') return;
  $('startErr').textContent = earlierText(d);
  $('startErr').hidden = false;
}

function earlierText(d: DeploymentRecord): string {
  const where = d.address ? ` (contract ${shortAddress(d.address)})` : '';
  const why = d.error ? `: ${d.error}` : '';
  return `An earlier attempt stopped after ${d.submitted.length} of ${CREATION_TXS} transactions${where}${why}. Create account deploys a new account; the earlier one is left as it is.`;
}

/** The balances card, with or without a Passport account (a confidential token alone shows it too). */
async function showAccount(changed: string[] = []): Promise<void> {
  const s = session!;
  $('start').hidden = s.record !== undefined;
  $('balances').hidden = false;
  showShort('acct', s.record?.address, 'none yet');
  showShort('evm', s.evm);
  await drawTable(changed);
  $('evmCard').hidden = !(await umbraUpstreamRead);
  if ($<HTMLDetailsElement>('netManual').open) void drawManual();
  await drawCft();
  const pending = s.record ? await s.pendingChange() : undefined;
  $('changeNotice').hidden = !pending;
  if (pending) $('changeText').textContent = `A change coin of ${pending.value} ${tokenSymbol(pending.colorHex)} is not recorded in your account's inbox yet. Until it is, it cannot be spent.`;
}

/** Each draw of the balances table replaces the one before; an older draw that ends later draws nothing. */
let tableDraws = 0;

/**
 * The balances table, drawn in one pass once the token rows are read (the tokens not in use from this browser's
 * records), so the Passport account's rows are not drawn twice. `changed`: the token types and token addresses whose
 * amounts flash.
 */
async function drawTable(changed: string[] = []): Promise<void> {
  if (!session) return;
  const draw = ++tableDraws;
  const tokens = cft ? await tokenRows(cft, changed) : [];
  if (draw !== tableDraws || !session) return;
  drawBalances(session.record ? session.holdings : undefined, { inboxReadable: session.record?.inboxReadable ?? true, onSend: openSend, changed, tokens });
  await drawEvm();
}

/** The session's RPC URL as the page shows it: the session token cut to its first 4 characters. */
let rpcShown = '';

/** "Add them by hand instead": MetaMask's "Add a custom network" fields, then each token's "Custom token" fields. */
async function drawManual(): Promise<void> {
  await drawNetworkFields();
  await drawWatchList();
}

/** MetaMask's "Add a custom network" fields, with the kept session's values. */
async function drawNetworkFields(): Promise<void> {
  const uw = await umbraWallet();
  // UmbraDB's network names the session in its RPC URL: shown once a session is open.
  const kept = await uw?.kept();
  if (!kept) {
    $('netFields').replaceChildren(Object.assign(document.createElement('dd'), {
      className: 'hint',
      textContent: 'Share your viewing keys first (step 2): the session it opens has the RPC URL this form needs.',
    }));
    return;
  }
  rpcShown = maskedRpcUrl(kept.network, kept.token);
  const chainId = copyValue(String(BigInt(kept.network.chainId)));
  chainId.append(` (hex ${kept.network.chainId})`);
  fillNetworkFields([
    ['Network name', copyValue(kept.network.chainName)],
    ['Default RPC URL', copyValue(rpcShown, kept.network.rpcUrl)],
    ['Chain ID', chainId],
    ['Currency symbol', copyValue(kept.network.nativeCurrency.symbol)],
    ['Block explorer URL', 'leave empty'],
  ]);
}

function fillNetworkFields(fields: [string, HTMLElement | string][]): void {
  $('netFields').replaceChildren(...fields.flatMap(([name, value]) => {
    const dt = document.createElement('dt');
    dt.textContent = name;
    const dd = document.createElement('dd');
    dd.append(value);
    return [dt, dd];
  }));
}

/** Each token UmbraDB lists for the kept session, with MetaMask's "Custom token" fields. */
async function drawWatchList(): Promise<void> {
  const list = $('watchList');
  const uw = await umbraWallet();
  const kept = await uw?.kept();
  if (!uw || !kept) {
    list.textContent = '';
    return;
  }
  try {
    const tokens = await uw.tokens(kept.token);
    if (tokens.length === 0) {
      list.innerHTML = '<p class="hint">No tokens yet.</p>';
      return;
    }
    list.replaceChildren(...tokens.map((t) => {
      const box = document.createElement('div');
      box.className = 'watch-token';
      const dl = document.createElement('dl');
      dl.className = 'kv';
      for (const [name, value] of [['Token contract address', shortValue(t.address)], ['Token symbol', copyValue(t.symbol)], ['Token decimal', copyValue(String(t.decimals))]] as const) {
        const dt = document.createElement('dt');
        dt.textContent = name;
        const dd = document.createElement('dd');
        dd.append(value);
        dl.append(dt, dd);
      }
      box.append(dl);
      return box;
    }));
  } catch (e) {
    list.textContent = e instanceof UmbraError && e.code === 'unknown-session'
      ? 'UmbraDB no longer knows your session. Share your viewing keys again (step 2): it opens a new one.'
      : `UmbraDB did not list the tokens: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** UmbraDB's wallet flow for this wallet, when the site has an UmbraDB; undefined when it has none. */
async function umbraWallet(): Promise<UmbraWallet | undefined> {
  const upstream = await umbraUpstreamRead;
  return upstream && session ? new UmbraWallet(session.store, upstream.upstream, session.evm) : undefined;
}

/**
 * The credentials UmbraDB reads this wallet's accounts with, as Check UmbraDB sends them: the Passport account (its
 * inbox key) and each registered confidential token (the viewing key, once the token key is signed). `what` names
 * them for the steps.
 */
async function umbraCredentials(): Promise<{ credentials: Credential[]; what: string[] }> {
  const s = session!;
  const c = cft;
  const credentials: Credential[] = [];
  const what: string[] = [];
  if (s.record && s.record.inboxReadable && s.enc) {
    credentials.push({ source: 'passport', contract: s.record.address, key: bytesToHex(s.enc.secretKey) });
    what.push('Passport account');
  }
  if (c?.secrets) {
    const list = cardTokens(c);
    const states = await tokenStates(c, list);
    for (const [i, t] of list.entries()) {
      if (!states[i]?.registered) continue;
      credentials.push({ source: 'oz-cft', contract: t.address, key: c.viewingKey() });
      what.push(t.symbol);
    }
  }
  return { credentials, what };
}

/** The confidential token's amounts as text: "975" or "975 + 25 incoming". */
function tokenAmounts(c: CftSession): string {
  const t = c.token!;
  if (!c.registered) return 'not registered';
  const spendable = c.spendable === null ? 'unreadable' : formatAmount(c.spendable, t.decimals);
  const incoming = c.pending === null ? ' + an unreadable incoming amount' : c.pending > 0n ? ` + ${formatAmount(c.pending, t.decimals)} incoming` : '';
  return `${spendable} ${t.symbol}${incoming}`;
}

/**
 * The balances table's confidential-token rows: one per token of the card the account is registered for, in the card's
 * order. The token in use shows the amounts the session read; another token, those last read in this browser.
 */
async function tokenRows(c: CftSession, changed: string[]): Promise<TokenRow[]> {
  const tokens = cardTokens(c);
  const states = await tokenStates(c, tokens);
  return tokens.flatMap((t, i) => {
    const k = states[i];
    if (!k?.registered) return [];
    const spendable = k.spendable === undefined ? undefined : BigInt(k.spendable);
    const pending = k.pending === undefined ? undefined : BigInt(k.pending);
    const inUse = c.token?.address === t.address;
    return [{
      name: t.name,
      address: t.address,
      amount: spendable === undefined ? 'unreadable' : formatAmount(spendable, t.decimals),
      incoming: pending === undefined ? 'incoming unreadable' : pending > 0n ? `+ ${formatAmount(pending, t.decimals)} incoming` : undefined,
      changed: changed.includes(t.address),
      canSend: (spendable ?? 0n) > 0n,
      canClaim: (pending ?? 0n) > 0n,
      onSend: () => (inUse ? openTokenSend() : sendFrom(t)),
      onClaim: () => void claim(t, pending ?? 0n),
    }];
  });
}

/** Reads the balances from the chain (the Passport account's, the confidential token account's): step `i`. */
async function readBalances(op: RunningOp, i: number, changed: string[] = []): Promise<void> {
  const s = session!;
  const c = cft!;
  op.state(i, 'reading', 'reading');
  const read: string[] = [];
  let holdings: Holding[] = [];
  if (s.account) {
    holdings = await s.readHoldings();
    read.push(`${holdings.length} token ${holdings.length === 1 ? 'type' : 'types'}, ${holdings.reduce((n, h) => n + h.coins.filter((x) => !x.spent).length, 0)} unspent coins`);
  }
  if (c.token && c.secrets) {
    await c.read();
    read.push(tokenAmounts(c));
  }
  op.note(i, read.join(' · ') || 'nothing to read yet');
  op.done(i, 'read');
  await showAccount(changed);
}

// ── Operations ─────────────────────────────────────────────────────────────

$('connect').onclick = () => run(async () => {
  await connect();
});

const createOp = () => startOp('Creating your Midnight account', [
  { title: 'Connect the EVM wallet' },
  { title: 'Sign the privacy-key request, twice', note: 'both signatures must be identical' },
  { title: 'Deploy the contract', note: `transaction 1 of ${CREATION_TXS}: deposits and the wallet's first circuits` },
  { title: 'Add verifier keys, then retire the maintenance authority', note: `transactions 2 to ${CREATION_TXS - 1}` },
  { title: 'Activate your wallet as the first device', note: 'activate_initial_device_with_evm_k256' },
  { title: 'Read balances' },
]);
const reconnectOp = () => startOp('Reconnecting to your Midnight account', [
  { title: 'Connect the EVM wallet', note: 'the account is in this browser: no signature, no transaction' },
  { title: 'Read balances' },
]);

$('create').onclick = () => run(async (ctx) => {
  const reconnecting = reconnects;
  let op = reconnecting ? reconnectOp() : createOp();
  ctx.current = op;
  op.state(0, 'signing', 'asking');
  const s = await connect();
  // The wallet may connect another address than the button was labelled for: the card shows what happens.
  if ((s.account !== undefined) !== reconnecting) {
    op = s.account ? reconnectOp() : createOp();
    ctx.current = op;
  }
  op.note(0, s.evm);
  op.done(0, 'connected');
  if (s.account) {
    await readBalances(op, 1);
    op.finish(`Reconnected to account ${shortAddress(s.record!.address)}. Show the steps`);
    return;
  }
  const earlier = await s.deployment();
  if (earlier && earlier.state !== 'done') logMark(earlierText(earlier));
  const { address } = await s.create(op);
  op.headline(`${CREATION_TXS} of ${CREATION_TXS} transactions`);
  await readBalances(op, 5);
  op.finish(`Account ${shortAddress(address)} deployed: ${CREATION_TXS} transactions accepted. Show the steps`);
});

$('fRestore').addEventListener('submit', (e) => {
  e.preventDefault();
  void run(async (ctx) => {
    const op = startOp('Restoring your Midnight account', [
      { title: 'Connect the EVM wallet' },
      { title: 'Read the account', note: 'its circuits are compared with this page\'s' },
      { title: 'Sign the privacy-key request, twice', note: 'the account must hold this wallet\'s entry' },
      { title: 'Read balances' },
        ]);
    ctx.current = op;
    op.state(0, 'signing', 'asking');
    const s = await connect();
    op.note(0, s.evm);
    op.done(0, 'connected');
    await s.restore(input('restoreAddr').value, op);
    await readBalances(op, 3);
    op.finish('Account restored. Show the steps');
  });
});

/** The UmbraDB check's table: one row per amount compared, in base units. */
function drawCheck(rows: CheckRow[], text: string): void {
  $('umbraCheck').hidden = false;
  $('umbraCheckText').textContent = text;
  $('umbraCheckRows').replaceChildren(...rows.map((r) => {
    const tr = document.createElement('tr');
    for (const [value, cls] of [[r.what, 'tok'], [r.heldIn, ''], [r.page, 'amt'], [r.umbradb, 'amt'], ['', '']] as const) {
      const td = document.createElement('td');
      if (cls) td.className = cls;
      td.textContent = value;
      tr.append(td);
    }
    const result = tr.lastElementChild as HTMLElement;
    const b = document.createElement('b');
    b.textContent = r.result === 'match' ? '✓ match' : r.result === 'differs' ? '✗ differs' : '— not compared';
    result.append(b);
    if (r.note) {
      const small = document.createElement('small');
      small.textContent = ` ${r.note}`;
      result.append(small);
    }
    return tr;
  }));
  if (rows.length === 0) $('umbraCheckRows').innerHTML = '<tr><td colspan="5" class="hint">Nothing to compare: no Passport account and no registered token.</td></tr>';
}

$('bUmbraCheck').onclick = () => run(async (ctx) => {
  await umbraUpstreamRead;
  if (!umbraChecked()) throw new PageError(VERIFY_FIRST);
  const op = startOp('Compare UmbraDB with this page', [
    { title: 'Read the account\'s inbox and coins' },
    { title: 'Read the same accounts\' holdings from UmbraDB', note: `${umbraRoute()}, one session per account` },
  ]);
  ctx.current = op;
  await readBalances(op, 0);
  const s = session!;
  const c = cft!;
  const verified = await verifyUmbra(op, 1);
  op.state(1, 'reading', 'reading');
  const page: PageAmounts = { tokens: [] };
  let passport: CredentialRead | undefined;
  if (s.record && s.record.inboxReadable && s.enc) {
    page.passport = { contract: s.record.address, colors: s.holdings.map((h: Holding) => ({ colorHex: h.colorHex, amount: h.balance })) };
    passport = await readCredential({ source: 'passport', contract: s.record.address, key: bytesToHex(s.enc.secretKey) });
  }
  const tokens = new Map<string, CredentialRead>();
  if (c.secrets) {
    const list = cardTokens(c);
    const states = await tokenStates(c, list);
    for (const [i, t] of list.entries()) {
      const k = states[i];
      if (!k?.registered) continue;
      const inUse = c.token?.address === t.address;
      page.tokens.push({
        contract: t.address,
        label: inUse ? t.symbol : `${t.symbol} (as last read here)`,
        spendable: k.spendable === undefined ? undefined : BigInt(k.spendable),
        pending: k.pending === undefined ? undefined : BigInt(k.pending),
      });
      tokens.set(hex0x(t.address), await readCredential({ source: 'oz-cft', contract: t.address, key: c.viewingKey() }));
    }
  }
  const rows = compare(page, { passport, tokens }, (color) => tokenName(color.replace(/^0x/, '')));
  const heights = [...new Set([passport, ...tokens.values()].flatMap((r) => (r?.ok ? [r.height] : [])))];
  const differ = rows.filter((r) => r.result === 'differs').length;
  const matched = rows.filter((r) => r.result === 'match').length;
  const summary = `${matched} match, ${differ} differ, ${rows.length - matched - differ} not compared`;
  op.note(1, `${summary}${heights.length ? ` · UmbraDB at block ${heights.join(', ')}` : ''}${verified ? ` · ${verified}` : ''}`);
  op.done(1, 'read');
  drawCheck(rows, `Amounts in base units. This page read the chain just now; UmbraDB answered${heights.length ? ` at block ${heights.join(', ')}` : ''}. A transaction in the last few blocks can show as a difference until UmbraDB follows it.`);
  op.finish(`UmbraDB compared: ${summary}. Show the steps`);
}, 'evmErr');

$('bRefresh').onclick = () => run(async (ctx) => {
  const op = startOp('Read balances', [{ title: 'Read the account\'s inbox and coins' }]);
  ctx.current = op;
  await readBalances(op, 0);
  op.finish('Balances read. Show the steps');
}, 'actErr');

// Send: the form for the row whose Send was pressed (a Passport token type, or the confidential token).
let sending: { holding: Holding } | { token: true } | undefined;

function showSendCard(title: string, hint: string, toLabel: string, decimals: number): void {
  $('actErr').hidden = true;
  $('receiveCard').hidden = true;
  $('sendTitle').textContent = title;
  $('sendHint').textContent = hint;
  $('sendToLabel').textContent = toLabel;
  input('sendAmt').inputMode = decimals > 0 ? 'decimal' : 'numeric';
  input('sendTo').value = '';
  input('sendAmt').value = '';
  $('sendCard').hidden = false;
  $('sendCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  input('sendAmt').focus();
}

function openSend(h: Holding): void {
  sending = { holding: h };
  const largest = h.coins.filter((c) => !c.spent && c.mtIndex !== undefined).reduce((m, c) => (BigInt(c.value) > m ? BigInt(c.value) : m), 0n);
  showSendCard(`Send ${tokenSymbol(h.colorHex)}`,
    `You can send up to ${largest} ${tokenSymbol(h.colorHex)} in one payment (one coin pays). Your EVM wallet approves the payment, and a second request keeps the change; the relay pays the fee.`,
    'to a Midnight shielded address', 0);
}

function openTokenSend(): void {
  const c = cft!;
  const t = c.token!;
  sending = { token: true };
  showSendCard(`Send ${t.symbol}`,
    `You can send up to ${formatAmount(c.spendable ?? 0n, t.decimals)} ${t.symbol}. The recipient's token account must be registered with ${t.symbol}; the amount arrives as their incoming amount, which they claim. Your wallet signs nothing; the relay pays the fee.`,
    'to a token account id', t.decimals);
}
$('sendCancel').onclick = () => {
  $('sendCard').hidden = true;
};
$('fSend').addEventListener('submit', (e) => {
  e.preventDefault();
  if (!sending || !session) return;
  const text = input('sendAmt').value.trim();
  const to = input('sendTo').value.trim();
  const fail = (m: string) => {
    $('actErr').textContent = m;
    $('actErr').hidden = false;
  };
  if ('token' in sending) return sendToken(text, to, fail);
  const h = sending.holding;
  if (!/^[1-9][0-9]*$/.test(text)) return fail('Enter a whole amount above zero.');
  if (!to) return fail('Enter the Midnight shielded address that receives the payment.');
  const amount = BigInt(text);
  const symbol = tokenSymbol(h.colorHex);
  $('sendCard').hidden = true;
  void run(async (ctx) => {
    const op = startOp(`Send ${amount} ${symbol}`, [
      { title: 'Wallet approves the payment', note: 'readable request: recipient, amount, coin, change' },
      { title: 'Send from your account', note: 'withdraw_shielded_with_evm_k256' },
      { title: 'Wallet approves keeping the change' },
      { title: 'Record the change coin', note: 'append_inbox_with_evm_k256' },
      { title: 'Read balances' },
    ]);
    ctx.current = op;
    await session!.withdraw(h.colorHex, amount, to, op);
    await readBalances(op, 4, [h.colorHex]);
    op.finish('Payment accepted. Show the steps');
  }, 'actErr');
});

function sendToken(text: string, to: string, fail: (m: string) => void): void {
  const t = cft!.token!;
  const amount = parseAmount(text, t.decimals);
  if (amount === undefined) return fail(t.decimals ? `Enter an amount above zero with at most ${t.decimals} decimals.` : 'Enter a whole amount above zero.');
  if (!to) return fail('Enter the token account id that receives the amount.');
  $('sendCard').hidden = true;
  void run(async (ctx) => {
    const op = tokenOp(t.address, `Send ${formatAmount(amount, t.decimals)} ${t.symbol}`, [
      { title: 'Send from your token account', note: 'transfer' },
      { title: 'Read balances' },
    ]);
    ctx.current = op;
    await cft!.transfer(to, amount, op);
    await readBalances(op, 1, [t.address]);
    op.finish('Amount sent: it waits as the recipient\'s incoming amount. Show the steps');
  }, 'actErr');
}

/**
 * Claim: the incoming amount (`incoming`, as the row shows it) becomes spendable (`sweep`). On a token not in use the
 * page switches to it first (no new signature when the token key is stored) and reads its amounts from the chain.
 */
function claim(t: CardToken, incoming: bigint): Promise<void> {
  return run(async (ctx) => {
    const c = cft!;
    const switching = c.token?.address !== t.address;
    const steps: Step[] = [
      ...(switching ? [READ_TOKEN, SIGN_TOKEN_KEY, { title: 'Read the amounts', note: 'the incoming amount to claim, from the chain' }] : []),
      { title: 'Claim the incoming amount', note: 'sweep' },
      { title: 'Read balances' },
    ];
    const op = tokenOp(t.address, `Claim ${formatAmount(incoming, t.decimals)} ${t.symbol}`, steps);
    ctx.current = op;
    const i = switching ? 3 : 0;
    if (switching) {
      await c.use(t.address, op);
      op.state(2, 'reading', 'reading');
      await c.read();
      op.note(2, tokenAmounts(c));
      op.done(2, 'read');
      if (!c.registered) throw new PageError(`You are not registered with ${tokenLabel(t)}: Register for use first.`);
    }
    if (c.pending === 0n) {
      op.skip(i, 'nothing incoming');
      await readBalances(op, i + 1, [t.address]);
      op.finish(`Nothing incoming to claim on ${tokenLabel(t)}. Show the steps`);
      return;
    }
    await c.sweep(op, i);
    await readBalances(op, i + 1, [t.address]);
    op.finish('Incoming amount claimed. Show the steps');
  }, 'actErr');
}

/**
 * Send on a token not in use: the page switches to it (no new signature when the token key is stored), reads its
 * amounts, and opens its Send card.
 */
function sendFrom(t: CardToken): void {
  void run(async (ctx) => {
    const c = cft!;
    const op = await switchTo(t, ctx);
    if (!c.registered) {
      op.finish(`Using ${tokenLabel(t)}, which you are not registered with: Register for use first. Show the steps`);
      return;
    }
    if ((c.spendable ?? 0n) === 0n) {
      op.finish(`Using ${tokenLabel(t)}: nothing spendable to send${c.pending ? '; Claim the incoming amount first' : ''}. Show the steps`);
      return;
    }
    op.finish(`Using ${tokenLabel(t)}: enter the amount to send. Show the steps`);
    openTokenSend();
  }, 'actErr');
}

$('bChange').onclick = () => run(async (ctx) => {
  const op = startOp('Record the change coin', [
    { title: 'Wallet approves keeping the change' },
    { title: 'Record the change coin', note: 'append_inbox_with_evm_k256' },
    { title: 'Read balances' },
  ]);
  ctx.current = op;
  await session!.recordChange(op, 0);
  await readBalances(op, 2);
  op.finish('Change recorded. Show the steps');
}, 'actErr');

$('bReceive').onclick = () => {
  const s = session!;
  const items: ReceiveItem[] = [];
  const text: string[] = [];
  if (s.record) {
    text.push('For shielded tokens, give the sender your Passport account address and the account\'s encryption key.');
    items.push(
      { color: 'var(--sky)', title: 'Passport account address', value: s.record.address, hint: 'For shielded tokens. The sender deposits into your Passport account (deposit_shielded).' },
      { color: 'var(--sun)', title: 'Account encryption key', value: s.enc ? bytesToHex(s.enc.publicKey) : '', hint: 'The sender seals the deposit\'s inbox entry to this key, so only this page (and the viewing key you give UmbraDB) can read it.' },
    );
  }
  const t = cft?.token;
  if (t && cft!.accountId) {
    text.push(`For ${t.symbol}, give the sender your token account id.`);
    items.push({
      color: 'var(--pink)', title: 'Confidential token account', value: cft!.accountId,
      hint: `For ${t.symbol} and every confidential token you register with. What is sent arrives as your incoming amount; Claim makes it spendable.`,
    });
  }
  items.push({ color: 'var(--lime)', title: 'EVM wallet', value: s.evm, hint: 'Controls your accounts and shows your balances. It does not receive Midnight tokens.' });
  $('receiveText').textContent = text.join(' ');
  drawReceive(items);
  $('sendCard').hidden = true;
  $('receiveCard').hidden = false;
  $('receiveCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
};
$('receiveClose').onclick = () => {
  $('receiveCard').hidden = true;
};

// ── Confidential token ─────────────────────────────────────────────────────

/** A row of the token card: a standard token of the network, or the token in use when it is not one. */
interface CardToken {
  address: string;
  name: string;
  symbol: string;
  decimals: number;
}

/** The running operation's current step: on its token's row (`other`: under the address field) and in the summary. */
let tokenStep: { key: string; text: string } | undefined;
/** The token whose row shows the Mint form. */
let mintOpen: string | undefined;
/** Each draw of the card replaces the one before; an older draw that ends later draws nothing. */
let cftDraws = 0;

function cardTokens(c: CftSession): CardToken[] {
  const list: CardToken[] = [...standardTokens(settings.networkId)];
  const t = c.token;
  if (t && !list.some((s) => s.address === t.address)) list.push(t);
  return list;
}

/** The token's name, and its symbol only when it differs. */
const tokenLabel = (t: CardToken): string => (t.symbol === t.name ? t.name : `${t.name} (${t.symbol})`);

/** The token in use, as the session last read it. */
const inUseState = (c: CftSession): KnownRecord => ({ registered: c.registered, spendable: c.spendable?.toString(), pending: c.pending?.toString() });

/** His state for a token: "not registered", or "spendable X · incoming Y" in the token's unit. */
function stateText(k: KnownRecord | undefined, decimals: number): string {
  if (!k?.registered) return 'not registered';
  const amount = (v: string | undefined) => (v === undefined ? 'unreadable' : formatAmount(BigInt(v), decimals));
  return `spendable ${amount(k.spendable)} · incoming ${amount(k.pending)}`;
}

/** Each token's state: the token in use as the session read it, any other as last read in this browser (no request). */
const tokenStates = (c: CftSession, tokens: CardToken[]): Promise<(KnownRecord | undefined)[]> =>
  Promise.all(tokens.map((t) => (t.address === c.token?.address ? inUseState(c) : c.knownFor(t.address))));

/** The card: one row per token, each with his state and one button; the last read state of a token not in use. */
async function drawCft(): Promise<void> {
  const c = cft;
  if (!c) return;
  const draw = ++cftDraws;
  const tokens = cardTokens(c);
  const states = await tokenStates(c, tokens);
  if (draw !== cftDraws) return;
  $('cftCard').hidden = false;
  const none = standardTokens(settings.networkId).length === 0;
  $('cftNoStandard').hidden = !none;
  $('cftNoStandard').textContent = `The network "${settings.networkId}" has no standard tokens: use a token by its contract address.`;
  $('cftRows').replaceChildren(...tokens.map((t, i) => tokenItem(c, t, states[i])));
  if (tokens.length === 0) showOther(true);
  showTokenStep();
}

function tokenItem(c: CftSession, t: CardToken, state: KnownRecord | undefined): HTMLLIElement {
  const li = document.createElement('li');
  li.dataset.address = t.address;
  const inUse = c.token?.address === t.address;
  const registered = state?.registered === true;
  const head = document.createElement('div');
  head.className = 'tok-name';
  const name = document.createElement('b');
  name.textContent = tokenLabel(t);
  const decimals = document.createElement('small');
  decimals.textContent = `${t.decimals} decimals`;
  head.append(name, decimals);
  if (inUse) {
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = 'in use';
    head.append(tag);
  }
  const shown = document.createElement('span');
  shown.className = 'tok-state';
  shown.textContent = stateText(state, t.decimals);
  const button = actionButton(registered ? 'Mint tokens' : 'Register for use', () => (registered ? mintTokens(t) : registerForUse(t.address, tokenLabel(t))));
  li.append(head, shortValue(t.address), shown, button);
  if (registered && c.accountId) {
    const id = document.createElement('div');
    id.className = 'tok-id';
    id.append(`Your id to receive ${t.symbol}: `, shortValue(c.accountId));
    li.append(id);
  }
  const step = document.createElement('p');
  step.className = 'tok-step';
  li.append(step);
  if (mintOpen === t.address && inUse && registered) li.append(mintForm(t));
  return li;
}

/** The running operation's step on its row (or under the address field), and the card's one-line summary. */
function showTokenStep(): void {
  for (const el of document.querySelectorAll<HTMLElement>('#cftCard .tok-step')) {
    const key = el.closest('li')?.dataset.address ?? 'other';
    el.textContent = tokenStep?.key === key ? tokenStep.text : '';
    el.hidden = el.textContent === '';
  }
  const c = cft;
  const t = c?.token;
  $('cftSummary').textContent = tokenStep?.text ?? (c && t ? `${tokenLabel(t)} in use · ${stateText(inUseState(c), t.decimals)}` : 'no token in use');
}

/** `startOp`, with its current step also shown on the token's row (`key`) and in the card's summary. */
function tokenOp(key: string, title: string, labels: Step[]): RunningOp {
  const op = startOp(title, labels);
  const show = (text: string | undefined) => {
    tokenStep = text === undefined ? undefined : { key, text };
    showTokenStep();
  };
  show(undefined);
  const at = (i: number, text: string) => show(`${labels[i]!.title} · ${text}`);
  return {
    ...op,
    state(i, cls, text) {
      op.state(i, cls, text);
      at(i, text);
    },
    part(i, k, n) {
      op.part(i, k, n);
      at(i, `${k} of ${n}`);
    },
    done(i, text) {
      op.done(i, text);
      at(i, text ?? 'done');
    },
    skip(i, text) {
      op.skip(i, text);
      at(i, text);
    },
    finish(summary) {
      op.finish(summary);
      show(undefined);
    },
    fail(message, dockerLine) {
      op.fail(message, dockerLine);
      show(`Stopped: ${message}`);
    },
  };
}

function cftFail(message: string): void {
  $('cftErr').textContent = message;
  $('cftErr').hidden = false;
}

const READ_TOKEN: Step = { title: 'Read the token', note: 'name, symbol and decimals from the chain; the contract must be of this build' };
const SIGN_TOKEN_KEY: Step = { title: 'Sign the token-key request', note: 'once per wallet and network' };

/**
 * Register for use, one action: choose the token, sign the token-key request if this browser has no token key yet,
 * and register (skipped when the account is registered already). `key` is the row that shows the steps.
 */
function registerForUse(address: string, label: string, key = address): void {
  mintOpen = undefined;
  void run(async (ctx) => {
    const op = tokenOp(key, `Register for use: ${label}`, [
      READ_TOKEN,
      SIGN_TOKEN_KEY,
      { title: 'Register your token account', note: 'register: your account id and encryption key' },
      { title: 'Read balances' },
    ]);
    ctx.current = op;
    await connect();
    const c = cft!;
    if (c.token?.address === address && c.secrets) {
      op.skip(0, 'in use');
      op.skip(1, 'signed before');
    } else await c.use(address, op);
    const t = c.token!;
    await c.register(op, 2);
    await readBalances(op, 3, [t.address]);
    op.finish(`Registered for use with ${tokenLabel(t)}: Mint tokens next. Show the steps`);
  }, 'cftErr');
}

/**
 * Switches to the token `t`, one operation: the token is read (it must be of this build), the token-key request is
 * skipped when this browser holds the token key, and the balances are read.
 */
async function switchTo(t: CardToken, ctx: { current?: RunningOp }): Promise<RunningOp> {
  const op = tokenOp(t.address, `Switch to ${tokenLabel(t)}`, [READ_TOKEN, SIGN_TOKEN_KEY, { title: 'Read balances' }]);
  ctx.current = op;
  await cft!.use(t.address, op);
  await readBalances(op, 2, [t.address]);
  return op;
}

/** Mint tokens: the amount field on the token's row; a token not in use is switched to first (no new signature). */
function mintTokens(t: CardToken): void {
  $('cftErr').hidden = true;
  mintOpen = t.address;
  if (cft?.token?.address === t.address) {
    void drawCft().then(() => input('mintAmt')?.focus());
    return;
  }
  void run(async (ctx) => {
    const op = await switchTo(t, ctx);
    op.finish(cft!.registered ? `Using ${tokenLabel(t)}: enter the amount to mint. Show the steps` : `Using ${tokenLabel(t)}, which you are not registered with: Register for use first. Show the steps`);
  }, 'cftErr');
}

/** The Mint form of the token in use, on its row. */
function mintForm(t: CardToken): HTMLFormElement {
  const f = document.createElement('form');
  f.className = 'rowf';
  f.id = 'fMint';
  f.innerHTML = `<label for="mintAmt">amount<input id="mintAmt" inputmode="${t.decimals > 0 ? 'decimal' : 'numeric'}" autocomplete="off"></label>`
    + '<label for="mintTo" style="flex:1">to a token account id (empty: yours)<input id="mintTo" class="wide" style="width:100%" spellcheck="false" autocomplete="off"></label>'
    + '<button class="ghost" id="mintCancel" type="button">Cancel</button>'
    + '<button class="act" id="bMint" type="submit" style="margin-left:0">Mint</button>';
  for (const b of f.querySelectorAll('button')) block(b, false);
  f.querySelector<HTMLButtonElement>('#mintCancel')!.onclick = () => {
    mintOpen = undefined;
    void drawCft();
  };
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    $('cftErr').hidden = true;
    const amount = parseAmount(input('mintAmt').value, t.decimals);
    if (amount === undefined) return cftFail(t.decimals ? `Enter an amount above zero with at most ${t.decimals} decimals.` : 'Enter a whole amount above zero.');
    const to = input('mintTo').value;
    void run(async (ctx) => {
      const op = tokenOp(t.address, `Mint ${formatAmount(amount, t.decimals)} ${t.symbol}`, [
        { title: 'Mint', note: 'mint: it arrives as the recipient\'s incoming amount' },
        { title: 'Read balances' },
      ]);
      ctx.current = op;
      await cft!.mint(amount, to, op);
      mintOpen = undefined;
      await readBalances(op, 1, [t.address]);
      op.finish(`Minted ${formatAmount(amount, t.decimals)} ${t.symbol}. Show the steps`);
    }, 'cftErr');
  });
  return f;
}

/** "Use another token by its address": shows or hides the address field. */
function showOther(open: boolean): void {
  $('fOther').hidden = !open;
  $('cftOther').setAttribute('aria-expanded', String(open));
}
$('cftOther').onclick = () => {
  showOther($('fOther').hidden);
  if (!$('fOther').hidden) input('cftAddr').focus();
};
$('fOther').addEventListener('submit', (e) => {
  e.preventDefault();
  const typed = input('cftAddr').value.trim();
  registerForUse(typed, shortAddress(typed) || 'a token', 'other');
});

// ── EVM wallet ─────────────────────────────────────────────────────────────
//
// Three steps, each its own press, so that the user sees what UmbraDB runs before any key of theirs is sent:
//   1. Verify UmbraDB: its TEE attestation, and what it established (nothing of the user's is sent);
//   2. Share viewing keys: opens the UmbraDB session with the accounts' read-only keys, over the attested channel;
//   3. Add to MetaMask: adds the session's network, switches to it and watches each token (no key is sent).

const VERIFY_FIRST = 'Verify UmbraDB first (step 1): the page sends it no key before you have seen what it runs.';
const SHARE_FIRST = 'Share your viewing keys first (step 2): UmbraDB has no session for your accounts as they are now.';

/**
 * The user pressed Verify and saw its outcome: the attestation verified, or that nothing proves what this UmbraDB
 * runs. The page's chain reads go over the attested channel too and may verify it before then; that sends no key and
 * does not count as step 1.
 */
let umbraSeen = false;

/** Whether step 1 is done: the user verified the attested UmbraDB (and a verified session is held), or saw it is not attested. */
const umbraChecked = (): boolean => umbraSeen && (!attested || attested.report !== undefined);

/** Step 1's fields: what the verification established, each value with what it means. */
function drawIdentity(): void {
  const fields = $('verifyFields');
  const report = umbraChecked() ? attested?.report : undefined;
  fields.hidden = !report;
  if (!attested || !report) return;
  fields.replaceChildren(...attestedIdentity(report, attested.settings).flatMap((line) => {
    const dt = document.createElement('dt');
    dt.textContent = line.label;
    const dd = document.createElement('dd');
    dd.append(line.full ? copyValue(line.value, line.full) : line.value);
    if (line.link) {
      dd.append(' ', Object.assign(document.createElement('a'), { href: line.link.href, textContent: line.link.text, target: '_blank', rel: 'noreferrer' }));
    }
    if (!report.wardenVerdict.verified && line.label === 'Software') dd.classList.add('warn');
    dd.append(Object.assign(document.createElement('span'), { className: 'hint', textContent: line.hint }));
    return [dt, dd];
  }));
}

/** The EVM wallet card: each step's text, whether it is done, and which buttons can be pressed. */
async function drawEvm(): Promise<void> {
  const upstream = await umbraUpstreamRead;
  if (!upstream || !session) return;
  const checked = umbraChecked();
  const report = checked ? attested?.report : undefined;
  $('evmVerify').dataset.done = String(checked);
  $('verifyText').textContent = attested
    ? report
      ? `Verified at ${new Date(report.establishedAt).toLocaleTimeString()}. Compare the registration and the app disk with the public registry and the build they name.`
      : 'Before it sends anything, the page checks UmbraDB\'s TEE attestation: genuine AMD SEV-SNP hardware, running the software registered for this deployment. Nothing of yours is sent.'
    : checked
      ? `This UmbraDB is not attested: this site's server forwards to ${upstream.upstream.replace(/\/$/, '')}, and nothing proves what software runs there. Share your keys only if you trust its operator.`
      : 'This site reaches UmbraDB through its own server. Check what that means before you share anything.';
  $('verifyText').classList.toggle('warn', !attested && checked);
  drawIdentity();

  const uw = await umbraWallet();
  const { credentials, what } = await umbraCredentials();
  const shared = !!uw && (await uw.keptFor(credentials));
  $('evmShare').dataset.done = String(shared);
  $('shareText').textContent = credentials.length === 0
    ? 'Nothing to share yet: create your account, or register a confidential token.'
    : shared
      ? `Shared: UmbraDB reads ${what.join(', ')} for this wallet. Share again after you register another token.`
      : `Sends the viewing keys of ${what.join(', ')} ${attested ? 'over the attested channel, to the UmbraDB verified in step 1' : 'to this UmbraDB'}. They let it read your balances, never spend them.`;
  block($<HTMLButtonElement>('bShare'), !checked || credentials.length === 0, !checked ? VERIFY_FIRST : 'There is nothing to share yet.');

  $('evmWallet').dataset.done = String(shared && watched);
  $('netStatus').textContent = !shared
    ? 'Adds UmbraDB\'s network to MetaMask, then your private tokens, so MetaMask shows their balances.'
    : watched
      ? 'MetaMask has the network and shows your tokens. If it still shows 0, switch to another network and back.'
      : networkAdded ? 'The network is in MetaMask. Add to MetaMask again to watch the tokens.' : 'Adds UmbraDB\'s network to MetaMask, then your private tokens, so MetaMask shows their balances.';
  block($<HTMLButtonElement>('bMetaMask'), !shared, SHARE_FIRST);

  block($<HTMLButtonElement>('bUmbraCheck'), !checked, VERIFY_FIRST);
  const kept = await uw?.kept();
  block($<HTMLButtonElement>('bEndSession'), !kept, 'There is no UmbraDB session to end.');
}

/** Opens or reuses the UmbraDB session for this wallet's accounts: step `i`. */
async function openUmbraSession(op: RunningOp, i: number, uw: UmbraWallet) {
  const verified = await verifyUmbra(op, i);
  op.state(i, 'reading', 'opening');
  const { credentials, what } = await umbraCredentials();
  if (credentials.length === 0) throw new PageError('UmbraDB has no account of yours to read yet: open a Passport account, or register a confidential token and sign its key.');
  const s = await uw.session(credentials);
  rpcShown = maskedRpcUrl(s.network, s.token);
  op.note(i, `${what.join(', ')} · ${s.opened ? 'a new session' : 'the session kept in this browser'} · ${s.network.chainName}${verified ? ` · ${verified}` : ''}`);
  op.done(i, s.opened ? 'opened' : 'reused');
  return s;
}

$('bVerify').onclick = () => run(async (ctx) => {
  const upstream = await umbraUpstreamRead;
  if (!upstream) throw new PageError('This site has no UmbraDB.');
  if (!attested) {
    const op = startOp('Check what UmbraDB is running', [{ title: 'Look for a TEE attestation', note: `this site's server forwards to ${upstream.upstream.replace(/\/$/, '')}` }]);
    ctx.current = op;
    op.skip(0, 'none: this UmbraDB is not in a TEE');
    umbraSeen = true;
    await drawEvm();
    op.finish('This UmbraDB is not attested. Show the steps');
    return;
  }
  const op = startOp('Verify UmbraDB', [{ title: 'Verify UmbraDB\'s TEE attestation', note: 'nothing of yours is sent' }]);
  ctx.current = op;
  // A fresh verification each time, so its checks run in front of whoever is watching.
  umbraSeen = false;
  await attested.close();
  await drawEvm();
  const verified = await verifyUmbra(op, 0);
  op.note(0, verified ?? '');
  op.done(0, 'verified');
  umbraSeen = true;
  await drawEvm();
  op.finish('UmbraDB verified: see what it runs in step 1. Show the steps');
}, 'evmErr');

$('bShare').onclick = () => run(async (ctx) => {
  const uw = await umbraWallet();
  if (!uw) throw new PageError('This site has no UmbraDB.');
  if (!umbraChecked()) throw new PageError(VERIFY_FIRST);
  const op = startOp('Share your viewing keys with UmbraDB', [{ title: 'Open or reuse your UmbraDB session', note: umbraRoute() }]);
  ctx.current = op;
  await openUmbraSession(op, 0, uw);
  await drawEvm();
  if ($<HTMLDetailsElement>('netManual').open) void drawManual();
  op.finish('Viewing keys shared. Next: Add to MetaMask. Show the steps');
}, 'evmErr');

$('bMetaMask').onclick = () => run(async (ctx) => {
  const uw = await umbraWallet();
  if (!uw) throw new PageError('This site has no UmbraDB.');
  const op = startOp('Show your private balances in MetaMask', [
    { title: 'Reuse your UmbraDB session', note: `${umbraRoute()}; no key is sent` },
    { title: 'Wallet adds and switches to the UmbraDB network' },
    { title: 'Watch each token' },
  ]);
  ctx.current = op;
  const verified = await verifyUmbra(op, 0);
  op.state(0, 'reading', 'binding');
  const { credentials } = await umbraCredentials();
  const s = await uw.current(credentials);
  if (!s) throw new PageError(SHARE_FIRST);
  rpcShown = maskedRpcUrl(s.network, s.token);
  op.note(0, `${s.network.chainName} · ${rpcShown}${verified ? ` · ${verified}` : ''}`);
  op.done(0, 'reused');
  op.state(1, 'signing', 'asking');
  // A session whose RPC URL the wallet was not given yet is added; a wallet without the network gets it on switching.
  let added = false;
  if (s.fresh) {
    await addUmbraNetwork(wallet(), s);
    added = true;
  }
  added = (await switchToUmbra(wallet(), s)) || added;
  await uw.addedToWallet(s.network.rpcUrl);
  networkAdded = true;
  op.note(1, `${s.network.chainName} · ${rpcShown}`);
  op.done(1, added ? 'added and switched' : 'switched');
  op.state(2, 'reading', 'listing');
  const tokens = await uw.tokens(s.token);
  const skipped: string[] = [];
  let n = 0;
  await watchUmbraTokens(wallet(), tokens, (t, problem) => {
    if (problem) skipped.push(`${t.symbol}: ${problem}`);
    else {
      n += 1;
      op.note(2, `${t.name} (${t.symbol}) · ${t.address}`);
      op.state(2, 'signing', `${n} watched`);
    }
  });
  if (tokens.length === 0) op.note(2, 'UmbraDB holds no token of yours yet');
  else if (skipped.length) op.note(2, `skipped ${skipped.join(' · ')}`);
  op.done(2, `${n} watched`);
  watched = n > 0;
  await drawEvm();
  if ($<HTMLDetailsElement>('netManual').open) void drawManual();
  op.finish('Your private balances are in MetaMask. Show the steps');
}, 'evmErr');

$('netManual').addEventListener('toggle', () => {
  if ($<HTMLDetailsElement>('netManual').open) void drawManual();
});

// The wallet's network names a session: this ends it. Wallets let a page add a network, not remove one, so removing
// it is left to the user.
$('bEndSession').onclick = () => run(async (ctx) => {
  const uw = await umbraWallet();
  if (!uw) throw new PageError('This site has no UmbraDB.');
  const op = startOp('End your UmbraDB session', [
    { title: 'UmbraDB closes the session', note: umbraRoute() },
    { title: 'Remove the network in your wallet', note: 'a page cannot do this: the wallet asks the user' },
  ]);
  ctx.current = op;
  await verifyUmbra(op, 0);
  op.state(0, 'reading', 'closing');
  const ended = await uw.end();
  if (!ended) {
    op.skip(0, 'this browser keeps no UmbraDB session for this wallet');
    op.skip(1, 'nothing to remove');
    op.finish('No session to end. Show the steps');
    return;
  }
  const { network } = ended;
  op.note(0, `${maskedRpcUrl(network, ended.token)} answers nothing more${ended.closed ? '' : ' (UmbraDB had ended it already)'}`);
  op.done(0, ended.closed ? 'closed' : 'ended already');
  op.note(1, `In MetaMask: the network menu, then "${network.chainName}" (chain ID ${BigInt(network.chainId)}), then Delete. Its watched tokens go with it.`);
  op.skip(1, 'yours to do');
  networkAdded = false;
  watched = false;
  rpcShown = '';
  await drawEvm();
  if ($<HTMLDetailsElement>('netManual').open) void drawManual();
  op.finish(`Session ended. Remove "${network.chainName}" in your wallet. Show the steps`);
}, 'evmErr');

// ── Start ──────────────────────────────────────────────────────────────────

setupLog();
showSettings();
// Files of other builds of the two contracts are of no further use.
void pruneStoredBuilds().catch(() => []);
// A wallet that already allowed this page is connected at once (no prompt): the stored account then shows. Until a
// connect, the start button follows the address the wallet shows this page (`eth_accounts`, no prompt).
const provider = injectedProvider();
if (provider) {
  provider.on?.('accountsChanged', () => {
    if (!session) void labelStartFromWallet(provider);
  });
  void labelStartFromWallet(provider).then((evm) => {
    if (evm !== undefined) void run(async () => {
      await connect();
    });
  });
}
// Every module above has loaded (the ledger's WASM included).
document.body.dataset.ready = 'true';
