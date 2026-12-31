import { EventEmitter } from "node:events";
import type { StreamEvent } from "./reducer.js";

/** What the indexer announces after each committed step. */
export interface LiveMessages {
  /** Events committed in one batch, in chain order. */
  events: [StreamEvent[]];
  /** Everything above `ancestor` was rolled back; `streams` were re-folded. */
  reorg: [{ ancestor: number; depth: number; streams: bigint[] }];
}

/**
 * In-process fan-out from the indexer loop to API subscribers. Messages are
 * emitted only after the database transaction commits, so a client never hears
 * about an event that a crash could still lose.
 */
export class LiveBus extends EventEmitter<LiveMessages> {
  constructor() {
    super();
    // One listener per open SSE connection.
    this.setMaxListeners(0);
  }
}

/** JSON-safe view of an event (bigints as decimal strings). */
export function serializeEvent(e: StreamEvent) {
  return {
    kind: e.kind,
    streamId: e.streamId.toString(),
    blockNumber: e.blockNumber,
    logIndex: e.logIndex,
    txHash: e.txHash,
    args: Object.fromEntries(Object.entries(e.args).map(([k, v]) => [k, typeof v === "bigint" ? v.toString() : v])),
  };
}

/** One Server-Sent Events frame. `data` is JSON, so it never contains a raw newline. */
export function sseFrame(event: string, data: unknown, id?: string): string {
  return `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}
