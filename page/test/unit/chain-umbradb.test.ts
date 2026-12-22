// The page's chain reads from UmbraDB, against a stand-in transport: a contract's deployment (null for one UmbraDB
// knows no deploy of), and the scan of a contract's Zswap coins: the heights its state was recorded at, page by page,
// each of those blocks' outputs and inputs owned by the contract (another contract's and users' left out), and a later
// scan that asks only for the blocks above the last one read.

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import { contractDeploy, emptyScan, scanContractZswap } from '../../src/chain.ts';
import { hostTransport, UmbraError, useUmbraTransport, type UmbraReply, type UmbraRequest } from '../../src/umbradb-check.ts';

const ADDRESS = 'ab'.repeat(32);
const OTHER = `0x${'cd'.repeat(32)}`;
const h32 = (b: string) => `0x${b.repeat(32)}`;
const reply = (status: number, body: unknown): UmbraReply => ({ status, text: JSON.stringify(body) });

/** A transport that records each GET (path and query) and answers with `answer`. */
function recording(answer: (path: string, q: Record<string, string>) => UmbraReply) {
  const calls: string[] = [];
  useUmbraTransport(async (req: UmbraRequest) => {
    assert.equal(req.method, 'GET');
    if (req.method !== 'GET') throw new Error('not a GET');
    const q = Object.fromEntries(req.query);
    calls.push(`${req.path}?${new URLSearchParams(req.query)}`);
    return answer(req.path, q);
  });
  return calls;
}

afterEach(() => useUmbraTransport(hostTransport));

test('a deployment: its height and transaction; null for an address UmbraDB knows no deploy of; other refusals thrown', async () => {
  const calls = recording((_p, q) => q.address === `0x${ADDRESS}`
    ? reply(200, { deploy: { height: '3746837', blockHash: h32('01'), blockTime: '2026-12-07T15:43:12Z', txIndex: 0, txHash: h32('02'), outcome: 'success', segment: 0 } })
    : q.address === OTHER
      ? reply(404, { error: { code: 'contract-not-found', message: 'no applied deploy at or below the committed height created the contract' } })
      : reply(503, { error: { code: 'no-committed-height', message: 'not yet' } }));
  assert.deepEqual(await contractDeploy(ADDRESS.toUpperCase()), { height: 3746837, txHash: h32('02') });
  assert.equal(await contractDeploy(OTHER), null);
  await assert.rejects(contractDeploy('ef'.repeat(32)), (e: Error) => e instanceof UmbraError && e.code === 'no-committed-height');
  assert.deepEqual(calls, [`/contracts/deploy?address=0x${ADDRESS}`, `/contracts/deploy?address=${OTHER}`, `/contracts/deploy?address=0x${'ef'.repeat(32)}`]);
});

/** The stand-in chain: the contract's state heights, and two blocks with Zswap outputs and inputs. */
const STATES = ['100', '105', '107'];
const BLOCKS: Record<string, unknown> = {
  '100': { height: '100', transactions: [{ hash: h32('a0'), txIndex: 0 }], zswap: { outputs: [], inputs: [] } },
  '105': {
    height: '105',
    transactions: [{ hash: h32('a1'), txIndex: 0 }, { hash: h32('a2'), txIndex: 1 }],
    zswap: {
      outputs: [
        { txIndex: 0, commitment: h32('11'), treeIndex: '7000', contract: null },
        { txIndex: 1, commitment: h32('12'), treeIndex: '7001', contract: `0x${ADDRESS}` },
        { txIndex: 1, commitment: h32('13'), treeIndex: '7002', contract: OTHER },
      ],
      inputs: [{ txIndex: 1, nullifier: h32('21'), contract: OTHER }],
    },
  },
  '107': {
    height: '107',
    transactions: [{ hash: h32('a3'), txIndex: 0 }],
    zswap: {
      outputs: [{ txIndex: 0, commitment: h32('14'), treeIndex: '7010', contract: `0x${ADDRESS}` }],
      inputs: [{ txIndex: 0, nullifier: h32('22'), contract: `0x${ADDRESS}` }, { txIndex: 0, nullifier: h32('23'), contract: null }],
    },
  },
};

/** UmbraDB's answers: state heights above `since`, two to a page; one block per height. */
function chain(committed: string) {
  return (path: string, q: Record<string, string>): UmbraReply => {
    if (path === '/contracts/states') {
      const above = STATES.filter((h) => Number(h) > Number(q.since ?? q.cursor!.split(':')[0]) && Number(h) <= Number(committed));
      const at = q.cursor ? Number(q.cursor.split(':')[1]) : 0;
      const rows = above.slice(at, at + 2);
      const more = at + 2 < above.length;
      return reply(200, { height: committed, hash: h32('ff'), states: rows.map((h) => ({ height: h, blockHash: h32('fe'), stateKey: h32('fd') })), nextCursor: more ? `${q.since ?? q.cursor!.split(':')[0]}:${at + 2}` : null });
    }
    if (path === '/chain/blocks') {
      assert.equal(q.from, q.to, 'one block at a time');
      assert.equal(q.include, 'zswap');
      return reply(200, { from: q.from, to: q.to, next: null, blocks: [BLOCKS[q.from!]] });
    }
    return reply(404, { error: { code: 'not-found', message: path } });
  };
}

test('a scan keeps the contract\'s outputs (with their transaction) and nullifiers from the blocks its state was recorded at', async () => {
  const calls = recording(chain('106'));
  const first = await scanContractZswap(ADDRESS, emptyScan(100));
  assert.deepEqual(first, { height: 106, outputs: { ['12'.repeat(32)]: { mtIndex: '7001', txHash: 'a2'.repeat(32) } }, nullifiers: [] });
  assert.deepEqual(calls, [
    `/contracts/states?address=0x${ADDRESS}&since=99&limit=1000`,
    '/chain/blocks?from=100&to=100&include=zswap',
    '/chain/blocks?from=105&to=105&include=zswap',
  ]);

  // UmbraDB has gone on: the next scan asks for the heights above the last one read, and adds to what it kept.
  const later = recording(chain('110'));
  const second = await scanContractZswap(ADDRESS, first);
  assert.deepEqual(later, [`/contracts/states?address=0x${ADDRESS}&since=106&limit=1000`, '/chain/blocks?from=107&to=107&include=zswap']);
  assert.equal(second.height, 110);
  assert.deepEqual(second.outputs, {
    ['12'.repeat(32)]: { mtIndex: '7001', txHash: 'a2'.repeat(32) },
    ['14'.repeat(32)]: { mtIndex: '7010', txHash: 'a3'.repeat(32) },
  });
  assert.deepEqual(second.nullifiers, ['22'.repeat(32)], 'only the contract\'s own spends');
});

test('state heights come a page at a time: the later pages by cursor, the read height from the first page', async () => {
  const calls = recording(chain('110'));
  const scan = await scanContractZswap(ADDRESS, emptyScan(0));
  assert.deepEqual(calls.filter((c) => c.startsWith('/contracts/states')), [
    `/contracts/states?address=0x${ADDRESS}&since=0&limit=1000`,
    `/contracts/states?address=0x${ADDRESS}&cursor=0%3A2&limit=1000`,
  ]);
  assert.equal(calls.filter((c) => c.startsWith('/chain/blocks')).length, 3);
  assert.equal(scan.height, 110);
  assert.deepEqual(Object.keys(scan.outputs).sort(), ['12'.repeat(32), '14'.repeat(32)]);
});

test('a scan with nothing new asks for no block and keeps what it had; a refusal is thrown', async () => {
  const prior = { height: 110, outputs: { ['12'.repeat(32)]: { mtIndex: '7001' } }, nullifiers: ['22'.repeat(32)] };
  const calls = recording(chain('110'));
  assert.deepEqual(await scanContractZswap(ADDRESS, prior), prior);
  assert.equal(calls.length, 1);
  recording(() => reply(500, { error: { code: 'internal-error', message: 'the module API could not answer the request' } }));
  await assert.rejects(scanContractZswap(ADDRESS, prior), (e: Error) => e instanceof UmbraError && e.code === 'internal-error');
});
