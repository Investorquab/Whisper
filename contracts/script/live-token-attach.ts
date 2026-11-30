/**
 * Live testnet proof (diana only) that a Whisper message can carry an fUSD attachment that moves from
 * the sender to the recipient in the SAME transaction as the sealed message.
 *
 * Reuses the two demo accounts (DEMO_MNEMONIC: Alice = sender, Bob = recipient) and the funded
 * deployer (DEPLOYER_MNEMONIC) as gas payer, exactly like demo:run. It:
 *   1. funds Alice and Bob for gas and makes sure both have their ML-DSA-87 key registered;
 *   2. makes sure Bob has an ML-KEM-1024 Whisper key published on the CURRENT mailbox;
 *   3. checks Alice's on-chain ERC-20 fUSD balance (stops with faucet guidance if she has none);
 *   4. Alice approves the mailbox for fUSD, then sends a sealed message to Bob with fUSD attached;
 *   5. reads Bob's mailbox back: the message opens, carries the TokenAttached event, and Bob's fUSD
 *      balance went up by exactly the attached amount.
 *
 * It writes the public facts (addresses, tx hashes, before/after fUSD balances) to
 * private/evidence/<date>-fusd-attachment.json. No mnemonic or private key is ever written or printed.
 *
 * Usage: pnpm --filter @whisper/contracts live:token-attach   (reads .env)
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { StargateClient } from "@cosmjs/stargate";
import { classicalKeyFromPrivate, signMessage } from "@qorechain/qoresign";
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
import { FEST_TOKENS, QORECHAIN_TESTNET, WhisperClient, cardStatement, formatTokenAmount, inboxKeysFromSeed, parseTokenAmount, type WhisperCard } from "@whisper/sdk";
import { createPublicClient, createWalletClient, defineChain, hexToBytes, http, toHex, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const NET = { chainId: "qorechain-diana", rest: "https://api-testnet.qore.host", rpc: "https://rpc-testnet.qore.host", evmRpc: "https://evm-testnet.qore.host" };
const chain = defineChain({ id: 9800, name: "QoreChain Testnet", nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 }, rpcUrls: { default: { http: [NET.evmRpc] } } });
const FUSD = FEST_TOKENS.find((t) => t.symbol === "fUSD")!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (name: string, detail: Record<string, unknown> = {}) => console.log(`PASS ${name}${Object.keys(detail).length ? "  " + JSON.stringify(detail) : ""}`);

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

const qorBalance = async (addr: string) => {
  const b = (await retry(async () => (await fetch(`${NET.rest}/cosmos/bank/v1beta1/balances/${addr}`)).json())) as { balances?: { denom: string; amount: string }[] };
  return BigInt(b.balances?.find((x) => x.denom === "uqor")?.amount ?? "0");
};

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
  if ((await qorBalance(who.cosmos)) >= 2_000_000n) return;
  const t = await native(payer, [msg.bank.send({ fromAddress: payer.cosmos, toAddress: who.cosmos, amount: [{ denom: "uqor", amount: "3000000" }] })]);
  step(`${label} funded for gas`, { tx: t.hash });
}

async function ensurePqcKey(acc: UnifiedAccount, label: string) {
  if ((await retry(() => fetchPqcStatus({ rest: NET.rest, address: acc.cosmos }))).registered) return;
  const pop = signProofOfPossession({ chainId: NET.chainId, account: acc.cosmos, keypair: acc.pqc });
  const t = await native(acc, [buildRegisterPqcKeyMsg(acc.cosmos, { pqcKeypair: acc.pqc, proofOfPossession: pop })], "classical");
  step(`${label} ML-DSA-87 key registered with proof of possession`, { tx: t.hash });
}

/** Make sure `acc` has an ML-KEM-1024 Whisper key published on the current mailbox; publish it if not. */
async function ensurePublishedKey(acc: UnifiedAccount, client: WhisperClient, label: string) {
  const existing = await client.getKey(acc.evm).catch(() => undefined);
  if (existing?.source === "whisper") return;
  const seed = new Uint8Array(createHash("sha256").update(Buffer.from((acc.privateKey as string).replace(/^0x/, ""), "hex")).update("whisper demo inbox v1").digest());
  const inbox = inboxKeysFromSeed(seed);
  const statement = cardStatement({ account: acc.evm, chainId: NET.chainId, mlkemPublicKey: inbox.mlkemPublicKey, issuedAt: new Date().toISOString() });
  const signature = signMessage({ chainId: NET.chainId, signer: acc.cosmos, data: statement, classicalKey: classicalKeyFromPrivate(hexToBytes(acc.privateKey as Hex), "eth_secp256k1"), pqKey: { secretKey: acc.pqc.secretKey } });
  const card: WhisperCard = { v: 1, statement, signature };
  await native(acc, [openEvmWindowMsg({ sender: acc.cosmos, blocks: 120n, maxTxs: 2n, maxValue: 50_000_000n })]);
  const hash = await client.publishKey(acc.evm, inbox.mlkemPublicKey, card);
  await client.waitFor(hash);
  await native(acc, [closeEvmWindowMsg(acc.cosmos)]).catch(() => undefined);
  step(`${label} published an ML-KEM-1024 key on the mailbox`, { tx: hash });
}

const deployerMnemonic = process.env.DEPLOYER_MNEMONIC;
const demoMnemonic = process.env.DEMO_MNEMONIC;
if (!deployerMnemonic || !demoMnemonic) throw new Error("Set DEPLOYER_MNEMONIC and DEMO_MNEMONIC in contracts/.env");

const deployer = await deriveUnifiedAccount(deployerMnemonic, 0);
const alice = await deriveUnifiedAccount(demoMnemonic, 0);
const bob = await deriveUnifiedAccount(demoMnemonic, 1);
const aliceClient = clientFor(alice);
const bobClient = clientFor(bob);
step("accounts", { sender: alice.evm, recipient: bob.evm, mailbox: QORECHAIN_TESTNET.mailbox, fUSD: FUSD.address });

await ensureFunded(deployer, alice, "Alice");
await ensureFunded(deployer, bob, "Bob");
await ensurePqcKey(alice, "Alice");
await ensurePqcKey(bob, "Bob");
await ensurePublishedKey(bob, bobClient, "Bob");

// 3. Alice must hold ERC-20 fUSD. The faucet pays the fest tokens as bank coins; to spend one as an
//    ERC-20 the account may need to convert it first (QoreChain's erc20 module). Stop early with
//    guidance rather than send a transaction that would revert.
const amount = parseTokenAmount(FUSD, "1"); // 1 fUSD
const aliceFusd = await aliceClient.tokenBalance(alice.evm, FUSD.address);
if (aliceFusd < amount) {
  console.error(
    `\nAlice (${alice.cosmos}) holds ${formatTokenAmount(FUSD, aliceFusd)} ERC-20 fUSD, needs at least ${formatTokenAmount(FUSD, amount)}.\n` +
      `Claim fest tokens to this account at https://dashboard.qorechain.io/faucet (sign-in required),\n` +
      `then, if the ERC-20 balance is still zero, convert the bank coin to its ERC-20 (MsgConvertCoin) and re-run.`,
  );
  process.exitCode = 1;
  throw new Error("sender has no ERC-20 fUSD to attach");
}

const bobFusdBefore = await bobClient.tokenBalance(bob.evm, FUSD.address);

// 4. Alice approves the mailbox for fUSD, then sends a sealed message with fUSD attached. Both are EVM
//    transactions, so the window allows a few.
const target = await aliceClient.resolveRecipient(bob.evm, alice.evm);
if (target.status !== "ready" || target.key?.source !== "whisper") throw new Error(`expected Bob ready with a Whisper card, got ${target.key?.source ?? target.status}`);
const text = "A sealed message with 1 fUSD attached — the token moved in the same transaction. — Whisper";
const ts = Date.now();
await native(alice, [openEvmWindowMsg({ sender: alice.cosmos, blocks: 150n, maxTxs: 3n, maxValue: 50_000_000n })]);
const approveTx = await aliceClient.ensureTokenAllowance(alice.evm, FUSD.address, amount);
if (approveTx) step("Alice approved the mailbox to move her fUSD", { tx: approveTx });
const sendHash = await aliceClient.sendWithToken({ from: alice.evm, recipient: target, payload: { v: 1, type: "text", body: text, ts }, token: FUSD.address, amount });
const sendReceipt = await aliceClient.waitFor(sendHash);
step("Alice sent a sealed message with fUSD attached", { tx: sendHash, block: Number(sendReceipt.blockNumber) });
await native(alice, [closeEvmWindowMsg(alice.cosmos)]).catch(() => undefined);

// 5. Read it back: the message opens and carries the token attachment, and Bob's fUSD went up.
await sleep(2500);
const items = await bobClient.readMailbox(bob.evm, inboxKeysFromSeed(new Uint8Array(createHash("sha256").update(Buffer.from((bob.privateKey as string).replace(/^0x/, ""), "hex")).update("whisper demo inbox v1").digest())), { direction: "in" });
const mine = items.find((x) => x.txHash.toLowerCase() === sendHash.toLowerCase());
if (!mine?.payload || mine.payload.body !== text) throw new Error(`could not open the message: ${mine?.error ?? "not found"}`);
if (!mine.token || mine.token.toLowerCase() !== FUSD.address.toLowerCase() || mine.tokenAmount !== amount) throw new Error("the TokenAttached event did not match the attachment");
step("Bob opened the message and sees the fUSD attachment", { amount: formatTokenAmount(FUSD, mine.tokenAmount) });

const bobFusdAfter = await bobClient.tokenBalance(bob.evm, FUSD.address);
if (bobFusdAfter - bobFusdBefore !== amount) throw new Error(`Bob's fUSD rose by ${formatTokenAmount(FUSD, bobFusdAfter - bobFusdBefore)}, expected ${formatTokenAmount(FUSD, amount)}`);
step("Bob's fUSD balance rose by exactly the attached amount", { before: formatTokenAmount(FUSD, bobFusdBefore), after: formatTokenAmount(FUSD, bobFusdAfter) });

const out = {
  network: NET.chainId,
  evmChainId: 9800,
  mailbox: QORECHAIN_TESTNET.mailbox,
  explorer: QORECHAIN_TESTNET.explorer,
  recordedAt: new Date(ts).toISOString(),
  token: { symbol: FUSD.symbol, address: FUSD.address, decimals: FUSD.decimals },
  sender: { evm: alice.evm, qor: alice.cosmos },
  recipient: { evm: bob.evm, qor: bob.cosmos },
  attached: { base: amount.toString(), display: formatTokenAmount(FUSD, amount) },
  recipientFusd: { before: bobFusdBefore.toString(), after: bobFusdAfter.toString() },
  approveTx: approveTx ?? null,
  sendTx: sendHash,
  sendBlock: Number(sendReceipt.blockNumber),
};
const outDir = new URL("../../private/evidence/", import.meta.url);
mkdirSync(outDir, { recursive: true });
const file = `${new Date(ts).toISOString().slice(0, 10)}-fusd-attachment.json`;
writeFileSync(new URL(file, outDir), JSON.stringify(out, null, 2) + "\n");
step("wrote evidence", { path: `private/evidence/${file}` });
console.log("\nALL PASS");
