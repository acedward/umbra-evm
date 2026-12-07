// Read-only, on Preprod: the page restores an existing Passport account through its host and Blockfrost's Preprod
// indexer, keeps it across a reload without a new signature, and asks the wallet for Add network and Watch tokens
// against the mock UmbraDB. Nothing is proved or submitted. The page's indexer requests are held to five a second.
//
// Runs only with E2E_PREPROD=1 and:
//   E2E_ACCOUNT            the account's contract address (64 hex)
//   E2E_EVM_KEY_FILE       a file holding the hex secp256k1 key of a device of that account (read by the test only)
//   PAGE_HOST_SECRETS_ENV_FILE  the env file the host reads PAGE_HOST_BLOCKFROST_PROJECT_ID from
//   E2E_SECRETS_ENV_FILE   (optional) mnemonics and project ids that must never appear in what the page sends or stores
//   E2E_EVIDENCE_FILE      (optional) where the request counts are written as JSON

import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { after, before, test } from 'node:test';

import { startMock, type RunningMock } from '../../../mock-umbradb/src/http.ts';
import { StubWallet } from '../evm-stub.ts';
import {
  dumpStorage,
  hits,
  mostInWindow,
  opOutcome,
  openPage,
  paceIndexer,
  records,
  secretNeedles,
  sentText,
  startHost,
  upstreamStarts,
  type OpenPage,
  type RunningHost,
} from './harness.ts';

const enabled = process.env.E2E_PREPROD === '1';
const PER_SECOND = 5;

let host: RunningHost;
let mock: RunningMock;
before(async () => {
  if (!enabled) return;
  host = await startHost({ PAGE_HOST_SECRETS_ENV_FILE: required('PAGE_HOST_SECRETS_ENV_FILE') });
  mock = await startMock({ host: '127.0.0.1', port: 0, corsOrigin: '*', log: () => {}, now: Date.now });
});
after(async () => {
  if (!enabled) return;
  await host.close();
  await mock.close();
});

function required(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`set ${name}`);
  return v;
}

const counts = () => ({ http: host.host.counts.indexerHttp, ws: host.host.counts.indexerWs, failed: host.host.counts.indexerFailed });
const since = (a: ReturnType<typeof counts>) => {
  const b = counts();
  return { http: b.http - a.http, ws: b.ws - a.ws, failed: b.failed - a.failed };
};

/** The outcome of the operation titled `title`, once it has finished or stopped. */
async function outcomeOf(o: OpenPage, title: string, timeout = 600_000) {
  await o.page.waitForFunction((t) => document.getElementById('opTitle')?.textContent === t, title, { timeout });
  return opOutcome(o.page, timeout);
}

test('restores an existing account read-only on Preprod; a reload asks for no signature; wallet actions only', { skip: !enabled && 'set E2E_PREPROD=1' }, async () => {
  const account = required('E2E_ACCOUNT').replace(/^0x/, '').toLowerCase();
  const keyHex = readFileSync(required('E2E_EVM_KEY_FILE'), 'utf8').trim().replace(/^0x/, '');
  const stub = new StubWallet(BigInt(`0x${keyHex}`));
  const started = Date.now();
  const o = await openPage(host.url, stub, { umbraUrl: mock.url });
  await paceIndexer(o.context, PER_SECOND);
  try {
    // Restore: two signatures, the account read through the host.
    const atRestore = counts();
    await o.page.click('#restoreBox summary');
    await o.page.fill('#restoreAddr', account);
    await o.page.click('#restore');
    const restored = await outcomeOf(o, 'Restoring your Midnight account');
    assert.equal(restored.state, 'done', restored.error);
    const restoreRequests = since(atRestore);
    assert.equal(stub.count('personal_sign'), 2);
    assert.equal(await o.page.textContent('#acct'), account);
    const rec = await records(o.page, stub.address);
    assert.equal((rec.account as { address: string }).address, account);
    const inboxReadable = (rec.account as { inboxReadable: boolean }).inboxReadable;

    // A reload: the account comes back from the browser's records with no new signature.
    const atReload = counts();
    await o.page.reload();
    await o.page.waitForSelector('body[data-ready="true"]');
    await o.page.waitForFunction((a) => document.getElementById('acct')?.textContent === a, account, { timeout: 300_000 });
    const reloadRequests = since(atReload);
    assert.equal(stub.count('personal_sign'), 2, 'no new privacy-key signature after the reload');
    assert.equal(stub.count('eth_signTypedData_v4'), 0);

    // UmbraDB knows a token for this wallet under the page's API key; Add network and Watch tokens ask the wallet only.
    const umbra = (await records(o.page, stub.address)).umbradb as { apiKey: string };
    const viewingKey = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
    const post = (path: string, body: unknown) =>
      fetch(`${mock.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => assert.ok(r.ok, path));
    await post('/registrations', ['passport-c20d05d', account, viewingKey, umbra.apiKey, stub.address]);
    await post('/mock/amounts', { kind: 'passport-c20d05d', contractAddress: account, viewingKey, tokens: [{ tokenType: '1a'.repeat(32), amount: '5', name: 'Shielded 1a1a1a1a', symbol: 'S1A1A1A', decimals: 0 }] });
    const before = stub.calls.length;
    await o.page.click('#bNetwork');
    assert.equal((await outcomeOf(o, 'Add the UmbraDB network to the wallet')).state, 'done');
    await o.page.click('#bWatch');
    assert.equal((await outcomeOf(o, 'Watch the private tokens in the wallet')).state, 'done');
    assert.deepEqual(stub.calls.slice(before).map((c) => c.method), ['wallet_addEthereumChain', 'wallet_switchEthereumChain', 'wallet_watchAsset']);
    assert.equal(stub.count('eth_sendTransaction'), 0);

    // Nothing secret reached the browser, its storage, the Activity log or the host's log.
    const needles = [...secretNeedles(), new RegExp(keyHex, 'i')];
    assert.equal(hits(needles, sentText(o)), 0, 'none in what the browser sent');
    assert.equal(hits(needles, await dumpStorage(o.page)), 0, 'none in the browser storage');
    assert.equal(hits(needles, (await o.page.textContent('#entries')) ?? ''), 0, 'none in the Activity log');
    assert.equal(hits(needles, host.log.join('\n')), 0, 'none in the host log');
    assert.equal(o.requests.filter((r) => /project_id/i.test(r.url)).length, 0);
    assert.deepEqual(o.consoleErrors, []);

    const starts = upstreamStarts(host);
    const most = mostInWindow(starts);
    assert.ok(most <= PER_SECOND, `at most ${PER_SECOND} indexer requests in any second (saw ${most})`);
    const evidence = {
      test: 'page restores a Preprod account read-only through its host',
      date: new Date(started).toISOString(),
      seconds: Math.round((Date.now() - started) / 1000),
      inboxReadable,
      signatures: { personal_sign: stub.count('personal_sign'), eth_signTypedData_v4: stub.count('eth_signTypedData_v4') },
      walletActions: stub.calls.slice(before).map((c) => c.method),
      indexerRequests: { restore: restoreRequests, reload: reloadRequests, total: counts() },
      mostIndexerRequestsInOneSecond: most,
      secretHits: 0,
    };
    if (process.env.E2E_EVIDENCE_FILE) writeFileSync(process.env.E2E_EVIDENCE_FILE, `${JSON.stringify(evidence, null, 2)}\n`);
  } finally {
    await o.close();
  }
});
