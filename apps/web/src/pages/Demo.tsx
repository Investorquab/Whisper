import { generateInboxKeys, inboxKeysFromSeed, openMessage, sealMessage, type InboxKeys, type WhisperPayload } from "@whisper/sdk";
import { ExternalLink, KeyRound, Loader2, Lock, MailOpen, ShieldCheck, ShieldX } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { hexToBytes, parseAbiItem, toHex } from "viem";
import { Address } from "../components/Address";
import { Button, Notice, Spinner } from "../components/ui";
import { useSession } from "../state/session";
import demoRun from "../demo/demo-run.json";

const EXPLORER = demoRun.explorer;
const txUrl = (tx: string) => `${EXPLORER}/tx/${tx}`;
const MESSAGE_EVENT = parseAbiItem("event Message(address indexed to, address indexed from, uint256 indexed id, uint256 attached, bytes envelope)");
const hexPreview = (bytes: Uint8Array, head = 24) => toHex(bytes.slice(0, head)).slice(2) + "…" + toHex(bytes.slice(-4)).slice(2);

/** The eight recorded classical-key attacks (audit.md section 7 / README). A thief holding only the
 *  victim's secp256k1 key — the key a quantum computer could one day derive — tries each on testnet. */
const ATTACKS: { attempt: string; result: string }[] = [
  { attempt: "EVM transfer to the thief", result: "Blocked by QoreChain (no EVM window)" },
  { attempt: "Send a Whisper message as the victim", result: "Blocked by QoreChain" },
  { attempt: "Native transfer, classical signature only", result: "Blocked: code 20, hybrid signature required" },
  { attempt: "Open an EVM window, classical only", result: "Blocked: code 20" },
  { attempt: "Open an EVM window with the attacker's own ML-DSA key", result: "Blocked: code 21, PQC verification failed" },
  { attempt: "Replace the victim's ML-DSA key", result: "Blocked: code 234" },
  { attempt: "Forge a signed Whisper message", result: "Rejected by Whisper (signature check)" },
  { attempt: "Forge a Whisper card to swap the inbox key", result: "Rejected by Whisper (card does not verify)" },
];

/**
 * Public page: a judge can see Whisper work end to end with no wallet. A message was sealed with
 * ML-KEM-1024, sent through the pqcKeyStatus-gated WhisperMailbox on QoreChain testnet, and is opened
 * live in this browser from the chain. Every step links to the real transaction.
 */
export function DemoPage() {
  const s = useSession();
  const bob = useMemo(() => inboxKeysFromSeed(hexToBytes(demoRun.bob.inboxSeedHex as `0x${string}`)), []);
  const bobMlkem = useMemo(() => hexToBytes(demoRun.bob.mlkemPublicKeyHex as `0x${string}`), []);

  // Open the actual on-chain message in the browser, from the chain, with Bob's ML-KEM-1024 key.
  const [onChain, setOnChain] = useState<{ status: "loading" } | { status: "opened"; body: string; block: bigint } | { status: "error"; reason: string }>({ status: "loading" });
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        // Read the exact on-chain Message event (we know its block) and open it with Bob's key.
        const block = BigInt(demoRun.message.block);
        const logs = await s.client.publicClient.getLogs({
          address: demoRun.mailbox as `0x${string}`,
          event: MESSAGE_EVENT,
          args: { to: demoRun.bob.evm as `0x${string}` },
          fromBlock: block,
          toBlock: block,
        });
        const log = logs.find((l) => l.transactionHash?.toLowerCase() === demoRun.message.tx.toLowerCase());
        if (!log?.args.envelope) throw new Error("The demo message was not found on chain. Try again in a moment.");
        const payload = openMessage({ chainId: demoRun.network, from: demoRun.alice.evm, to: demoRun.bob.evm, envelope: hexToBytes(log.args.envelope), keys: bob });
        if (live) setOnChain({ status: "opened", body: payload.body, block });
      } catch (e) {
        if (live) setOnChain({ status: "error", reason: (e as Error).message });
      }
    })();
    return () => {
      live = false;
    };
  }, [s.client, bob]);

  return (
    <div className="check">
      <p className="eyebrow">Try it — no wallet</p>
      <h1 className="check__title">A sealed message, end to end on QoreChain</h1>
      <p className="muted">
        This page uses two <strong>demo-only</strong> inboxes on QoreChain testnet. Everything here is real: the message was sealed with ML-KEM-1024, sent through Whisper's
        post-quantum-gated contract, and is opened below in your own browser — straight from the chain. No wallet, nothing installed.
      </p>

      <SealedMessage onChain={onChain} />
      <LiveCrypto bob={bob} bobMlkem={bobMlkem} />
      <AttackReplay bob={bob} bobMlkem={bobMlkem} />

      <p className="muted small">
        The two inboxes are demo-only keys generated for this page; their keys protect nothing real. Read the whole attack write-up in{" "}
        <a href="https://github.com/Investorquab/Whisper/blob/main/audit.md" target="_blank" rel="noreferrer">
          audit.md
        </a>
        .
      </p>
    </div>
  );
}

function PartyRow() {
  return (
    <div className="row" style={{ gap: "1.5rem", flexWrap: "wrap" }}>
      <div className="stack" style={{ gap: "0.2rem" }}>
        <span className="muted small">From (demo sender)</span>
        <Address value={demoRun.alice.evm} label="Alice" />
      </div>
      <div className="stack" style={{ gap: "0.2rem" }}>
        <span className="muted small">To (demo inbox)</span>
        <Address value={demoRun.bob.evm} label="Bob" />
      </div>
    </div>
  );
}

function Step({ n, icon, title, children }: { n: number; icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div className="row" style={{ alignItems: "flex-start", gap: "0.75rem" }}>
      <span className="badge badge--accent" aria-hidden="true" style={{ flex: "0 0 auto" }}>
        {n}
      </span>
      <div className="stack" style={{ gap: "0.25rem" }}>
        <strong className="row" style={{ gap: "0.4rem", alignItems: "center" }}>
          {icon} {title}
        </strong>
        <div className="muted small">{children}</div>
      </div>
    </div>
  );
}

function SealedMessage({ onChain }: { onChain: { status: "loading" } | { status: "opened"; body: string; block: bigint } | { status: "error"; reason: string } }) {
  return (
    <section className="card stack" aria-live="polite">
      <PartyRow />
      <Step n={1} icon={<Lock className="inline-icon" aria-hidden="true" />} title="Sealed with ML-KEM-1024">
        The message was sealed in the sender's browser to Bob's ML-KEM-1024 key. The contract only ever stored ciphertext.
      </Step>
      <Step n={2} icon={<KeyRound className="inline-icon" aria-hidden="true" />} title="Bob's key, published through the gated contract">
        Bob's key could only be published because his account has a proven ML-DSA-87 identity (the <code>pqcKeyStatus</code> gate).{" "}
        <a href={txUrl(demoRun.publishKeyTx)} target="_blank" rel="noreferrer">
          publishKey tx <ExternalLink className="inline-icon" aria-hidden="true" />
        </a>
      </Step>
      <Step n={3} icon={<MailOpen className="inline-icon" aria-hidden="true" />} title="Sent on QoreChain testnet">
        Sealed and sent through WhisperMailbox inside an ML-DSA-87-signed window.{" "}
        <a href={txUrl(demoRun.message.tx)} target="_blank" rel="noreferrer">
          send tx <ExternalLink className="inline-icon" aria-hidden="true" />
        </a>
        {" · block "}
        {demoRun.message.block}
      </Step>

      {onChain.status === "loading" && (
        <div className="centered">
          <Spinner label="Opening the message from the chain" />
          <p className="muted small">Reading Bob's mailbox from QoreChain and opening it…</p>
        </div>
      )}
      {onChain.status === "opened" && (
        <div className="stack" style={{ gap: "0.5rem" }}>
          <div className="row" style={{ gap: "0.5rem", alignItems: "center" }}>
            <ShieldCheck className="inline-icon" aria-hidden="true" />
            <strong>Opened in your browser with Bob's ML-KEM-1024 private key</strong>
          </div>
          <blockquote className="check__quote">{onChain.body}</blockquote>
          <p className="muted small">Read from the chain at block {onChain.block.toString()}. The chain held only ciphertext; this text never left a browser.</p>
        </div>
      )}
      {onChain.status === "error" && (
        <Notice tone="warn" title="Could not open the on-chain message right now">
          {onChain.reason}
        </Notice>
      )}
    </section>
  );
}

function LiveCrypto({ bob, bobMlkem }: { bob: InboxKeys; bobMlkem: Uint8Array }) {
  const [text, setText] = useState("Meet me where the lattice folds. — your turn");
  const [out, setOut] = useState<{ cipher: string; opened: string } | { error: string }>();
  const [busy, setBusy] = useState(false);

  function run() {
    setBusy(true);
    try {
      const payload: WhisperPayload = { v: 1, type: "text", body: text, ts: Date.now() };
      const envelope = sealMessage({ chainId: demoRun.network, from: demoRun.alice.evm, to: demoRun.bob.evm, payload, recipientKey: bobMlkem });
      const opened = openMessage({ chainId: demoRun.network, from: demoRun.alice.evm, to: demoRun.bob.evm, envelope, keys: bob });
      setOut({ cipher: hexPreview(envelope), opened: opened.body });
    } catch (e) {
      setOut({ error: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card stack">
      <strong>Seal and open one yourself, live in this browser</strong>
      <p className="muted small">Type anything. Whisper seals it to Bob's ML-KEM-1024 key and opens it again — the same code the app runs, no network needed.</p>
      <textarea className="input" rows={2} value={text} maxLength={400} onChange={(e) => setText(e.target.value)} spellCheck={false} aria-label="Message to seal" />
      <div className="row">
        <Button icon={<Lock />} loading={busy} onClick={run} disabled={!text.trim()}>
          Seal &amp; open
        </Button>
      </div>
      {out && "cipher" in out && (
        <div className="stack" style={{ gap: "0.4rem" }}>
          <div className="muted small">Ciphertext (ML-KEM-1024 sealed, preview):</div>
          <code className="mono" style={{ wordBreak: "break-all", fontSize: "0.8em" }}>
            {out.cipher}
          </code>
          <div className="row" style={{ gap: "0.5rem", alignItems: "center" }}>
            <ShieldCheck className="inline-icon" aria-hidden="true" />
            <span>
              Opened: <strong>{out.opened}</strong>
            </span>
          </div>
        </div>
      )}
      {out && "error" in out && (
        <Notice tone="danger" title="Could not seal">
          {out.error}
        </Notice>
      )}
    </section>
  );
}

function AttackReplay({ bob, bobMlkem }: { bob: InboxKeys; bobMlkem: Uint8Array }) {
  const [wrongKey, setWrongKey] = useState<"idle" | "running" | "failed" | "unexpected">("idle");

  function tryWrongKey() {
    setWrongKey("running");
    try {
      const payload: WhisperPayload = { v: 1, type: "text", body: "secret for Bob only", ts: Date.now() };
      const envelope = sealMessage({ chainId: demoRun.network, from: demoRun.alice.evm, to: demoRun.bob.evm, payload, recipientKey: bobMlkem });
      // An attacker with their own key, not Bob's, tries to open it.
      const attacker: InboxKeys = generateInboxKeys();
      try {
        openMessage({ chainId: demoRun.network, from: demoRun.alice.evm, to: demoRun.bob.evm, envelope, keys: attacker });
        setWrongKey("unexpected");
      } catch {
        // Sanity: Bob's own key still opens it.
        openMessage({ chainId: demoRun.network, from: demoRun.alice.evm, to: demoRun.bob.evm, envelope, keys: bob });
        setWrongKey("failed");
      }
    } catch {
      setWrongKey("unexpected");
    }
  }

  return (
    <section className="card stack">
      <strong>What a thief with only the classical key can&apos;t do</strong>
      <p className="muted small">
        The headline attack hands an attacker a victim&apos;s secp256k1 key — the key a quantum computer could one day derive from a public key — and tries eight attacks on the live
        testnet. Every one is blocked.
      </p>
      <div className="facts" style={{ display: "grid", gap: "0.35rem" }}>
        {ATTACKS.map((a) => (
          <div key={a.attempt} className="row" style={{ justifyContent: "space-between", gap: "1rem", alignItems: "baseline", flexWrap: "wrap" }}>
            <span>{a.attempt}</span>
            <span className="badge badge--neutral" style={{ flex: "0 0 auto" }}>
              <ShieldX className="inline-icon" aria-hidden="true" /> {a.result}
            </span>
          </div>
        ))}
      </div>
      <div className="stack" style={{ gap: "0.4rem" }}>
        <div className="row">
          <Button variant="secondary" icon={wrongKey === "running" ? <Loader2 /> : <ShieldX />} onClick={tryWrongKey}>
            Try to open Bob&apos;s message with the wrong key
          </Button>
        </div>
        {wrongKey === "failed" && (
          <Notice tone="info" title="Sealed stays sealed">
            A different ML-KEM-1024 key cannot open it; only Bob&apos;s key does. Confidentiality holds even against someone who intercepts the ciphertext.
          </Notice>
        )}
        {wrongKey === "unexpected" && (
          <Notice tone="danger" title="Unexpected">
            This should not happen — please report it.
          </Notice>
        )}
      </div>
    </section>
  );
}
