/**
 * Converts a QoreChain fest token (fUSD/fETH/fBTC) from its Cosmos bank-coin form (denom
 * `erc20:<EIP-55 address>`) into the usable ERC-20 balance, so `balanceOf` is non-zero and the token
 * can be moved with `transferFrom`. The faucet pays the bank coin; this is the bridge the docs describe
 * (https://docs.qorechain.io/developer-guide/evm-development).
 *
 * It broadcasts `/cosmos.evm.erc20.v1.MsgConvertCoin` on the Cosmos lane with a hybrid ML-DSA-87
 * signature (the same posture as the PQC key registration). The erc20 module's message type is not in
 * the SDK registry, so it is registered here with a minimal protobuf encoder.
 *
 * Usage: pnpm --filter @whisper/contracts convert:fest -- <fUSD|fETH|fBTC> <amount> [accountIndex]
 *        (defaults: fUSD, 10, account 0 of DEMO_MNEMONIC). Reads .env.
 */
import { StargateClient } from "@cosmjs/stargate";
import { EthNativeSigner, deriveUnifiedAccount, qorechainRegistry, type UnifiedAccount } from "@qorechain/sdk";
import { FEST_TOKENS, QORECHAIN_TESTNET, WhisperClient, parseTokenAmount, formatTokenAmount } from "@whisper/sdk";

const NET = { chainId: "qorechain-diana", rest: "https://api-testnet.qore.host", rpc: "https://rpc-testnet.qore.host", evmRpc: "https://evm-testnet.qore.host" };
const CONVERT_COIN = "/cosmos.evm.erc20.v1.MsgConvertCoin";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- minimal protobuf encoder for MsgConvertCoin { Coin coin = 1; string receiver = 2; string sender = 3; }
const uvarint = (n: number): number[] => {
  const out: number[] = [];
  while (n >= 0x80) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return out;
};
const lenField = (field: number, bytes: Uint8Array): number[] => [(field << 3) | 2, ...uvarint(bytes.length), ...bytes];
const strField = (field: number, s: string): number[] => lenField(field, new TextEncoder().encode(s));
const encodeCoin = (denom: string, amount: string): Uint8Array => Uint8Array.from([...strField(1, denom), ...strField(2, amount)]);
interface ConvertCoinMsg {
  coin: { denom: string; amount: string };
  receiver: string;
  sender: string;
}
const encodeConvertCoin = (m: ConvertCoinMsg): Uint8Array => Uint8Array.from([...lenField(1, encodeCoin(m.coin.denom, m.coin.amount)), ...strField(2, m.receiver), ...strField(3, m.sender)]);

// Register the erc20 convert message on the shared registry with just an encoder (encode is all the
// signer needs to build the tx body).
const convertCoinType = {
  typeUrl: CONVERT_COIN,
  encode(message: ConvertCoinMsg) {
    const bytes = encodeConvertCoin(message);
    return { finish: () => bytes };
  },
  decode() {
    throw new Error("MsgConvertCoin decode is not needed");
  },
  fromPartial(o: ConvertCoinMsg) {
    return o;
  },
};
// A registry carrying the standard QoreChain types plus the erc20 convert message.
const registry = qorechainRegistry([[CONVERT_COIN, convertCoinType as never]]);

async function accountSequence(address: string) {
  const res = await fetch(`${NET.rest}/cosmos/auth/v1beta1/accounts/${address}`);
  if (res.status === 404) throw new Error(`${address} does not exist on chain yet`);
  const body = (await res.json()) as { account?: Record<string, unknown> };
  const a = (body.account?.base_account ?? body.account ?? {}) as Record<string, string>;
  return { accountNumber: BigInt(a.account_number ?? "0"), sequence: BigInt(a.sequence ?? "0") };
}

async function broadcast(acc: UnifiedAccount, messages: Parameters<EthNativeSigner["signAndBroadcast"]>[1]["messages"]) {
  const signer = new EthNativeSigner(acc, { signMode: "hybrid", rest: NET.rest, registry });
  const t = await StargateClient.connect(NET.rpc);
  try {
    const res = await signer.signAndBroadcast(t, {
      chainId: NET.chainId,
      ...(await accountSequence(acc.cosmos)),
      fee: { amount: [{ denom: "uqor", amount: "60000" }], gas: "600000" },
      messages,
    });
    if (res.code !== 0) throw new Error(`convert rejected (code ${res.code}): ${res.rawLog ?? ""}`);
    return res.transactionHash;
  } finally {
    t.disconnect();
  }
}

const [symbolArg = "fUSD", amountArg = "10", indexArg = "0"] = process.argv.slice(2).filter((a) => a !== "--");
const token = FEST_TOKENS.find((t) => t.symbol.toLowerCase() === symbolArg.toLowerCase());
if (!token) throw new Error(`unknown fest token ${symbolArg}; use one of ${FEST_TOKENS.map((t) => t.symbol).join(", ")}`);

const demoMnemonic = process.env.DEMO_MNEMONIC;
if (!demoMnemonic) throw new Error("Set DEMO_MNEMONIC in contracts/.env");
const acc = await deriveUnifiedAccount(demoMnemonic, Number(indexArg));
const client = new WhisperClient({ network: { ...QORECHAIN_TESTNET, rest: NET.rest } });

const denom = `erc20:${token.address}`; // exact EIP-55 case, colon form (per docs)
const amount = parseTokenAmount(token, amountArg).toString();
const before = await client.tokenBalance(acc.evm, token.address);
console.log(`converting ${amountArg} ${token.symbol} for ${acc.cosmos} (${acc.evm})`);
console.log(`  denom ${denom}  amount ${amount}  ERC-20 balance before ${formatTokenAmount(token, before)}`);

const tx = await broadcast(acc, [{ typeUrl: CONVERT_COIN, value: { coin: { denom, amount }, receiver: acc.evm, sender: acc.cosmos } } as never]);
console.log(`  convert tx ${tx}`);
await sleep(4000);

const after = await client.tokenBalance(acc.evm, token.address);
console.log(`  ERC-20 balance after ${formatTokenAmount(token, after)}`);
if (after - before !== parseTokenAmount(token, amountArg)) {
  console.error(`WARN: ERC-20 balance rose by ${formatTokenAmount(token, after - before)}, expected ${amountArg} ${token.symbol}`);
  process.exitCode = 1;
} else {
  console.log("CONVERT OK");
}
