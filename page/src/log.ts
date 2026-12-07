// The Activity log: every call the page makes to the EVM wallet, the proof server, the relay, the indexer and
// UmbraDB, with its request and result, for debugging. It never shows a secret: callers pass what may be shown.
// A row has two lines: the time, the service, the result and its milliseconds; then the call (method and URL, or the
// wallet method) over the whole row. Each word of the call stays whole on a line; only a word wider than the row by
// itself (a long URL or circuit name) breaks, after a "/" or a "_".
// A call still in flight reads "ongoing" with its elapsed time, ticking every second (a download adds its MiB and
// MiB/s), and the thin line at the top of the page moves while any call is in flight.

export type Kind = 'wallet' | 'proof' | 'relay' | 'chain' | 'umbra';

export interface LogEntry {
  /**
   * The call is still running: `text` follows its elapsed time (a download's MiB and MiB/s, for example); `fraction`
   * (0 to 1), when known, fills the line at the top of the page.
   */
  progress(text: string, fraction?: number): void;
  done(result: string, extra?: unknown): void;
  fail(message: string): void;
}

const $ = (id: string) => document.getElementById(id)!;
let calls = 0;

/** "12 s", "1 m 12 s": the elapsed time of a call in flight. */
export function elapsedText(ms: number): string {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} m ${s % 60} s`;
}

/** The calls in flight: their result element, start, progress text and fraction. */
interface Open {
  res: Element;
  started: number;
  text: string;
  fraction?: number;
}
const open = new Set<Open>();
let ticker: ReturnType<typeof setInterval> | undefined;

function showOpen(o: Open): void {
  o.res.textContent = `ongoing · ${elapsedText(performance.now() - o.started)}${o.text ? ` · ${o.text}` : ''}`;
}

/** The line at the top of the page: moving while a call is in flight, filled to a download's fraction when known. */
function drawBusyLine(): void {
  const line = document.getElementById('busyLine');
  if (!line) return;
  line.hidden = open.size === 0;
  const fractions = [...open].map((o) => o.fraction).filter((f): f is number => f !== undefined);
  const bar = line.firstElementChild as HTMLElement | null;
  line.classList.toggle('known', fractions.length > 0);
  if (bar) bar.style.width = fractions.length > 0 ? `${Math.round(Math.min(...fractions) * 1000) / 10}%` : '';
}

function opened(o: Open): void {
  open.add(o);
  showOpen(o);
  drawBusyLine();
  ticker ??= setInterval(() => {
    for (const x of open) showOpen(x);
  }, 1000);
}

function closed(o: Open): void {
  open.delete(o);
  if (open.size === 0 && ticker !== undefined) {
    clearInterval(ticker);
    ticker = undefined;
  }
  drawBusyLine();
}

/** JSON for the log: bigints as decimal text, byte arrays as short hex. */
export function show(value: unknown): string {
  return JSON.stringify(
    value,
    (_k, v) => {
      if (typeof v === 'bigint') return v.toString();
      if (v instanceof Uint8Array) {
        const h = Array.from(v, (b) => b.toString(16).padStart(2, '0')).join('');
        return h.length > 72 ? `${h.slice(0, 64)}… (${v.length} bytes)` : h;
      }
      return v;
    },
    2,
  );
}

function count(): void {
  $('logCount').textContent = `${calls} ${calls === 1 ? 'call' : 'calls'}`;
  $('railText').textContent = `Activity · ${calls}`;
}

/** The row's time: `HH:MM:SS` shown, with the milliseconds in its tooltip. */
function stamp(el: HTMLTimeElement): void {
  const now = new Date();
  el.textContent = now.toTimeString().slice(0, 8);
  el.dateTime = now.toISOString();
  el.title = `${el.textContent}.${String(now.getMilliseconds()).padStart(3, '0')}`;
}

const NO_LOG: LogEntry = { progress() {}, done() {}, fail() {} };

/** The call text: each word in its own box (kept whole on a line), with break points after its "/" and "_". */
function setCallText(el: Element, text: string): void {
  text.split(' ').forEach((word, i) => {
    if (i > 0) el.append(' ');
    const box = document.createElement('span');
    box.className = 'w';
    word.split(/(?<=[/_])/).forEach((part, j) => {
      if (j > 0) box.append(document.createElement('wbr'));
      box.append(part);
    });
    el.append(box);
  });
}

export function logCall(kind: Kind, what: string, request?: unknown): LogEntry {
  // Outside a page (the Node tests of the page's modules) there is no log to draw.
  if (typeof document === 'undefined') return NO_LOG;
  const e = document.createElement('details');
  e.className = 'entry';
  e.innerHTML = `<summary><time></time><span class="chip k-${kind}">${kind}</span><span class="what"></span><span class="res">…</span></summary><pre></pre>`;
  stamp(e.querySelector('time')!);
  setCallText(e.querySelector('.what')!, what);
  const pre = e.querySelector('pre')!;
  pre.textContent = request === undefined ? '' : show(request);
  const box = $('entries');
  box.appendChild(e);
  box.scrollTop = box.scrollHeight;
  calls += 1;
  count();
  const started = performance.now();
  const res = e.querySelector('.res')!;
  const o: Open = { res, started, text: '' };
  opened(o);
  return {
    progress(text, fraction) {
      if (!open.has(o)) return;
      o.text = text;
      o.fraction = fraction;
      showOpen(o);
      drawBusyLine();
    },
    done(result, extra) {
      closed(o);
      res.textContent = `${result} · ${Math.round(performance.now() - started)} ms`;
      res.className = 'res ok';
      if (extra !== undefined) pre.textContent += `${pre.textContent ? '\n' : ''}→ ${show(extra)}`;
    },
    fail(message) {
      closed(o);
      res.textContent = `failed · ${Math.round(performance.now() - started)} ms`;
      res.className = 'res bad';
      pre.textContent += `${pre.textContent ? '\n' : ''}✗ ${message}`;
    },
  };
}

/** Runs `work` as one logged call. */
export async function logged<T>(kind: Kind, what: string, request: unknown, work: () => Promise<T>, result: (v: T) => [string, unknown?] = () => ['ok']): Promise<T> {
  const entry = logCall(kind, what, request);
  try {
    const v = await work();
    const [text, extra] = result(v);
    entry.done(text, extra);
    return v;
  } catch (e) {
    entry.fail(e instanceof Error ? e.message : String(e));
    throw e;
  }
}

export function logMark(title: string): void {
  if (typeof document === 'undefined') return;
  const e = document.createElement('div');
  e.className = 'entry mark';
  e.innerHTML = '<summary><span class="what"></span></summary>';
  e.querySelector('.what')!.textContent = title;
  $('entries').appendChild(e);
}

export function setupLog(): void {
  const setCollapsed = (on: boolean) => {
    $('shell').classList.toggle('collapsed', on);
    $('collapse').setAttribute('aria-expanded', String(!on));
    try {
      localStorage.setItem('umbra-evm:log', on ? 'hidden' : 'shown');
    } catch {
      // Storage may be off; the log stays as it is.
    }
  };
  $('collapse').onclick = () => setCollapsed(true);
  $('expand').onclick = () => setCollapsed(false);
  $('clearLog').onclick = () => {
    $('entries').innerHTML = '';
    calls = 0;
    count();
  };
  try {
    if (localStorage.getItem('umbra-evm:log') === 'hidden') setCollapsed(true);
  } catch {
    // As above.
  }
}
