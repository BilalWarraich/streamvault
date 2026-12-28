/**
 * Off-chain mirror of StreamVault._streamedAmount. Must stay bit-for-bit
 * identical (integer division, cliff behaviour); the integration suite checks
 * it against the contract at random timestamps.
 */
export interface Schedule {
  deposited: bigint;
  withdrawn: bigint;
  startTime: bigint;
  cliffTime: bigint;
  endTime: bigint;
  canceled: boolean;
}

export function streamedAmount(s: Schedule, now: bigint): bigint {
  if (s.canceled) return s.deposited;
  if (now < s.cliffTime) return 0n;
  if (now >= s.endTime) return s.deposited;
  return (s.deposited * (now - s.startTime)) / (s.endTime - s.startTime);
}

export function withdrawableAmount(s: Schedule, now: bigint): bigint {
  return streamedAmount(s, now) - s.withdrawn;
}

export type StreamStatus = "pending" | "streaming" | "settled" | "canceled" | "depleted";

export function statusOf(s: Schedule & { burned?: boolean }, now: bigint): StreamStatus {
  if (s.burned || (s.withdrawn === s.deposited && streamedAmount(s, now) === s.deposited)) return "depleted";
  if (s.canceled) return "canceled";
  if (now < s.startTime) return "pending";
  if (now >= s.endTime) return "settled";
  return "streaming";
}
