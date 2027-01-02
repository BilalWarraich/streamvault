/**
 * Writes the OpenAPI document to docs/openapi.json. The spec only depends on
 * route schemas, so no database or chain is needed. CI checks the committed
 * file is up to date (test/unit/openapi.test.ts).
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { generateSpec } from "../test/support/spec.js";

const out = fileURLToPath(new URL("../../../docs/openapi.json", import.meta.url));
writeFileSync(out, JSON.stringify(await generateSpec(), null, 2) + "\n");
console.log(`wrote ${out}`);
