// The page's cards: the running operation's steps, the balances table, and the Receive addresses. A button that
// cannot be used for its own reason keeps it through the busy lock.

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

/** The confidential token's row, as the page shows it. */
export interface TokenRow {
  symbol: string;
  detail: string;
  /** The spendable amount, as shown. */
  amount: string;
  /** The incoming amount line under it, if any. */
  incoming?: string;
  changed: boolean;
  /** Whether Send is shown (a registered account), and whether it can send now. */
  sendShown: boolean;
  canSend: boolean;
  canClaim: boolean;
  onSend(): void;
  onClaim(): void;
}

/**
 * Marks whether `b` cannot be used whatever the page is doing (a Send with nothing to send, Connect once connected).
 * The busy lock (`setBusy`) leaves such a button disabled when the operation ends.
 */
export function block(b: HTMLButtonElement, blocked: boolean): void {
  b.dataset.blocked = String(blocked);
  b.disabled = blocked || document.body.dataset.busy === 'true';
}

/** The busy lock: every button under the `roots` selector is disabled while `on`, then back to its own state. */
export function setBusy(roots: string, on: boolean): void {
  document.body.dataset.busy = String(on);
  for (const b of document.querySelectorAll<HTMLButtonElement>(roots)) b.disabled = on || b.dataset.blocked === 'true';
}

function actionButton(text: string, busy: boolean, blocked: boolean, onclick: () => void): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = 'act';
  b.type = 'button';
  b.textContent = text;
  b.dataset.blocked = String(blocked);
  b.disabled = busy || blocked;
  b.onclick = onclick;
  return b;
}

function messageRow(text: string): void {
  const tr = document.createElement('tr');
  tr.innerHTML = '<td colspan="5"><small></small></td>';
  tr.querySelector('small')!.textContent = text;
  $('rows').appendChild(tr);
}

/**
 * The balances table: one row per token type the Passport account holds (`holdings`, undefined without an account),
 * then the confidential token's row.
 */
export function drawBalances(holdings: Holding[] | undefined, opts: { busy: boolean; watched: boolean; inboxReadable: boolean; onSend: (h: Holding) => void; changed?: string[]; token?: TokenRow }): void {
  $('rows').innerHTML = '';
  if (holdings && !opts.inboxReadable) messageRow('This account\'s inbox key was not made from your wallet, so this page cannot read what it holds.');
  else if (holdings && holdings.length === 0) messageRow('No coins yet. Press Receive to see where to send them.');
  for (const h of opts.inboxReadable ? holdings ?? [] : []) {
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
    actionCell!.appendChild(actionButton('Send', opts.busy, h.balance === 0n, () => opts.onSend(h)));
    $('rows').appendChild(tr);
  }
  const t = opts.token;
  if (!t) return;
  const tr = document.createElement('tr');
  tr.className = 'cft';
  tr.innerHTML = '<td><b></b><small></small></td><td>Confidential token account</td><td class="shd"></td><td class="amt"><span class="v"></span><small></small></td><td class="do"></td>';
  const [nameCell, , shieldCell, amountCell, actionCell] = Array.from(tr.children) as HTMLElement[];
  nameCell!.querySelector('b')!.textContent = t.symbol;
  nameCell!.querySelector('small')!.textContent = t.detail;
  shieldCell!.innerHTML = TICK;
  amountCell!.querySelector('.v')!.textContent = t.amount;
  amountCell!.querySelector('small')!.textContent = t.incoming ?? '';
  if (t.changed) amountCell!.classList.add('flash');
  if (t.canClaim) actionCell!.appendChild(actionButton('Claim', opts.busy, false, t.onClaim));
  if (t.sendShown) actionCell!.appendChild(actionButton('Send', opts.busy, !t.canSend, t.onSend));
  $('rows').appendChild(tr);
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
