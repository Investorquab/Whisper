import type { WhisperNetwork } from "@whisper/sdk";

/** Reads `keyVersion(account)` from a given mailbox (0 = the account never published there). */
export type ReadKeyVersion = (mailbox: `0x${string}`, account: `0x${string}`) => Promise<bigint>;

/**
 * True when `account` published a key on the network's previous mailbox but has none on the
 * current one — the mailbox was redeployed, so the key must be re-published before the inbox works.
 *
 * `hasCurrentKey` is whether a key is already published on the current mailbox (from the session).
 * Only when it is false and a previous mailbox is configured do we read the old contract, so a
 * brand-new inbox makes no extra call. Any read failure is treated as "no migration needed" so the
 * normal setup flow still runs.
 */
export async function needsKeyMigration(
  readKeyVersion: ReadKeyVersion,
  network: WhisperNetwork,
  account: `0x${string}`,
  hasCurrentKey: boolean,
): Promise<boolean> {
  if (hasCurrentKey || !network.previousMailbox) return false;
  try {
    return (await readKeyVersion(network.previousMailbox, account)) > 0n;
  } catch {
    return false;
  }
}
