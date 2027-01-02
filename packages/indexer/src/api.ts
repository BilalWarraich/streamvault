import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { JsonRpcProvider } from "ethers";
import * as db from "./db.js";
import type { Indexer } from "./indexer.js";
import { statusOf, streamedAmount, withdrawableAmount } from "./math.js";
import type { StreamEvent, StreamState } from "./reducer.js";
import { formatAmount, type TokenMetadata } from "./tokens.js";
import { serializeEvent, sseFrame } from "./live.js";
import * as schemas from "./schemas.js";

const ADDRESS = "^0x[0-9a-fA-F]{40}$";
const UINT = "^[0-9]{1,78}$";

export interface ApiDeps {
  pool: db.Db;
  provider: JsonRpcProvider;
  indexer: Indexer;
  logger?: boolean;
  /** Interval of SSE keep-alive comments, so proxies don't close idle streams. */
  heartbeatMs?: number;
}

/** JSON can't carry bigints; amounts go out as decimal strings, like most chain APIs. */
function present(s: StreamState, now: bigint, token?: TokenMetadata) {
  const decimals = token?.decimals ?? null;
  const amounts = {
    deposited: s.deposited,
    withdrawn: s.withdrawn,
    streamed: streamedAmount(s, now),
    withdrawable: withdrawableAmount(s, now),
  };
  return {
    id: s.id.toString(),
    sender: s.sender,
    recipient: s.recipient,
    token: s.token,
    tokenSymbol: token?.symbol ?? null,
    tokenDecimals: decimals,
    deposited: amounts.deposited.toString(),
    withdrawn: amounts.withdrawn.toString(),
    streamed: amounts.streamed.toString(),
    withdrawable: amounts.withdrawable.toString(),
    // Same amounts scaled by the token's decimals; null when decimals are unknown.
    formatted:
      decimals === null
        ? null
        : Object.fromEntries(Object.entries(amounts).map(([k, v]) => [k, formatAmount(v, decimals)])),
    startTime: Number(s.startTime),
    cliffTime: Number(s.cliffTime),
    endTime: Number(s.endTime),
    cancelable: s.cancelable,
    canceled: s.canceled,
    status: statusOf(s, now),
    createdBlock: s.createdBlock,
    createdTx: s.createdTx,
    updatedBlock: s.updatedBlock,
  };
}

export function buildApi({ pool, provider, indexer, logger = false, heartbeatMs = 15_000 }: ApiDeps): FastifyInstance {
  const root = Fastify({ logger });

  // The spec is generated from the route schemas below, so it cannot drift.
  root.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "StreamVault indexer API",
        version: "1.0.0",
        description: "Read model of StreamVault payment streams, indexed from the chain. Amounts are decimal strings in the token's smallest unit.",
      },
      tags: [
        { name: "streams", description: "Streams and their history" },
        { name: "accounts", description: "Per-address totals" },
        { name: "live", description: "Server-Sent Events" },
        { name: "ops", description: "Health and metrics" },
      ],
    },
  });
  root.register(swaggerUi, { routePrefix: "/docs" });
  root.get("/openapi.json", { schema: { hide: true } }, async () => root.swagger());

  // Routes live in a child plugin so the swagger plugin has loaded (and hooked
  // route registration) before any of them is declared.
  root.register(async (app) => {
    /**
     * Server-Sent Events: one long-lived response per client, fed from the
     * indexer's in-process bus. `streamId` narrows events to one stream. Clients
     * that miss messages (disconnects) re-sync with the normal GET endpoints;
     * each frame carries `blockNumber:logIndex` as its id for that purpose.
     */
    const openStreams = new Set<() => void>();
    // preClose runs before the server stops accepting and waiting on connections,
    // so open streams are ended instead of holding shutdown open.
    app.addHook("preClose", async () => {
      for (const close of [...openStreams]) close();
    });

    const openStream = (req: FastifyRequest, reply: FastifyReply, streamId?: bigint) => {
      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.write(sseFrame("hello", { indexedBlock: indexer.metrics.lastBlock }));

      const onEvents = (evs: StreamEvent[]) => {
        for (const e of evs) {
          if (streamId === undefined || e.streamId === streamId) res.write(sseFrame("event", serializeEvent(e), `${e.blockNumber}:${e.logIndex}`));
        }
      };
      const onReorg = (r: { ancestor: number; depth: number; streams: bigint[] }) => {
        if (streamId !== undefined && !r.streams.includes(streamId)) return;
        const streams = r.streams.map(String);
        res.write(sseFrame("reorg", { ancestor: r.ancestor, depth: r.depth, streams }));
      };
      const beat = setInterval(() => res.write(": keep-alive\n\n"), heartbeatMs);
      indexer.live.on("events", onEvents);
      indexer.live.on("reorg", onReorg);
      const close = () => {
        if (!openStreams.delete(close)) return;
        clearInterval(beat);
        indexer.live.off("events", onEvents);
        indexer.live.off("reorg", onReorg);
        res.end();
      };
      openStreams.add(close);
      req.raw.on("close", close);
    };

    /**
     * "Now" for amount calculations is the chain's latest block timestamp, not the
     * wall clock: that is what the contract would use, and on a local chain with
     * time travel the two can differ by months. Clients may pin it with ?at=.
     */
    const chainNow = async (at?: string): Promise<bigint> => {
      if (at) return BigInt(at);
      const b = await provider.getBlock("latest");
      return BigInt(b!.timestamp);
    };

    app.get(
      "/health",
      { schema: { tags: ["ops"], summary: "Indexer progress and lag", response: { 200: schemas.healthSchema, 503: schemas.healthSchema } } },
      async (_req, reply) => {
      const st = await db.getState(pool);
      const head = await provider.getBlockNumber().catch(() => -1);
      const ok = !!st && head >= 0;
      return reply.code(ok ? 200 : 503).send({
        status: ok ? "ok" : "degraded",
        chainId: st?.chainId.toString(),
        contract: st?.contract,
        indexedBlock: st?.lastBlock,
        chainHead: head,
        lag: st && head >= 0 ? head - st.lastBlock : null,
      });
      },
    );

    app.get(
      "/metrics",
      {
        schema: {
          tags: ["ops"],
          summary: "Prometheus metrics",
          response: { 200: { description: "Prometheus text format", content: { "text/plain": { schema: { type: "string" } } } } },
        },
      },
      async (_req, reply) => {
      const m = indexer.metrics;
      const lines = [
        "# TYPE streamvault_indexed_block gauge", `streamvault_indexed_block ${m.lastBlock}`,
        "# TYPE streamvault_chain_head gauge", `streamvault_chain_head ${m.chainHead}`,
        "# TYPE streamvault_events_total counter", `streamvault_events_total ${m.events}`,
        "# TYPE streamvault_batches_total counter", `streamvault_batches_total ${m.batches}`,
        "# TYPE streamvault_reorgs_total counter", `streamvault_reorgs_total ${m.reorgs}`,
      ];
      return reply.type("text/plain; version=0.0.4").send(lines.join("\n") + "\n");
      },
    );

    app.get<{ Querystring: { sender?: string; recipient?: string; token?: string; limit?: number; after?: string; at?: string } }>(
      "/streams",
      {
        schema: {
          tags: ["streams"],
          summary: "List streams, keyset-paginated by id",
          response: { 200: schemas.streamListSchema },
          querystring: {
            type: "object",
            additionalProperties: false,
            properties: {
              sender: { type: "string", pattern: ADDRESS },
              recipient: { type: "string", pattern: ADDRESS },
              token: { type: "string", pattern: ADDRESS },
              limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
              after: { type: "string", pattern: UINT },
              at: { type: "string", pattern: UINT },
            },
          },
        },
      },
      async (req) => {
        const { limit = 50, after, at, ...filter } = req.query;
        const rows = await db.listStreams(pool, { ...filter, limit, afterId: after ? BigInt(after) : undefined });
        const now = await chainNow(at);
        const tokens = await db.getTokens(pool, rows.map((r) => r.token));
        const last = rows.at(-1);
        return {
          data: rows.map((s) => present(s, now, tokens.get(s.token))),
          next: rows.length === limit && last ? last.id.toString() : null,
        };
      },
    );

    app.get<{ Params: { id: string }; Querystring: { at?: string } }>(
      "/streams/:id",
      {
        schema: {
          tags: ["streams"],
          summary: "One stream with amounts computed at chain time",
          response: { 200: schemas.streamSchema, 404: schemas.errorSchema },
          params: { type: "object", properties: { id: { type: "string", pattern: UINT } }, required: ["id"] },
          querystring: { type: "object", properties: { at: { type: "string", pattern: UINT } } },
        },
      },
      async (req, reply) => {
        const s = await db.getStream(pool, BigInt(req.params.id));
        if (!s) return reply.code(404).send({ error: "stream not found" });
        const tokens = await db.getTokens(pool, [s.token]);
        return present(s, await chainNow(req.query.at), tokens.get(s.token));
      },
    );

    app.get<{ Params: { id: string } }>(
      "/streams/:id/events",
      {
        schema: {
          tags: ["streams"],
          summary: "A stream's event history in chain order",
          response: { 200: schemas.eventListSchema },
          params: { type: "object", properties: { id: { type: "string", pattern: UINT } }, required: ["id"] },
        },
      },
      async (req) => {
        const evs = await db.eventsForStream(pool, BigInt(req.params.id));
        return {
          data: evs.map((e) => ({ kind: e.kind, blockNumber: e.blockNumber, logIndex: e.logIndex, txHash: e.txHash, args: e.args })),
        };
      },
    );

    app.get(
      "/events/live",
      { schema: { tags: ["live"], summary: "Every committed event, live", response: schemas.sseResponse } },
      async (req, reply) => openStream(req, reply),
    );

    app.get<{ Params: { id: string } }>(
      "/streams/:id/live",
      {
        schema: {
          tags: ["live"],
          summary: "One stream's events, live",
          response: schemas.sseResponse,
          params: { type: "object", properties: { id: { type: "string", pattern: UINT } }, required: ["id"] },
        },
      },
      async (req, reply) => {
        openStream(req, reply, BigInt(req.params.id));
      },
    );

    /** Per-token totals for everything an address is currently receiving. */
    app.get<{ Params: { address: string }; Querystring: { at?: string } }>(
      "/accounts/:address/incoming",
      {
        schema: {
          tags: ["accounts"],
          summary: "Per-token totals of everything an address receives",
          response: { 200: schemas.incomingSchema },
          params: { type: "object", properties: { address: { type: "string", pattern: ADDRESS } }, required: ["address"] },
          querystring: { type: "object", properties: { at: { type: "string", pattern: UINT } } },
        },
      },
      async (req) => {
        const now = await chainNow(req.query.at);
        const totals = new Map<string, { streams: number; deposited: bigint; withdrawn: bigint; withdrawable: bigint }>();
        let after: bigint | undefined;
        for (;;) {
          const page = await db.listStreams(pool, { recipient: req.params.address, limit: 500, afterId: after });
          for (const s of page) {
            const t = totals.get(s.token) ?? { streams: 0, deposited: 0n, withdrawn: 0n, withdrawable: 0n };
            t.streams++;
            t.deposited += s.deposited;
            t.withdrawn += s.withdrawn;
            t.withdrawable += withdrawableAmount(s, now);
            totals.set(s.token, t);
          }
          if (page.length < 500) break;
          after = page.at(-1)!.id;
        }
        const meta = await db.getTokens(pool, [...totals.keys()]);
        return {
          address: req.params.address.toLowerCase(),
          at: Number(now),
          tokens: [...totals].map(([token, t]) => {
            const m = meta.get(token);
            const decimals = m?.decimals ?? null;
            return {
              token,
              symbol: m?.symbol ?? null,
              decimals,
              streams: t.streams,
              deposited: t.deposited.toString(),
              withdrawn: t.withdrawn.toString(),
              withdrawable: t.withdrawable.toString(),
              withdrawableFormatted: formatAmount(t.withdrawable, decimals),
            };
          }),
        };
      },
    );

  });

  return root;
}
