import { Context, Effect, Schema } from "effect"

export const MAX_VALUE_BYTES = 16 * 1024

type MasterKey = { readonly id: string; readonly key: CryptoKey }

// The current master key encrypts; the previous one, during a rotation, only
// decrypts rows that still carry its key_id.
export class MasterKeys extends Context.Service<
  MasterKeys,
  { readonly current: MasterKey; readonly previous?: MasterKey | undefined }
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

// M3: each environment's own data keys, wrapped with the wrapping key. The
// wrap's authenticated data names the deployment's audience, the
// environment ID, the key's version and the wrapping key, so a wrapped key
// copied to another environment, version or deployment won't unwrap.
export type WrappingKey = MasterKey & { readonly audience: string }
export class Wrapping extends Context.Service<Wrapping, WrappingKey>()("portona/Wrapping") {}

export type WrappedKey = {
  readonly wrapping_key_id: string
  readonly iv: Uint8Array<ArrayBuffer>
  readonly wrapped: Uint8Array<ArrayBuffer>
}

export class DataKeyUnavailable extends Schema.TaggedError<DataKeyUnavailable>()(
  "DataKeyUnavailable",
  { environment_id: Schema.String, version: Schema.Number },
) {}

const wrapAad = (wrapping: WrappingKey, environmentId: string, version: number) =>
  encoder.encode(
    `portona/dek/1\0${wrapping.audience}\0${environmentId}\0${version}\0${wrapping.id}`,
  )

// A new random data key, wrapped. Its raw bytes never leave this function.
export const wrapNewDataKey = Effect.fnUntraced(function* (environmentId: string, version: number) {
  const wrapping = yield* Wrapping
  const raw = crypto.getRandomValues(new Uint8Array(32))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const wrapped = yield* Effect.promise(() =>
    crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: wrapAad(wrapping, environmentId, version) },
      wrapping.key,
      raw,
    ),
  )
  return { wrapping_key_id: wrapping.id, iv, wrapped: new Uint8Array(wrapped) } satisfies WrappedKey
})

export const unwrapDataKey = Effect.fnUntraced(function* (
  environmentId: string,
  version: number,
  wrapped: WrappedKey,
) {
  const wrapping = yield* Wrapping
  const failed = new DataKeyUnavailable({ environment_id: environmentId, version })
  if (wrapped.wrapping_key_id !== wrapping.id) return yield* failed
  const raw = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: wrapped.iv,
          additionalData: wrapAad(wrapping, environmentId, version),
        },
        wrapping.key,
        wrapped.wrapped,
      ),
    catch: () => failed,
  })
  return yield* Effect.promise(() =>
    crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]),
  )
})

// Where a data-keyed value lives: as SecretRef, with the environment's ID in
// place of its name.
export type DataKeyedRef = {
  readonly environment_id: string
  readonly name: string
  readonly version: number
}
const dataKeyedAad = (ref: DataKeyedRef) =>
  encoder.encode(`${ref.environment_id}\0${ref.name}\0${ref.version}`)

export const encryptWithDataKey = Effect.fnUntraced(function* (
  key: CryptoKey,
  ref: DataKeyedRef,
  value: string,
) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = yield* Effect.promise(() =>
    crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: dataKeyedAad(ref) },
      key,
      encoder.encode(value),
    ),
  )
  return { iv, ciphertext: new Uint8Array(ciphertext) }
})

export const decryptWithDataKey = Effect.fnUntraced(function* (
  key: CryptoKey,
  ref: DataKeyedRef,
  encrypted: { readonly iv: Uint8Array<ArrayBuffer>; readonly ciphertext: Uint8Array<ArrayBuffer> },
) {
  const plaintext = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.decrypt(
        { name: "AES-GCM", iv: encrypted.iv, additionalData: dataKeyedAad(ref) },
        key,
        encrypted.ciphertext,
      ),
    catch: () => new DecryptFailed({ bundle: ref.environment_id, name: ref.name }),
  })
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(plaintext)
})
