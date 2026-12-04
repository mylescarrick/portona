import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import {
  decrypt,
  encrypt,
  importWrappingKey,
  MAX_VALUE_BYTES,
  rewrapDataKey,
  unwrapDataKey,
  wrapNewDataKey,
  Wrapping,
  type WrappingKey,
} from "../src/crypto"
import { effect } from "./effect"

const randomKey = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const AUDIENCE = "urn:a:staging"
const [oldKey, newKey] = await Effect.runPromise(
  Effect.all([importWrappingKey(randomKey(), AUDIENCE), importWrappingKey(randomKey(), AUDIENCE)]),
)
const wrapping = (current: WrappingKey, previous?: WrappingKey) =>
  Layer.succeed(Wrapping, { current, previous })
const dataKey = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
  "encrypt",
  "decrypt",
])
const ref = { environment_id: "env_aaaaaaaa", name: "N", version: 1 }

effect(
  "a value round-trips exactly, including a leading BOM and non-ASCII text",
  () =>
    Effect.gen(function* () {
      const value = "\uFEFFpässwörd 🔑"
      expect(yield* decrypt(dataKey, ref, yield* encrypt(dataKey, ref, value))).toBe(value)
    }),
  Layer.empty,
)

effect(
  "a value is capped at 16 KB of UTF-8, not 16K characters",
  () =>
    Effect.gen(function* () {
      // "é" is two bytes in UTF-8.
      yield* encrypt(dataKey, ref, "é".repeat(MAX_VALUE_BYTES / 2))
      const error = yield* Effect.flip(encrypt(dataKey, ref, "é".repeat(MAX_VALUE_BYTES / 2 + 1)))
      expect(error).toMatchObject({ _tag: "ValueTooLarge", bytes: MAX_VALUE_BYTES + 2 })
    }),
  Layer.empty,
)

effect(
  "a ciphertext decrypts only in the row it was written for",
  () =>
    Effect.gen(function* () {
      const encrypted = yield* encrypt(dataKey, ref, "value")
      for (const other of [
        { ...ref, environment_id: "env_bbbbbbbb" },
        { ...ref, name: "M" },
        { ...ref, version: 2 },
      ]) {
        const error = yield* Effect.flip(decrypt(dataKey, other, encrypted))
        expect(error._tag).toBe("DecryptFailed")
      }
    }),
  Layer.empty,
)

effect(
  "a wrapped data key unwraps only for its own environment, version, deployment and wrapping key",
  () =>
    Effect.gen(function* () {
      const wrapped = yield* wrapNewDataKey("env_aaaaaaaa", 1).pipe(
        Effect.provide(wrapping(oldKey)),
      )
      expect(wrapped.wrapping_key_id).toBe(oldKey.id)
      const unwrapAs = (key: WrappingKey, environment: string, version: number) =>
        Effect.exit(
          unwrapDataKey(environment, version, wrapped).pipe(Effect.provide(wrapping(key))),
        )
      expect((yield* unwrapAs(oldKey, "env_aaaaaaaa", 1))._tag).toBe("Success")
      for (const [key, environment, version] of [
        [oldKey, "env_bbbbbbbb", 1],
        [oldKey, "env_aaaaaaaa", 2],
        [{ ...oldKey, audience: "urn:a:production" }, "env_aaaaaaaa", 1],
        // Another wrapping key that claims the same id still can't unwrap it.
        [{ ...newKey, id: oldKey.id }, "env_aaaaaaaa", 1],
      ] as const) {
        expect((yield* unwrapAs(key, environment, version))._tag).toBe("Failure")
      }
    }),
  Layer.empty,
)

effect(
  "during a wrapping-key rotation, the previous key unwraps until a re-wrap moves the data key",
  () =>
    Effect.gen(function* () {
      const wrapped = yield* wrapNewDataKey("env_aaaaaaaa", 1).pipe(
        Effect.provide(wrapping(oldKey)),
      )
      const unwrapWith = (layer: Layer.Layer<Wrapping>, w = wrapped) =>
        Effect.exit(unwrapDataKey("env_aaaaaaaa", 1, w).pipe(Effect.provide(layer)))
      expect((yield* unwrapWith(wrapping(newKey, oldKey)))._tag).toBe("Success")
      expect((yield* unwrapWith(wrapping(newKey)))._tag).toBe("Failure")

      // Re-wrapped, the same data key opens values with only the new key.
      const raw = yield* unwrapDataKey("env_aaaaaaaa", 1, wrapped).pipe(
        Effect.provide(wrapping(oldKey)),
      )
      const encrypted = yield* encrypt(raw, ref, "value")
      const moved = yield* rewrapDataKey(oldKey, newKey, "env_aaaaaaaa", 1, wrapped)
      expect(moved.wrapping_key_id).toBe(newKey.id)
      const reopened = yield* unwrapDataKey("env_aaaaaaaa", 1, moved).pipe(
        Effect.provide(wrapping(newKey)),
      )
      expect(yield* decrypt(reopened, ref, encrypted)).toBe("value")
    }),
  Layer.empty,
)
