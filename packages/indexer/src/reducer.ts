import { ZeroAddress } from "ethers";

export type EventKind = "StreamCreated" | "Withdrawn" | "Canceled" | "CancelabilityRenounced" | "Transfer";

/** A decoded, chain-ordered event. Numeric args are bigints. */
export interface StreamEvent {
  kind: EventKind;
  streamId: bigint;
  blockNumber: number;
  logIndex: number;
  txHash: string;
  args: Record<string, string | bigint | boolean>;
}

export interface StreamState {
  id: bigint;
  sender: string;
  recipient: string;
  token: string;
  deposited: bigint;
  withdrawn: bigint;
  startTime: bigint;
  cliffTime: bigint;
  endTime: bigint;
  cancelable: boolean;
  canceled: boolean;
  burned: boolean;
  createdBlock: number;
  createdTx: string;
  updatedBlock: number;
}

const lower = (v: unknown) => String(v).toLowerCase();

/**
 * Pure fold step. Deterministic and side-effect free, so the read model can be
 * rebuilt from the event log at any time (after a reorg, or from scratch).
 * Mirrors the contract's state transitions exactly.
 */
export function applyEvent(state: StreamState | undefined, e: StreamEvent): StreamState | undefined {
  switch (e.kind) {
    case "StreamCreated":
      return {
        id: e.streamId,
        sender: lower(e.args.sender),
        recipient: lower(e.args.recipient),
        token: lower(e.args.token),
        deposited: BigInt(e.args.amount as bigint),
        withdrawn: 0n,
        startTime: BigInt(e.args.startTime as bigint),
        cliffTime: BigInt(e.args.cliffTime as bigint),
        endTime: BigInt(e.args.endTime as bigint),
        cancelable: Boolean(e.args.cancelable),
        canceled: false,
        burned: false,
        createdBlock: e.blockNumber,
        createdTx: e.txHash,
        updatedBlock: e.blockNumber,
      };
    case "Transfer": {
      // The mint Transfer is emitted before StreamCreated in the same tx; ignore it.
      if (lower(e.args.from) === ZeroAddress) return state;
      if (!state) throw new Error(`Transfer for unknown stream ${e.streamId}`);
      const to = lower(e.args.to);
      return to === ZeroAddress
        ? { ...state, burned: true, updatedBlock: e.blockNumber }
        : { ...state, recipient: to, updatedBlock: e.blockNumber };
    }
    case "Withdrawn":
      if (!state) throw new Error(`Withdrawn for unknown stream ${e.streamId}`);
      return { ...state, withdrawn: state.withdrawn + BigInt(e.args.amount as bigint), updatedBlock: e.blockNumber };
    case "Canceled":
      if (!state) throw new Error(`Canceled for unknown stream ${e.streamId}`);
      // The contract freezes deposited at the streamed amount.
      return {
        ...state,
        deposited: state.deposited - BigInt(e.args.senderRefund as bigint),
        canceled: true,
        cancelable: false,
        updatedBlock: e.blockNumber,
      };
    case "CancelabilityRenounced":
      if (!state) throw new Error(`CancelabilityRenounced for unknown stream ${e.streamId}`);
      return { ...state, cancelable: false, updatedBlock: e.blockNumber };
  }
}

export function fold(events: StreamEvent[]): StreamState | undefined {
  return events.reduce<StreamState | undefined>(applyEvent, undefined);
}
