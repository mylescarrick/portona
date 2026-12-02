import { Effect } from "effect"
import { decrypt, decryptWithDataKey, unwrapDataKey } from "./crypto"
import { Db, type SecretRow } from "./store"

// M3 phase 5: checks every stored secret row by row, for restore drills and
// later the cutover. Inside the Worker it decrypts each `secrets` row and its
// data-keyed copy, and reports whether each decrypts and whether they hold the
// same value. Instead of the value it reports a digest: an HMAC under a key
// derived from the wrapping key, so no one without that key can test guesses
// against it, and two Workers holding the same wrapping key give the same
// digest for the same value. It doesn't depend on the master key, so digests
// stay the same across a master key rotation, a re-encryption or a restore.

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
  readonly key_id: string
  readonly row: "ok" | "undecryptable"
  // none: no copy; stale: a copy of another version or write of this row;
  // differs: a current copy that decrypts to another value.
  readonly copy: "none" | "ok" | "stale" | "undecryptable" | "differs"
  // Of the row's value, or of its copy's when only the copy decrypts.
  readonly digest: string | null
}

type Blob = ArrayBuffer | number[]
type Stored = {
  bundle: string
  name: string
  version: number
  key_id: string
  iv: Blob
  ciphertext: Blob
  environment_id: string | null
  copy_current: number | null
  data_key_version: number | null
  copy_iv: Blob | null
  copy_ciphertext: Blob | null
  wrapping_key_id: string | null
  key_iv: Blob | null
  wrapped: Blob | null
}

export const verifySecrets = Effect.fnUntraced(function* (verifyKey: CryptoKey) {
  const db = yield* Db
  const [rows, orphans] = yield* Effect.promise(() =>
    db.batch([
      db.prepare(
        `select s.bundle, s.name, s.version, s.key_id, s.iv, s.ciphertext,
                e.id as environment_id,
                (v.version = s.version and v.legacy_iv = s.iv) as copy_current,
                v.data_key_version, v.iv as copy_iv, v.ciphertext as copy_ciphertext,
                k.wrapping_key_id, k.iv as key_iv, k.wrapped
         from secrets s
         left join environments e on e.name = s.bundle and e.retired_at is null
         left join secrets_v2 v on v.environment_id = e.id and v.name = s.name
         left join data_keys k on k.environment_id = v.environment_id
           and k.version = v.data_key_version
         order by s.bundle, s.name`,
      ),
      // Copies with no `secrets` row of a live environment to belong to.
      db.prepare(
        `select count(*) as n from secrets_v2 v where not exists (
           select 1 from environments e join secrets s on s.bundle = e.name and s.name = v.name
           where e.id = v.environment_id and e.retired_at is null)`,
      ),
    ]),
  )
  const dataKeys = new Map<string, CryptoKey | undefined>()
  const results: Array<VerifiedRow> = []
  for (const stored of (rows as { results: Array<Stored> }).results) {
    const row: SecretRow = {
      bundle: stored.bundle,
      name: stored.name,
      version: stored.version,
      key_id: stored.key_id,
      iv: new Uint8Array(stored.iv),
      ciphertext: new Uint8Array(stored.ciphertext),
    }
    const value = yield* Effect.option(decrypt(row, row))

    let copy: VerifiedRow["copy"] = "none"
    let copyValue: string | undefined
    const id = stored.environment_id
    if (id && stored.data_key_version !== null && stored.copy_iv && stored.copy_ciphertext) {
      copy = "stale"
      if (stored.copy_current === 1) {
        const cacheKey = `${id}\0${stored.data_key_version}`
        if (!dataKeys.has(cacheKey)) {
          const unwrapped =
            stored.wrapping_key_id && stored.key_iv && stored.wrapped
              ? yield* Effect.option(
                  unwrapDataKey(id, stored.data_key_version, {
                    wrapping_key_id: stored.wrapping_key_id,
                    iv: new Uint8Array(stored.key_iv),
                    wrapped: new Uint8Array(stored.wrapped),
                  }),
                )
              : undefined
          dataKeys.set(cacheKey, unwrapped?._tag === "Some" ? unwrapped.value : undefined)
        }
        const key = dataKeys.get(cacheKey)
        const decrypted = key
          ? yield* Effect.option(
              decryptWithDataKey(
                key,
                { environment_id: id, name: row.name, version: row.version },
                {
                  iv: new Uint8Array(stored.copy_iv),
                  ciphertext: new Uint8Array(stored.copy_ciphertext),
                },
              ),
            )
          : undefined
        if (decrypted?._tag !== "Some") copy = "undecryptable"
        else {
          copyValue = decrypted.value
          copy = value._tag === "Some" && value.value !== copyValue ? "differs" : "ok"
        }
      }
    }
    const shown = value._tag === "Some" ? value.value : copyValue
    results.push({
      bundle: row.bundle,
      name: row.name,
      version: row.version,
      key_id: row.key_id,
      row: value._tag === "Some" ? "ok" : "undecryptable",
      copy,
      digest: shown === undefined ? null : yield* digestOf(verifyKey, row.bundle, row.name, shown),
    })
  }
  const count = (copy: VerifiedRow["copy"]) => results.filter((r) => r.copy === copy).length
  return {
    summary: {
      rows: results.length,
      undecryptable: results.filter((r) => r.row === "undecryptable").length,
      copies: {
        ok: count("ok"),
        differs: count("differs"),
        stale: count("stale"),
        undecryptable: count("undecryptable"),
        none: count("none"),
      },
      orphanCopies: (orphans as { results: Array<{ n: number }> }).results[0]?.n ?? 0,
    },
    rows: results,
  }
})
