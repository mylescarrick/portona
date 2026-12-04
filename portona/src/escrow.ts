// Escrow of the wrapping key to the team's age post-quantum recipients
// (ML-KEM-768 + X25519, `age1pq1…`). Whoever creates it needs no access to
// the team's password manager, and whoever holds one recipient's identity can
// recover it, with Portona or with plain `age` 1.3 or later:
//
//   jq -r .age keys/<file>.json | age -d -i identity.txt
//
// The age file's plaintext is a JSON record naming the account, Worker,
// binding and key id alongside the key, and recovery checks those against the
// escrow's own fields, so an escrow relabelled for another Worker or key is
// refused. Only post-quantum recipients are accepted: a classical X25519 or
// SSH recipient would leave the key open to harvest-now, decrypt-later.
import { armor, Decrypter, Encrypter, identityToRecipient } from "age-encryption"

export const ESCROW_FORMAT = "portona-escrow/3"
const RECIPIENT_PREFIX = "age1pq1"
const IDENTITY_PREFIX = "AGE-SECRET-KEY-PQ-1"

export type Recipient = {
  // The first 16 hex digits of the recipient string's SHA-256: the
  // recipients are about 2,000 characters, too long to compare by eye.
  readonly fingerprint: string
  // The `#` comment line just above it in the recipients file, if any.
  readonly comment: string
  readonly recipient: string
}

export type EscrowMeta = {
  readonly format: typeof ESCROW_FORMAT
  readonly account: string
  readonly worker: string
  readonly binding: string
  readonly key_id: string
}

export type Escrow = EscrowMeta & {
  readonly created_at: string
  readonly recipients: ReadonlyArray<{ readonly fingerprint: string; readonly comment: string }>
  // An ASCII-armored age file.
  readonly age: string
}

const META = ["format", "account", "worker", "binding", "key_id"] as const

export const isEscrow = (json: unknown): json is Escrow => {
  const e = json as Partial<Escrow> | null
  return (
    e?.format === ESCROW_FORMAT &&
    META.every((field) => typeof e[field] === "string") &&
    typeof e.age === "string" &&
    Array.isArray(e.recipients)
  )
}

export const fingerprintOf = async (recipient: string) => {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(recipient)),
  )
  return Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("")
}

// Parses an age recipients file, as `age -R` reads it: one recipient per
// line; blank lines and lines starting with # are skipped, and a # line just
// above a recipient names it. Every recipient must be post-quantum, and none
// may appear twice.
export const parseRecipients = async (text: string): Promise<Array<Recipient>> => {
  const recipients: Array<Recipient> = []
  let comment = ""
  for (const line of text.split("\n").map((l) => l.trim())) {
    if (!line) {
      comment = ""
      continue
    }
    if (line.startsWith("#")) {
      comment = line.replace(/^#\s*/, "")
      continue
    }
    if (!line.startsWith(RECIPIENT_PREFIX) || /\s/.test(line)) {
      throw new Error(
        `${line.slice(0, 16)}… can't be an escrow recipient: use an age post-quantum recipient (age1pq1…), from age-keygen -pq (age 1.3 or later)`,
      )
    }
    // The Encrypter rejects a malformed recipient; try it here, so a bad line
    // is named before anything is generated.
    try {
      new Encrypter().addRecipient(line)
    } catch {
      throw new Error(`the recipient ${line.slice(0, 16)}… is malformed`)
    }
    const fingerprint = await fingerprintOf(line)
    if (recipients.some((r) => r.fingerprint === fingerprint)) {
      throw new Error(`${fingerprint} is listed twice`)
    }
    recipients.push({ fingerprint, comment, recipient: line })
    comment = ""
  }
  if (recipients.length === 0) throw new Error("there are no recipients")
  return recipients
}

const plaintextOf = (meta: EscrowMeta, key: string) =>
  JSON.stringify({ ...Object.fromEntries(META.map((f) => [f, meta[f]])), key })

export const escrowTo = async (
  recipients: ReadonlyArray<Recipient>,
  meta: EscrowMeta,
  key: string,
  createdAt: string,
): Promise<Escrow> => {
  const encrypter = new Encrypter()
  for (const r of recipients) encrypter.addRecipient(r.recipient)
  return {
    ...meta,
    created_at: createdAt,
    recipients: recipients.map(({ fingerprint, comment }) => ({ fingerprint, comment })),
    age: armor.encode(await encrypter.encrypt(plaintextOf(meta, key))),
  }
}

// Decrypts an escrow with one recipient's age identity: the identity file as
// age-keygen writes it, or the bare AGE-SECRET-KEY-PQ-1 line. Returns the
// base64 key and the recipient's fingerprint.
export const recoverWith = async (escrow: Escrow, identityText: string) => {
  const identity = identityText
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith("AGE-SECRET-KEY-"))
  if (!identity?.startsWith(IDENTITY_PREFIX)) {
    throw new Error(`the identity must be an age post-quantum identity (${IDENTITY_PREFIX}…)`)
  }
  const fingerprint = await fingerprintOf(await identityToRecipient(identity))
  if (!escrow.recipients.some((r) => r.fingerprint === fingerprint)) {
    throw new Error(`${fingerprint} is not a recipient of this escrow`)
  }
  const decrypter = new Decrypter()
  decrypter.addIdentity(identity)
  const changed = `the escrow for ${escrow.binding} ${escrow.key_id} of ${escrow.worker} was changed`
  const plain = await decrypter.decrypt(armor.decode(escrow.age), "text").catch(() => {
    throw new Error(`${fingerprint} can't decrypt it: ${changed}`)
  })
  let record: Record<string, unknown>
  try {
    record = JSON.parse(plain) as Record<string, unknown>
  } catch {
    throw new Error(changed)
  }
  if (META.some((f) => record[f] !== escrow[f]) || typeof record.key !== "string") {
    throw new Error(changed)
  }
  return { key: record.key, fingerprint }
}
