import { Effect } from "effect"
import { decrypt } from "./crypto"
import { recordEnvironment } from "./ledger"
import { Access } from "./policies"
import { copyToDataKey, loadUncopied, switchDataKeyReads } from "./store"

// M3 phase 3: copies every `secrets` row of a configured environment with an
// ID, as the ledger holds it, to secrets_v2 under the environment's data key.
// It needs the wrapping key. It is resumable: each pass copies at most
// `limit` rows, a row already copied is skipped, and a row changed while it
// ran is left for the next pass.
//
// Rows of other environments are quarantined, never adopted: those of
// PORTONA_POLICIES environments, which have no ID, and of names no longer
// configured. Rows of an environment whose ID disagrees with the ledger, or
// that the master keys can't decrypt, are refused. Once an environment has
// every row copied, its reads switch to the copies.

export const BACKFILL_LIMIT = 50

export type BackfillResult = {
  readonly copied: number
  // Rows of eligible environments still without a current copy: run again.
  readonly remaining: number
  readonly refused: ReadonlyArray<{ bundle: string; name: string; reason: string }>
  readonly quarantined: ReadonlyArray<{ bundle: string; secrets: number }>
  // Environments whose reads switched to their copies in this pass.
  readonly switched: ReadonlyArray<string>
}

export const backfill = Effect.fnUntraced(function* (actor: string, limit = BACKFILL_LIMIT) {
  const access = yield* Access
  // Each configured environment with an ID, if it matches the ledger.
  const eligible = new Map<string, string>()
  const mismatched = new Set<string>()
  for (const [bundle, { id }] of Object.entries(access.environments)) {
    if (!id) continue
    if (yield* recordEnvironment(id, bundle)) mismatched.add(bundle)
    else eligible.set(bundle, id)
  }

  let copied = 0
  let attempted = 0
  const refused: Array<{ bundle: string; name: string; reason: string }> = []
  const quarantined = new Map<string, number>()
  for (const row of yield* loadUncopied()) {
    const environment_id = eligible.get(row.bundle)
    if (mismatched.has(row.bundle)) {
      refused.push({ bundle: row.bundle, name: row.name, reason: "environment_mismatch" })
    } else if (!environment_id) {
      quarantined.set(row.bundle, (quarantined.get(row.bundle) ?? 0) + 1)
    } else if (attempted < limit) {
      attempted++
      const value = yield* decrypt(row, row).pipe(Effect.option)
      if (value._tag === "None") {
        refused.push({ bundle: row.bundle, name: row.name, reason: "undecryptable" })
        continue
      }
      const applied = yield* copyToDataKey({ ...row, value: value.value, environment_id, actor })
      if (applied) copied++
    }
  }

  const switched: Array<string> = []
  for (const [bundle, environment_id] of eligible) {
    if (yield* switchDataKeyReads({ bundle, environment_id, actor })) switched.push(bundle)
  }
  let remaining = 0
  for (const row of yield* loadUncopied()) {
    if (eligible.has(row.bundle)) remaining++
  }
  return {
    copied,
    // Refused rows are reported once, not counted again as remaining.
    remaining: remaining - refused.filter((r) => r.reason === "undecryptable").length,
    refused,
    quarantined: [...quarantined].map(([bundle, secrets]) => ({ bundle, secrets })),
    switched,
  } satisfies BackfillResult
})
