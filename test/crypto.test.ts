import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { decrypt, encrypt, importMasterKey, MAX_VALUE_BYTES, MasterKeys } from "../src/crypto"
import { effect } from "./effect"

const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const [oldKey, newKey] = await Effect.runPromise(
  Effect.all([importMasterKey(randomKey()), importMasterKey(randomKey())]),
)
const keys = (current: typeof oldKey, previous?: typeof oldKey) =>
  Layer.succeed(MasterKeys, { current, previous })
const ref = { bundle: "b", name: "N", version: 1 }

effect(
  "during a rotation, the previous key still decrypts rows it encrypted",
  () =>
    Effect.gen(function* () {
      const encrypted = yield* encrypt(ref, "value").pipe(Effect.provide(keys(oldKey)))
      expect(encrypted.key_id).toBe(oldKey.id)
      expect(yield* decrypt(ref, encrypted).pipe(Effect.provide(keys(newKey, oldKey)))).toBe(
        "value",
      )
      const error = yield* Effect.flip(decrypt(ref, encrypted).pipe(Effect.provide(keys(newKey))))
      expect(error._tag).toBe("DecryptFailed")
    }),
  Layer.empty,
)

effect(
  "a value round-trips exactly, including a leading BOM and non-ASCII text",
  () =>
    Effect.gen(function* () {
      const value = "\uFEFFpässwörd 🔑"
      expect(yield* decrypt(ref, yield* encrypt(ref, value))).toBe(value)
    }),
  keys(newKey),
)

effect(
  "a value is capped at 16 KB of UTF-8, not 16K characters",
  () =>
    Effect.gen(function* () {
      // "é" is two bytes in UTF-8.
      yield* encrypt(ref, "é".repeat(MAX_VALUE_BYTES / 2))
      const error = yield* Effect.flip(encrypt(ref, "é".repeat(MAX_VALUE_BYTES / 2 + 1)))
      expect(error).toMatchObject({ _tag: "ValueTooLarge", bytes: MAX_VALUE_BYTES + 2 })
    }),
  keys(newKey),
)
