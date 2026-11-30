# Whisper — security and post-quantum design

Where Whisper's post-quantum checks run, what each one protects, the threat model, what is public on
chain, and the current limits. The adversarial testing log (what we tried, what happened, what we
fixed) is in [`../audit.md`](../audit.md); this document is the security model behind it.

Live on QoreChain testnet (`qorechain-diana`). WhisperMailbox: `0x15d4ccea8ea7a721ba07ef5cfd857861f448ab35`.

## 1. The post-quantum checks, and what each protects

Whisper uses two of QoreChain's post-quantum primitives: the `pqcKeyStatus` precompile
(`0x0000000000000000000000000000000000000a02`) and the chain's hybrid ML-DSA-87 + secp256k1
transaction signing. Signatures inside cards and messages are ML-DSA-87 (FIPS 204); message content
is sealed with ML-KEM-1024 (FIPS 203).

| Where | Check | What it protects | Test |
| --- | --- | --- | --- |
| Contract — `WhisperMailbox._requirePqcKey` (in `publishKey`) | Caller has an ML-DSA-87 key registered on QoreChain **with possession proven** (`pqcKeyStatus`), else reverts `PqcKeyRequired`. | An account holding only its classical secp256k1 key — the key a quantum computer could one day derive — cannot publish an inbox key. The post-quantum identity is enforced on chain, not just in the browser. | `test_publishKey_refusedWhenNoRegisteredKey`, `test_publishKey_refusedWhenPossessionNotProven`, `test_publishKey_f6_classicalOnlyAttackerRefusedOnChain` |
| Contract — `WhisperMailbox._requirePqcKey` (in `link`) | Same gate on the inbox that a main account is linked to. | Only an inbox whose owner has a proven post-quantum identity can be pointed at by a link. | `test_link_refusedWhenInboxHasNoRegisteredKey`, `test_link_refusedWhenInboxPossessionNotProven` |
| Chain — EVM authorisation window | Every Whisper EVM transaction (publish, link, send) is admitted only inside a window the sender opened with a hybrid ML-DSA-87 signature. | A classical-only key cannot send as the account: it cannot open a window. | The eight-attack log (`audit.md` §7); reproduce with `attack:classical` |
| SDK — `WhisperClient.pqcPublicKey` / `pqcRegistered` | A registered ML-DSA-87 key is trusted to bind an inbox only once `possessionProven` is true (precompile path). | Closes the gap where a key registered without a possession proof would be trusted. | `packages/sdk/test/security.test.ts` — "Possession proof" (3 tests) |
| SDK — `verifyCard` (in `getKey` / `resolveRecipient`) | A card's hybrid ML-DSA-87 signature is verified against the account's registered key before anything is sealed; a card for another key, account or chain is rejected, and a retired key cannot be brought back after rotation. | Key-substitution (F-6) and rollback (F-7): the client refuses to seal to a key whose card does not verify, and an unverified inbox is surfaced as `untrusted-key`. | `security.test.ts` — F-6, F-7 |

### `pqcVerify` — the one check not yet on chain

The contract does **not** yet verify a card's own ML-DSA-87 signature on chain with `pqcVerify`
(`0x0000000000000000000000000000000000000a01`). That signature is verified by every reader and by the
SDK (which refuses to seal to a key whose card does not verify), so a forged card is always rejected
before any message is sealed — but on chain it would additionally be rejected at publish time. Moving
it on chain needs a stable `pqcVerify` ABI and exact QoreSign message reconstruction; it is the
tracked next step and is **not** claimed as done.

## 2. Threat model

**Assumed capable:** a "harvest now, decrypt later" adversary who records all on-chain traffic today
and has a cryptographically relevant quantum computer in the future; an attacker who has derived a
victim's classical secp256k1 private key from its public key; any website embedding Whisper's compose
button; and anyone reading the public chain.

**Trusted:** QoreChain's consensus and its post-quantum precompiles; the user's QoreX wallet and the
device running the browser; the ML-KEM-1024 and ML-DSA-87 implementations in QoreSeal/QoreSign.

**Out of scope:** a compromised endpoint (malware on the user's device, a backdoored browser), and the
confidentiality of metadata that is public by design (see §4).

## 3. The headline attack: a thief with only the classical key

The test hands an attacker a victim's secp256k1 key and tries eight attacks on the live testnet;
every one is blocked (native transfers and EVM windows require a hybrid ML-DSA-87 signature; a forged
card or message is rejected by every reader). The full matrix, with the chain's error codes, is in
[`../audit.md`](../audit.md) §7 and is replayed on the [live demo](https://whisper-qorex.vercel.app/demo).
Reproduce: `ATTACK_PRIVATE_KEY=0x… pnpm --filter @whisper/contracts attack:classical` (test accounts only).

## 4. What is public on chain

Whisper has no server; everything is on chain, so the following metadata is public by design:

- **That two addresses exchanged a message, and when** (the `Message`/`Request` events name sender and
  recipient and are timestamped by the block). Message **content** is never public: envelopes are
  ML-KEM-1024 ciphertext with AES-256-GCM, padded to 256-byte blocks, with sender and recipient bound
  as associated data.
- **Encryption keys and their cards** (`KeyPublished`), and **links** from a main account to an inbox.
- **Contact policy** (request mode, allow/block lists) and **fees**.
- **Attached value.** Native QOR attached to a message (`Message.attached`) and any ERC-20 attachment
  (`TokenAttached`: sender, recipient, token and amount) are public, like any transfer on chain. The
  message content stays sealed; only the fact and size of the payment are visible.

Padding hides length within a block; it does not hide that a message occurred or who the parties are.
Someone who wants to hide that they use Whisper at all should not — it is visible on chain.

## 5. Forward secrecy

**Not yet.** Today an inbox has one long-term ML-KEM-1024 key; an attacker who later steals that key
(and has recorded the ciphertext) can open past messages. Signed one-time prekeys — each inbox
publishes a batch of ML-KEM-1024 prekeys signed with its ML-DSA-87 key, a sender takes the next unused
one, and the recipient deletes the private half after opening — are designed and tracked in
`private/FINAL-PUSH.md`; they are not shipped and are not claimed. Until then, messages carry no
forward secrecy, and the app should say so where it matters.

## 6. Limitations

- No forward secrecy yet (§5).
- Card signatures are verified by readers and the SDK, not yet on chain (§1, `pqcVerify`).
- Metadata is public (§4).
- Losing the inbox key (no backup) loses access to past messages; Whisper cannot recover it.
- Security depends on the endpoint: a compromised device can read decrypted messages.
- Token attachments (`sendWithToken`) assume a standard ERC-20: a fee-on-transfer or rebasing token
  could deliver less than the `TokenAttached` amount states. QoreChain's fest tokens are standard; the
  third-pass review of the attachment path is in [`../audit.md`](../audit.md).
- **The `/demo` inbox is public on purpose.** `apps/web/src/demo/demo-run.json` contains the
  `inboxSeedHex` of the demo inbox (`qor1stl6gcnky665ulpnwu6mfvttk9lj52r989jq2k`), so judges can open
  the demo message in the browser with no wallet. It's only that inbox's ML-KEM-1024 seed, not a wallet
  key: it can't sign transactions or move funds. Anyone can read messages sent to that demo inbox, so it
  is for the demo only. Real inbox seeds never leave the browser and are stored encrypted with the
  user's password (§1).

## 7. Reproduce

```bash
pnpm check                                   # lint, types, all tests, build
pnpm --filter @whisper/contracts test        # Foundry, incl. the on-chain PQC-gate tests
pnpm --filter @whisper/sdk test              # SDK, incl. the possession-proof and F-6/F-7 tests
pnpm --filter @whisper/contracts attack:classical   # the eight-attack replay (testnet test accounts)
pnpm --filter @whisper/contracts live:token-attach   # the live fUSD attachment (testnet test accounts)
```
