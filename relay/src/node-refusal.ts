// What the node said when it refused a transaction. The wallet SDK rejects a failed submission with its own error,
// whose `cause` chain ends at the node's answer: a JSON-RPC error from the node's transaction pool (`code` 1010,
// `message` "1010: Invalid Transaction: Custom error: 104", `data` "Custom error: 104"), or a refusal reported on the
// transaction's status stream (`TransactionInvalidError`, `TransactionUsurpedError`, …). `Effect.runPromise` wraps the
// chain in a FiberFailure, which keeps it under a registered symbol rather than in `cause`.

/** The node's answer to a refused transaction, as the relay returns it. */
export interface NodeRefusal {
  /** The JSON-RPC error code (1010: invalid transaction, 1012: temporarily banned, …), when the node sent one. */
  code?: number;
  message: string;
  /** The JSON-RPC error's `data` ("Custom error: 104"), when the node sent one. */
  data?: string;
  /** The wallet SDK's name for a refusal on the transaction's status stream, when that is how it came. */
  kind?: string;
}

const FIBER_FAILURE_CAUSE = Symbol.for('effect/Runtime/FiberFailure/Cause');
const STATUS_REFUSALS = new Set([
  'TransactionInvalidError',
  'TransactionUsurpedError',
  'TransactionDroppedError',
  'TransactionProgressError',
]);

function linksOf(value: object): unknown[] {
  const v = value as Record<string | symbol, unknown>;
  const out: unknown[] = [v[FIBER_FAILURE_CAUSE], v.cause, v.error, v.left, v.right];
  if (Array.isArray(v.errors)) out.push(...v.errors);
  return out;
}

/** Finds the node's answer in a rejected submission's error chain: the first JSON-RPC error (a numeric `code`) or
 *  status-stream refusal, searched breadth first. `undefined` when the chain holds neither. */
export function nodeRefusal(error: unknown): NodeRefusal | undefined {
  const seen = new Set<object>();
  const queue: unknown[] = [error];
  let statusRefusal: NodeRefusal | undefined;
  while (queue.length > 0 && seen.size < 64) {
    const next = queue.shift();
    if (next === null || typeof next !== 'object' || seen.has(next)) continue;
    seen.add(next);
    const e = next as { code?: unknown; message?: unknown; data?: unknown; _tag?: unknown };
    if (typeof e.code === 'number' && Number.isInteger(e.code)) {
      const refusal: NodeRefusal = { code: e.code, message: typeof e.message === 'string' ? e.message : String(e.code) };
      if (e.data !== undefined && e.data !== null) refusal.data = typeof e.data === 'string' ? e.data : JSON.stringify(e.data);
      return refusal;
    }
    if (statusRefusal === undefined && typeof e._tag === 'string' && STATUS_REFUSALS.has(e._tag)) {
      statusRefusal = { kind: e._tag, message: typeof e.message === 'string' ? e.message : e._tag };
    }
    queue.push(...linksOf(next));
  }
  return statusRefusal;
}

/** One line for the refusal: the JSON-RPC message (which carries its code), or the kind and message. */
export function refusalText(r: NodeRefusal): string {
  if (r.code !== undefined) return r.message.startsWith(`${r.code}`) ? r.message : `${r.code}: ${r.message}`;
  return r.kind ? `${r.kind}: ${r.message}` : r.message;
}
