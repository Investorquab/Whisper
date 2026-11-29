/**
 * Records the no-wallet judge demo on testnet (diana only).
 *
 * Two demo-only inboxes, Alice (sender) and Bob (recipient), both derived from DEMO_MNEMONIC. The
 * already-funded deployer (DEPLOYER_MNEMONIC) pays for everything, so no faucet step is needed:
 *
 *   1. The deployer tops up Alice and Bob for gas.
 *   2. Alice and Bob each register their ML-DSA-87 key with proof of possession (so the gated
 *      WhisperMailbox will accept them).
 *   3. Bob publishes an ML-KEM-1024 key with a hybrid-signed Whisper card via WhisperMailbox
 *      (the pqcKeyStatus gate must pass).
 *   4. Alice seals a message to Bob (ML-KEM-1024) and sends it inside an ML-DSA-87-signed EVM window.
 *   5. We read Bob's mailbox back and open the message with Bob's key; the text must match.
 *
 * It writes apps/web/src/demo/demo-run.json with PUBLIC artifacts only: the two addresses, Bob's
 * ML-KEM public key, Bob's demo-only inbox seed (it protects nothing real and lets the page open the
 * on-chain message live), the plaintext, and the real transaction hashes. No mnemonic or account key
 * is ever written or printed.
 *
 * Usage: pnpm --filter @whisper/contracts demo:run   (reads DEPLOYER_MNEMONIC + DEMO_MNEMONIC from .env)
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { StargateClient } from "@cosmjs/stargate";
import {
  EthNativeSigner,
  buildRegisterPqcKeyMsg,
  closeEvmWindowMsg,
  deriveUnifiedAccount,
  fetchPqcStatus,
  msg,
  openEvmWindowMsg,
  signProofOfPossession,
  type UnifiedAccount,
} from "@qorechain/sdk";
import { classicalKeyFromPrivate, signMessage } from "@qorechain/qoresign";
import { QORECHAIN_TESTNET, WhisperClient, cardStatement, inboxKeysFromSeed, type WhisperCard } from "@whisper/sdk";
import { createPublicClient, createWalletClient, defineChain, hexToBytes, http, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const NET = { chainId: "qorechain-diana", rest: "https://api-testnet.qore.host", rpc: "https://rpc-testnet.qore.host", evmRpc: "https://evm-testnet.qore.host" };
const chain = defineChain({ id: 9800, name: "QoreChain Testnet", nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 }, rpcUrls: { default: { http: [NET.evmRpc] } } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (name: string, detail: Record<string, unknown> = {}) => console.log(`PASS ${name}${Object.keys(detail).length ? "  " + JSON.stringify(detail) : ""}`);

/** Retry a read-only network call through transient DNS/connection failures. Never wraps a broadcast. */
async function retry<T>(fn: () => Promise<T>, tries = 5): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      await sleep(1500 * (i + 1));
    }
  }
  throw last;
}

async function native(acc: UnifiedAccount, messages: Parameters<EthNativeSigner["signAndBroadcast"]>[1]["messages"], mode: "hybrid" | "classical" = "hybrid") {
  const body = (await retry(async () => (await fetch(`${NET.rest}/cosmos/auth/v1beta1/accounts/${acc.cosmos}`)).json())) as { account?: Record<string, unknown> };
  const a = (body.account?.base_account ?? body.account ?? {}) as Record<string, string>;
  const t = await retry(() => StargateClient.connect(NET.rpc));
  try {
    const res = await new EthNativeSigner(acc, { signMode: mode, rest: NET.rest }).signAndBroadcast(t, {
      chainId: NET.chainId,
      accountNumber: BigInt(a.account_number ?? "0"),
      sequence: BigInt(a.sequence ?? "0"),
      fee: { amount: [{ denom: "uqor", amount: "120000" }], gas: "800000" },
      messages,
    });
    if (res.code !== 0) throw new Error(`rejected (code ${res.code}): ${res.rawLog ?? ""}`);
    await sleep(3000);
    return { hash: res.transactionHash, height: Number(res.height) };
  } finally {
    t.disconnect();
  }
}

const balance = async (addr: string) => {
  const b = (await retry(async () => (await fetch(`${NET.rest}/cosmos/bank/v1beta1/balances/${addr}`)).json())) as { balances?: { denom: string; amount: string }[] };
  return BigInt(b.balances?.find((x) => x.denom === "uqor")?.amount ?? "0");
};

/** A read + write client whose EVM window transactions are signed by `acc`. */
function clientFor(acc: UnifiedAccount) {
  const wallet = createWalletClient({ account: privateKeyToAccount(acc.privateKey as Hex), chain, transport: http() });
  const pub = createPublicClient({ chain, transport: http() });
  const provider = {
    request: async ({ method, params }: { method: string; params?: unknown[] }) => {
      if (method === "eth_sendTransaction") {
        const p = (params as [{ to: Hex; data: Hex; value?: Hex }])[0];
        return wallet.sendTransaction({ to: p.to, data: p.data, value: p.value ? BigInt(p.value) : 0n, gas: 1_200_000n });
      }
      return pub.request({ method, params } as never);
    },
  };
  return new WhisperClient({ provider: provider as never, network: { ...QORECHAIN_TESTNET, rest: NET.rest } });
}

async function ensureFunded(payer: UnifiedAccount, who: UnifiedAccount, label: string) {
  if ((await balance(who.cosmos)) >= 2_000_000n) return;
  const t = await native(payer, [msg.bank.send({ fromAddress: payer.cosmos, toAddress: who.cosmos, amount: [{ denom: "uqor", amount: "3000000" }] })]);
  step(`${label} funded for gas`, { tx: t.hash });
}

async function ensurePqcKey(acc: UnifiedAccount, label: string) {
  if ((await retry(() => fetchPqcStatus({ rest: NET.rest, address: acc.cosmos }))).registered) return;
  const pop = signProofOfPossession({ chainId: NET.chainId, account: acc.cosmos, keypair: acc.pqc });
  const t = await native(acc, [buildRegisterPqcKeyMsg(acc.cosmos, { pqcKeypair: acc.pqc, proofOfPossession: pop })], "classical");
  step(`${label} ML-DSA-87 key registered with proof of possession`, { tx: t.hash });
}

const deployerMnemonic = process.env.DEPLOYER_MNEMONIC;
const demoMnemonic = process.env.DEMO_MNEMONIC;
if (!deployerMnemonic || !demoMnemonic) throw new Error("Set DEPLOYER_MNEMONIC and DEMO_MNEMONIC in contracts/.env");

const deployer = await deriveUnifiedAccount(deployerMnemonic, 0);
const alice = await deriveUnifiedAccount(demoMnemonic, 0);
const bob = await deriveUnifiedAccount(demoMnemonic, 1);
step("accounts", { deployer: deployer.cosmos, alice: alice.evm, bob: bob.evm });

// 1. Fund the demo accounts from the deployer.
await ensureFunded(deployer, alice, "Alice");
await ensureFunded(deployer, bob, "Bob");

// 2. Both demo accounts prove their post-quantum identity, so the gate accepts them.
await ensurePqcKey(alice, "Alice");
await ensurePqcKey(bob, "Bob");

// 3. Bob publishes an ML-KEM-1024 key with a hybrid-signed Whisper card via the gated mailbox.
// Bob's inbox seed is derived from his account key, so the same key is reproducible and the seed
// shipped to the demo page never reveals Bob's account key (it is a one-way hash of it).
const bobSeed = new Uint8Array(createHash("sha256").update(Buffer.from((bob.privateKey as string).replace(/^0x/, ""), "hex")).update("whisper demo inbox v1").digest());
const bobInbox = inboxKeysFromSeed(bobSeed);
const issuedAt = new Date().toISOString();
const statement = cardStatement({ account: bob.evm, chainId: NET.chainId, mlkemPublicKey: bobInbox.mlkemPublicKey, issuedAt });
const signature = signMessage({ chainId: NET.chainId, signer: bob.cosmos, data: statement, classicalKey: classicalKeyFromPrivate(hexToBytes(bob.privateKey as Hex), "eth_secp256k1"), pqKey: { secretKey: bob.pqc.secretKey } });
const card: WhisperCard = { v: 1, statement, signature };

const bobClient = clientFor(bob);
const aliceClient = clientFor(alice);

const wPublish = await native(bob, [openEvmWindowMsg({ sender: bob.cosmos, blocks: 120n, maxTxs: 2n, maxValue: 50_000_000n })]);
step("Bob's EVM window opened (hybrid ML-DSA-87)", { tx: wPublish.hash });
const publishHash = await bobClient.publishKey(bob.evm, bobInbox.mlkemPublicKey, card);
const publishReceipt = await bobClient.waitFor(publishHash);
step("Bob published an ML-KEM-1024 key + card via the pqcKeyStatus-gated WhisperMailbox", { tx: publishHash, block: Number(publishReceipt.blockNumber) });
await native(bob, [closeEvmWindowMsg(bob.cosmos)]).catch(() => undefined);

const bobKey = await bobClient.getKey(bob.evm);
if (!bobKey || bobKey.source !== "whisper" || toHex(bobKey.mlkemPublicKey) !== toHex(bobInbox.mlkemPublicKey)) throw new Error("Bob's key did not publish as a verified Whisper card");
step("Bob's card verifies on chain against his registered ML-DSA-87 key", { source: bobKey.source });

// 4. Alice seals a message to Bob and sends it inside an ML-DSA-87-signed EVM window.
const target = await aliceClient.resolveRecipient(bob.evm, alice.evm);
if (target.status !== "ready" || target.key?.source !== "whisper") throw new Error(`expected Bob ready with a Whisper card, got ${target.key?.source ?? target.status}`);
const text = "Night falls, the lattice holds. Sealed with ML-KEM-1024, opened only by you. — Whisper demo";
const ts = Date.now();
const wSend = await native(alice, [openEvmWindowMsg({ sender: alice.cosmos, blocks: 120n, maxTxs: 2n, maxValue: 50_000_000n })]);
step("Alice's EVM window opened (hybrid ML-DSA-87)", { tx: wSend.hash });
const sendHash = await aliceClient.send({ from: alice.evm, recipient: target, payload: { v: 1, type: "text", body: text, ts } });
const sendReceipt = await aliceClient.waitFor(sendHash);
step("Alice sent a sealed message through WhisperMailbox", { tx: sendHash, block: Number(sendReceipt.blockNumber) });
await native(alice, [closeEvmWindowMsg(alice.cosmos)]).catch(() => undefined);

// 5. Read Bob's mailbox back and open the message with Bob's key.
await sleep(2000);
const items = await bobClient.readMailbox(bob.evm, bobInbox, { direction: "in" });
const mine = items.find((x) => x.txHash.toLowerCase() === sendHash.toLowerCase());
if (!mine?.payload || mine.payload.body !== text) throw new Error(`could not open the message: ${mine?.error ?? "not found"}`);
step("Bob opened the message with his ML-KEM-1024 private key", { text: mine.payload.body });

const out = {
  network: NET.chainId,
  evmChainId: 9800,
  mailbox: QORECHAIN_TESTNET.mailbox,
  explorer: QORECHAIN_TESTNET.explorer,
  recordedAt: issuedAt,
  alice: { evm: alice.evm, qor: alice.cosmos },
  bob: { evm: bob.evm, qor: bob.cosmos, inboxSeedHex: toHex(bobInbox.seed), mlkemPublicKeyHex: toHex(bobInbox.mlkemPublicKey) },
  publishKeyTx: publishHash,
  message: { text, tx: sendHash, block: Number(sendReceipt.blockNumber), ts },
};
const outDir = new URL("../../apps/web/src/demo/", import.meta.url);
mkdirSync(outDir, { recursive: true });
writeFileSync(new URL("demo-run.json", outDir), JSON.stringify(out, null, 2) + "\n");
step("wrote demo-run.json", { path: "apps/web/src/demo/demo-run.json" });
console.log("\nALL PASS");
