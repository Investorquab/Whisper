import { QORECHAIN_TESTNET, type WhisperNetwork } from "@whisper/sdk";
import { describe, expect, it, vi } from "vitest";
import { needsKeyMigration } from "./migration";

const ACCOUNT = "0x03c3a5a2aFae3dEFfD7aAa02517E13993af26ec4" as const;

describe("needsKeyMigration", () => {
  it("prompts a migration when the previous mailbox holds a key and the current one does not", async () => {
    const read = vi.fn(async () => 2n);
    expect(await needsKeyMigration(read, QORECHAIN_TESTNET, ACCOUNT, false)).toBe(true);
    expect(read).toHaveBeenCalledWith(QORECHAIN_TESTNET.previousMailbox, ACCOUNT);
  });

  it("does not prompt when the account has a key on the current mailbox (and never reads the old one)", async () => {
    const read = vi.fn(async () => 2n);
    expect(await needsKeyMigration(read, QORECHAIN_TESTNET, ACCOUNT, true)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it("does not prompt when the previous mailbox never held a key for this account", async () => {
    const read = vi.fn(async () => 0n);
    expect(await needsKeyMigration(read, QORECHAIN_TESTNET, ACCOUNT, false)).toBe(false);
  });

  it("does not prompt when there is no previous mailbox configured", async () => {
    const read = vi.fn(async () => 2n);
    const network: WhisperNetwork = { ...QORECHAIN_TESTNET, previousMailbox: undefined };
    expect(await needsKeyMigration(read, network, ACCOUNT, false)).toBe(false);
    expect(read).not.toHaveBeenCalled();
  });

  it("treats a read failure as no migration so the normal setup flow still runs", async () => {
    const read = vi.fn(async () => {
      throw new Error("rpc down");
    });
    expect(await needsKeyMigration(read, QORECHAIN_TESTNET, ACCOUNT, false)).toBe(false);
  });
});
