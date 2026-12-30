import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import { DAY, deployFixture, params } from "./helpers";

interface Metadata {
  name: string;
  description: string;
  image: string;
  attributes: { trait_type: string; value: string | number; display_type?: string }[];
}

function decode(uri: string): { meta: Metadata; svg: string } {
  const prefix = "data:application/json;base64,";
  expect(uri.startsWith(prefix)).to.equal(true);
  const meta = JSON.parse(Buffer.from(uri.slice(prefix.length), "base64").toString("utf8")) as Metadata;
  const imgPrefix = "data:image/svg+xml;base64,";
  expect(meta.image.startsWith(imgPrefix)).to.equal(true);
  const svg = Buffer.from(meta.image.slice(imgPrefix.length), "base64").toString("utf8");
  return { meta, svg };
}

const attr = (m: Metadata, key: string) => m.attributes.find((a) => a.trait_type === key)?.value;

describe("tokenURI", () => {
  async function streaming() {
    const f = await deployFixture();
    const p = await params({ recipient: f.recipient.address, token: await f.token.getAddress(), amount: 1_000n });
    await f.vault.connect(f.sender).create(p);
    return { ...f, p };
  }

  it("returns valid JSON with an SVG card and the stream's attributes", async () => {
    const { vault, token, p } = await loadFixture(streaming);
    const { meta, svg } = decode(await vault.tokenURI(1n));

    expect(meta.name).to.equal("StreamVault #1");
    expect(attr(meta, "Status")).to.equal("Pending");
    expect(attr(meta, "Token")).to.equal((await token.getAddress()).toLowerCase());
    expect(attr(meta, "Symbol")).to.equal("mUSDC");
    expect(attr(meta, "Deposited")).to.equal(1000);
    expect(attr(meta, "End time")).to.equal(Number(p.endTime));
    expect(svg).to.match(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    expect(svg).to.contain("0% streamed");
  });

  it("tracks progress and status over the stream's life", async () => {
    const { vault, recipient, p } = await loadFixture(streaming);

    await time.increaseTo(BigInt(p.startTime) + 25n * BigInt(DAY));
    let { meta, svg } = decode(await vault.tokenURI(1n));
    expect(attr(meta, "Status")).to.equal("Streaming");
    expect(attr(meta, "Streamed")).to.equal(250);
    expect(svg).to.contain("25% streamed");
    expect(svg).to.contain('width="70"'); // 25% of the 280px bar

    await time.increaseTo(BigInt(p.endTime));
    ({ meta, svg } = decode(await vault.tokenURI(1n)));
    expect(attr(meta, "Status")).to.equal("Settled");
    expect(svg).to.contain("100% streamed");

    await vault.connect(recipient).withdrawMax(1n, recipient.address);
    ({ meta } = decode(await vault.tokenURI(1n)));
    expect(attr(meta, "Status")).to.equal("Depleted");
  });

  it("shows a canceled stream, including one canceled before it started", async () => {
    const { vault, token, sender, recipient, p } = await loadFixture(streaming);
    await time.increaseTo(BigInt(p.startTime) + 50n * BigInt(DAY));
    await vault.connect(sender).cancel(1n);
    let { meta } = decode(await vault.tokenURI(1n));
    expect(attr(meta, "Status")).to.equal("Canceled");
    expect(attr(meta, "Deposited")).to.equal(500);

    // Canceled before anything streamed: deposited is 0, must not divide by zero.
    await vault.connect(sender).create(await params({ recipient: recipient.address, token: await token.getAddress(), amount: 10n }));
    await vault.connect(sender).cancel(2n);
    const out = decode(await vault.tokenURI(2n));
    expect(attr(out.meta, "Deposited")).to.equal(0);
    expect(out.svg).to.contain("0% streamed");
  });

  it("reverts for ids that do not exist or were burned", async () => {
    const { vault, recipient, p } = await loadFixture(streaming);
    await expect(vault.tokenURI(99n)).to.be.revertedWithCustomError(vault, "ERC721NonexistentToken");
    await time.increaseTo(BigInt(p.endTime));
    await vault.connect(recipient).withdrawMax(1n, recipient.address);
    await vault.connect(recipient).burn(1n);
    await expect(vault.tokenURI(1n)).to.be.revertedWithCustomError(vault, "ERC721NonexistentToken");
  });

  it("sanitises a hostile token symbol so it cannot break the JSON or inject SVG", async () => {
    const { vault, sender, recipient } = await loadFixture(deployFixture);
    const evil = await ethers.deployContract("MockERC20", ["Evil", '"},"x":"<script>alert(1)</script>', 18]);
    await evil.mint(sender.address, 1_000n);
    await evil.connect(sender).approve(await vault.getAddress(), ethers.MaxUint256);
    await vault.connect(sender).create(await params({ recipient: recipient.address, token: await evil.getAddress(), amount: 1_000n }));

    const { meta, svg } = decode(await vault.tokenURI(1n)); // JSON.parse would throw if quotes leaked
    expect(attr(meta, "Symbol")).to.equal("xscriptalert");
    expect(svg).to.not.contain("<script");
    expect(Object.keys(meta)).to.deep.equal(["name", "description", "attributes", "image"]);
  });

  it("falls back to TOKEN for tokens without a string symbol", async () => {
    const { vault, sender, recipient } = await loadFixture(deployFixture);
    const legacy = await ethers.deployContract("LegacyToken");
    await legacy.mint(sender.address, 1_000n);
    await legacy.connect(sender).approve(await vault.getAddress(), ethers.MaxUint256);
    await vault.connect(sender).create(await params({ recipient: recipient.address, token: await legacy.getAddress(), amount: 1_000n }));

    expect(attr(decode(await vault.tokenURI(1n)).meta, "Symbol")).to.equal("TOKEN");
  });
});
