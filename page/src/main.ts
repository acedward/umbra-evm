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
import { injectedProvider, type Eip1193 } from './eip1193.ts';
import { logMark, setupLog } from './log.ts';
import { CREATION_TXS, PageError, Session, short, tokenName, tokenSymbol, type DeploymentRecord, type Holding } from './passport.ts';
import { loadSettings, proofServerCommand, relayToken, saveSettings, setRelayToken, type Settings } from './settings.ts';
import { $, copyButton, drawBalances, drawReceive, startOp, type RunningOp } from './ui.ts';
import { UmbraDb } from './umbradb.ts';

let settings: Settings = loadSettings();
let session: Session | undefined;
let busy = false;
let watched = false;
let networkAdded = false;

const input = (id: string) => $<HTMLInputElement>(id);

// ── Config ─────────────────────────────────────────────────────────────────

function showSettings(): void {
  input('cfgProof').value = settings.proofServer;
  input('cfgRelay').value = settings.relayUrl;
  input('cfgUmbra').value = settings.umbraUrl;
  input('cfgNetwork').value = settings.networkId;
  input('cfgToken').value = relayToken() ?? '';
  $('dockerLine').textContent = proofServerCommand(settings.proofServer);
}

$('fConfig').addEventListener('submit', (e) => {
  e.preventDefault();
  try {
    const next = saveSettings({
      proofServer: input('cfgProof').value,
      relayUrl: input('cfgRelay').value,
      umbraUrl: input('cfgUmbra').value,
      networkId: input('cfgNetwork').value,
    });
    setRelayToken(input('cfgToken').value);
    const reconnect = session !== undefined && JSON.stringify(next) !== JSON.stringify(settings);
    settings = next;
    showSettings();
    $('cfgMsg').textContent = reconnect ? 'Saved. Reloading to use the new settings…' : 'Saved.';
    if (reconnect) setTimeout(() => location.reload(), 600);
  } catch (err) {
    $('cfgMsg').textContent = err instanceof Error ? err.message : String(err);
  }
});
$('dockerCopy').replaceWith(Object.assign(copyButton(() => $('dockerLine').textContent ?? ''), { id: 'dockerCopy' }));
$('opDockerCopy').replaceWith(Object.assign(copyButton(() => $('opDockerLine').textContent ?? ''), { id: 'opDockerCopy' }));

// ── Busy lock ──────────────────────────────────────────────────────────────

function lock(on: boolean): void {
  busy = on;
  for (const b of document.querySelectorAll<HTMLButtonElement>('#start button, #balances button, #sendCard button, #evmCard button, #connect')) b.disabled = on;
  if (!on && session) $<HTMLButtonElement>('connect').disabled = true;
}

/** Runs one operation; its error goes on the operation card (or `fallback` when there is none). */
async function run(work: (op: { current?: RunningOp }) => Promise<void>, fallback = 'startErr'): Promise<void> {
  if (busy) return;
  for (const id of ['startErr', 'actErr']) $(id).hidden = true;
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

async function connect(): Promise<Session> {
  if (session) return session;
  const provider = wallet();
  session = await Session.open(provider, settings);
  provider.on?.('accountsChanged', () => location.reload());
  $('who').textContent = short(session.evm);
  $('who').hidden = false;
  $('connect').textContent = 'Connected';
  if (session.account) await showAccount();
  else await showEarlierAttempt();
  return session;
}

async function showEarlierAttempt(): Promise<void> {
  const d = await session?.deployment();
  if (!d || d.state === 'done') return;
  $('startErr').textContent = earlierText(d);
  $('startErr').hidden = false;
}

function earlierText(d: DeploymentRecord): string {
  const where = d.address ? ` (contract ${short(d.address)})` : '';
  const why = d.error ? `: ${d.error}` : '';
  return `An earlier attempt stopped after ${d.submitted.length} of ${CREATION_TXS} transactions${where}${why}. Create account deploys a new account; the earlier one is left as it is.`;
}

async function showAccount(changed: string[] = []): Promise<void> {
  const s = session!;
  $('start').hidden = true;
  $('balances').hidden = false;
  $('evmCard').hidden = false;
  $('acct').textContent = s.record!.address;
  $('evm').textContent = s.evm;
  const umbra = umbraDb();
  $('rpc').textContent = umbra ? umbra.rpcUrl(await umbra.apiKey()) : 'set UmbraDB in Config';
  drawTable(changed);
  const pending = await s.pendingChange();
  $('changeNotice').hidden = !pending;
  if (pending) $('changeText').textContent = `A change coin of ${pending.value} ${tokenSymbol(pending.colorHex)} is not recorded in your account's inbox yet. Until it is, it cannot be spent.`;
}

function drawTable(changed: string[] = []): void {
  if (!session) return;
  drawBalances(session.holdings, { busy, watched, inboxReadable: session.record?.inboxReadable ?? true, onSend: openSend, changed });
  $('netStatus').textContent = !networkAdded
    ? 'Add the UmbraDB network to your wallet, then watch your private tokens there.'
    : watched ? 'Your wallet has the network and shows these tokens.' : 'The network is in your wallet. Watch the tokens to see their balances there.';
}

function umbraDb(): UmbraDb | undefined {
  return settings.umbraUrl && session ? new UmbraDb(settings.umbraUrl, session.store) : undefined;
}

/** Reads the holdings from the chain and, with UmbraDB set, posts them there (step `i`, and `i + 1` for UmbraDB). */
async function readBalances(op: RunningOp, i: number, changed: string[] = []): Promise<void> {
  const s = session!;
  op.state(i, 'reading', 'reading');
  const holdings = await s.readHoldings();
  op.note(i, `${holdings.length} token ${holdings.length === 1 ? 'type' : 'types'}, ${holdings.reduce((n, h) => n + h.coins.filter((c) => !c.spent).length, 0)} unspent coins`);
  op.done(i, 'read');
  const umbra = umbraDb();
  if (!umbra || !s.record?.inboxReadable) op.skip(i + 1, umbra ? 'inbox not readable' : 'no UmbraDB set');
  else {
    op.state(i + 1, 'reading', 'sending');
    await umbra.register(s.record.address, bytesToHex(s.enc!.secretKey), s.evm);
    await umbra.postAmounts(s.record.address, bytesToHex(s.enc!.secretKey), holdings.map((h: Holding) => ({
      tokenType: h.colorHex, amount: h.balance.toString(), name: tokenName(h.colorHex), symbol: tokenSymbol(h.colorHex), decimals: 0,
    })));
    op.done(i + 1, 'sent');
  }
  await showAccount(changed);
}

// ── Operations ─────────────────────────────────────────────────────────────

$('connect').onclick = () => run(async () => {
  await connect();
});

$('create').onclick = () => run(async (ctx) => {
  const op = startOp('Creating your Midnight account', [
    { title: 'Connect the EVM wallet' },
    { title: 'Sign the privacy-key request, twice', note: 'both signatures must be identical' },
    { title: 'Deploy the contract', note: `transaction 1 of ${CREATION_TXS}: deposits and the wallet's first circuits` },
    { title: 'Add verifier keys, then retire the maintenance authority', note: `transactions 2 to ${CREATION_TXS - 1}` },
    { title: 'Activate your wallet as the first device', note: 'activate_initial_device_with_evm_k256' },
    { title: 'Read balances' },
    { title: 'Register your account and tokens with UmbraDB' },
  ]);
  ctx.current = op;
  op.state(0, 'signing', 'asking');
  const s = await connect();
  op.note(0, s.evm);
  op.done(0, 'connected');
  if (s.account) {
    for (let i = 1; i <= 4; i++) op.skip(i, 'already created');
    await readBalances(op, 5);
    op.finish('This wallet already has an account. Show the steps');
    return;
  }
  const earlier = await s.deployment();
  if (earlier && earlier.state !== 'done') logMark(earlierText(earlier));
  const { address } = await s.create(op);
  op.headline(`${CREATION_TXS} of ${CREATION_TXS} transactions`);
  await readBalances(op, 5);
  op.finish(`Account ${short(address)} deployed: ${CREATION_TXS} transactions accepted. Show the steps`);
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

// Send: the form for the token whose Send was pressed.
let sending: Holding | undefined;
function openSend(h: Holding): void {
  sending = h;
  $('actErr').hidden = true;
  $('receiveCard').hidden = true;
  const largest = h.coins.filter((c) => !c.spent && c.mtIndex !== undefined).reduce((m, c) => (BigInt(c.value) > m ? BigInt(c.value) : m), 0n);
  $('sendTitle').textContent = `Send ${tokenSymbol(h.colorHex)}`;
  $('sendHint').textContent = `You can send up to ${largest} ${tokenSymbol(h.colorHex)} in one payment (one coin pays). Your EVM wallet approves the payment, and a second request keeps the change; the relay pays the fee.`;
  input('sendTo').value = '';
  input('sendAmt').value = '';
  $('sendCard').hidden = false;
  $('sendCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  input('sendAmt').focus();
}
$('sendCancel').onclick = () => {
  $('sendCard').hidden = true;
};
$('fSend').addEventListener('submit', (e) => {
  e.preventDefault();
  const h = sending;
  if (!h || !session) return;
  const text = input('sendAmt').value.trim();
  const to = input('sendTo').value.trim();
  const fail = (m: string) => {
    $('actErr').textContent = m;
    $('actErr').hidden = false;
  };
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
  drawReceive([
    { color: 'var(--sky)', title: 'Passport account address', value: s.record!.address, hint: 'For shielded tokens. The sender deposits into your Passport account (deposit_shielded).' },
    { color: 'var(--sun)', title: 'Account encryption key', value: s.enc ? bytesToHex(s.enc.publicKey) : '', hint: 'The sender seals the deposit\'s inbox entry to this key, so only this page (and the viewing key you give UmbraDB) can read it.' },
    { color: 'var(--lime)', title: 'EVM wallet', value: s.evm, hint: 'Controls your account and shows your balances. It does not receive Midnight tokens.' },
  ]);
  $('sendCard').hidden = true;
  $('receiveCard').hidden = false;
  $('receiveCard').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
};
$('receiveClose').onclick = () => {
  $('receiveCard').hidden = true;
};

$('bNetwork').onclick = () => run(async (ctx) => {
  const umbra = umbraDb();
  if (!umbra) throw new PageError('Set UmbraDB in Config first.');
  const op = startOp('Add the UmbraDB network to the wallet', [{ title: 'Wallet adds the custom network', note: $('rpc').textContent ?? '' }]);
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
  op.finish('Tokens watched. Show the steps');
}, 'actErr');

// ── Start ──────────────────────────────────────────────────────────────────

setupLog();
showSettings();
// A wallet that already allowed this page is connected at once (no prompt): the stored account then shows.
const provider = injectedProvider();
if (provider) {
  void provider.request({ method: 'eth_accounts' }).then((accounts) => {
    if (Array.isArray(accounts) && accounts.length > 0) void run(async () => {
      await connect();
    });
  }, () => {});
}
// Every module above has loaded (the ledger's WASM included).
document.body.dataset.ready = 'true';
