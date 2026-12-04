import { Effect } from "effect"
import { Db, decryptor, type SecretRow } from "./store"

// Checks every stored secret, for restore drills and key rotations. Inside the
// Worker it decrypts each secret and reports whether it decrypts. Instead of
// the value it reports a digest: an HMAC under a key derived from the current
// wrapping key, so no one without that key can test guesses against it, and
// two Workers holding the same wrapping key give the same digest for the same
// value. Digests don't depend on the data keys, so they stay the same across
// a data-key rotation or a restore; a wrapping-key rotation changes them.

const encoder = new TextEncoder()

// The digest key, derived (HKDF-SHA-256) from the wrapping key's bytes, so
// it is never the wrapping key itself.
export const importVerifyKey = (wrappingBase64: string) =>
  Effect.promise(async () => {
    const raw = Uint8Array.from(atob(wrappingBase64.trim()), (c) => c.charCodeAt(0))
    const base = await crypto.subtle.importKey("raw", raw, "HKDF", false, ["deriveKey"])
    return crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(0),
        info: encoder.encode("portona/verify/1"),
      },
      base,
      { name: "HMAC", hash: "SHA-256", length: 256 },
      false,
      ["sign"],
    )
  })

const digestOf = (key: CryptoKey, bundle: string, name: string, value: string) =>
  Effect.promise(async () => {
    const mac = await crypto.subtle.sign(
      "HMAC",
      key,
      encoder.encode(`${bundle}\0${name}\0${value}`),
    )
    return Array.from(new Uint8Array(mac).slice(0, 16), (b) =>
      b.toString(16).padStart(2, "0"),
    ).join("")
  })

export type VerifiedRow = {
  readonly bundle: string
  readonly name: string
  readonly version: number
  readonly data_key_version: number
  readonly wrapping_key_id: string
  readonly state: "ok" | "undecryptable"
  readonly digest: string | null
}

type Blob = ArrayBuffer | number[]
type Stored = {
  bundle: string
  environment_id: string
  name: string
  version: number
  data_key_version: number
  iv: Blob
  ciphertext: Blob
  wrapping_key_id: string
  key_iv: Blob
  wrapped: Blob
}

export const verifySecrets = Effect.fnUntraced(function* (verifyKey: CryptoKey) {
  const db = yield* Db
  const { results } = yield* Effect.promise(() =>
    db
      .prepare(
        `select e.name as bundle, s.environment_id, s.name, s.version, s.data_key_version,
                s.iv, s.ciphertext, k.wrapping_key_id, k.iv as key_iv, k.wrapped
         from secrets s
         join environments e on e.id = s.environment_id and e.retired_at is null
         join data_keys k on k.environment_id = s.environment_id and k.version = s.data_key_version
         order by e.name, s.name`,
      )
      .all<Stored>(),
  )
  const read = decryptor()
  const rows: Array<VerifiedRow> = []
  for (const stored of results) {
    const row: SecretRow = {
      environment_id: stored.environment_id,
      name: stored.name,
      version: stored.version,
      data_key_version: stored.data_key_version,
      iv: new Uint8Array(stored.iv),
      ciphertext: new Uint8Array(stored.ciphertext),
      key: {
        wrapping_key_id: stored.wrapping_key_id,
        iv: new Uint8Array(stored.key_iv),
        wrapped: new Uint8Array(stored.wrapped),
      },
    }
    const value = yield* Effect.option(read(row))
    rows.push({
      bundle: stored.bundle,
      name: stored.name,
      version: stored.version,
      data_key_version: stored.data_key_version,
      wrapping_key_id: stored.wrapping_key_id,
      state: value._tag === "Some" ? "ok" : "undecryptable",
      digest:
        value._tag === "Some"
          ? yield* digestOf(verifyKey, stored.bundle, stored.name, value.value)
          : null,
    })
  }
  // Secrets with no data key or no live environment to read them by.
  const orphans = yield* Effect.promise(() =>
    db
      .prepare(
        `select count(*) as n from secrets s where not exists (
           select 1 from environments e join data_keys k on k.environment_id = e.id
           where e.id = s.environment_id and e.retired_at is null and k.version = s.data_key_version)`,
      )
      .first<{ n: number }>(),
  )
  return {
    summary: {
      rows: rows.length,
      undecryptable: rows.filter((r) => r.state === "undecryptable").length,
      orphans: orphans?.n ?? 0,
    },
    rows,
  }
})
