// The page's cards, as the owner's mock draws them: the running operation's steps, the balances table, and the
// Receive addresses.

import { logMark } from './log.ts';
import type { Holding, Op } from './passport.ts';
import { short, tokenName, tokenSymbol } from './passport.ts';

export const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;

export interface Step {
  title: string;
  note?: string;
}

export interface RunningOp extends Op {
  finish(summary: string): void;
  fail(message: string, dockerLine?: string): void;
}

/** Shows the operation card with its steps; the returned handle moves them. */
export function startOp(title: string, labels: Step[]): RunningOp {
  logMark(title);
  $('op').hidden = false;
  $('op').classList.add('running');
  $('opTitle').textContent = title;
  $('opState').textContent = 'running';
  $('opState').className = 'op-state';
  $<HTMLDetailsElement>('opDetails').open = true;
  $('opSummary').textContent = 'Steps';
  $('barFill').style.width = '0';
  $('steps').innerHTML = '';
  $('opErr').hidden = true;
  $('opDocker').hidden = true;
  const items = labels.map((l, i) => {
    const li = document.createElement('li');
    li.innerHTML = '<span class="n"></span><span><span class="t"></span><small></small></span><span class="state">waiting</span>';
    li.querySelector('.n')!.textContent = String(i + 1).padStart(2, '0');
    li.querySelector('.t')!.textContent = l.title;
    li.querySelector('small')!.textContent = l.note ?? '';
    $('steps').appendChild(li);
    return li;
  });
  const finished = new Set<number>();
  let headline: string | undefined;
  const progress = () => {
    $('barFill').style.width = `${(finished.size / labels.length) * 100}%`;
    $('opState').textContent = headline ?? `${finished.size} of ${labels.length}`;
  };
  const stateEl = (i: number) => items[i]!.querySelector('.state')!;
  return {
    state(i, cls, text) {
      stateEl(i).className = `state ${cls}`;
      stateEl(i).textContent = text;
      items[i]!.scrollIntoView({ block: 'nearest' });
    },
    note(i, text) {
      items[i]!.querySelector('small')!.textContent = text;
    },
    part(i, k, n) {
      $('barFill').style.width = `${((finished.size + k / n) / labels.length) * 100}%`;
      stateEl(i).className = 'state sent';
      stateEl(i).textContent = `${k} of ${n}`;
    },
    done(i, text = 'done') {
      stateEl(i).className = 'state done';
      stateEl(i).textContent = text;
      finished.add(i);
      progress();
    },
    skip(i, text) {
      stateEl(i).className = 'state';
      stateEl(i).textContent = text;
      finished.add(i);
      progress();
    },
    headline(text) {
      headline = text;
      progress();
    },
    finish(summary) {
      $('op').classList.remove('running');
      $('opState').textContent = 'done';
      $('opState').className = 'op-state done';
      $('opSummary').textContent = summary;
      $<HTMLDetailsElement>('opDetails').open = false;
      $('barFill').style.width = '100%';
    },
    fail(message, dockerLine) {
      $('op').classList.remove('running');
      $('opState').textContent = 'stopped';
      $('opState').className = 'op-state';
      for (const [i, li] of items.entries()) {
        const s = li.querySelector('.state')!;
        if (!finished.has(i) && s.textContent !== 'waiting') {
          s.className = 'state failed';
          s.textContent = 'stopped';
        }
      }
      $('opErr').textContent = message;
      $('opErr').hidden = false;
      if (dockerLine) {
        $('opDockerLine').textContent = dockerLine;
        $('opDocker').hidden = false;
      }
    },
  };
}

const TICK = '<span class="tick" role="img" aria-label="Shielded"><svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M3.2 8.4l3 3 6.6-7" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>';

/** The balances table: one row per token type the account holds. */
export function drawBalances(holdings: Holding[], opts: { busy: boolean; watched: boolean; inboxReadable: boolean; onSend: (h: Holding) => void; changed?: string[] }): void {
  $('rows').innerHTML = '';
  if (!opts.inboxReadable) {
    $('rows').innerHTML = '<tr><td colspan="5"><small>This account\'s inbox key was not made from your wallet, so this page cannot read what it holds.</small></td></tr>';
    return;
  }
  if (holdings.length === 0) {
    $('rows').innerHTML = '<tr><td colspan="5"><small>No coins yet. Press Receive to see where to send them.</small></td></tr>';
    return;
  }
  for (const h of holdings) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td><b></b><small></small></td><td>Passport account</td><td class="shd"></td><td class="amt"></td><td class="do"></td>';
    const [nameCell, , shieldCell, amountCell, actionCell] = Array.from(tr.children) as HTMLElement[];
    nameCell!.querySelector('b')!.textContent = tokenSymbol(h.colorHex);
    const unspent = h.coins.filter((c) => !c.spent);
    const waiting = unspent.filter((c) => c.mtIndex === undefined).length;
    nameCell!.querySelector('small')!.textContent =
      `${tokenName(h.colorHex)} · ${short(h.colorHex)} · ${unspent.length} ${unspent.length === 1 ? 'coin' : 'coins'}` +
      `${waiting ? ` (${waiting} not yet spendable)` : ''}${opts.watched ? ' · in wallet' : ''}`;
    shieldCell!.innerHTML = TICK;
    amountCell!.textContent = h.balance.toString();
    if (opts.changed?.includes(h.colorHex)) amountCell!.classList.add('flash');
    const send = document.createElement('button');
    send.className = 'act';
    send.type = 'button';
    send.textContent = 'Send';
    send.disabled = opts.busy || h.balance === 0n;
    send.onclick = () => opts.onSend(h);
    actionCell!.appendChild(send);
    $('rows').appendChild(tr);
  }
}

export interface ReceiveItem {
  color: string;
  title: string;
  value: string;
  hint: string;
}

export function drawReceive(items: ReceiveItem[]): void {
  $('addrs').innerHTML = '';
  for (const item of items) {
    const d = document.createElement('div');
    d.className = 'addr';
    d.innerHTML = '<b><i></i><span></span></b><div class="btns"></div><code></code><span class="hint"></span>';
    d.querySelector<HTMLElement>('b i')!.style.background = item.color;
    d.querySelector('b span')!.textContent = item.title;
    d.querySelector('code')!.textContent = item.value;
    d.querySelector('.hint')!.textContent = item.hint;
    d.querySelector('.btns')!.appendChild(copyButton(item.value));
    $('addrs').appendChild(d);
  }
}

export function copyButton(text: string | (() => string)): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = 'ghost';
  b.type = 'button';
  b.textContent = 'Copy';
  b.onclick = () =>
    navigator.clipboard.writeText(typeof text === 'string' ? text : text()).then(
      () => {
        b.textContent = 'Copied';
      },
      () => {
        b.textContent = 'Select and copy';
      },
    );
  return b;
}
