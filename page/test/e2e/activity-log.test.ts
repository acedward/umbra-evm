// The Activity log in Chromium at its narrowest (300 px, the log column's minimum): every row is two lines, the time,
// the service and the result with its milliseconds, then the call with its URL; the call breaks only between words, or
// inside a word wider than the row after a "/" or a "_". The rows come from a create that stops before any deployment
// (wallet, relay and proof-server calls), plus rows built as the log builds them for the longest calls the page makes.

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';

import { StubWallet } from '../evm-stub.ts';
import { openPage, opOutcome, proofServerStandIn, relayStandIn, standIn, startHost, type RunningHost, type StandIn } from './harness.ts';

let indexer: StandIn;
let host: RunningHost;
before(async () => {
  indexer = await standIn((_req, res) => void res.writeHead(200, { 'content-type': 'application/json' }).end('{"data":{"contractAction":null}}'));
  host = await startHost({ PAGE_HOST_INDEXER_HTTP: `${indexer.url}/api/v0` });
});
after(async () => {
  await host.close();
  await indexer.close();
});

/** Rows with the longest calls and results the page writes, built as `logCall` builds a row. */
const LONG_ROWS: [string, string, string][] = [
  ['proof', 'POST 127.0.0.1:21001/prove · activate_initial_device_with_evm_k256', 'proved · 123456 ms'],
  ['proof', 'page host · GET keys/activate_initial_device_with_evm_k256.prover', '200 · 608 MiB · 1234 ms'],
  ['relay', 'POST 127.0.0.1:21002/submit', 'submitted · 12345 ms'],
  ['chain', 'indexer · contract actions (subscription)', '15 actions · 2345 ms'],
  ['umbra', 'POST 127.0.0.1:21003/registrations', 'ok · 12 ms'],
];

interface RowLayout {
  text: string;
  kind: string;
  /** Rendered lines of the call. */
  lines: number;
  /** Each place the call moves to a new line inside a word: the characters on either side. */
  insideWord: string[];
  /** The time, the chip and the result end above the call, and the result is one line. */
  firstLine: boolean;
  resultLines: number;
  /** Nothing in the row is wider than the row. */
  fits: boolean;
  wordBoxes: number;
  breakPoints: number;
}

test('at 300 px every row is two lines: time, service, result and ms; then the call with its URL, broken only between words', async () => {
  const relay = await relayStandIn();
  const prover = await proofServerStandIn();
  const o = await openPage(host.url, StubWallet.random('hedged'), { relayUrl: relay.url, proofServer: prover.url });
  try {
    await o.page.click('#create');
    assert.equal((await opOutcome(o.page)).state, 'stopped');
    await o.page.evaluate((rows) => {
      document.getElementById('shell')!.style.gridTemplateColumns = '300px 1fr';
      const box = document.getElementById('entries')!;
      for (const [kind, what, res] of rows) {
        const e = document.createElement('details');
        e.className = 'entry';
        e.innerHTML = `<summary><time>12:34:56</time><span class="chip k-${kind}">${kind}</span><span class="what"></span><span class="res ok"></span></summary><pre></pre>`;
        e.querySelector('.res')!.textContent = res;
        const el = e.querySelector('.what')!;
        what.split(' ').forEach((word, i) => {
          if (i > 0) el.append(' ');
          const w = document.createElement('span');
          w.className = 'w';
          word.split(/(?<=[/_])/).forEach((part, j) => {
            if (j > 0) w.append(document.createElement('wbr'));
            w.append(part);
          });
          el.append(w);
        });
        box.appendChild(e);
      }
    }, LONG_ROWS);
    assert.equal(await o.page.evaluate(() => document.querySelector('.log')!.getBoundingClientRect().width), 300);

    const rows: RowLayout[] = await o.page.evaluate(() => {
      const lineTops = (node: Node) => {
        const out: { ch: string; top: number | undefined }[] = [];
        const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode() as Text | null; n; n = walk.nextNode() as Text | null) {
          for (let i = 0; i < n.data.length; i++) {
            const r = document.createRange();
            r.setStart(n, i);
            r.setEnd(n, i + 1);
            out.push({ ch: n.data[i]!, top: r.getClientRects()[0]?.top });
          }
        }
        return out;
      };
      const countLines = (node: Node) => new Set(lineTops(node).filter((c) => c.ch !== ' ' && c.top !== undefined).map((c) => Math.round(c.top!))).size;
      return Array.from(document.querySelectorAll('#entries details.entry')).map((e) => {
        const s = e.querySelector('summary')!;
        const what = s.querySelector('.what')!;
        const top = what.getBoundingClientRect().top;
        let prev: { ch: string; top: number } | undefined;
        let space = false;
        let lines = 1;
        const insideWord: string[] = [];
        for (const c of lineTops(what)) {
          if (c.ch === ' ' || c.top === undefined) {
            space ||= c.ch === ' ';
            continue;
          }
          if (prev && Math.abs(c.top - prev.top) > 4) {
            lines += 1;
            if (!space && prev.ch !== '/' && prev.ch !== '_') insideWord.push(`${prev.ch}|${c.ch}`);
          }
          prev = { ch: c.ch, top: c.top };
          space = false;
        }
        const res = s.querySelector('.res')!;
        const above = ['time', '.chip', '.res'].every((q) => s.querySelector(q)!.getBoundingClientRect().bottom <= top + 1);
        const right = s.getBoundingClientRect().right;
        return {
          text: what.textContent ?? '',
          kind: s.querySelector('.chip')!.textContent ?? '',
          lines,
          insideWord,
          firstLine: above,
          resultLines: countLines(res),
          fits: s.scrollWidth <= s.clientWidth && Array.from(s.children).every((c) => c.getBoundingClientRect().right <= right + 0.5),
          wordBoxes: what.querySelectorAll('.w').length,
          breakPoints: what.querySelectorAll('wbr').length,
        };
      });
    });

    const real = rows.slice(0, rows.length - LONG_ROWS.length);
    for (const kind of ['proof', 'relay', 'wallet']) assert.ok(real.some((r) => r.kind === kind), `a ${kind} row from the create`);
    for (const r of rows) {
      assert.deepEqual(r.insideWord, [], `${r.text}: no break inside a word`);
      assert.ok(r.firstLine, `${r.text}: time, service and result on line 1, above the call`);
      assert.equal(r.resultLines, 1, `${r.text}: the result and its ms on one line`);
      assert.ok(r.fits, `${r.text}: nothing wider than the row`);
      assert.equal(r.wordBoxes, r.text.split(' ').length, `${r.text}: one box per word`);
    }
    for (const r of real.filter((x) => x.kind === 'relay' || x.kind === 'proof')) {
      assert.match(r.text, /^GET 127\.0\.0\.1:\d+\/(status|version)$/, 'the call keeps its method, host and port');
      assert.equal(r.breakPoints, 1, `${r.text}: a break point after its "/"`);
    }
    assert.ok(real.some((r) => r.text === 'eth_requestAccounts' && r.lines === 1), 'eth_requestAccounts whole on one line');
    const [prove, proverKey] = rows.slice(-LONG_ROWS.length);
    assert.equal(prove!.lines, 2, 'the circuit name moves whole to line 2 of the call');
    assert.ok(proverKey!.lines >= 2, 'a file name wider than the row breaks, after a "/" or a "_" only');
  } finally {
    await o.close();
    await relay.close();
    await prover.close();
  }
});
