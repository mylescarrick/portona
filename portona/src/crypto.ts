import { Context, Effect, Schema } from "effect"

export const MAX_VALUE_BYTES = 16 * 1024

// The wrapping key (PORTONA_WRAPPING_KEY) wraps each environment's data
// keys, and the data keys encrypt the values: AES-256-GCM throughout. The
// wrap's and each value's authenticated data say where it belongs, so a
// wrapped key or ciphertext copied anywhere else fails to decrypt.

export type WrappingKey = {
  readonly id: string
  readonly key: CryptoKey
  // BROKER_AUDIENCE: bound into each wrap, so another deployment's rows won't
  // unwrap here.
  readonly audience: string
}
// The current wrapping key wraps new data keys. During a wrapping-key
// rotation (PORTONA_WRAPPING_KEY_PREVIOUS set), the previous one still
// unwraps data keys that carry its id, until every one is re-wrapped.
export class Wrapping extends Context.Service<
  Wrapping,
  { readonly current: WrappingKey; readonly previous?: WrappingKey | undefined }
>()("portona/Wrapping") {}

export class ValueTooLarge extends Schema.TaggedError<ValueTooLarge>()("ValueTooLarge", {
  bytes: Schema.Number,
}) {}
export class DecryptFailed extends Schema.TaggedError<DecryptFailed>()("DecryptFailed", {
  environment_id: Schema.String,
  name: Schema.String,
}) {}
export class DataKeyUnavailable extends Schema.TaggedError<DataKeyUnavailable>()(
  "DataKeyUnavailable",
  { environment_id: Schema.String, version: Schema.Number },
) {}

const encoder = new TextEncoder()

const rawOf = (base64: string) => {
  const raw = Uint8Array.from(atob(base64.trim()), (c) => c.charCodeAt(0))
  if (raw.length !== 32) throw new Error("the key must be 32 bytes")
  return raw
}

// A key's id: the first 16 hex digits of its SHA-256, so rows and escrows
// record which key they need without any extra configuration.
export const keyIdOf = async (raw: Uint8Array<ArrayBuffer>) => {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", raw))
  return Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("")
}

// Imports a base64 wrapping key of 32 random bytes.
export const importWrappingKey = (base64: string, audience: string) =>
  Effect.promise(async (): Promise<WrappingKey> => {
    const raw = rawOf(base64)
    const key = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"])
    return { id: await keyIdOf(raw), key, audience }
  })

export type WrappedKey = {
  readonly wrapping_key_id: string
  readonly iv: Uint8Array<ArrayBuffer>
  readonly wrapped: Uint8Array<ArrayBuffer>
}

const wrapAad = (wrapping: WrappingKey, environmentId: string, version: number) =>
  encoder.encode(
    `portona/dek/2\0${wrapping.audience}\0${environmentId}\0${version}\0${wrapping.id}`,
  )

const wrapRaw = (
  wrapping: WrappingKey,
  environmentId: string,
  version: number,
  raw: Uint8Array<ArrayBuffer>,
) =>
  Effect.promise(async (): Promise<WrappedKey> => {
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const wrapped = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: wrapAad(wrapping, environmentId, version) },
      wrapping.key,
      raw,
    )
    return { wrapping_key_id: wrapping.id, iv, wrapped: new Uint8Array(wrapped) }
  })

// A new random data key, wrapped. Its raw bytes never leave this function.
export const wrapNewDataKey = Effect.fnUntraced(function* (environmentId: string, version: number) {
  const { current } = yield* Wrapping
  return yield* wrapRaw(current, environmentId, version, crypto.getRandomValues(new Uint8Array(32)))
})

const unwrapRaw = (
  wrapping: WrappingKey,
  environmentId: string,
  version: number,
  wrapped: WrappedKey,
) => {
  const failed = new DataKeyUnavailable({ environment_id: environmentId, version })
  if (wrapped.wrapping_key_id !== wrapping.id) return Effect.fail(failed)
  return Effect.tryPromise({
    try: async () =>
      new Uint8Array(
        await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: wrapped.iv,
            additionalData: wrapAad(wrapping, environmentId, version),
          },
          wrapping.key,
          wrapped.wrapped,
        ),
      ),
    catch: () => failed,
  })
}

export const unwrapDataKey = Effect.fnUntraced(function* (
  environmentId: string,
  version: number,
  wrapped: WrappedKey,
) {
  const { current, previous } = yield* Wrapping
  const wrapping = [current, previous].find((k) => k?.id === wrapped.wrapping_key_id) ?? current
  const raw = yield* unwrapRaw(wrapping, environmentId, version, wrapped)
  return yield* Effect.promise(() =>
    crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]),
  )
})

// Wrapping-key rotation: a data key wrapped by `from`, re-wrapped by `to`.
// The data key's bytes never leave this function, and the values it
// encrypts don't change.
export const rewrapDataKey = (
  from: WrappingKey,
  to: WrappingKey,
  environmentId: string,
  version: number,
  wrapped: WrappedKey,
) =>
  Effect.flatMap(unwrapRaw(from, environmentId, version, wrapped), (raw) =>
    wrapRaw(to, environmentId, version, raw),
  )

// Where a value lives. Bound into its ciphertext as authenticated data.
export type SecretRef = {
  readonly environment_id: string
  readonly name: string
  readonly version: number
}
const valueAad = (ref: SecretRef) =>
  encoder.encode(`${ref.environment_id}\0${ref.name}\0${ref.version}`)

export type Encrypted = {
  readonly iv: Uint8Array<ArrayBuffer>
  readonly ciphertext: Uint8Array<ArrayBuffer>
}

export const encrypt = Effect.fnUntraced(function* (key: CryptoKey, ref: SecretRef, value: string) {
  const plaintext = encoder.encode(value)
  if (plaintext.length > MAX_VALUE_BYTES) {
    return yield* new ValueTooLarge({ bytes: plaintext.length })
  }
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ciphertext = yield* Effect.promise(() =>
    crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: valueAad(ref) }, key, plaintext),
  )
  return { iv, ciphertext: new Uint8Array(ciphertext) } satisfies Encrypted
})

export const decrypt = Effect.fnUntraced(function* (
  key: CryptoKey,
  ref: SecretRef,
  encrypted: Encrypted,
) {
  const plaintext = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.decrypt(
        { name: "AES-GCM", iv: encrypted.iv, additionalData: valueAad(ref) },
        key,
        encrypted.ciphertext,
      ),
    catch: () => new DecryptFailed({ environment_id: ref.environment_id, name: ref.name }),
  })
  // ignoreBOM keeps a leading U+FEFF, so the value round-trips exactly.
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(plaintext)
})
