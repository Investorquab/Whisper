import { formatUnits, parseUnits, type Address } from "viem";

/** An ERC-20 that can be attached to a Whisper message. */
export interface WhisperToken {
  symbol: string;
  name: string;
  address: Address;
  decimals: number;
}

/**
 * QoreChain testnet "fest" test tokens (fUSD/fETH/fBTC), registered with the chain's erc20 module by
 * testnet governance (proposal 26) so each is both an ERC-20 contract and a bank coin. Addresses and
 * decimals are the EIP-55 checksummed values published at https://docs.qorechain.io/dashboard/faucet/
 * (read 30 November 2026). Claim them from https://dashboard.qorechain.io/faucet.
 */
export const FEST_TOKENS: readonly WhisperToken[] = [
  { symbol: "fUSD", name: "FestUSD", address: "0x97143B771D34ddb9130b807b135Ae675A5a963CA", decimals: 6 },
  { symbol: "fETH", name: "FestETH", address: "0x02292293c13880a26242690eb70a0e42B8E91c28", decimals: 18 },
  { symbol: "fBTC", name: "FestBTC", address: "0x4604e7E45b2ecdbfbDc157103f5B2b62cb16451A", decimals: 8 },
] as const;

/** The fest token with this address (case-insensitive), or undefined. */
export function festToken(address: string): WhisperToken | undefined {
  const a = address.toLowerCase();
  return FEST_TOKENS.find((t) => t.address.toLowerCase() === a);
}

/** Parse a human amount ("12.5") into the token's base units. */
export function parseTokenAmount(token: WhisperToken, amount: string): bigint {
  return parseUnits(amount, token.decimals);
}

/** Format a base-unit amount back to a human string in the token's decimals. */
export function formatTokenAmount(token: WhisperToken, amount: bigint): string {
  return formatUnits(amount, token.decimals);
}
