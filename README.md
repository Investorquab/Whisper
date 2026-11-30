# Whisper

**A post-quantum messenger for QoreChain wallets.** Write to any QoreChain address. Whisper seals the message in your browser with ML-KEM-1024, QoreX signs the send with ML-DSA-87, and the message is stored on QoreChain. There is no server in between.

Built for the QoreChain *Build Before Q-Day* Developer Fest, Encrypted Apps track. Live on QoreChain testnet (`qorechain-diana`).

**Try it: [whisper-qorex.vercel.app](https://whisper-qorex.vercel.app)** · [live demo, no wallet](https://whisper-qorex.vercel.app/demo) (its demo inbox key is published on purpose, see [docs/AUDIT.md](docs/AUDIT.md) §6) · [proof checker](https://whisper-qorex.vercel.app/check) · [demo shop with the message button](https://whisper-qorex.vercel.app/creator/)

![Whisper landing page](docs/screenshots/landing.jpg)

| | |
| --- | --- |
| Contract | `WhisperMailbox` at [`0x15d4ccea8ea7a721ba07ef5cfd857861f448ab35`](https://explore.qore.network/tx/0x077c2ed4c24924f37204435ba3268c309725a5d578dc9312a92765ed97598ae4) (testnet, block 11031332), gated on QoreChain's `pqcKeyStatus` precompile, with fUSD/fETH/fBTC attachments |
| Encryption | ML-KEM-1024 through QoreSeal, payload padded to 256-byte blocks |
| Signatures | Hybrid secp256k1 + ML-DSA-87 through QoreX and QoreSign, checked against QoreChain's PQC key registry |
| Wallet | QoreX browser extension (an Ethereum account, coin 60) |
| Fee | 0.001 QOR a message, plus gas |
| Tests | 50 Foundry, 51 SDK (8 of them security regressions from a second, attacker-minded audit pass), 22 web app; 8 of 8 live classical-key attacks blocked; 9 internal findings over two passes, all fixed ([audit.md](audit.md)) |

---

## Contents

1. [Why this exists](#why-this-exists)
2. [What it does](#what-it-does)
3. [How it works](#how-it-works)
4. [Encrypted Apps requirements](#encrypted-apps-requirements)
5. [Architecture](#architecture)
6. [Security](#security)
7. [Message the creator: integrate Whisper in your dApp](#message-the-creator-integrate-whisper-in-your-dapp)
8. [Run it locally](#run-it-locally)
9. [Deploy](#deploy)
10. [Testnet addresses](#testnet-addresses)
11. [Repository layout](#repository-layout)
12. [Limitations](#limitations)
13. [Credits and licence](#credits-and-licence)

---

## Why this exists

A wallet address can receive money from anyone, but nobody can write to it. People work around that today with public transaction data, Discord DMs and screenshots. Four real situations:

**1. "I sent funds to the wrong address."** Wallet support guides say the only fix is to contact the owner of the receiving address, but addresses are anonymous. The usual workaround is a tiny transaction with a note in its data field, which anyone can read. ([MetaMask support](https://support.metamask.io/de/manage-crypto/move-crypto/send/funds-sent-on-wrong-network/), [Polkadot forum](https://forum.polkadot.network/t/sent-to-the-wrong-address/17132))

**2. Negotiating with an exploiter.** After the $197M Euler Finance hack, Euler and the hacker negotiated through messages embedded in public transactions, and Euler had to ask to continue "in private". About $177M came back. A private channel to an address was the missing piece. ([Cointelegraph](https://cointelegraph.com/news/euler-finance-to-enter-talks-with-exploiter-over-the-return-of-funds), [The Block](https://theblock.co/post/224705/euler-hacker-returns-funds))

**3. Private deals between two people.** QoreChain has no token pairs on mainnet yet, and QoreX swaps are switched off, so people who trade directly have to agree terms somewhere. Blockscan Chat was pitched for exactly this, connecting buyers and sellers of NFTs. ([The Defiant](https://thedefiant.io/news/nfts-and-web3/blockscan-chat-ethereum))

**4. Impersonation and scams.** Anyone can copy a name and an avatar. A Whisper message can carry a signature that is checked against the sender's ML-DSA-87 key in QoreChain's own registry, so it proves the message came from that address.

And every one of these channels should still be private after Q-Day. A message encrypted today with classical crypto can be stored now and read later ("harvest now, decrypt later"). Whisper uses ML-KEM-1024 for the content and relies on QoreChain's ML-DSA-87 account keys for who sent it.

## What it does

| | |
| --- | --- |
| ![Inbox and thread](docs/screenshots/inbox-thread.jpg) | **Inbox and threads.** Conversations per address, replies, reactions, unread counts and a light and dark theme. Messages are read from QoreChain and opened in your browser. |
| ![QoreX approval](docs/screenshots/qorex-2.jpg) | **QoreX does the signing.** Setup signs a *Whisper card* that binds your inbox key to your account. Every send is a QoreX transaction inside an ML-DSA-87-signed EVM window. |
| ![Message the creator popup](docs/screenshots/creator-popup.jpg) | **Message the creator.** Any dApp can add a button that opens Whisper addressed to its creator, with a draft. The source site's name is shown as its own claim. |
| ![Proof check, valid](docs/screenshots/check-valid.jpg) | **Proof links.** Share one signed message with a third party. The `/check` page verifies it with no wallet, against the signer's key on QoreChain. |
| ![Proof check, tampered](docs/screenshots/check-tampered.jpg) | **Tampering is caught.** Change "49.95" to "4.95" and the same link says "Not a valid signature". |

Also in the app:

- **Attach QOR** to a message (forwarded by the contract in the same transaction).
- **Sign a message** on request (opt-in per message).
- **Contact requests:** turn on request mode and strangers can only send one request until you accept them. **Blocking** is enforced by the contract.
- **@handles:** send to a QoreX handle. Handle records are verified in the browser against the owner's and the registry's signatures.
- **Main accounts:** a QoreX main account (coin 118) can link itself to your Whisper inbox, so messages to it reach you. The app only reports a link once it verifies on chain.
- **Encrypted backup** of your inbox key (AES-GCM, PBKDF2 with 600,000 rounds) and restore.

## How it works

```mermaid
sequenceDiagram
    autonumber
    participant A as Alice's browser
    participant X as QoreX
    participant C as QoreChain
    participant B as Bob's browser
    A->>C: read Bob's Whisper card (ML-KEM-1024 key)
    A->>C: read Bob's ML-DSA-87 key (pqcKeyStatus precompile)
    Note over A: verify the card's hybrid signature<br/>against Bob's registered key
    Note over A: seal the text with ML-KEM-1024<br/>(to Bob and to Alice's own key),<br/>pad to 256 bytes, bind sender + recipient
    A->>X: eth_sendTransaction(send(bob, envelope)) + 0.001 QOR
    X->>C: MsgOpenEVMWindow, hybrid ML-DSA-87 signature
    X->>C: EVM transaction inside the window
    C-->>C: WhisperMailbox stores the envelope,<br/>indexes it for Bob and Alice
    B->>C: read Bob's inbox index, then the envelopes
    Note over B: open with Bob's ML-KEM key<br/>(decrypted in the browser)
```

1. **Setup (once).** Whisper generates an ML-KEM-1024 key pair in your browser and encrypts its seed with your password (AES-GCM, PBKDF2 600,000 rounds) into IndexedDB. QoreX signs a *Whisper card* statement with your hybrid key, and `publishKey` stores the public key and card on chain.
2. **Send.** The composer resolves the recipient (address, `qor1…`, `0x…` or `@handle`), checks their card against their ML-DSA-87 key in QoreChain's registry, seals the message to the recipient and to you, and sends it through QoreX.
3. **Read.** The contract keeps a per-address index of the blocks that hold your messages, so the app reads only those blocks (QoreChain's RPC caps log queries at 10,000 blocks).
4. **Verify.** A signed message carries its statement and hybrid signature inside the sealed payload. Readers check it against the sender's registered ML-DSA-87 key, never against a key the message brings along.

## Encrypted Apps requirements

How Whisper meets each requirement of the Encrypted Apps track, where it is in the code, and what is on testnet to check it.

| Requirement | How Whisper does it | Code | On testnet |
| --- | --- | --- | --- |
| **ML-KEM-1024 encryption** | Every message is sealed with ML-KEM-1024 (QoreSeal `mlkem` mode, 1568-byte keys) to the recipient's key, plus a copy to the sender's own key, with AES-256-GCM for the content, padded to 256-byte blocks. The sender and recipient addresses are bound as associated data. | [`packages/sdk/src/message.ts`](packages/sdk/src/message.ts) (`sealMessage`, `openMessage`) | 27 sealed envelopes in `WhisperMailbox` (`Message` events); the contract rejects anything smaller than one ML-KEM entry |
| **Registered recipient keys** | Two registries, both on chain. **1)** `WhisperMailbox.publishKey`: an inbox's ML-KEM-1024 key, published with its Whisper card. **2)** QoreChain's **native KEM registry** (`x/pqc` `MsgRegisterKEMKey`, read at `/qorechain/pqc/v1/kem/{address}`): when an address has no Whisper card, the SDK uses its natively registered ML-KEM-1024 key. QoreX keeps `RegisterKEMKey` wallet-only (websites cannot request it), which is why Whisper also publishes its own registry; anyone who registered a key in QoreX can be messaged with no setup. | [`packages/sdk/src/client.ts`](packages/sdk/src/client.ts) (`getKey`, `resolveRecipient`), [`packages/sdk/src/rest.ts`](packages/sdk/src/rest.ts) (`fetchChainKemKey`), [`contracts/src/WhisperMailbox.sol`](contracts/src/WhisperMailbox.sol) (`publishKey`) | 4 accounts with keys in `WhisperMailbox` (for example `KeyPublished` in tx `0x52551514…c57a`, block 10358352). Native registry, live test below: key registered in tx `EF1F0118…F0`, block 10441684; message sealed to it in tx `0x559e44db…7d30`, block 10441694 |
| **ML-DSA key binding** | A Whisper card is a readable statement ("I use this encryption key…", naming the account, chain and the key's SHA-256 fingerprint) that the owner signs in QoreX with a hybrid secp256k1 + ML-DSA-87 signature. Every reader verifies it against the account's ML-DSA-87 key in QoreChain's PQC registry (`requirePq`) before sealing; a card for another key, account or chain is rejected, and Whisper refuses to send to a key without a verifying card. After a rotation, a card must be newer than the one it replaces, so a retired key can't be brought back (audit F-6, F-7). Keys in the native registry are bound by the chain itself: `MsgRegisterKEMKey` only lands with the account's hybrid ML-DSA-87 signature. | [`packages/sdk/src/keys.ts`](packages/sdk/src/keys.ts) (`cardStatement`, `verifyCard`) | Every `KeyPublished` carries its card; the attack test's forged card was rejected ([audit.md](audit.md)) |
| **On-chain post-quantum gate** | `WhisperMailbox.publishKey` and `link` call QoreChain's `pqcKeyStatus` precompile (`0x…0a02`) and revert `PqcKeyRequired` unless the caller has an ML-DSA-87 key registered **with possession proven**. An account holding only its classical secp256k1 key cannot publish an inbox key or bind an inbox on chain; the post-quantum identity is enforced by the contract, not just checked in the browser. | [`contracts/src/WhisperMailbox.sol`](contracts/src/WhisperMailbox.sol) (`_requirePqcKey`) | Gate live from block 11031332: a registered + possession-proven account is admitted; an unregistered address reverts `PqcKeyRequired` (raw precompile returndata captured in the deploy run) |
| **Client-side encryption and decryption** | Inbox keys are generated in the browser; their seed is encrypted with your password (AES-GCM, PBKDF2 600,000 rounds) in IndexedDB. Sealing and opening run in the browser; there is no Whisper server, and the chain only ever holds ciphertext. | [`apps/web/src/lib/vault.ts`](apps/web/src/lib/vault.ts), [`apps/web/src/components/Composer.tsx`](apps/web/src/components/Composer.tsx), the SDK above | Envelopes on chain are opaque bytes (see any `Message` event on the explorer) |
| **Attach test tokens (fUSD/fETH/fBTC)** | `WhisperMailbox.sendWithToken` moves a QoreChain test token from sender to recipient in the **same transaction** as the sealed message; the fee is paid in QOR and the token moves by `transferFrom`, so the mailbox never takes custody. The attachment passes the same gates as a plain send (valid envelope, fee, block list, request policy) and is surfaced to the reader. | [`contracts/src/WhisperMailbox.sol`](contracts/src/WhisperMailbox.sol) (`sendWithToken`), [`packages/sdk/src/client.ts`](packages/sdk/src/client.ts) (`sendWithToken`) | Live on diana: 1 fUSD attached to a sealed message in tx [`0xb72bc9bc…cceb2`](https://explore.qore.network/block/11032204) (block 11032204); the recipient's fUSD rose 0 → 1 (`private/evidence/2026-11-30-fusd-attachment.json`) |

**On chain vs in the reader.** The contract enforces that a key's owner has a *proven* post-quantum identity with `pqcKeyStatus`. It does not yet verify the card's own ML-DSA-87 signature on chain with `pqcVerify` (`0x…0a01`): that signature is checked by every reader and by the SDK (which refuses to seal to a key whose card doesn't verify, and rejects a retired key brought back after rotation — audit F-6, F-7), so a forged card is always rejected before any message is sealed. Moving that check on chain needs a stable `pqcVerify` ABI and exact QoreSign message reconstruction; it is the next step, tracked in `private/FINAL-PUSH.md` and not claimed as done.

### Live test: a message to a key from QoreChain's native registry

[`contracts/script/live-native-kem.ts`](contracts/script/live-native-kem.ts) runs the whole path on testnet with test accounts:

```bash
LIVE_KEYS=/path/outside/the/repo/keys.json pnpm --filter @whisper/contracts live:native-kem
```

Result of the run on 20 Nov 2026 (all steps passed):

| Step | Result |
| --- | --- |
| Recipient `qor18uusdy4ljlr9gfyad2nalete745s73lgxuelp8` registers its ML-DSA-87 key (proof of possession) | tx `0D5A8B59…412F` |
| It registers an ML-KEM-1024 key in QoreChain's native KEM registry, hybrid-signed | tx `EF1F01180ACC2EC71BC8B925C776AE58AB2B1DF31182AE09D251527E66603EF0`, block 10441684 |
| `/qorechain/pqc/v1/kem/qor18uusdy4…lp8` serves the 1568-byte key | ✓ |
| The sender's Whisper SDK resolves the recipient with `source: "chain-registry"` | ✓ |
| The sender opens an ML-DSA-87-signed EVM window and sends a message sealed to that key | tx `0x559e44db9117c7b868b102ea9ae7e42558df9932d2a88faea34b83eccd1c7d30`, block 10441694 |
| The recipient reads its mailbox from the chain and opens the message with its ML-KEM-1024 private key | ✓, text matches |

## Architecture

```mermaid
flowchart LR
    subgraph Browser
        UI[Whisper web app<br/>React 19]
        SDK["@whisper/sdk<br/>QoreSeal ML-KEM-1024<br/>QoreSign verify"]
        V[(Encrypted vault<br/>IndexedDB)]
        UI --> SDK
        SDK --> V
    end
    QX[QoreX extension<br/>hybrid ML-DSA-87 + secp256k1]
    subgraph QoreChain testnet
        MB[WhisperMailbox<br/>keys, links, envelopes,<br/>per-address index]
        PQC[PQC key registry<br/>pqcKeyStatus precompile 0x…0a02]
    end
    HR[QoreX handle registry]
    UI -- sign card / send --> QX
    QX -- ML-DSA-87 window + EVM tx --> MB
    SDK -- eth_getLogs, eth_call --> MB
    SDK -- eth_call --> PQC
    SDK -- "/api/handles (verified in browser)" --> HR
```

- **No backend.** The app is static. Vercel only adds two same-origin rewrites: the QoreX handle registry (its CORS allows only the QoreX dashboard; records are verified in the browser) and the read-only PQC key routes of QoreChain's REST API (which sends no CORS headers). The primary key lookup goes through the EVM precompile.
- **The contract stores and gates, the client verifies.** `WhisperMailbox` stores keys, links and envelopes, enforces fees, request mode and blocking, forwards attached QOR, and gates `publishKey`/`link` on a proven post-quantum identity (`pqcKeyStatus`). It never decides who someone is from a card's signature — that verification runs in every reader, and a bad card or link costs its sender gas and is ignored.
- **Two pages.** `/` is a static landing page with no app JavaScript. `/app`, `/to/…`, `/setup` and `/check` load the wallet app, which itself loads its crypto code on demand.

## Security

Read [audit.md](audit.md) for the full write-up: what we tried, what we expected, what happened, and what we fixed. [docs/AUDIT.md](docs/AUDIT.md) is the security model behind it — where each post-quantum check runs and what it protects, the threat model, what is public on chain, and the current limits (forward secrecy and on-chain `pqcVerify` are not yet shipped).

The headline test gives an attacker **only a victim's classical secp256k1 key**, the key a quantum computer could one day derive from a public key, and tries eight attacks on the live testnet:

```bash
ATTACK_PRIVATE_KEY=0x… pnpm --filter @whisper/contracts attack:classical   # testnet test accounts only
```

| Attempt | Result |
| --- | --- |
| EVM transfer to the thief | Blocked by QoreChain (no EVM window) |
| Send a Whisper message as the victim | Blocked by QoreChain |
| Native transfer, classical signature only | Blocked: code 20, hybrid signature required |
| Open an EVM window, classical only | Blocked: code 20 |
| Open an EVM window with the attacker's own ML-DSA key | Blocked: code 21, PQC verification failed |
| Replace the victim's ML-DSA key | Blocked: code 234 |
| Forge a signed Whisper message | Rejected by Whisper |
| Forge a Whisper card to swap the inbox key | Rejected by Whisper |

Other hardening, each tested: a strict Content-Security-Policy on every page, `Cross-Origin-Opener-Policy`, framing denied, message text rendered as text (an on-chain HTML/script message did nothing), compose links from other sites treated as untrusted, and a backup that holds no plaintext key.

What is public by design: who wrote to whom, when, any attached QOR and the padded size. See [Limitations](#limitations).

## Message the creator: integrate Whisper in your dApp

One element and one script tag:

```html
<span
  data-whisper-to="0xeB279977041A05a7F909Bd0942411F682bB581d8"
  data-whisper-label="Message the artist"
  data-whisper-source="Night Market"
  data-whisper-draft="Hi! Is this print still for sale?"
></span>
<script src="https://whisper-qorex.vercel.app/whisper-button.js" defer></script>
```

Or from code:

```ts
import { mountMessageButton, WhisperClient, verifySignedMessage } from "@whisper/sdk";

mountMessageButton(document.getElementById("contact")!, {
  to: "qor1avnejacyrgz607gfh5y5ysgldq4mtqwcy67tzp",
  appUrl: "https://whisper-qorex.vercel.app",
  source: "My NFT market",
});

const client = new WhisperClient();                       // reads need no wallet
const recipient = await client.resolveRecipient("qor1…"); // key, linked inbox, request mode
```

The button opens Whisper in a popup (QoreX does not inject into iframes) and falls back to a new tab. A working demo shop is in [`examples/creator-demo`](examples/creator-demo) and is served by the app at `/creator/`.

![Demo shop with the Message the artist button](docs/screenshots/creator-demo.jpg)

Full SDK guide: [`packages/sdk/README.md`](packages/sdk/README.md) (button, client, sending, reading, verifying proofs, contact controls, errors, handles).

## Run it locally

Requirements: Node 20+, pnpm 10, [Foundry](https://book.getfoundry.sh/) for the contract tests, Chrome with the QoreX extension on testnet for sending.

```bash
git clone https://github.com/Investorquab/Whisper.git
```

```bash
cd Whisper && git submodule update --init && pnpm install
```

```bash
pnpm check
```

`pnpm check` runs lint, typecheck, all tests (SDK, web, Foundry) and the production build.

```bash
pnpm --filter @whisper/sdk build && pnpm --filter @whisper/web dev
```

Open http://localhost:5173. The dev server proxies the handle registry and the PQC key routes like production does.

**Using the app on testnet:**

1. In QoreX, tap the version number seven times for developer mode, then *Switch to testnet (diana)*.
2. In *Your accounts*, add an **Ethereum account (coin 60)** and use it. QoreChain's EVM lane only accepts Ethereum accounts.
3. Get test QOR from the [QoreChain faucet](https://dashboard.qorechain.io/faucet). About 0.1 QOR covers setup.
4. Open Whisper, connect QoreX and follow the five setup steps. Save the backup file it offers.

## Deploy

The web app is static (Vite). On Vercel:

1. Import the repository and set **Root Directory** to `apps/web`.
2. Build command `pnpm --filter @whisper/sdk build && pnpm build`, output directory `dist`, install command `pnpm install`.
3. Deploy. `apps/web/vercel.json` adds the security headers and the rewrites for `/app`, `/to/…`, `/setup`, `/check` and the two read-only proxies.

The contract is already deployed. To deploy your own (testnet):

```bash
cp contracts/.env.example contracts/.env
```

Put a testnet-only mnemonic in `contracts/.env` (never one that has held real funds), then:

```bash
pnpm --filter @whisper/contracts deploy:testnet
```

The script registers the deployer's ML-DSA-87 key if needed, opens a hybrid-signed EVM window and deploys `WhisperMailbox`. Update `packages/sdk/src/networks.ts` with the new address and block.

## Testnet addresses

All on QoreChain testnet `qorechain-diana` (EVM chain 9800). Explorer: [explore.qore.network](https://explore.qore.network).

| What | Address |
| --- | --- |
| `WhisperMailbox` contract | `0x15d4ccea8ea7a721ba07ef5cfd857861f448ab35` (deploy tx `0x077c2ed4…8ae4`, block 11031332); supersedes `0xdee95dd2…d1a1` (pqcKeyStatus gate) and `0xd8372986…d801` (pre-gate), both still readable |
| Demo inbox (Ethereum account, request mode on) | `0x35750cc522969F297F421E411e0Cb4493572b1a8` / `qor1x46se3fzj60jjl6zreq3ur95fy6h9vdgrw5yq7` |
| Demo main account linked to that inbox | `qor185xg5c28uvhr9wnmsncynvg86zxyqqgpy8jd3y` |
| "Carol", second demo user and attack-test victim | `0xeB279977041A05a7F909Bd0942411F682bB581d8` / `qor1avnejacyrgz607gfh5y5ysgldq4mtqwcy67tzp` |
| Signed message used in the proof demo | block 10359617 |
| Recipient with a key in QoreChain's native KEM registry (live test) | `qor18uusdy4ljlr9gfyad2nalete745s73lgxuelp8` (KEM key tx `EF1F0118…F0`, block 10441684) |
| fUSD attachment (live test) | `sendWithToken` tx `0xb72bc9bc…cceb2`, block 11032204: 1 fUSD moved from `qor1l6ny…xsk8xme` to `qor1stl6…989jq2k` with a sealed message (fUSD `0x97143B77…63CA`) |

## Repository layout

```
apps/web/              Whisper web app (React 19 + Vite) and the static landing page
  index.html           landing page (static, built with the Taste design kit in public/assets)
  app.html             wallet app shell
  src/pages/           Setup, Inbox, Compose, Settings, Check
  src/lib/             vault (encrypted key store), QoreX bridge, proofs, conversations
  vercel.json          headers (CSP, COOP, frame denial) and rewrites
packages/sdk/          @whisper/sdk: client, sealing, signatures, handles, message button
contracts/             WhisperMailbox (Solidity), Foundry tests, deploy and attack scripts
examples/creator-demo/ a demo shop page using the "Message the creator" button
docs/                  featured image and the screenshots used in this README
audit.md               security audit
AI_USAGE.md            how AI tools were used to build this
```

## Limitations

- **Metadata is public.** Sender, recipient, time, attached QOR and padded size are on chain. Content is not.
- **No forward secrecy yet, planned next.** Each inbox has one long-term ML-KEM-1024 key, so an attacker who later steals that key (and recorded the ciphertext) could open past messages. The fix, signed one-time ML-KEM-1024 prekeys (where each inbox publishes a batch signed with its ML-DSA-87 key, a sender takes the next unused one, and the recipient deletes the private half after opening), is designed in [docs/AUDIT.md](docs/AUDIT.md) §5 but **not shipped**. It is the next piece of work, to be built after the hackathon.
- **Card signatures are verified off chain, not yet with on-chain `pqcVerify`.** Readers and the SDK reject a forged card before sealing; moving that check into the contract (`pqcVerify`, `0x…0a01`) is also planned. See [docs/AUDIT.md](docs/AUDIT.md) §1.
- **Testnet only.** QoreChain mainnet needs an outside review of the contract first.
- **A live EVM window** opened by the owner could be used by someone holding only the classical key, within that window's limits (one transaction, the mailbox only, about ten minutes). Whisper sends right after QoreX opens it. Closing this fully is a QoreChain protocol change.
- **The browser is the trust boundary.** A compromised device or a weak password defeats any web wallet.
- **Lost key, lost history.** Without the backup file and its password, old messages cannot be decrypted.
- **Trusted RPC.** Reads use QoreChain's public RPC. A dishonest node could hide messages; it cannot forge them.

## Credits and licence

- Built on QoreChain's own libraries: `@qorechain/sdk`, `@qorechain/qoreseal` (ML-KEM-1024) and `@qorechain/qoresign` (hybrid signatures), and the QoreX wallet.
- Landing page built with the [Taste skill](https://github.com/Leonxlnx/taste-skill) design kit (files in `apps/web/public/assets`), with design guidance from [UI/UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill).
- [viem](https://viem.sh) for EVM reads and writes, [Foundry](https://book.getfoundry.sh) for the contract and its tests, [@noble](https://paulmillr.com/noble/) curves and hashes, React and Vite. Icons from [Lucide](https://lucide.dev). Fonts Gabarito, Figtree and DM Mono via Fontsource.
- Built with AI tools: see [AI_USAGE.md](AI_USAGE.md).

MIT licence, see [LICENSE](LICENSE).
