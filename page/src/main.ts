import './polyfills.ts';
import '@fontsource/bricolage-grotesque/500.css';
import '@fontsource/bricolage-grotesque/700.css';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/instrument-sans/400.css';
import '@fontsource/instrument-sans/500.css';
import '@fontsource/instrument-sans/600.css';
import './styles.css';

import { CHAIN_ID, CHAIN_ID_HEX, CHAIN_NAME, NATIVE_CURRENCY } from '../../mock-umbradb/src/network.ts';
import { bytesToHex } from '../vendor/passport/src/wallet/hex.js';
import { CftSession } from './cft.ts';
import { formatAmount, parseAmount } from './cft/amounts.ts';
import { standardTokens } from './cft/standard-tokens.ts';
import { injectedProvider, type Eip1193 } from './eip1193.ts';
import { logMark, setupLog } from './log.ts';
import { CREATION_TXS, holdsAccount, PageError, Session, type DeploymentRecord, type Holding } from './passport.ts';
import { clearStoredKeys, pruneStoredBuilds, storedKeys } from './providers.ts';
import { shortAddress } from './short.ts';
import { tokenName, tokenSymbol } from './token-names.ts';
import {
  configSummary,
  hostTestValues,
  loadSettings,
  proofServerCommand,
  relayToken,
  saveSettings,
  sessionSettingsDiffer,
  setRelayToken,
  TEST_VALUE_FIELDS,
  type Settings,
} from './settings.ts';
import { $, block, copyButton, copyValue, drawBalances, drawReceive, setBusy, shortValue, showShort, startOp, type ReceiveItem, type RunningOp, type TokenRow } from './ui.ts';
import { CFT_KIND, PASSPORT_KIND, tokenFieldsProblem, UmbraDb } from './umbradb.ts';

let settings: Settings = loadSettings();
let session: Session | undefined;
/** The confidential token of the connected address, opened with the session. */
let cft: CftSession | undefined;
let busy = false;
let watched = false;
let networkAdded = false;
/** Whether the start button reconnects to an account this browser holds, rather than creating one. */
let reconnects = false;

const input = (id: string) => $<HTMLInputElement>(id);

// ── Config ─────────────────────────────────────────────────────────────────

function showSettings(): void {
  input('cfgProof').value = settings.proofServer;
  input('cfgRelay').value = settings.relayUrl;
  input('cfgUmbra').value = settings.umbraUrl;
  input('cfgNetwork').value = settings.networkId;
  input('cfgIndexer').value = settings.umbraIndexerUrl;
  input('cfgToken').value = relayToken() ?? '';
  $('cfgSummary').textContent = configSummary(settings);
  $('dockerLine').textContent = proofServerCommand(settings.proofServer);
}

// "Use test values": shown when the page's host offers a test stack's values; fills their fields, saves nothing.
void hostTestValues().then((values) => {
  const button = $('cfgTest');
  button.dataset.state = values ? 'offered' : 'none';
  if (!values) return;
  button.hidden = false;
  button.onclick = () => {
    for (const [key, id] of Object.entries(TEST_VALUE_FIELDS)) {
      const value = values[key as keyof typeof values];
      if (value !== undefined) input(id).value = value;
    }
    $('cfgMsg').textContent = 'Test values filled in. Paste the relay token, then Save.';
  };
});

$('fConfig').addEventListener('submit', (e) => {
  e.preventDefault();
  try {
    const next = saveSettings({
      proofServer: input('cfgProof').value,
      relayUrl: input('cfgRelay').value,
      umbraUrl: input('cfgUmbra').value,
      networkId: input('cfgNetwork').value,
      umbraIndexerUrl: input('cfgIndexer').value,
    });
    setRelayToken(input('cfgToken').value);
    const reconnect = session !== undefined && sessionSettingsDiffer(next, settings);
    settings = next;
    showSettings();
    $('cfgMsg').textContent = reconnect ? 'Saved. Reloading to use the new settings…' : 'Saved.';
    if (reconnect) setTimeout(() => location.reload(), 600);
  } catch (err) {
    $('cfgMsg').textContent = err instanceof Error ? err.message : String(err);
  }
});
$('dockerCopy').replaceWith(Object.assign(copyButton(() => $('dockerLine').textContent ?? ''), { id: 'dockerCopy' }));

/** The Config card's line on the proving keys kept in the browser's storage. */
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
  for (const id of ['startErr', 'actErr', 'cftErr']) $(id).hidden = true;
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

/** The start button says what it does: "Reconnect" when this browser holds an account of the address, else "Create account". */
function labelStart(reconnect: boolean): void {
  reconnects = reconnect;
  $('create').textContent = reconnect ? 'Reconnect' : 'Create account';
}

/** Labels the start button for the address the wallet shows this page without a prompt (`eth_accounts`), if any. */
async function labelStartFromWallet(provider: Eip1193): Promise<string | undefined> {
  const accounts = await provider.request({ method: 'eth_accounts' }).catch(() => []);
  const evm = Array.isArray(accounts) && typeof accounts[0] === 'string' ? accounts[0] : undefined;
  const reconnect = evm !== undefined && (await holdsAccount(evm, settings.networkId).catch(() => false));
  if (!session) labelStart(reconnect);
  return evm;
}

async function connect(): Promise<Session> {
  if (session) return session;
  const provider = wallet();
  session = await Session.open(provider, settings);
  labelStart(session.account !== undefined);
  cft = await CftSession.open(session.store, session.wallet, settings);
  provider.on?.('accountsChanged', () => location.reload());
  showShort('who', session.evm);
  $('who').hidden = false;
  $('connect').textContent = 'Connected';
  block($<HTMLButtonElement>('connect'), true);
  drawCft();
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
  $('evmCard').hidden = false;
  showShort('acct', s.record?.address, 'none yet');
  showShort('evm', s.evm);
  await drawNetworkFields();
  if ($<HTMLDetailsElement>('watchManual').open) void drawWatchList();
  drawTable(changed);
  drawCft();
  const pending = s.record ? await s.pendingChange() : undefined;
  $('changeNotice').hidden = !pending;
  if (pending) $('changeText').textContent = `A change coin of ${pending.value} ${tokenSymbol(pending.colorHex)} is not recorded in your account's inbox yet. Until it is, it cannot be spent.`;
}

function drawTable(changed: string[] = []): void {
  if (!session) return;
  drawBalances(session.record ? session.holdings : undefined, { busy, inboxReadable: session.record?.inboxReadable ?? true, onSend: openSend, changed, token: tokenRow(changed) });
  $('netStatus').textContent = !networkAdded
    ? 'Add the UmbraDB network to your wallet, then watch your private tokens there.'
    : watched ? 'Your wallet has the network and shows these tokens.' : 'The network is in your wallet. Watch the tokens to see their balances there.';
}

/** The UmbraDB RPC URL as the page shows it: the API key cut to its first 4 characters. */
let rpcShown = '';

/** Add Network Manually: the fields of MetaMask's "Add a custom network" form, with this page's values. */
async function drawNetworkFields(): Promise<void> {
  const umbra = umbraDb();
  let rpc: HTMLElement | string = 'set UmbraDB in Config';
  rpcShown = '';
  if (umbra) {
    const key = await umbra.apiKey();
    const full = umbra.rpcUrl(key);
    const masked = new URL(full);
    masked.searchParams.set('api-key', `${key.slice(0, 4)}...`);
    rpcShown = masked.toString();
    rpc = copyValue(rpcShown, full);
  }
  const chainId = copyValue(String(CHAIN_ID));
  chainId.append(` (hex ${CHAIN_ID_HEX})`);
  const fields: [string, HTMLElement | string][] = [
    ['Network name', copyValue(CHAIN_NAME)],
    ['Default RPC URL', rpc],
    ['Chain ID', chainId],
    ['Currency symbol', copyValue(NATIVE_CURRENCY.symbol)],
    ['Block explorer URL', 'leave empty'],
  ];
  $('netFields').replaceChildren(...fields.flatMap(([name, value]) => {
    const dt = document.createElement('dt');
    dt.textContent = name;
    const dd = document.createElement('dd');
    dd.append(value);
    return [dt, dd];
  }));
}

/** Watch Tokens Manually: each token UmbraDB lists for this wallet, with MetaMask's "Custom token" fields. */
async function drawWatchList(): Promise<void> {
  const list = $('watchList');
  const umbra = umbraDb();
  if (!umbra || !session) {
    list.textContent = 'Set UmbraDB in Config first.';
    return;
  }
  try {
    const tokens = await umbra.listTokens(session.evm);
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
    list.textContent = `UmbraDB did not list the tokens: ${e instanceof Error ? e.message : String(e)}`;
  }
}

function umbraDb(): UmbraDb | undefined {
  return settings.umbraUrl && session ? new UmbraDb(settings.umbraUrl, session.store) : undefined;
}

/** The confidential token's amounts as text: "975" or "975 + 25 incoming". */
function tokenAmounts(c: CftSession): string {
  const t = c.token!;
  if (!c.registered) return 'not registered';
  const spendable = c.spendable === null ? 'unreadable' : formatAmount(c.spendable, t.decimals);
  const incoming = c.pending === null ? ' + an unreadable incoming amount' : c.pending > 0n ? ` + ${formatAmount(c.pending, t.decimals)} incoming` : '';
  return `${spendable} ${t.symbol}${incoming}`;
}

function tokenRow(changed: string[]): TokenRow | undefined {
  const c = cft;
  const t = c?.token;
  if (!c || !t) return undefined;
  return {
    name: t.name,
    address: t.address,
    amount: !c.registered ? '—' : c.spendable === null ? 'unreadable' : formatAmount(c.spendable, t.decimals),
    incoming: !c.registered ? undefined : c.pending === null ? 'incoming unreadable' : c.pending > 0n ? `+ ${formatAmount(c.pending, t.decimals)} incoming` : undefined,
    changed: changed.includes(t.address),
    sendShown: c.registered,
    canSend: (c.spendable ?? 0n) > 0n,
    canClaim: c.registered && (c.pending ?? 0n) > 0n,
    onSend: openTokenSend,
    onClaim: () => void claim(),
  };
}

/**
 * Reads the balances from the chain (the Passport account's, the confidential token account's) and, with UmbraDB set,
 * posts them there: step `i`, and `i + 1` for UmbraDB.
 */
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
  const umbra = umbraDb();
  const sent: string[] = [];
  const unsent: string[] = [];
  if (umbra) {
    op.state(i + 1, 'reading', 'sending');
    if (s.record?.inboxReadable) {
      await umbra.register(PASSPORT_KIND, s.record.address, bytesToHex(s.enc!.secretKey), s.evm);
      await umbra.postAmounts(PASSPORT_KIND, s.record.address, bytesToHex(s.enc!.secretKey), holdings.map((h: Holding) => ({
        tokenType: h.colorHex, amount: h.balance.toString(), name: tokenName(h.colorHex), symbol: tokenSymbol(h.colorHex), decimals: 0,
      })));
      sent.push('Passport account');
    } else if (s.record) unsent.push('inbox not readable');
    const t = c.token;
    if (t && c.registered) {
      const problem = tokenFieldsProblem(t);
      if (c.spendable === null || c.pending === null) unsent.push(`${t.symbol} amount unreadable`);
      else if (problem) unsent.push(`${t.symbol}: ${problem}`);
      else {
        await umbra.register(CFT_KIND, t.address, c.viewingKey(), s.evm);
        await umbra.postAmounts(CFT_KIND, t.address, c.viewingKey(), [{
          tokenType: null, amount: (c.spendable + c.pending).toString(), name: t.name, symbol: t.symbol, decimals: t.decimals,
        }]);
        sent.push(t.symbol);
      }
    }
  }
  if (!umbra) op.skip(i + 1, 'no UmbraDB set');
  else if (sent.length === 0) op.skip(i + 1, unsent.join(' · ') || 'nothing to send yet');
  else {
    op.note(i + 1, [...sent, ...unsent].join(' · '));
    op.done(i + 1, 'sent');
  }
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
  { title: 'Register your account and tokens with UmbraDB' },
]);
const reconnectOp = () => startOp('Reconnecting to your Midnight account', [
  { title: 'Connect the EVM wallet', note: 'the account is in this browser: no signature, no transaction' },
  { title: 'Read balances' },
  { title: 'Register your account and tokens with UmbraDB' },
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
      { title: 'Register your account and tokens with UmbraDB' },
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

$('bRefresh').onclick = () => run(async (ctx) => {
  const op = startOp('Read balances', [{ title: 'Read the account\'s inbox and coins' }, { title: 'Send the amounts to UmbraDB' }]);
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
      { title: 'Send the amounts to UmbraDB' },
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
    const op = startOp(`Send ${formatAmount(amount, t.decimals)} ${t.symbol}`, [
      { title: 'Send from your token account', note: 'transfer' },
      { title: 'Read balances' },
      { title: 'Send the amounts to UmbraDB' },
    ]);
    ctx.current = op;
    await cft!.transfer(to, amount, op);
    await readBalances(op, 1, [t.address]);
    op.finish('Amount sent: it waits as the recipient\'s incoming amount. Show the steps');
  }, 'actErr');
}

/** Claim: the incoming amount becomes spendable (`sweep`). */
function claim(): Promise<void> {
  return run(async (ctx) => {
    const c = cft!;
    const t = c.token!;
    const op = startOp(`Claim ${formatAmount(c.pending ?? 0n, t.decimals)} ${t.symbol}`, [
      { title: 'Claim the incoming amount', note: 'sweep' },
      { title: 'Read balances' },
      { title: 'Send the amounts to UmbraDB' },
    ]);
    ctx.current = op;
    await c.sweep(op);
    await readBalances(op, 1, [t.address]);
    op.finish('Incoming amount claimed. Show the steps');
  }, 'actErr');
}

$('bChange').onclick = () => run(async (ctx) => {
  const op = startOp('Record the change coin', [
    { title: 'Wallet approves keeping the change' },
    { title: 'Record the change coin', note: 'append_inbox_with_evm_k256' },
    { title: 'Read balances' },
    { title: 'Send the amounts to UmbraDB' },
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

function drawCft(): void {
  const c = cft;
  if (!c) return;
  $('cftCard').hidden = false;
  const t = c.token;
  $('cftSome').hidden = t === undefined;
  drawStandardTokens(t?.address);
  if (!t) return;
  $('cftTok').textContent = `${t.name} · ${t.symbol} · ${t.decimals} decimals`;
  showShort('cftAddrShown', t.address);
  showShort('cftAcct', c.accountId, 'shown after the token-key request');
  $('bRegister').hidden = c.registered;
  // Anyone may mint a standard token: every registered account sees Mint.
  $('fMint').hidden = !c.registered;
}

/** The network's standard tokens, each with Use token; the one in use is marked instead. */
function drawStandardTokens(inUse: string | undefined): void {
  const list = $('cftStandard');
  const tokens = standardTokens(settings.networkId);
  $('cftNoStandard').hidden = tokens.length > 0;
  $('cftNoStandard').textContent = `The network "${settings.networkId}" has no standard tokens: use a token by its contract address.`;
  list.replaceChildren(...tokens.map((tok) => {
    const li = document.createElement('li');
    li.dataset.address = tok.address;
    const name = document.createElement('b');
    name.textContent = tok.name;
    const detail = document.createElement('span');
    detail.className = 'hint';
    detail.textContent = `${tok.symbol} · ${tok.decimals} decimals`;
    const address = shortValue(tok.address);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'act';
    button.textContent = tok.address === inUse ? 'In use' : 'Use token';
    block(button, tok.address === inUse);
    button.onclick = () => useToken(tok.address);
    li.append(name, detail, address, button);
    return li;
  }));
}

function cftFail(message: string): void {
  $('cftErr').textContent = message;
  $('cftErr').hidden = false;
}

/** Use token: a standard token's address or the one typed in the address field. */
function useToken(address: string): void {
  void run(async (ctx) => {
    const op = startOp('Use a confidential token', [
      { title: 'Read the token', note: 'name, symbol and decimals from the chain; the contract must be of this build' },
      { title: 'Sign the token-key request', note: 'once per wallet and network' },
      { title: 'Read balances' },
      { title: 'Send the amounts to UmbraDB' },
    ]);
    ctx.current = op;
    await connect();
    const t = await cft!.use(address, op);
    await readBalances(op, 2, [t.address]);
    op.finish(`Using ${t.symbol}${cft!.registered ? '' : '. Register next'}. Show the steps`);
  }, 'cftErr');
}

$('fUseToken').addEventListener('submit', (e) => {
  e.preventDefault();
  useToken(input('cftAddr').value);
});

$('bRegister').onclick = () => run(async (ctx) => {
  const t = cft!.token!;
  const op = startOp(`Register with ${t.symbol}`, [
    { title: 'Register your token account', note: 'register: your account id and encryption key' },
    { title: 'Read balances' },
    { title: 'Send the amounts to UmbraDB' },
  ]);
  ctx.current = op;
  await cft!.register(op);
  await readBalances(op, 1, [t.address]);
  op.finish(`Registered with ${t.symbol}. Show the steps`);
}, 'cftErr');

$('fMint').addEventListener('submit', (e) => {
  e.preventDefault();
  $('cftErr').hidden = true;
  const t = cft!.token!;
  const amount = parseAmount(input('mintAmt').value, t.decimals);
  if (amount === undefined) return cftFail(t.decimals ? `Enter an amount above zero with at most ${t.decimals} decimals.` : 'Enter a whole amount above zero.');
  const to = input('mintTo').value;
  void run(async (ctx) => {
    const op = startOp(`Mint ${formatAmount(amount, t.decimals)} ${t.symbol}`, [
      { title: 'Mint', note: 'mint: it arrives as the recipient\'s incoming amount' },
      { title: 'Read balances' },
      { title: 'Send the amounts to UmbraDB' },
    ]);
    ctx.current = op;
    await cft!.mint(amount, to, op);
    await readBalances(op, 1, [t.address]);
    op.finish(`Minted ${formatAmount(amount, t.decimals)} ${t.symbol}. Show the steps`);
  }, 'cftErr');
});

$('bNetwork').onclick = () => run(async (ctx) => {
  const umbra = umbraDb();
  if (!umbra) throw new PageError('Set UmbraDB in Config first.');
  const op = startOp('Add the UmbraDB network to the wallet', [{ title: 'Wallet adds the custom network', note: rpcShown }]);
  ctx.current = op;
  op.state(0, 'signing', 'asking');
  await umbra.addNetwork(wallet());
  networkAdded = true;
  op.done(0, 'added');
  drawTable();
  op.finish('Network added. Show the steps');
}, 'actErr');

$('bWatch').onclick = () => run(async (ctx) => {
  const umbra = umbraDb();
  if (!umbra) throw new PageError('Set UmbraDB in Config first.');
  const op = startOp('Watch the private tokens in the wallet', [{ title: 'Switch the wallet to the UmbraDB network' }, { title: 'Watch each token' }]);
  ctx.current = op;
  op.state(0, 'signing', 'asking');
  let n = 0;
  const tokens = await umbra.watchTokens(wallet(), session!.evm, (t) => {
    if (n === 0) op.done(0, 'switched');
    n += 1;
    op.note(1, `${t.symbol} · ${t.address}`);
    op.state(1, 'signing', `${n} watched`);
  });
  if (n === 0) op.done(0, 'switched');
  op.done(1, `${tokens.length} watched`);
  watched = tokens.length > 0;
  drawTable();
  if ($<HTMLDetailsElement>('watchManual').open) void drawWatchList();
  op.finish('Tokens watched. Show the steps');
}, 'actErr');

$('watchManual').addEventListener('toggle', () => {
  if ($<HTMLDetailsElement>('watchManual').open) void drawWatchList();
});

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
