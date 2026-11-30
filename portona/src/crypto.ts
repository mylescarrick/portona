import { Context, Effect, Schema } from "effect"

export const MAX_VALUE_BYTES = 16 * 1024

type MasterKey = { readonly id: string; readonly key: CryptoKey }

// The current master key encrypts; the previous one, during a rotation, only
// decrypts rows that still carry its key_id.
export class MasterKeys extends Context.Service<
  MasterKeys,
  { readonly current: MasterKey; readonly previous?: MasterKey }
>()("portona/MasterKeys") {}

export class ValueTooLarge extends Schema.TaggedError<ValueTooLarge>()("ValueTooLarge", {
  bytes: Schema.Number,
}) {}
export class DecryptFailed extends Schema.TaggedError<DecryptFailed>()("DecryptFailed", {
  bundle: Schema.String,
  name: Schema.String,
}) {}

// Where a value lives. It is bound into the ciphertext as additional
// authenticated data, so a ciphertext copied to another row fails to decrypt.
export type SecretRef = { readonly bundle: string; readonly name: string; readonly version: number }
export type Encrypted = {
  readonly key_id: string
  readonly iv: Uint8Array<ArrayBuffer>
  readonly ciphertext: Uint8Array<ArrayBuffer>
}

const encoder = new TextEncoder()
const aad = (ref: SecretRef) => encoder.encode(`${ref.bundle}\0${ref.name}\0${ref.version}`)

// Imports a base64 master key of 32 random bytes. Its id is the first 16 hex
// digits of the key's SHA-256, so rows record which key encrypted them
// without any extra configuration.
export const importMasterKey = (base64: string) =>
  Effect.promise(async (): Promise<MasterKey> => {
    const raw = Uint8Array.from(atob(base64.trim()), (c) => c.charCodeAt(0))
    if (raw.length !== 32) throw new Error("master key must be 32 bytes")
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw))
    const id = Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("")
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"])
    return { id, key }
  })

// The wrapping key wraps each environment's data keys (M3). It must not be a
// master key, so one leaked binding never exposes both layers. Until data
// keys exist it is only reported, by id, on the admin page.
export const importWrappingKey = Effect.fnUntraced(function* (base64: string) {
  const wrapping = yield* importMasterKey(base64)
  const { current, previous } = yield* MasterKeys
  if (wrapping.id === current.id || wrapping.id === previous?.id) {
    return yield* Effect.die(new Error("PORTONA_WRAPPING_KEY must not be a master key"))
  }
  return wrapping
})

export const encrypt = Effect.fnUntraced(function* (ref: SecretRef, value: string) {
  const plaintext = encoder.encode(value)
  if (plaintext.length > MAX_VALUE_BYTES) {
    return yield* new ValueTooLarge({ bytes: plaintext.length })
  }
  const { current } = yield* MasterKeys
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = yield* Effect.promise(() =>
    crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad(ref) },
      current.key,
      plaintext,
    ),
  )
  return { key_id: current.id, iv, ciphertext: new Uint8Array(ciphertext) } satisfies Encrypted
})

export const decrypt = Effect.fnUntraced(function* (ref: SecretRef, encrypted: Encrypted) {
  const keys = yield* MasterKeys
  const failed = new DecryptFailed({ bundle: ref.bundle, name: ref.name })
  const key = [keys.current, keys.previous].find((k) => k?.id === encrypted.key_id)
  if (!key) return yield* failed
  const plaintext = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.decrypt(
        { name: "AES-GCM", iv: encrypted.iv, additionalData: aad(ref) },
        key.key,
        encrypted.ciphertext,
      ),
    catch: () => failed,
  })
  // ignoreBOM keeps a leading U+FEFF, so the value round-trips exactly.
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(plaintext)
})
