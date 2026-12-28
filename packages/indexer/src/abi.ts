import { EventFragment, Interface } from "ethers";

/**
 * Only the events the indexer needs, as human-readable fragments. This keeps
 * the indexer decoupled from the contracts build; a unit test checks that each
 * fragment still matches the compiled StreamVault ABI.
 */
export const EVENT_FRAGMENTS = [
  "event StreamCreated(uint256 indexed streamId, address indexed sender, address indexed recipient, address token, uint128 amount, uint40 startTime, uint40 cliffTime, uint40 endTime, bool cancelable)",
  "event Withdrawn(uint256 indexed streamId, address indexed to, uint128 amount)",
  "event Canceled(uint256 indexed streamId, uint128 senderRefund, uint128 recipientAmount)",
  "event CancelabilityRenounced(uint256 indexed streamId)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
] as const;

export const vaultInterface = new Interface(EVENT_FRAGMENTS as unknown as string[]);

export const EVENT_TOPICS: string[] = vaultInterface.fragments
  .filter((f): f is EventFragment => f.type === "event")
  .map((f) => f.topicHash);
