// Escrow of the wrapping key to the team's SSH public keys. The key is
// encrypted with RSA-OAEP (SHA-256) to each recipient's RSA public key, so
// whoever creates it needs no access to the team's password manager, and
// whoever holds one recipient's private key can recover it, with Portona or
// with plain `openssl pkeyutl`.
//
// From format 2, each ciphertext carries an OAEP label naming the account,
// Worker, binding and key id, so an escrow relabelled for another Worker or
// key won't decrypt. Format 1 (v0.6.1) has no label and is still read.

export const ESCROW_FORMAT = "portona-escrow/2"
const LEGACY_FORMAT = "portona-escrow/1"
export const MIN_RSA_BITS = 3072

export type Recipient = {
  // OpenSSH's fingerprint: SHA256:<unpadded base64 of the key's SHA-256>,
  // as `ssh-keygen -lf` and 1Password show it.
  readonly fingerprint: string
  readonly comment: string
  readonly key: CryptoKey
}

export type Escrow = {
  readonly format: typeof ESCROW_FORMAT | typeof LEGACY_FORMAT
  // Absent in format 1.
  readonly account?: string
  readonly worker: string
  readonly binding: string
  readonly key_id: string
  readonly created_at: string
  readonly recipients: ReadonlyArray<{
    readonly fingerprint: string
    readonly comment: string
    readonly alg: "RSA-OAEP-256"
    readonly ciphertext: string
  }>
}

export const isEscrow = (json: unknown): json is Escrow => {
  const e = json as Partial<Escrow> | null
  return (
    (e?.format === ESCROW_FORMAT || e?.format === LEGACY_FORMAT) &&
    typeof e.worker === "string" &&
    typeof e.binding === "string" &&
    typeof e.key_id === "string" &&
    (e.format === LEGACY_FORMAT || typeof e.account === "string") &&
    Array.isArray(e.recipients)
  )
}

// The OAEP label: the format, account, Worker, binding and key id, one per
// line, in UTF-8. OpenSSL takes it as hex: -pkeyopt rsa_oaep_label:<hex>.
export const labelOf = (e: Pick<Escrow, "format" | "account" | "worker" | "binding" | "key_id">) =>
  e.format === LEGACY_FORMAT
    ? undefined
    : new TextEncoder().encode(
        [e.format, e.account ?? "", e.worker, e.binding, e.key_id].join("\n"),
      )

const oaep = (label: Uint8Array<ArrayBuffer> | undefined): RsaOaepParams =>
  label ? { name: "RSA-OAEP", label } : { name: "RSA-OAEP" }
const IMPORT = { name: "RSA-OAEP", hash: "SHA-256" } as const

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
const b64url = (bytes: Uint8Array) =>
  b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const equal = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i])
const concat = (parts: ReadonlyArray<Uint8Array>) => {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

// An integer's magnitude, without leading zero bytes.
const unsigned = (bytes: Uint8Array) => {
  let start = 0
  while (start < bytes.length - 1 && bytes[start] === 0) start++
  return bytes.slice(start)
}
// RFC 4253 wire encoding of an ssh-rsa public key: string "ssh-rsa",
// mpint e, mpint n, each with a 4-byte length, in canonical form.
const mpint = (bytes: Uint8Array) => {
  const magnitude = unsigned(bytes)
  return magnitude[0] & 0x80 ? Uint8Array.of(0, ...magnitude) : magnitude
}
const field = (bytes: Uint8Array) => {
  const out = new Uint8Array(4 + bytes.length)
  new DataView(out.buffer).setUint32(0, bytes.length)
  out.set(bytes, 4)
  return out
}
const wireOf = (e: Uint8Array, n: Uint8Array) =>
  concat([new TextEncoder().encode("ssh-rsa"), mpint(e), mpint(n)].map(field))

const fingerprintOf = async (wire: Uint8Array<ArrayBuffer>) =>
  `SHA256:${b64(new Uint8Array(await crypto.subtle.digest("SHA-256", wire))).replace(/=+$/, "")}`

// Parses an authorized_keys-style file: one public key per line; blank lines
// and lines starting with # are skipped. Every key must be a canonically
// encoded ssh-rsa key of at least MIN_RSA_BITS bits (Ed25519 keys can only
// sign, not encrypt), and no key may appear twice.
export const parseRecipients = async (text: string): Promise<Array<Recipient>> => {
  const recipients: Array<Recipient> = []
  for (const line of text.split("\n").map((l) => l.trim())) {
    if (!line || line.startsWith("#")) continue
    const [type, data, ...comment] = line.split(/\s+/)
    if (type !== "ssh-rsa" || !data) {
      throw new Error(
        `${type} keys can't be escrow recipients: use an RSA key of ${MIN_RSA_BITS} bits or more`,
      )
    }
    const wire = unb64(data)
    const view = new DataView(wire.buffer)
    const fields: Array<Uint8Array> = []
    for (let offset = 0; offset + 4 <= wire.length;) {
      const length = view.getUint32(offset)
      fields.push(wire.slice(offset + 4, offset + 4 + length))
      offset += 4 + length
    }
    const [, e, n] = fields
    // Re-encoding must give back the same bytes, so the fingerprint is the
    // one the recipient's own key has: no padding, truncation, extra fields
    // or non-canonical integers.
    if (fields.length !== 3 || !equal(wireOf(e, n), wire)) {
      throw new Error("a recipient's ssh-rsa key is malformed")
    }
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: "RSA", e: b64url(unsigned(e)), n: b64url(unsigned(n)), alg: "RSA-OAEP-256" },
      IMPORT,
      true,
      ["encrypt"],
    )
    const bits = (key.algorithm as RsaHashedKeyAlgorithm).modulusLength
    if (bits < MIN_RSA_BITS) {
      throw new Error(`a recipient's RSA key has ${bits} bits; use ${MIN_RSA_BITS} or more`)
    }
    const fingerprint = await fingerprintOf(wire)
    if (recipients.some((r) => r.fingerprint === fingerprint)) {
      throw new Error(`${fingerprint} is listed twice`)
    }
    recipients.push({ fingerprint, comment: comment.join(" "), key })
  }
  if (recipients.length === 0) throw new Error("there are no recipients")
  return recipients
}

export const escrowTo = async (
  recipients: ReadonlyArray<Recipient>,
  raw: Uint8Array<ArrayBuffer>,
  label: Uint8Array<ArrayBuffer> | undefined,
): Promise<Escrow["recipients"]> =>
  Promise.all(
    recipients.map(async (r) => ({
      fingerprint: r.fingerprint,
      comment: r.comment,
      alg: "RSA-OAEP-256" as const,
      ciphertext: b64(new Uint8Array(await crypto.subtle.encrypt(oaep(label), r.key, raw))),
    })),
  )

// A minimal DER reader: the element at `at`, its tag and where its content
// starts and ends.
const element = (der: Uint8Array, at: number) => {
  const tag = der[at]
  let length = der[at + 1]
  let start = at + 2
  if (length & 0x80) {
    const count = length & 0x7f
    length = 0
    for (let i = 0; i < count; i++) length = length * 256 + der[start + i]
    start += count
  }
  if (tag === undefined || start + length > der.length) throw new Error("malformed DER")
  return { tag, start, end: start + length }
}
const children = (der: Uint8Array, parent: { start: number; end: number }) => {
  const out: Array<ReturnType<typeof element>> = []
  for (let at = parent.start; at < parent.end; at = out.at(-1)!.end) out.push(element(der, at))
  return out
}
const lengthOf = (n: number) =>
  n < 0x80
    ? Uint8Array.of(n)
    : n < 0x100
      ? Uint8Array.of(0x81, n)
      : Uint8Array.of(0x82, n >> 8, n & 0xff)
const tlv = (tag: number, content: Uint8Array) =>
  concat([Uint8Array.of(tag), lengthOf(content.length), content])
// AlgorithmIdentifier { rsaEncryption, NULL }.
const RSA_ALGORITHM = Uint8Array.from([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
])

// Reads an unencrypted RSA private key in PEM: PKCS#8 (BEGIN PRIVATE KEY, as
// 1Password exports it) or PKCS#1 (BEGIN RSA PRIVATE KEY). Returns it as
// PKCS#8 DER, with its public modulus and exponent.
const readPrivateKey = (pem: string) => {
  const block = pem.match(
    /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END \1?PRIVATE KEY-----/,
  )
  if (!block) {
    throw new Error(
      "the private key must be an unencrypted RSA key in PKCS#8 (BEGIN PRIVATE KEY) or PKCS#1 (BEGIN RSA PRIVATE KEY) PEM",
    )
  }
  const body = unb64(block[2].replace(/\s+/g, ""))
  let pkcs1 = body
  let pkcs8 = body
  if (block[1]) {
    pkcs8 = tlv(0x30, concat([Uint8Array.of(0x02, 0x01, 0x00), RSA_ALGORITHM, tlv(0x04, body)]))
  } else {
    const [, algorithm, octets] = children(body, element(body, 0))
    if (
      !algorithm ||
      !octets ||
      !equal(body.slice(algorithm.start - 2, algorithm.end), RSA_ALGORITHM)
    ) {
      throw new Error("the private key isn't an RSA key")
    }
    pkcs1 = body.slice(octets.start, octets.end)
  }
  const [, n, e] = children(pkcs1, element(pkcs1, 0))
  if (!n || !e) throw new Error("malformed RSA private key")
  return { pkcs8, n: pkcs1.slice(n.start, n.end), e: pkcs1.slice(e.start, e.end) }
}

// Decrypts an escrow with one recipient's private key. The key is imported
// non-extractable; its fingerprint comes from its own public half. Returns
// the raw key and which recipient it was.
export const recoverWith = async (escrow: Escrow, pem: string) => {
  const { pkcs8, n, e } = readPrivateKey(pem)
  const fingerprint = await fingerprintOf(wireOf(e, n))
  const entry = escrow.recipients.find((r) => r.fingerprint === fingerprint)
  if (!entry) throw new Error(`${fingerprint} is not a recipient of this escrow`)
  const key = await crypto.subtle.importKey("pkcs8", pkcs8, IMPORT, false, ["decrypt"])
  const raw = await crypto.subtle
    .decrypt(oaep(labelOf(escrow)), key, unb64(entry.ciphertext))
    .then((plain) => new Uint8Array(plain))
    .catch(() => {
      throw new Error(
        `${fingerprint}'s entry doesn't decrypt for ${escrow.binding} ${escrow.key_id} of ${escrow.worker}: the file was changed`,
      )
    })
  return { raw, fingerprint }
}
