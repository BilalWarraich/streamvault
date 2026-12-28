import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Interface } from "ethers";
import { vaultInterface } from "../../src/abi.js";

const artifact = new URL("../../../contracts/artifacts/contracts/StreamVault.sol/StreamVault.json", import.meta.url);

test("indexer event fragments match the compiled contract", { skip: !existsSync(artifact) && "compile contracts first" }, () => {
  const compiled = new Interface(JSON.parse(readFileSync(artifact, "utf8")).abi);
  vaultInterface.forEachEvent((ev) => {
    const real = compiled.getEvent(ev.name);
    assert.ok(real, `event ${ev.name} missing from contract`);
    assert.equal(ev.format("full"), real!.format("full"));
  });
});
