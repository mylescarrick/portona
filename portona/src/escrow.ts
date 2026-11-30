// Escrow of the wrapping key to the team's SSH public keys. The key is
// encrypted with RSA-OAEP (SHA-256) to each recipient's RSA public key, so
// whoever creates it needs no access to the team's password manager, and
// whoever holds one recipient's private key can recover it, with Portona or
// with plain `openssl pkeyutl`.

export const ESCROW_FORMAT = "portona-escrow/1"
export const MIN_RSA_BITS = 3072

export type Recipient = {
  // OpenSSH's fingerprint: SHA256:<unpadded base64 of the key's SHA-256>,
  // as `ssh-keygen -lf` and 1Password show it.
  readonly fingerprint: string
  readonly comment: string
  readonly key: CryptoKey
}

export type Escrow = {
  readonly format: typeof ESCROW_FORMAT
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

const OAEP = { name: "RSA-OAEP", hash: "SHA-256" } as const

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const unb64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0))
const b64url = (bytes: Uint8Array) =>
  b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const unb64url = (text: string) => unb64(text.replace(/-/g, "+").replace(/_/g, "/"))

// An mpint's magnitude, without the sign byte JWK doesn't use.
const unsigned = (bytes: Uint8Array) => {
  let start = 0
  while (start < bytes.length - 1 && bytes[start] === 0) start++
  return bytes.slice(start)
}
// RFC 4253 wire encoding of an ssh-rsa public key: string "ssh-rsa",
// mpint e, mpint n, each with a 4-byte length.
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
const wireOf = (e: Uint8Array, n: Uint8Array) => {
  const parts = [new TextEncoder().encode("ssh-rsa"), mpint(e), mpint(n)].map(field)
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0))
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}

const fingerprintOf = async (wire: Uint8Array<ArrayBuffer>) =>
  `SHA256:${b64(new Uint8Array(await crypto.subtle.digest("SHA-256", wire))).replace(/=+$/, "")}`

// Parses an authorized_keys-style file: one public key per line; blank lines
// and lines starting with # are skipped. Every key must be ssh-rsa of at
// least MIN_RSA_BITS bits: Ed25519 keys can only sign, not encrypt.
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
    for (let offset = 0; offset < wire.length;) {
      const length = view.getUint32(offset)
      fields.push(wire.slice(offset + 4, offset + 4 + length))
      offset += 4 + length
    }
    const [name, e, n] = fields
    if (fields.length !== 3 || new TextDecoder().decode(name) !== "ssh-rsa") {
      throw new Error("a recipient's ssh-rsa key is malformed")
    }
    const key = await crypto.subtle.importKey(
      "jwk",
      {
        kty: "RSA",
        e: b64url(unsigned(e)),
        n: b64url(unsigned(n)),
        alg: "RSA-OAEP-256",
        ext: true,
      },
      OAEP,
      true,
      ["encrypt"],
    )
    const bits = (key.algorithm as RsaHashedKeyAlgorithm).modulusLength
    if (bits < MIN_RSA_BITS) {
      throw new Error(`a recipient's RSA key has ${bits} bits; use ${MIN_RSA_BITS} or more`)
    }
    recipients.push({ fingerprint: await fingerprintOf(wire), comment: comment.join(" "), key })
  }
  if (recipients.length === 0) throw new Error("there are no recipients")
  return recipients
}

export const escrowTo = async (
  recipients: ReadonlyArray<Recipient>,
  raw: Uint8Array<ArrayBuffer>,
): Promise<Escrow["recipients"]> =>
  Promise.all(
    recipients.map(async (r) => ({
      fingerprint: r.fingerprint,
      comment: r.comment,
      alg: "RSA-OAEP-256" as const,
      ciphertext: b64(new Uint8Array(await crypto.subtle.encrypt(OAEP, r.key, raw))),
    })),
  )

// Decrypts an escrow with a PKCS#8 PEM private key (`op read` returns RSA
// keys in that form). Returns the raw key and which recipient it was.
export const recoverWith = async (escrow: Escrow, pem: string) => {
  const body = pem.match(/-----BEGIN PRIVATE KEY-----([\s\S]+?)-----END PRIVATE KEY-----/)?.[1]
  if (!body) {
    throw new Error(
      "the private key must be PKCS#8 PEM (-----BEGIN PRIVATE KEY-----), as `op read` returns it",
    )
  }
  const der = unb64(body.replace(/\s+/g, ""))
  const extractable = await crypto.subtle.importKey("pkcs8", der, OAEP, true, ["decrypt"])
  const jwk = await crypto.subtle.exportKey("jwk", extractable)
  const fingerprint = await fingerprintOf(wireOf(unb64url(jwk.e!), unb64url(jwk.n!)))
  const entry = escrow.recipients.find((r) => r.fingerprint === fingerprint)
  if (!entry) throw new Error(`${fingerprint} is not a recipient of this escrow`)
  const raw = new Uint8Array(
    await crypto.subtle.decrypt(OAEP, extractable, unb64(entry.ciphertext)),
  )
  return { raw, fingerprint }
}
