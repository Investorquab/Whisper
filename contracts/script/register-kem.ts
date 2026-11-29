/**
 * Registers an ML-KEM-1024 encryption key for the deployer in QoreChain's native KEM registry
 * (x/pqc MsgRegisterKEMKey), so a listed project address can be messaged through the chain's own
 * registry — not only through WhisperMailbox. Testnet (diana) only. Idempotent: it skips if the key
 * is already registered. The deployer (DEPLOYER_MNEMONIC) pays; no key or mnemonic is printed.
 *
 * Usage: pnpm --filter @whisper/contracts register:kem
 */
import { createHash } from "node:crypto";
import { StargateClient } from "@cosmjs/stargate";
import { EthNativeSigner, buildRegisterPqcKeyMsg, deriveUnifiedAccount, fetchPqcStatus, msg, signProofOfPossession, type UnifiedAccount } from "@qorechain/sdk";
import { QORECHAIN_TESTNET, fetchChainKemKey, inboxKeysFromSeed } from "@whisper/sdk";
import { toHex } from "viem";

const NET = { chainId: "qorechain-diana", rest: "https://api-testnet.qore.host", rpc: "https://rpc-testnet.qore.host" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

const mnemonic = process.env.DEPLOYER_MNEMONIC;
if (!mnemonic) throw new Error("Set DEPLOYER_MNEMONIC in contracts/.env");
const deployer = await deriveUnifiedAccount(mnemonic, 0);
console.log(`deployer ${deployer.evm} (${deployer.cosmos})`);

// The deployer's ML-DSA-87 key must be registered (proof of possession) to hybrid-sign the registration.
if (!(await retry(() => fetchPqcStatus({ rest: NET.rest, address: deployer.cosmos }))).registered) {
  const pop = signProofOfPossession({ chainId: NET.chainId, account: deployer.cosmos, keypair: deployer.pqc });
  const t = await native(deployer, [buildRegisterPqcKeyMsg(deployer.cosmos, { pqcKeypair: deployer.pqc, proofOfPossession: pop })], "classical");
  console.log(`PASS registered ML-DSA-87 key (proof of possession)  tx ${t.hash}`);
}

// The deployer's native-registry inbox key is derived from its account key (one-way), so it is reproducible.
const seed = new Uint8Array(createHash("sha256").update(Buffer.from((deployer.privateKey as string).replace(/^0x/, ""), "hex")).update("whisper native KEM inbox v1").digest());
const inbox = inboxKeysFromSeed(seed);

const existing = await retry(() => fetchChainKemKey(NET.rest, deployer.cosmos));
if (existing && toHex(existing) === toHex(inbox.mlkemPublicKey)) {
  console.log(`already registered: /qorechain/pqc/v1/kem/${deployer.cosmos} serves ${existing.length} bytes`);
} else {
  const t = await native(deployer, [msg.pqc.registerKemKey({ sender: deployer.cosmos, algorithmId: 2, publicKey: inbox.mlkemPublicKey })]);
  console.log(`PASS registered ML-KEM-1024 key in the native KEM registry (hybrid-signed)  tx ${t.hash}  height ${t.height}`);
  const onChain = await retry(() => fetchChainKemKey(NET.rest, deployer.cosmos));
  if (!onChain || toHex(onChain) !== toHex(inbox.mlkemPublicKey)) throw new Error("the native KEM registry does not serve the key");
  console.log(`PASS native registry serves the key: /qorechain/pqc/v1/kem/${deployer.cosmos}  (${onChain.length} bytes)`);
}
console.log("\nALL PASS");
