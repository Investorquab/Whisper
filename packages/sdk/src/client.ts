import {
  createPublicClient,
  decodeErrorResult,
  decodeEventLog,
  defineChain,
  encodeFunctionData,
  http,
  keccak256,
  toHex,
  type Address,
  type Hex,
  type Log,
  type PublicClient,
} from "viem";
import { whisperMailboxAbi } from "./abi.js";
import { sameAddress, toEvmAddress, toQorAddress } from "./address.js";
import { WhisperError, isWhisperError } from "./errors.js";
import { decodeCard, encodeCard, statementFields, verifyCard, type InboxKeys, type WhisperCard } from "./keys.js";
import { decodeLinkProof, encodeLinkProof, verifyLinkProof, type WhisperLinkProof } from "./link.js";
import { openMessage, sealMessage, type WhisperPayload } from "./message.js";
import { QORECHAIN_TESTNET, type WhisperNetwork } from "./networks.js";
import { fetchChainKemKey, fetchPqcPublicKey } from "./rest.js";

/** QoreChain precompile returning an account's registered post-quantum key (testnet; see EVM_PRECOMPILES.md). */
export const PQC_KEY_STATUS_PRECOMPILE: Address = "0x0000000000000000000000000000000000000a02";
const pqcKeyStatusAbi = [
  {
    type: "function",
    name: "pqcKeyStatus",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [
      { name: "registered", type: "bool" },
      { name: "algorithmId", type: "uint8" },
      { name: "pubkey", type: "bytes" },
      { name: "possessionProven", type: "bool" },
    ],
  },
] as const;

/** Minimal ERC-20: enough to attach a token (allowance, approve) and show balances. */
const erc20Abi = [
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "owner", type: "address" }], outputs: [{ name: "", type: "uint256" }] },
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "spender", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ name: "", type: "bool" }] },
] as const;

/** Minimal EIP-1193 provider: QoreX (`window.qorex.evm`), or any EVM wallet. */
export interface Eip1193Provider {
  request(args: { method: string; params?: readonly unknown[] | object }): Promise<unknown>;
}

export interface WhisperClientOptions {
  network?: WhisperNetwork;
  /** Wallet used for writes (publishing keys, sending). Not needed for reading. */
  provider?: Eip1193Provider;
  /** Custom viem public client (defaults to the network's public RPC). */
  publicClient?: PublicClient;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

/** A published encryption key and how far it can be trusted. */
export interface KeyRecord {
  /** Where the key came from. */
  source: "whisper" | "chain-registry";
  mlkemPublicKey: Uint8Array;
  /** Whisper key version (1, 2, … after rotations). */
  version?: number;
  card?: WhisperCard;
  /** True when the card's ML-DSA-87 signature verified against the account's registered key. */
  cardVerified: boolean;
  blockNumber?: bigint;
}

/** Who a message to `input` actually reaches. */
export interface Recipient {
  /** The address the user typed, as `0x…`. */
  address: Address;
  /** The inbox the message is sent to (equals `address` unless the account linked another inbox). */
  inbox: Address;
  /**
   * `untrusted-key`: the account has an ML-DSA-87 key on QoreChain but its latest Whisper key is not bound to
   * it by a card that verifies (for example a key published by someone holding only the classical key).
   * Nothing is sealed to it.
   */
  status: "ready" | "no-key" | "untrusted-key";
  via?: "direct" | "link";
  key?: KeyRecord;
  /** The account has an ML-DSA-87 key registered on QoreChain. */
  hasPqcKey: boolean;
  /** Recipient only accepts requests from this sender. */
  requestOnly?: boolean;
  blocked?: boolean;
}

export type MailboxKind = "message" | "request";

/** A message read from chain. `payload` is set when it decrypted; `error` otherwise. */
export interface InboxItem {
  id: bigint;
  kind: MailboxKind;
  from: Address;
  to: Address;
  /** Native QOR (wei) forwarded with the message. */
  attached: bigint;
  /** ERC-20 attached in the same transaction, if any (see {@link InboxItem.tokenAmount}). */
  token?: Address;
  /** Amount of {@link InboxItem.token} attached, in that token's base units. */
  tokenAmount?: bigint;
  blockNumber: bigint;
  txHash: Hex;
  payload?: WhisperPayload;
  error?: string;
}

const MESSAGE_EVENT = whisperMailboxAbi.find((x) => x.type === "event" && x.name === "Message")!;
const TOKEN_EVENT = whisperMailboxAbi.find((x) => x.type === "event" && x.name === "TokenAttached")!;
const REQUEST_EVENT = whisperMailboxAbi.find((x) => x.type === "event" && x.name === "Request")!;
const KEY_EVENT = whisperMailboxAbi.find((x) => x.type === "event" && x.name === "KeyPublished")!;
const LINK_EVENT = whisperMailboxAbi.find((x) => x.type === "event" && x.name === "Linked")!;
const INDEX_PAGE = 200n;

const hexToBytes = (hex: Hex): Uint8Array => {
  const s = hex.slice(2);
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16);
  return out;
};

/** Groups sorted block numbers into the fewest spans the node's log range limit allows. */
export function blockSpans(blocks: readonly bigint[], maxRange: bigint): { fromBlock: bigint; toBlock: bigint }[] {
  const sorted = [...new Set(blocks)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const spans: { fromBlock: bigint; toBlock: bigint }[] = [];
  for (const b of sorted) {
    const last = spans[spans.length - 1];
    if (last && b - last.fromBlock < maxRange) last.toBlock = b;
    else spans.push({ fromBlock: b, toBlock: b });
  }
  return spans;
}

export class WhisperClient {
  readonly network: WhisperNetwork;
  readonly publicClient: PublicClient;
  private readonly provider?: Eip1193Provider;
  private readonly fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  private readonly pqcTrustCache = new Map<string, Promise<{ registered: boolean; trustedKey?: Uint8Array }>>();

  constructor(options: WhisperClientOptions = {}) {
    this.network = options.network ?? QORECHAIN_TESTNET;
    this.provider = options.provider;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.publicClient =
      options.publicClient ??
      createPublicClient({
        chain: defineChain({
          id: this.network.evmChainId,
          name: this.network.name,
          nativeCurrency: { name: "QOR", symbol: "QOR", decimals: 18 },
          rpcUrls: { default: { http: [this.network.evmRpc] } },
        }),
        transport: http(this.network.evmRpc),
      });
  }

  // ---------------------------------------------------------------- reading

  /**
   * The account's TRUSTED ML-DSA-87 key (cached), or undefined. This is the account's registered key,
   * but only when the account has also proven possession of it (`possessionProven`). A registered key
   * whose possession was never proven may have been registered by someone who does not hold the
   * private key, so it is never used to verify a card, a link proof or a signed message. Read on chain
   * through the `pqcKeyStatus` precompile (works from browsers); falls back to QoreChain's REST API,
   * which browsers cannot call (no CORS) but servers can.
   */
  pqcPublicKey(account: string): Promise<Uint8Array | undefined> {
    return this.pqcTrust(account).then((t) => t.trustedKey);
  }

  /** True when the account has an ML-DSA-87 key registered on QoreChain (whether or not possession is proven). */
  pqcRegistered(account: string): Promise<boolean> {
    return this.pqcTrust(account).then((t) => t.registered);
  }

  private pqcTrust(account: string): Promise<{ registered: boolean; trustedKey?: Uint8Array }> {
    const key = toEvmAddress(account);
    let hit = this.pqcTrustCache.get(key);
    if (!hit) {
      hit = this.loadPqcTrust(key);
      hit.catch(() => this.pqcTrustCache.delete(key));
      this.pqcTrustCache.set(key, hit);
    }
    return hit;
  }

  private async loadPqcTrust(account: Address): Promise<{ registered: boolean; trustedKey?: Uint8Array }> {
    try {
      const status = await this.pqcKeyStatus(account);
      // possessionProven closes the audit lead where a registered-but-unproven key could still bind an
      // inbox key: the key is trusted only when the account proved it holds the private half.
      return { registered: status.registered, trustedKey: status.registered && status.possessionProven ? status.publicKey : undefined };
    } catch {
      // REST fallback (servers, no CORS for the precompile): the account endpoint returns the
      // registered key but not possession, so a key found here is treated as registered and trusted.
      const pk = await fetchPqcPublicKey(this.network.rest, account, this.fetchImpl);
      return { registered: Boolean(pk), trustedKey: pk };
    }
  }

  /** Full key status from the precompile, including whether the account proved possession of the key. */
  async pqcKeyStatus(account: string): Promise<{ registered: boolean; algorithmId: number; publicKey?: Uint8Array; possessionProven: boolean }> {
    const [registered, algorithmId, pubkey, possessionProven] = await this.publicClient.readContract({
      address: PQC_KEY_STATUS_PRECOMPILE,
      abi: pqcKeyStatusAbi,
      functionName: "pqcKeyStatus",
      args: [toEvmAddress(account)],
    });
    return { registered, algorithmId, publicKey: registered && pubkey.length > 2 ? hexToBytes(pubkey) : undefined, possessionProven };
  }

  private async indexBlocks(fn: "inboxBlocks" | "outboxBlocks" | "keyBlocks" | "linkBlocks", account: Address, total: bigint, fromIndex = 0n) {
    const blocks: bigint[] = [];
    for (let start = fromIndex; start < total; start += INDEX_PAGE) {
      const page = await this.publicClient.readContract({
        address: this.network.mailbox,
        abi: whisperMailboxAbi,
        functionName: fn,
        args: [account, start, INDEX_PAGE],
      });
      blocks.push(...page.map((b) => BigInt(b)));
    }
    return blocks;
  }

  private async indexLengths(account: Address) {
    const [inbox, outbox, keys, links] = await this.publicClient.readContract({
      address: this.network.mailbox,
      abi: whisperMailboxAbi,
      functionName: "indexLengths",
      args: [account],
    });
    return { inbox, outbox, keys, links };
  }

  private async logsAt(blocks: readonly bigint[], event: (typeof whisperMailboxAbi)[number], args: Record<string, unknown>): Promise<Log[]> {
    const out: Log[] = [];
    for (const span of blockSpans(blocks, this.network.maxLogRange)) {
      const logs = await this.publicClient.getLogs({
        address: this.network.mailbox,
        event: event as never,
        args: args as never,
        fromBlock: span.fromBlock,
        toBlock: span.toBlock,
      });
      out.push(...logs);
    }
    return out;
  }

  /** The account's Whisper key (latest version), checked against its card; falls back to QoreChain's KEM registry. */
  async getKey(account: string): Promise<KeyRecord | undefined> {
    const address = toEvmAddress(account);
    const lengths = await this.indexLengths(address);
    if (lengths.keys > 0n) {
      // Every key event is read (rotations are rare): a re-published old key must not win over a newer card.
      const blocks = await this.indexBlocks("keyBlocks", address, lengths.keys);
      const logs = await this.logsAt(blocks, KEY_EVENT, { account: address });
      const latest = logs[logs.length - 1];
      if (latest) {
        const ev = decodeEventLog({ abi: whisperMailboxAbi, data: latest.data, topics: latest.topics });
        if (ev.eventName === "KeyPublished") {
          const mlkemPublicKey = hexToBytes(ev.args.mlkemPublicKey);
          const onChainHash = await this.publicClient.readContract({ address: this.network.mailbox, abi: whisperMailboxAbi, functionName: "keyHash", args: [address] });
          if (keccak256(mlkemPublicKey) !== onChainHash) throw new WhisperError("KEY_MISMATCH", "Published key does not match the contract's record");
          let card: WhisperCard | undefined;
          let cardVerified = false;
          try {
            card = decodeCard(hexToBytes(ev.args.card));
            const pq = await this.pqcPublicKey(address);
            if (pq) {
              verifyCard({ card, account: address, chainId: this.network.chainId, mlkemPublicKey, pqPublicKey: pq });
              cardVerified = !this.supersededBy(logs.slice(0, -1), address, card, pq);
            }
          } catch (error) {
            if (!isWhisperError(error)) throw error;
          }
          return { source: "whisper", mlkemPublicKey, version: Number(ev.args.version), card, cardVerified, blockNumber: latest.blockNumber ?? undefined };
        }
      }
    }
    // Fallback: QoreChain's own KEM registry (x/pqc MsgRegisterKEMKey, registered with a hybrid ML-DSA-87
    // signature). Its REST API sends no CORS headers, so the web app reads it through its same-origin proxy.
    const chainKey = await fetchChainKemKey(this.network.rest, address, this.fetchImpl).catch(() => undefined);
    if (chainKey) return { source: "chain-registry", mlkemPublicKey: chainKey, cardVerified: true };
    return undefined;
  }

  /**
   * True when an earlier KeyPublished event carries a verified card issued at or after `latest`'s card. A
   * genuine old card re-published after a rotation (a rollback to a retired, possibly leaked key) is then
   * not trusted. Cards always state when they were issued, and the account signed that time.
   */
  private supersededBy(earlier: Log[], account: Address, latest: WhisperCard, pq: Uint8Array): boolean {
    const latestIssued = Date.parse(statementFields(latest.statement).issued ?? "");
    for (const log of earlier) {
      try {
        const ev = decodeEventLog({ abi: whisperMailboxAbi, data: log.data, topics: log.topics });
        if (ev.eventName !== "KeyPublished") continue;
        const card = decodeCard(hexToBytes(ev.args.card));
        if (statementFields(card.statement).key === statementFields(latest.statement).key) continue; // same key again: harmless
        verifyCard({ card, account, chainId: this.network.chainId, mlkemPublicKey: hexToBytes(ev.args.mlkemPublicKey), pqPublicKey: pq });
        const issued = Date.parse(statementFields(card.statement).issued ?? "");
        if (!(latestIssued > issued)) return true;
      } catch (error) {
        if (!isWhisperError(error)) throw error;
      }
    }
    return false;
  }

  /**
   * The inbox `account` linked with a valid signed proof, or undefined. The proof with the newest signed
   * `issued` time wins, so an old proof re-emitted later (by a former inbox) cannot take delivery back.
   * Proofs without `issued` (made before it existed) rank oldest; among equals the later event wins.
   */
  async getLinkedInbox(account: string): Promise<Address | undefined> {
    const address = toEvmAddress(account);
    const lengths = await this.indexLengths(address);
    if (lengths.links === 0n) return undefined;
    const pq = await this.pqcPublicKey(address);
    if (!pq) return undefined;
    const blocks = await this.indexBlocks("linkBlocks", address, lengths.links);
    const logs = await this.logsAt(blocks, LINK_EVENT, { account: address });
    let best: { inbox: Address; issued: number } | undefined;
    for (const log of logs) {
      const ev = decodeEventLog({ abi: whisperMailboxAbi, data: log.data, topics: log.topics });
      if (ev.eventName !== "Linked") continue;
      try {
        const proof = decodeLinkProof(hexToBytes(ev.args.proof));
        verifyLinkProof({ proof, account: address, inbox: ev.args.inbox, chainId: this.network.chainId, pqPublicKey: pq });
        const parsed = Date.parse(statementFields(proof.statement).issued ?? "");
        const issued = Number.isFinite(parsed) ? parsed : -Infinity;
        if (!best || issued >= best.issued) best = { inbox: getAddressSafe(ev.args.inbox), issued };
      } catch (error) {
        if (!isWhisperError(error)) throw error;
      }
    }
    return best?.inbox;
  }

  /**
   * Everything the composer needs about a recipient: which inbox to use, its key, whether it can be
   * messaged directly by `from`.
   */
  async resolveRecipient(input: string, from?: string): Promise<Recipient> {
    const address = toEvmAddress(input);
    const [directKey, hasPqc] = await Promise.all([this.getKey(address), this.pqcRegistered(address)]);
    let inbox = address;
    let key = directKey?.source === "whisper" ? directKey : undefined;
    let via: Recipient["via"] = key ? "direct" : undefined;
    if (!key) {
      const linked = await this.getLinkedInbox(address);
      if (linked) {
        const linkedKey = await this.getKey(linked);
        if (linkedKey) {
          inbox = linked;
          key = linkedKey;
          via = "link";
        }
      }
    }
    if (!key && directKey) {
      key = directKey;
      via = "direct";
    }
    // A Whisper key must be bound to its account by a card that verifies against the account's registered
    // ML-DSA-87 key. When the account has such a key and the card does not verify, the key was not published
    // by the key's owner (e.g. by someone holding only the classical key): never seal to it.
    const untrusted = Boolean(key && key.source === "whisper" && !key.cardVerified && (await this.pqcRegistered(inbox)));
    const status: Recipient["status"] = !key ? "no-key" : untrusted ? "untrusted-key" : "ready";
    const recipient: Recipient = { address, inbox, status, via, key, hasPqcKey: hasPqc };
    if (from && key) {
      const sender = toEvmAddress(from);
      const [requestMode, allowed, blocked] = await Promise.all([
        this.publicClient.readContract({ address: this.network.mailbox, abi: whisperMailboxAbi, functionName: "requestMode", args: [inbox] }),
        this.publicClient.readContract({ address: this.network.mailbox, abi: whisperMailboxAbi, functionName: "isAllowed", args: [inbox, sender] }),
        this.publicClient.readContract({ address: this.network.mailbox, abi: whisperMailboxAbi, functionName: "isBlocked", args: [inbox, sender] }),
      ]);
      recipient.requestOnly = requestMode && !allowed && !sameAddress(sender, inbox);
      recipient.blocked = blocked;
    }
    return recipient;
  }

  /**
   * Reads and decrypts an account's mailbox. `direction: "in"` is what the account received,
   * `"out"` what it sent (readable because senders seal a copy to themselves).
   */
  async readMailbox(account: string, keys: InboxKeys, options: { direction?: "in" | "out"; sinceIndex?: bigint } = {}): Promise<InboxItem[]> {
    const address = toEvmAddress(account);
    const direction = options.direction ?? "in";
    const lengths = await this.indexLengths(address);
    const total = direction === "in" ? lengths.inbox : lengths.outbox;
    const blocks = await this.indexBlocks(direction === "in" ? "inboxBlocks" : "outboxBlocks", address, total, options.sinceIndex ?? 0n);
    const filter = direction === "in" ? { to: address } : { from: address };
    const logs = [...(await this.logsAt(blocks, MESSAGE_EVENT, filter)), ...(await this.logsAt(blocks, REQUEST_EVENT, filter))];
    // Token attachments ride in the same blocks, keyed by the message id, so they are fetched together.
    const tokens = new Map<string, { token: Address; amount: bigint }>();
    for (const log of await this.logsAt(blocks, TOKEN_EVENT, filter)) {
      const ev = decodeEventLog({ abi: whisperMailboxAbi, data: log.data, topics: log.topics });
      if (ev.eventName === "TokenAttached") tokens.set(ev.args.id.toString(), { token: ev.args.token, amount: ev.args.amount });
    }
    const items: InboxItem[] = [];
    for (const log of logs) {
      const ev = decodeEventLog({ abi: whisperMailboxAbi, data: log.data, topics: log.topics });
      if (ev.eventName !== "Message" && ev.eventName !== "Request") continue;
      const attachedToken = ev.eventName === "Message" ? tokens.get(ev.args.id.toString()) : undefined;
      const item: InboxItem = {
        id: ev.args.id,
        kind: ev.eventName === "Message" ? "message" : "request",
        from: ev.args.from,
        to: ev.args.to,
        attached: ev.eventName === "Message" ? ev.args.attached : 0n,
        token: attachedToken?.token,
        tokenAmount: attachedToken?.amount,
        blockNumber: log.blockNumber ?? 0n,
        txHash: log.transactionHash ?? "0x",
      };
      try {
        item.payload = openMessage({ chainId: this.network.chainId, from: item.from, to: item.to, envelope: hexToBytes(ev.args.envelope), keys });
      } catch (error) {
        item.error = isWhisperError(error) ? error.message : "Could not read this message";
      }
      items.push(item);
    }
    return items.sort((a, b) => (a.id < b.id ? -1 : 1));
  }

  /** Current index sizes, for polling new messages cheaply. */
  async mailboxSize(account: string): Promise<{ inbox: bigint; outbox: bigint }> {
    const l = await this.indexLengths(toEvmAddress(account));
    return { inbox: l.inbox, outbox: l.outbox };
  }

  // ---------------------------------------------------------------- writing

  private requireProvider(): Eip1193Provider {
    if (!this.provider) throw new WhisperError("NO_PROVIDER", "Connect a wallet to do this");
    return this.provider;
  }

  private sendTransaction(from: string, data: Hex, value = 0n): Promise<Hex> {
    return this.sendRawTransaction(from, this.network.mailbox, data, value);
  }

  /** Send a transaction to any contract (the mailbox, or a token for `approve`). */
  private async sendRawTransaction(from: string, to: Address, data: Hex, value = 0n): Promise<Hex> {
    const provider = this.requireProvider();
    try {
      return (await provider.request({
        method: "eth_sendTransaction",
        params: [{ from: toEvmAddress(from), to, data, value: toHex(value) }],
      })) as Hex;
    } catch (error) {
      throw explainError(error);
    }
  }

  // ---------------------------------------------------------------- token attachments

  /** This contract's current ERC-20 spending allowance from `owner`. */
  tokenAllowance(owner: string, token: Address): Promise<bigint> {
    return this.publicClient.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [toEvmAddress(owner), this.network.mailbox] });
  }

  /** `owner`'s ERC-20 balance of `token`. */
  tokenBalance(owner: string, token: Address): Promise<bigint> {
    return this.publicClient.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [toEvmAddress(owner)] });
  }

  /** Approve this contract to move `amount` of `token` for the sender. */
  approveToken(from: string, token: Address, amount: bigint): Promise<Hex> {
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [this.network.mailbox, amount] });
    return this.sendRawTransaction(from, token, data);
  }

  /**
   * Make sure this contract can move at least `amount` of `token` for `from`, sending an `approve` only
   * when the current allowance is short. Returns the approval transaction hash, or undefined if none was
   * needed. When it approves, it waits for the approval to confirm so the following send does not race it.
   */
  async ensureTokenAllowance(from: string, token: Address, amount: bigint): Promise<Hex | undefined> {
    if ((await this.tokenAllowance(from, token)) >= amount) return undefined;
    const hash = await this.approveToken(from, token, amount);
    await this.waitFor(hash);
    return hash;
  }

  /**
   * Seal and send a message with an ERC-20 attached (QoreChain's fest tokens, or any ERC-20). The token
   * moves straight from sender to recipient in the same transaction as the message; the message fee is
   * paid in native QOR. The caller must have approved the contract first ({@link ensureTokenAllowance}).
   * Tokens cannot ride a contact request, so a request-only recipient is refused.
   */
  async sendWithToken(args: { from: string; recipient: Recipient; payload: WhisperPayload; senderKeys?: InboxKeys; token: Address; amount: bigint }): Promise<Hex> {
    const { recipient } = args;
    if (recipient.status === "untrusted-key") throw new WhisperError("INVALID_CARD", "This inbox key is not signed by its account's ML-DSA-87 key, so nothing was sealed to it");
    if (recipient.status !== "ready" || !recipient.key) throw new WhisperError("NO_KEY", "This address has not set up Whisper yet");
    if (recipient.blocked) throw new WhisperError("SENDER_BLOCKED", "This inbox does not accept messages from you");
    if (recipient.requestOnly) throw new WhisperError("REQUEST_ONLY", "This inbox only accepts a plain contact request first; a token cannot be attached to it");
    if (args.payload.type === "request") throw new WhisperError("INVALID_ATTACHMENT", "A token cannot be attached to a contact request");
    if (args.amount <= 0n) throw new WhisperError("INVALID_ATTACHMENT", "Attach a token amount greater than zero");
    const envelope = sealMessage({
      chainId: this.network.chainId,
      from: args.from,
      to: recipient.inbox,
      payload: args.payload,
      recipientKey: recipient.key.mlkemPublicKey,
      senderKey: args.senderKeys?.mlkemPublicKey,
    });
    const data = encodeFunctionData({ abi: whisperMailboxAbi, functionName: "sendWithToken", args: [recipient.inbox, toHex(envelope), args.token, args.amount] });
    return this.sendTransaction(args.from, data, this.network.messageFee);
  }

  /** Waits for a transaction and throws a WhisperError if it reverted. */
  async waitFor(hash: Hex) {
    const receipt = await this.publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success") throw new WhisperError("NETWORK", `Transaction ${hash} failed on chain`);
    return receipt;
  }

  /** Publish (or rotate) the inbox key with its signed card. */
  publishKey(from: string, mlkemPublicKey: Uint8Array, card: WhisperCard): Promise<Hex> {
    const data = encodeFunctionData({ abi: whisperMailboxAbi, functionName: "publishKey", args: [toHex(mlkemPublicKey), toHex(encodeCard(card))] });
    return this.sendTransaction(from, data);
  }

  /** Publish a link: `account` (signer of the proof) receives messages in `from`'s inbox. */
  link(from: string, account: string, proof: WhisperLinkProof): Promise<Hex> {
    const data = encodeFunctionData({ abi: whisperMailboxAbi, functionName: "link", args: [toEvmAddress(account), toHex(encodeLinkProof(proof))] });
    return this.sendTransaction(from, data);
  }

  /** Seal and send a message. `attach` adds QOR (wei) for the recipient. */
  async send(args: { from: string; recipient: Recipient; payload: WhisperPayload; senderKeys?: InboxKeys; attach?: bigint }): Promise<Hex> {
    const { recipient } = args;
    if (recipient.status === "untrusted-key") throw new WhisperError("INVALID_CARD", "This inbox key is not signed by its account's ML-DSA-87 key, so nothing was sealed to it");
    if (recipient.status !== "ready" || !recipient.key) throw new WhisperError("NO_KEY", "This address has not set up Whisper yet");
    if (recipient.blocked) throw new WhisperError("SENDER_BLOCKED", "This inbox does not accept messages from you");
    const isRequest = recipient.requestOnly === true || args.payload.type === "request";
    if (isRequest && args.attach) throw new WhisperError("INVALID_PAYLOAD", "QOR cannot be attached to a request");
    const envelope = sealMessage({
      chainId: this.network.chainId,
      from: args.from,
      to: recipient.inbox,
      payload: isRequest ? { ...args.payload, type: "request" } : args.payload,
      recipientKey: recipient.key.mlkemPublicKey,
      senderKey: args.senderKeys?.mlkemPublicKey,
    });
    const data = encodeFunctionData({ abi: whisperMailboxAbi, functionName: isRequest ? "request" : "send", args: [recipient.inbox, toHex(envelope)] });
    return this.sendTransaction(args.from, data, this.network.messageFee + (isRequest ? 0n : args.attach ?? 0n));
  }

  setRequestMode(from: string, enabled: boolean): Promise<Hex> {
    return this.sendTransaction(from, encodeFunctionData({ abi: whisperMailboxAbi, functionName: "setRequestMode", args: [enabled] }));
  }

  setAllowed(from: string, sender: string, allowed: boolean): Promise<Hex> {
    return this.sendTransaction(from, encodeFunctionData({ abi: whisperMailboxAbi, functionName: "setAllowed", args: [toEvmAddress(sender), allowed] }));
  }

  setBlocked(from: string, sender: string, blocked: boolean): Promise<Hex> {
    return this.sendTransaction(from, encodeFunctionData({ abi: whisperMailboxAbi, functionName: "setBlocked", args: [toEvmAddress(sender), blocked] }));
  }

  /** How `owner`'s inbox treats `sender`: request mode, and whether the sender is allowed or blocked. */
  async contactStatus(owner: string, sender: string): Promise<{ requestMode: boolean; allowed: boolean; blocked: boolean }> {
    const o = toEvmAddress(owner);
    const s = toEvmAddress(sender);
    const [requestMode, allowed, blocked] = await Promise.all([
      this.publicClient.readContract({ address: this.network.mailbox, abi: whisperMailboxAbi, functionName: "requestMode", args: [o] }),
      this.publicClient.readContract({ address: this.network.mailbox, abi: whisperMailboxAbi, functionName: "isAllowed", args: [o, s] }),
      this.publicClient.readContract({ address: this.network.mailbox, abi: whisperMailboxAbi, functionName: "isBlocked", args: [o, s] }),
    ]);
    return { requestMode, allowed, blocked };
  }

  /** Contact policy of an inbox. */
  async policy(account: string): Promise<{ requestMode: boolean }> {
    const requestMode = await this.publicClient.readContract({ address: this.network.mailbox, abi: whisperMailboxAbi, functionName: "requestMode", args: [toEvmAddress(account)] });
    return { requestMode };
  }

  /** Explorer link for a transaction. */
  /**
   * The explorer page of the block that holds a transaction. QoreChain's explorer finds a transaction by its
   * Cosmos hash, which differs from the EVM hash a wallet returns, so Whisper links the block, which lists it.
   */
  blockUrl(block: bigint | number): string {
    return `${this.network.explorer}/block/${block.toString()}`;
  }

  /** @deprecated The explorer cannot open an EVM transaction hash; use {@link blockUrl}. */
  txUrl(hash: string): string {
    return `${this.network.explorer}/tx/${hash}`;
  }

  /** `qor1…` form of an address (re-exported for convenience). */
  qor(address: string): string {
    return toQorAddress(address);
  }
}

function getAddressSafe(address: string): Address {
  return toEvmAddress(address);
}

const REVERT_CODES: Record<string, WhisperError["code"]> = {
  RequestOnly: "REQUEST_ONLY",
  SenderBlocked: "SENDER_BLOCKED",
  FeeRequired: "FEE_REQUIRED",
  TransferFailed: "TRANSFER_FAILED",
  InvalidAttachment: "INVALID_ATTACHMENT",
  TokenTransferFailed: "TOKEN_TRANSFER_FAILED",
  InvalidEnvelope: "INVALID_PAYLOAD",
  InvalidRecipient: "INVALID_ADDRESS",
  NoAttachmentOnRequest: "INVALID_PAYLOAD",
  InvalidKeyLength: "INVALID_PAYLOAD",
  ProofTooLarge: "INVALID_PAYLOAD",
};

const REVERT_TEXT: Record<string, string> = {
  RequestOnly: "This inbox only accepts contact requests from new senders.",
  SenderBlocked: "This inbox does not accept messages from you.",
  FeeRequired: "The message fee was missing.",
  TransferFailed: "The recipient could not receive the attached QOR.",
  InvalidAttachment: "The token attachment was not valid (zero token or amount, or stray native value).",
  TokenTransferFailed: "The token could not be moved. Approve the mailbox for this token and check your balance.",
  InvalidEnvelope: "The sealed message has an invalid size.",
  InvalidRecipient: "That recipient address is not valid.",
  NoAttachmentOnRequest: "QOR cannot be attached to a contact request.",
  InvalidKeyLength: "The encryption key has the wrong length.",
  ProofTooLarge: "The signed card is too large.",
};

/** Finds revert data (0x + selector…) anywhere in a wallet or viem error chain. */
function findRevertData(error: unknown, depth = 0): Hex | undefined {
  if (!error || typeof error !== "object" || depth > 8) return undefined;
  const e = error as Record<string, unknown>;
  for (const key of ["data", "raw"]) {
    const v = e[key];
    if (typeof v === "string" && /^0x[0-9a-fA-F]{8,}$/.test(v)) return v as Hex;
  }
  for (const key of ["data", "cause", "error", "info"]) {
    const found = findRevertData(e[key], depth + 1);
    if (found) return found;
  }
  return undefined;
}

/** Turns wallet and contract errors into WhisperErrors with a readable message. */
export function explainError(error: unknown): WhisperError {
  if (isWhisperError(error)) return error;
  const e = error as { code?: number; message?: string; data?: unknown; cause?: unknown };
  const message = String(e?.message ?? error);
  if (e?.code === 4001 || /reject|denied|cancel/i.test(message)) return new WhisperError("USER_REJECTED", "You cancelled the request in your wallet", error);
  const data = findRevertData(error);
  if (data && data.length >= 10) {
    try {
      const decoded = decodeErrorResult({ abi: whisperMailboxAbi, data });
      const code = REVERT_CODES[decoded.errorName];
      if (code) return new WhisperError(code, REVERT_TEXT[decoded.errorName] ?? decoded.errorName, error);
    } catch {
      /* not one of ours */
    }
  }
  for (const [name, code] of Object.entries(REVERT_CODES)) {
    if (message.includes(name)) return new WhisperError(code, REVERT_TEXT[name] ?? name, error);
  }
  if (/chain|network/i.test(message) && /wrong|unrecognized|switch/i.test(message)) return new WhisperError("WRONG_NETWORK", "Switch your wallet to QoreChain Testnet", error);
  return new WhisperError("NETWORK", message.split("\n")[0] ?? "Something went wrong", error);
}
