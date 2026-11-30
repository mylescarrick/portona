import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import {
  decrypt,
  decryptWithDataKey,
  encrypt,
  encryptWithDataKey,
  importMasterKey,
  MAX_VALUE_BYTES,
  MasterKeys,
  unwrapDataKey,
  wrapNewDataKey,
  Wrapping,
} from "../src/crypto"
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

effect(
  "a wrapped data key unwraps only for its own environment, version, deployment and wrapping key",
  () =>
    Effect.gen(function* () {
      const staging = { ...oldKey, audience: "urn:a:staging" }
      const wrapped = yield* wrapNewDataKey("env_aaaaaaaa", 1).pipe(
        Effect.provideService(Wrapping, staging),
      )
      const unwrapAs = (wrapping: typeof staging, environment: string, version: number) =>
        Effect.exit(
          unwrapDataKey(environment, version, wrapped).pipe(
            Effect.provideService(Wrapping, wrapping),
          ),
        )
      expect((yield* unwrapAs(staging, "env_aaaaaaaa", 1))._tag).toBe("Success")
      for (const [wrapping, environment, version] of [
        [staging, "env_bbbbbbbb", 1],
        [staging, "env_aaaaaaaa", 2],
        [{ ...staging, audience: "urn:a:production" }, "env_aaaaaaaa", 1],
        // Another wrapping key that claims the same id still can't unwrap it.
        [{ ...newKey, id: staging.id, audience: staging.audience }, "env_aaaaaaaa", 1],
      ] as const) {
        expect((yield* unwrapAs(wrapping, environment, version))._tag).toBe("Failure")
      }
    }),
  Layer.empty,
)

effect(
  "a data-keyed ciphertext decrypts only in the row it was written for",
  () =>
    Effect.gen(function* () {
      const row = { environment_id: "env_aaaaaaaa", name: "N", version: 1 }
      const encrypted = yield* encryptWithDataKey(oldKey.key, row, "value")
      expect(yield* decryptWithDataKey(oldKey.key, row, encrypted)).toBe("value")
      for (const other of [
        { ...row, environment_id: "env_bbbbbbbb" },
        { ...row, name: "M" },
        { ...row, version: 2 },
      ]) {
        const error = yield* Effect.flip(decryptWithDataKey(oldKey.key, other, encrypted))
        expect(error._tag).toBe("DecryptFailed")
      }
    }),
  Layer.empty,
)
