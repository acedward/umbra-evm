// A prover key's download from the page's host, counted as it arrives, for the activity log and the proof's step.

import type { LogEntry } from './log.ts';

/** What the running operation is told: a download began, and it ended (either way). */
export interface DownloadHooks {
  started?(): void;
  ended?(): void;
}

const mib = (bytes: number): string => (bytes / 2 ** 20).toFixed(0);

/** How often the progress of a download is shown, in milliseconds. */
export const PROGRESS_EVERY_MS = 500;

/**
 * Fetches one prover key with `fetchOnce` and returns its response with the body counted as it arrives. `entry` shows
 * "N / T MiB · R MiB/s" after its elapsed time (at most every PROGRESS_EVERY_MS; the fraction fills the line at the
 * top of the page) and is marked done only after the last byte, with the MiB and the seconds; an error, a cut body
 * or a cancelled read fails it. `started` runs before the request and `ended` once the download has ended either way.
 */
export async function countedDownload(
  fetchOnce: () => Promise<Response>,
  entry: LogEntry,
  hooks: DownloadHooks = {},
  now: () => number = () => performance.now(),
): Promise<Response> {
  const begun = now();
  let ended = false;
  const end = (): void => {
    if (ended) return;
    ended = true;
    hooks.ended?.();
  };
  const fail = (message: string): void => {
    entry.fail(message);
    end();
  };
  hooks.started?.();
  let res: Response;
  try {
    res = await fetchOnce();
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
    throw e;
  }
  if (!res.ok || res.body === null) {
    if (res.ok) {
      entry.done(`${res.status} · no body`);
      end();
    } else fail(`${res.status} ${res.statusText}`);
    return res;
  }
  // A compressed body has another length than its Content-Length: its total is then unknown.
  const length = Number(res.headers.get('content-length'));
  const total = res.headers.get('content-encoding') === null && Number.isSafeInteger(length) && length > 0 ? length : undefined;
  const reader = res.body.getReader();
  let received = 0;
  let shownAt = -Infinity;
  const progress = (): void => {
    const t = now();
    if (t - shownAt < PROGRESS_EVERY_MS) return;
    shownAt = t;
    const seconds = (t - begun) / 1000;
    const rate = seconds > 0 && received > 0 ? ` · ${(received / 2 ** 20 / seconds).toFixed(1)} MiB/s` : '';
    entry.progress(`${mib(received)}${total === undefined ? '' : ` / ${mib(total)}`} MiB${rate}`, total === undefined ? undefined : received / total);
  };
  progress();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (e) {
        fail(e instanceof Error ? e.message : String(e));
        controller.error(e);
        return;
      }
      if (chunk.done) {
        if (total !== undefined && received !== total) {
          const message = `the download ended after ${received} of ${total} bytes`;
          fail(message);
          controller.error(new Error(message));
          return;
        }
        entry.done(`${res.status} · ${mib(received)} MiB in ${((now() - begun) / 1000).toFixed(1)} s`);
        end();
        controller.close();
        return;
      }
      received += chunk.value.byteLength;
      progress();
      controller.enqueue(chunk.value);
    },
    cancel(reason) {
      fail('the download was cancelled');
      return reader.cancel(reason);
    },
    // Read from the network only when the provider reads: the count is what has arrived, not a chunk ahead of it.
  }, { highWaterMark: 0 });
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
}
