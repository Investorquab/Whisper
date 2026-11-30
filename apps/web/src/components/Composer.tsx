import { FEST_TOKENS, MAX_BODY_LENGTH, explainError, formatTokenAmount, parseTokenAmount, signedStatement, type Recipient, type WhisperPayload, type WhisperToken } from "@whisper/sdk";
import { ExternalLink, FileSignature, Paperclip, Send, X } from "lucide-react";
import { useEffect, useId, useState, type FormEvent } from "react";
import { formatEther, parseEther } from "viem";
import { signStatement, WalletError } from "../lib/qorex";
import { useSession } from "../state/session";
import { Button, Notice } from "./ui";

export interface SentInfo {
  hash: `0x${string}`;
  payload: WhisperPayload;
  recipient: Recipient;
  attached: bigint;
}

function readableError(error: unknown): string {
  if (error instanceof WalletError) return error.message;
  return explainError(error).message;
}

/** Message box with optional attached QOR and the opt-in ML-DSA-87 signature. */
export function Composer({
  recipient,
  replyTo,
  initialDraft = "",
  replyPreview,
  onCancelReply,
  onSent,
  compact,
}: {
  recipient?: Recipient;
  replyTo?: string;
  replyPreview?: string;
  onCancelReply?: () => void;
  initialDraft?: string;
  onSent?: (info: SentInfo) => void;
  compact?: boolean;
}) {
  const s = useSession();
  const ids = useId();
  const [body, setBody] = useState(initialDraft);
  const [attachOpen, setAttachOpen] = useState(false);
  const [amount, setAmount] = useState("");
  const [asset, setAsset] = useState<string>("QOR");
  const [balance, setBalance] = useState<bigint>();
  const [sign, setSign] = useState(false);
  const [phase, setPhase] = useState<"idle" | "signing" | "approving" | "sending" | "confirming">("idle");
  const [error, setError] = useState<string>();
  const [sent, setSent] = useState<{ hash: string; block: bigint; request: boolean }>();

  useEffect(() => {
    if (!sent || !compact) return;
    const t = setTimeout(() => setSent(undefined), 4500);
    return () => clearTimeout(t);
  }, [sent, compact]);

  const canSend = Boolean(recipient && recipient.status === "ready" && !recipient.blocked && s.keys && s.account);
  const requestOnly = Boolean(recipient?.requestOnly);
  const length = [...body].length;
  const token: WhisperToken | undefined = asset === "QOR" ? undefined : FEST_TOKENS.find((t) => t.symbol === asset);
  // Native QOR attached (0 when a token is chosen); token amount in the token's base units.
  let attach = 0n;
  let tokenAmount = 0n;
  let amountError: string | undefined;
  if (attachOpen && amount.trim()) {
    try {
      const parsed = token ? parseTokenAmount(token, amount.trim()) : parseEther(amount.trim() as `${number}`);
      if (parsed <= 0n) amountError = "Enter a positive amount.";
      else if (balance !== undefined && parsed > balance) amountError = `You only have ${token ? formatTokenAmount(token, balance) : formatEther(balance)} ${asset}.`;
      else if (token) tokenAmount = parsed;
      else attach = parsed;
    } catch {
      amountError = token ? `Enter a ${asset} amount, like 10` : "Enter an amount like 0.5";
    }
  }
  const fee = s.client.network.messageFee;

  // The signed-in account's balance of the chosen token, to catch "not enough" before QoreX asks.
  useEffect(() => {
    if (!token || !s.account) return setBalance(undefined);
    let live = true;
    s.client
      .tokenBalance(s.account.evmAddress, token.address)
      .then((b) => live && setBalance(b))
      .catch(() => live && setBalance(undefined));
    return () => {
      live = false;
    };
  }, [token, s.account, s.client]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!recipient || !s.keys || !s.account || !s.qorex) return;
    if (!body.trim()) return setError("Write a message first.");
    if (length > MAX_BODY_LENGTH) return setError(`Messages are at most ${MAX_BODY_LENGTH} characters.`);
    if (amountError) return setError(amountError);
    setError(undefined);
    setSent(undefined);
    try {
      const ts = Date.now();
      const payload: WhisperPayload = { v: 1, type: requestOnly ? "request" : "text", body: body.trim(), ts, ...(replyTo ? { replyTo } : {}) };
      if (sign) {
        setPhase("signing");
        const statement = signedStatement({ chainId: s.client.network.chainId, from: s.account.evmAddress, to: recipient.inbox, ts, body: payload.body });
        const signature = await signStatement(s.qorex, s.account.qorAddress, statement);
        payload.signed = { statement, signature };
      }
      let hash: `0x${string}`;
      if (token && tokenAmount > 0n && !requestOnly) {
        // Approve the mailbox for this token only if needed, then send; the token moves in the same tx.
        setPhase("approving");
        await s.client.ensureTokenAllowance(s.account.evmAddress, token.address, tokenAmount);
        setPhase("sending");
        hash = await s.client.sendWithToken({ from: s.account.evmAddress, recipient, payload, senderKeys: s.keys, token: token.address, amount: tokenAmount });
      } else {
        setPhase("sending");
        hash = await s.client.send({ from: s.account.evmAddress, recipient, payload, senderKeys: s.keys, attach: requestOnly ? 0n : attach });
      }
      setPhase("confirming");
      const receipt = await s.client.waitFor(hash);
      setSent({ hash, block: receipt.blockNumber, request: requestOnly });
      onCancelReply?.();
      onSent?.({ hash, payload, recipient, attached: requestOnly ? 0n : attach });
      setBody("");
      setAmount("");
      setAsset("QOR");
      setAttachOpen(false);
      setSign(false);
    } catch (err) {
      setError(readableError(err));
    } finally {
      setPhase("idle");
    }
  }

  const busy = phase !== "idle";
  const label =
    phase === "signing"
      ? "Approve the signature in QoreX…"
      : phase === "approving"
        ? `Approve ${asset} in QoreX…`
        : phase === "sending"
          ? "Approve in QoreX…"
          : phase === "confirming"
            ? "Waiting for QoreChain…"
            : requestOnly
              ? "Send request"
              : "Send";

  return (
    <form className={`composer ${compact ? "composer--compact" : ""}`} onSubmit={submit} noValidate>
      {replyTo && replyPreview && (
        <div className="composer__reply">
          <span className="muted small">Replying to</span>
          <span className="composer__reply-text">{replyPreview}</span>
          <button type="button" className="icon-btn" aria-label="Cancel reply" onClick={onCancelReply}>
            <X aria-hidden="true" />
          </button>
        </div>
      )}
      <label htmlFor={`${ids}-body`} className="sr-only">
        Message
      </label>
      <textarea
        id={`${ids}-body`}
        className="input input--area composer__body"
        placeholder={requestOnly ? "Say who you are and why you are writing" : "Write a message. It is sealed in your browser before it leaves."}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.currentTarget.form as HTMLFormElement | null)?.requestSubmit();
        }}
        disabled={busy || !canSend}
        maxLength={MAX_BODY_LENGTH * 2}
        aria-describedby={`${ids}-count`}
      />
      <div className="composer__tools">
        <div className="composer__toggles">
          {!requestOnly && (
            <button type="button" className={`chip ${attachOpen ? "chip--on" : ""}`} aria-pressed={attachOpen} onClick={() => setAttachOpen((v) => !v)} disabled={busy || !canSend}>
              <Paperclip aria-hidden="true" /> Attach value
            </button>
          )}
          <button
            type="button"
            className={`chip ${sign ? "chip--on" : ""}`}
            aria-pressed={sign}
            onClick={() => setSign((v) => !v)}
            disabled={busy || !canSend}
            title="Adds a portable ML-DSA-87 signature anyone can check. Use it for deals and agreements."
          >
            <FileSignature aria-hidden="true" /> Sign this message
          </button>
        </div>
        <span id={`${ids}-count`} className={`composer__count ${length > MAX_BODY_LENGTH ? "composer__count--over" : ""}`}>
          {length}/{MAX_BODY_LENGTH}
        </span>
      </div>
      {attachOpen && !requestOnly && (
        <div className="composer__attach">
          <label htmlFor={`${ids}-amount`} className="field__label">
            Value to send with this message
          </label>
          <div className="composer__attach-row">
            <input id={`${ids}-amount`} className="input" inputMode="decimal" placeholder={token ? "10" : "0.5"} value={amount} onChange={(e) => setAmount(e.target.value)} disabled={busy} aria-invalid={Boolean(amountError) || undefined} />
            <label htmlFor={`${ids}-asset`} className="sr-only">
              Asset
            </label>
            <select id={`${ids}-asset`} className="input composer__asset" value={asset} onChange={(e) => setAsset(e.target.value)} disabled={busy}>
              <option value="QOR">QOR</option>
              {FEST_TOKENS.map((t) => (
                <option key={t.symbol} value={t.symbol}>
                  {t.symbol}
                </option>
              ))}
            </select>
          </div>
          {token && balance !== undefined && <p className="muted small">You have {formatTokenAmount(token, balance)} {token.symbol}. It moves straight to the recipient in the same transaction.</p>}
          {token && <p className="muted small">First time with {token.symbol}? QoreX asks you to approve it, then to send.</p>}
          {amountError && <p className="field__error">{amountError}</p>}
        </div>
      )}
      {sign && (
        <p className="muted small">
          QoreX will show the exact text you are signing. The recipient (and anyone they share it with) can prove you wrote it. Leave this off for everyday messages.
        </p>
      )}
      {error && <Notice tone="danger" title="Not sent">{error}</Notice>}
      {sent && (
        <Notice key={sent.hash} toast={compact} tone="success" title={sent.request ? "Contact request sent" : "Sent"} action={<a href={s.client.blockUrl(sent.block)} target="_blank" rel="noreferrer" title="Choose Testnet at the top of the explorer if it opens on Mainnet">View block on the explorer <ExternalLink className="inline-icon" aria-hidden="true" /></a>}>
          Sealed with ML-KEM-1024 and stored on QoreChain.
        </Notice>
      )}
      <div className="composer__foot">
        <p className="muted small">
          Fee {formatEther(fee)} QOR
          {attach > 0n ? ` + ${formatEther(attach)} QOR attached` : ""}
          {token && tokenAmount > 0n ? ` + ${formatTokenAmount(token, tokenAmount)} ${token.symbol} attached` : ""}. QoreX asks you to approve.
        </p>
        <Button type="submit" icon={<Send />} loading={busy} disabled={!canSend || !body.trim()}>
          {label}
        </Button>
      </div>
    </form>
  );
}
