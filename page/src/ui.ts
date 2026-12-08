// The page's cards: the running operation's steps, the balances table, and the Receive addresses; and the short
// form of a long value, with its tooltip and copy button. A button that cannot be used for its own reason keeps it
// through the busy lock; a disabled button says why in its tooltip.

import { logMark } from './log.ts';
import type { Holding, Op } from './passport.ts';
import { shorten } from './short.ts';
import { tokenSymbol } from './token-names.ts';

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

/** A confidential token's row (a token the account is registered for), as the page shows it. */
export interface TokenRow {
  name: string;
  /** The token's contract address, shown 4...4. */
  address: string;
  /** The spendable amount, as shown. */
  amount: string;
  /** The incoming amount line under it, if any. */
  incoming?: string;
  changed: boolean;
  canSend: boolean;
  canClaim: boolean;
  onSend(): void;
  onClaim(): void;
}

/** The tooltip of a button disabled by the busy lock. */
export const BUSY_WHY = 'Another operation is running; its steps are shown above.';

/** Disables `b` while it is blocked or the page is busy, with the reason in its tooltip. */
function applyState(b: HTMLButtonElement): void {
  const blocked = b.dataset.blocked === 'true';
  const busy = document.body.dataset.busy === 'true';
  b.disabled = blocked || busy;
  b.title = blocked ? (b.dataset.why ?? '') : busy ? BUSY_WHY : '';
}

/**
 * Marks whether `b` cannot be used whatever the page is doing (a Send with nothing to send, Connect once connected),
 * and why. The busy lock (`setBusy`) leaves such a button disabled when the operation ends.
 */
export function block(b: HTMLButtonElement, blocked: boolean, why = ''): void {
  b.dataset.blocked = String(blocked);
  b.dataset.why = why;
  applyState(b);
}

/** The busy lock: every button under the `roots` selector is disabled while `on`, then back to its own state. */
export function setBusy(roots: string, on: boolean): void {
  document.body.dataset.busy = String(on);
  for (const b of document.querySelectorAll<HTMLButtonElement>(roots)) {
    // A copy button copies a value already shown: it stays usable.
    if (!b.classList.contains('copy')) applyState(b);
  }
}

/** A button of the page's `act` style, disabled while the page is busy or when `why` gives a reason. */
export function actionButton(text: string, onclick: () => void, why?: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = 'act';
  b.type = 'button';
  b.textContent = text;
  b.onclick = onclick;
  block(b, why !== undefined, why);
  return b;
}

/**
 * A Passport account row's Token and Coins cells: the token's symbol over its id as first 4 and last 4 (the full id in
 * the tooltip), and the number of unspent coins, of which `waiting` are not spendable yet.
 */
export function holdingCells(h: Holding): { name: string; id: string; coins: string; waiting: number } {
  const unspent = h.coins.filter((c) => !c.spent);
  return { name: tokenSymbol(h.colorHex), id: shorten(h.colorHex, 4), coins: String(unspent.length), waiting: unspent.filter((c) => c.mtIndex === undefined).length };
}

function messageRow(text: string): void {
  const tr = document.createElement('tr');
  tr.innerHTML = '<td colspan="6"><small></small></td>';
  tr.querySelector('small')!.textContent = text;
  $('rows').appendChild(tr);
}

/**
 * The balances table: one row per token type the Passport account holds (`holdings`, undefined without an account),
 * then one row per confidential token the account is registered for (`tokens`).
 */
export function drawBalances(holdings: Holding[] | undefined, opts: { inboxReadable: boolean; onSend: (h: Holding) => void; changed?: string[]; tokens: TokenRow[] }): void {
  $('rows').innerHTML = '';
  if (holdings && !opts.inboxReadable) messageRow('This account\'s inbox key was not made from your wallet, so this page cannot read what it holds.');
  else if (holdings && holdings.length === 0) messageRow('No coins yet. Press Receive to see where to send them.');
  else if (!holdings && opts.tokens.length === 0) messageRow('No token yet: Register for use in the Confidential token card.');
  for (const h of opts.inboxReadable ? holdings ?? [] : []) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td class="tok"><b></b></td><td>Passport account</td><td class="shd"></td><td class="amt"></td><td class="coins"></td><td class="do"></td>';
    const [nameCell, , shieldCell, amountCell, coinsCell, actionCell] = Array.from(tr.children) as HTMLElement[];
    const cells = holdingCells(h);
    nameCell!.querySelector('b')!.textContent = cells.name;
    nameCell!.appendChild(shortValue(h.colorHex, 4));
    coinsCell!.textContent = cells.coins;
    if (cells.waiting) {
      const note = document.createElement('small');
      note.textContent = `${cells.waiting} not yet spendable`;
      coinsCell!.appendChild(note);
    }
    shieldCell!.innerHTML = TICK;
    amountCell!.textContent = h.balance.toString();
    if (opts.changed?.includes(h.colorHex)) amountCell!.classList.add('flash');
    actionCell!.appendChild(actionButton('Send', () => opts.onSend(h), h.balance === 0n ? 'Nothing to send.' : undefined));
    $('rows').appendChild(tr);
  }
  for (const t of opts.tokens) {
    const tr = document.createElement('tr');
    tr.className = 'cft';
    tr.dataset.address = t.address;
    tr.innerHTML = '<td class="tok"><b></b></td><td>Confidential token account</td><td class="shd"></td><td class="amt"><span class="v"></span><small></small></td><td class="coins">—</td><td class="do"></td>';
    const [nameCell, , shieldCell, amountCell, , actionCell] = Array.from(tr.children) as HTMLElement[];
    nameCell!.querySelector('b')!.textContent = t.name;
    nameCell!.appendChild(shortValue(t.address, 4));
    shieldCell!.innerHTML = TICK;
    amountCell!.querySelector('.v')!.textContent = t.amount;
    amountCell!.querySelector('small')!.textContent = t.incoming ?? '';
    if (t.changed) amountCell!.classList.add('flash');
    if (t.canClaim) actionCell!.appendChild(actionButton('Claim', t.onClaim));
    actionCell!.appendChild(actionButton('Send', t.onSend, t.canSend ? undefined : t.canClaim ? 'Nothing spendable yet: Claim the incoming amount first.' : 'Nothing spendable to send.'));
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
    d.innerHTML = '<b><i></i><span></span></b><span class="hint"></span>';
    d.querySelector<HTMLElement>('b i')!.style.background = item.color;
    d.querySelector('b span')!.textContent = item.title;
    d.querySelector('.hint')!.textContent = item.hint;
    d.insertBefore(shortValue(item.value), d.querySelector('.hint'));
    $('addrs').appendChild(d);
  }
}

export function copyButton(text: string | (() => string), className = 'ghost'): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = className;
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

/**
 * A long value in short form (`keep` characters each side, see short.ts), with the full value in its tooltip and in
 * `data-full`, and a copy button that copies the full value.
 */
export function shortValue(value: string, keep = 6): HTMLSpanElement {
  const span = copyValue(shorten(value, keep), value);
  span.dataset.full = value;
  span.querySelector('code')!.title = value;
  return span;
}

/** `shown`, with a copy button that copies `copied` (the same text, or a value not shown in full). */
export function copyValue(shown: string, copied: string = shown): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = 'short';
  const code = document.createElement('code');
  code.textContent = shown;
  span.append(code, copyButton(copied, 'copy'));
  return span;
}

/** Shows `value` in element `id` in short form, or `text` when there is no value. */
export function showShort(id: string, value: string | undefined, text = ''): void {
  if (value) $(id).replaceChildren(shortValue(value));
  else $(id).textContent = text;
}
