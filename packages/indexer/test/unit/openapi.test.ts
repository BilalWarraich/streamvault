import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { generateSpec } from "../support/spec.js";

const committed = JSON.parse(readFileSync(new URL("../../../../docs/openapi.json", import.meta.url), "utf8"));

test("docs/openapi.json is up to date (run `npm run openapi -w packages/indexer`)", async () => {
  assert.deepEqual(committed, await generateSpec());
});

test("every route is documented with a tag, a summary and a 200 response", async () => {
  const spec = await generateSpec();
  const paths = Object.keys(spec.paths).sort();
  assert.deepEqual(paths, [
    "/accounts/{address}/incoming",
    "/events/live",
    "/health",
    "/metrics",
    "/streams",
    "/streams/{id}",
    "/streams/{id}/events",
    "/streams/{id}/live",
  ]);
  for (const p of paths) {
    const op = spec.paths[p].get;
    assert.ok(op.tags?.length, `${p} has no tag`);
    assert.ok(op.summary, `${p} has no summary`);
    assert.ok(op.responses?.["200"], `${p} has no 200 response`);
  }
  assert.ok(spec.paths["/streams/{id}"].get.responses["404"], "404 documented");
});
