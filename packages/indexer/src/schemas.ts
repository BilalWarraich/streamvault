/**
 * JSON Schemas for every API response. Fastify uses them twice: to generate the
 * OpenAPI document served at /openapi.json, and to serialize responses (faster
 * than JSON.stringify, and fields not listed here are never sent).
 */
const uintString = { type: "string", pattern: "^[0-9]+$", description: "Unsigned integer as a decimal string (may exceed 2^53)" } as const;
const address = { type: "string", pattern: "^0x[0-9a-f]{40}$", description: "Lower-case hex address" } as const;
const nullableString = { type: ["string", "null"] } as const;

export const errorSchema = {
  type: "object",
  properties: { error: { type: "string" } },
  required: ["error"],
} as const;

export const streamSchema = {
  type: "object",
  properties: {
    id: uintString,
    sender: address,
    recipient: address,
    token: address,
    tokenSymbol: { ...nullableString, description: "From the token's symbol(); null if it has none" },
    tokenDecimals: { type: ["integer", "null"], description: "From the token's decimals(); null if it has none" },
    deposited: { ...uintString, description: "Locked amount in smallest units; after a cancel, frozen at what had streamed" },
    withdrawn: uintString,
    streamed: { ...uintString, description: "Unlocked so far, at the chain's latest block time or ?at=" },
    withdrawable: uintString,
    formatted: {
      type: ["object", "null"],
      description: "The four amounts scaled by tokenDecimals; null when decimals are unknown",
      properties: { deposited: { type: "string" }, withdrawn: { type: "string" }, streamed: { type: "string" }, withdrawable: { type: "string" } },
    },
    startTime: { type: "integer", description: "Unix seconds" },
    cliffTime: { type: "integer", description: "Unix seconds" },
    endTime: { type: "integer", description: "Unix seconds" },
    cancelable: { type: "boolean" },
    canceled: { type: "boolean" },
    status: { type: "string", enum: ["pending", "streaming", "settled", "canceled", "depleted"] },
    createdBlock: { type: "integer" },
    createdTx: { type: "string" },
    updatedBlock: { type: "integer" },
  },
  required: ["id", "sender", "recipient", "token", "deposited", "withdrawn", "streamed", "withdrawable", "status"],
} as const;

export const streamListSchema = {
  type: "object",
  properties: {
    data: { type: "array", items: streamSchema },
    next: { ...nullableString, description: "Pass as ?after= for the next page; null on the last page" },
  },
  required: ["data", "next"],
} as const;

export const eventListSchema = {
  type: "object",
  properties: {
    data: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["StreamCreated", "Withdrawn", "Canceled", "CancelabilityRenounced", "Transfer"] },
          blockNumber: { type: "integer" },
          logIndex: { type: "integer" },
          txHash: { type: "string" },
          args: { type: "object", additionalProperties: true, description: "Decoded event arguments; numbers as strings" },
        },
        required: ["kind", "blockNumber", "logIndex", "txHash", "args"],
      },
    },
  },
  required: ["data"],
} as const;

export const healthSchema = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["ok", "degraded"] },
    chainId: { type: "string" },
    contract: { type: "string" },
    indexedBlock: { type: "integer" },
    chainHead: { type: "integer" },
    lag: { type: ["integer", "null"] },
  },
  required: ["status"],
} as const;

export const incomingSchema = {
  type: "object",
  properties: {
    address,
    at: { type: "integer", description: "Unix seconds the totals were computed at" },
    tokens: {
      type: "array",
      items: {
        type: "object",
        properties: {
          token: address,
          symbol: nullableString,
          decimals: { type: ["integer", "null"] },
          streams: { type: "integer" },
          deposited: uintString,
          withdrawn: uintString,
          withdrawable: uintString,
          withdrawableFormatted: nullableString,
        },
        required: ["token", "streams", "deposited", "withdrawn", "withdrawable"],
      },
    },
  },
  required: ["address", "at", "tokens"],
} as const;

const sseDescription =
  "Server-Sent Events (text/event-stream). Frames: `hello` {indexedBlock} on connect; `event` with id `block:logIndex` " +
  "and the decoded event; `reorg` {ancestor, depth, streams} when events were rolled back. Comment lines keep the connection alive.";

export const sseResponse = {
  200: { description: sseDescription, content: { "text/event-stream": { schema: { type: "string" } } } },
} as const;
