import { describe, expect, it } from "vitest";
import {
  FEST_TOKENS,
  festToken,
  formatTokenAmount,
  isWhisperError,
  parseTokenAmount,
  WhisperClient,
  type Recipient,
  type WhisperPayload,
} from "../src/index.js";

describe("fest tokens", () => {
  it("lists fUSD, fETH and fBTC with their published decimals", () => {
    expect(FEST_TOKENS.map((t) => t.symbol)).toEqual(["fUSD", "fETH", "fBTC"]);
    expect(FEST_TOKENS.find((t) => t.symbol === "fUSD")?.decimals).toBe(6);
    expect(FEST_TOKENS.find((t) => t.symbol === "fETH")?.decimals).toBe(18);
    expect(FEST_TOKENS.find((t) => t.symbol === "fBTC")?.decimals).toBe(8);
  });

  it("looks a token up by address, case-insensitively", () => {
    const fusd = FEST_TOKENS[0]!;
    expect(festToken(fusd.address.toLowerCase())?.symbol).toBe("fUSD");
    expect(festToken(fusd.address.toUpperCase().replace("0X", "0x"))?.symbol).toBe("fUSD");
    expect(festToken("0x0000000000000000000000000000000000000000")).toBeUndefined();
  });

  it("parses and formats amounts in the token's own decimals", () => {
    const fusd = FEST_TOKENS[0]!; // 6 decimals
    const fbtc = FEST_TOKENS[2]!; // 8 decimals
    expect(parseTokenAmount(fusd, "12.5")).toBe(12_500_000n);
    expect(formatTokenAmount(fusd, 12_500_000n)).toBe("12.5");
    expect(parseTokenAmount(fbtc, "0.02")).toBe(2_000_000n);
  });
});

describe("sendWithToken guards", () => {
  const client = new WhisperClient(); // no provider: every guard below throws before any wallet call
  const fusd = FEST_TOKENS[0]!;
  const payload: WhisperPayload = { v: 1, type: "text", body: "hi", ts: Date.now() };
  const ready: Recipient = {
    address: "0x38A370ecD9A2E43686cF2ea48950216eb6E1929d",
    inbox: "0x38A370ecD9A2E43686cF2ea48950216eb6E1929d",
    status: "ready",
    hasPqcKey: true,
    key: { source: "whisper", mlkemPublicKey: new Uint8Array(1568), cardVerified: true },
  };
  const base = { from: ready.address, token: fusd.address, amount: 1_000_000n, payload };

  it("refuses an inbox with no key", async () => {
    await expect(client.sendWithToken({ ...base, recipient: { ...ready, status: "no-key", key: undefined } })).rejects.toSatisfy((e) => isWhisperError(e, "NO_KEY"));
  });

  it("refuses an untrusted key", async () => {
    await expect(client.sendWithToken({ ...base, recipient: { ...ready, status: "untrusted-key" } })).rejects.toSatisfy((e) => isWhisperError(e, "INVALID_CARD"));
  });

  it("refuses a blocked sender", async () => {
    await expect(client.sendWithToken({ ...base, recipient: { ...ready, blocked: true } })).rejects.toSatisfy((e) => isWhisperError(e, "SENDER_BLOCKED"));
  });

  it("refuses a request-only recipient (a token cannot ride a contact request)", async () => {
    await expect(client.sendWithToken({ ...base, recipient: { ...ready, requestOnly: true } })).rejects.toSatisfy((e) => isWhisperError(e, "REQUEST_ONLY"));
  });

  it("refuses a request payload and a zero amount", async () => {
    await expect(client.sendWithToken({ ...base, recipient: ready, payload: { ...payload, type: "request" } })).rejects.toSatisfy((e) => isWhisperError(e, "INVALID_ATTACHMENT"));
    await expect(client.sendWithToken({ ...base, recipient: ready, amount: 0n })).rejects.toSatisfy((e) => isWhisperError(e, "INVALID_ATTACHMENT"));
  });
});
