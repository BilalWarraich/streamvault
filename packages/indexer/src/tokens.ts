import { decodeBytes32String, formatUnits, Interface, type JsonRpcProvider } from "ethers";

export interface TokenMetadata {
  address: string;
  symbol: string | null;
  name: string | null;
  decimals: number | null;
}

const erc20 = new Interface([
  "function symbol() view returns (string)",
  "function name() view returns (string)",
  "function decimals() view returns (uint8)",
]);
const erc20Bytes32 = new Interface(["function symbol() view returns (bytes32)", "function name() view returns (bytes32)"]);

/** Strip control characters and cap the length: these strings come from an arbitrary contract. */
export function cleanText(raw: string, max = 64): string | null {
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
  return s.length ? s : null;
}

async function readText(provider: JsonRpcProvider, token: string, fn: "symbol" | "name"): Promise<string | null> {
  let data: string;
  try {
    data = await provider.call({ to: token, data: erc20.encodeFunctionData(fn) });
  } catch {
    return null;
  }
  try {
    return cleanText(erc20.decodeFunctionResult(fn, data)[0] as string);
  } catch {
    /* not an ABI string; maybe a pre-standard bytes32 (MKR, SAI) */
  }
  try {
    return cleanText(decodeBytes32String(erc20Bytes32.decodeFunctionResult(fn, data)[0] as string));
  } catch {
    return null;
  }
}

async function readDecimals(provider: JsonRpcProvider, token: string): Promise<number | null> {
  try {
    const data = await provider.call({ to: token, data: erc20.encodeFunctionData("decimals") });
    const d = Number(erc20.decodeFunctionResult("decimals", data)[0]);
    return Number.isInteger(d) && d >= 0 && d <= 255 ? d : null;
  } catch {
    return null;
  }
}

/** Never throws: a token with no metadata still gets a row, with NULLs. */
export async function fetchTokenMetadata(provider: JsonRpcProvider, address: string): Promise<TokenMetadata> {
  const [symbol, name, decimals] = await Promise.all([
    readText(provider, address, "symbol"),
    readText(provider, address, "name"),
    readDecimals(provider, address),
  ]);
  return { address: address.toLowerCase(), symbol, name, decimals };
}

/** Human-readable amount, or null when the token's decimals are unknown. */
export function formatAmount(raw: bigint, decimals: number | null): string | null {
  if (decimals === null) return null;
  const s = formatUnits(raw, decimals);
  return s.endsWith(".0") ? s.slice(0, -2) : s;
}
