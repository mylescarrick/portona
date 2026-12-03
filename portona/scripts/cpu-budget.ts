// Measures the CPU the built Worker spends on an exchange, in workerd, to keep
// Portona inside Workers Free's 10 ms CPU limit per request. It reports the
// median over fresh isolates of:
// - a cold refusal: the first request an isolate serves, unauthenticated;
// - a cold grant: the first request, with a valid token;
// - a warm grant: later requests with a valid token.
// It fails when a budgeted median passes its budget.
//
// The figures are workerd's process CPU from /proc, so Linux only. They
// include workerd's own work and run on a different machine from the edge,
// so compare them between builds rather than reading them as billed CPU.
// A cold grant also checks the issuer's key once per isolate, which costs
// 20 to 30 ms here in every version measured, so it is reported but not
// budgeted.
//
//   bun run --cwd portona build && bun run --cwd portona cpu-budget [runs]
import { Glob } from "bun"
import { Effect, Layer } from "effect"
import { Miniflare, Response as MiniflareResponse } from "miniflare"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { importMasterKey, MasterKeys } from "../src/crypto"
import { Db, setSecret } from "../src/store"
import { AMP_ISSUER } from "../src/token"
import { AUDIENCE, jwk, sign, TEST_ACCESS, TEST_POLICIES, validClaims } from "../test/issuer"
import { applyMigrations } from "../test/miniflare"

const BUDGET_MS = { coldRefusal: 10, warmGrant: 10 }
const RUNS = Number(process.argv[2] ?? 5)

const out = join(import.meta.dir, "../.cloudflare/output/v1/workers/default")
const built = (await Bun.file(`${out}/worker.config.json`).json()) as {
  compatibilityDate: string
  compatibilityFlags: Array<string>
}
const modules: Record<string, { type: "esm"; contents: string }> = {}
for (const file of new Glob("**/*.js").scanSync(`${out}/bundle`)) {
  modules[file] = { type: "esm", contents: await Bun.file(`${out}/bundle/${file}`).text() }
}

const workerdPids = () =>
  readdirSync("/proc").filter((pid) => {
    try {
      return readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "workerd"
    } catch {
      return false
    }
  })
const cpuMs = (pids: Array<string>) => {
  let ns = 0
  for (const pid of pids) {
    for (const task of readdirSync(`/proc/${pid}/task`)) {
      ns += Number(readFileSync(`/proc/${pid}/task/${task}/schedstat`, "utf8").split(" ")[0])
    }
  }
  return ns / 1e6
}
const median = (values: Array<number>) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]

const masterKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))

// One fresh isolate: its first exchange, then warm grants.
const isolate = async (first: "refused" | "granted") => {
  const before = new Set(workerdPids())
  const mf = new Miniflare({
    workers: [
      {
        config: {
          name: "portona",
          compatibilityDate: built.compatibilityDate,
          compatibilityFlags: built.compatibilityFlags,
          manifest: { mainModule: "index.js", modules },
          env: {
            DB: { type: "d1" },
            BACKUPS: { type: "r2" },
            BROKER_AUDIENCE: { type: "text", value: AUDIENCE },
            BROKER_MASTER_KEY: { type: "text", value: masterKey },
            PORTONA_POLICIES: { type: "json", value: TEST_POLICIES },
            PORTONA_ACCESS: { type: "json", value: TEST_ACCESS },
            EXCHANGE_RATE_LIMIT: {
              type: "rate-limit",
              namespace: "1",
              simple: { limit: 1000, period: 60 },
            },
          },
        },
        dev: {
          outboundService: {
            type: "fetcher",
            handler: (request) =>
              request.url === `${AMP_ISSUER}/jwks.json`
                ? MiniflareResponse.json({ keys: [jwk] })
                : new MiniflareResponse("not found", { status: 404 }),
          },
        },
      },
    ],
  })
  try {
    const db = await mf.getD1Database("DB")
    await applyMigrations(db)
    await Effect.runPromise(
      setSecret({ bundle: "acme/sync", name: "EMDASH_TOKEN", value: "x", actor: "seed" }).pipe(
        Effect.provide(Layer.succeed(Db, db)),
        Effect.provide(
          Layer.effect(
            MasterKeys,
            Effect.map(importMasterKey(masterKey), (current) => ({ current })),
          ),
        ),
      ),
    )
    const url = String(await mf.ready)
    const pids = workerdPids().filter((pid) => !before.has(pid))
    const exchange = async (token?: string) => {
      const start = cpuMs(pids)
      const response = await fetch(`${url}v1/exchange`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ environment: "acme/sync", names: ["EMDASH_TOKEN"] }),
      })
      await response.text()
      const expected = token ? 200 : 401
      if (response.status !== expected) {
        throw new Error(`expected ${expected} from the exchange, got ${response.status}`)
      }
      return cpuMs(pids) - start
    }
    const cold = await exchange(
      first === "granted" ? await sign(validClaims(Date.now())) : undefined,
    )
    const warm: Array<number> = []
    for (let i = 0; i < 15; i++) warm.push(await exchange(await sign(validClaims(Date.now()))))
    return { cold, warm: median(warm) }
  } finally {
    await mf.dispose()
  }
}

const coldRefusals: Array<number> = []
const coldGrants: Array<number> = []
const warmGrants: Array<number> = []
for (let i = 0; i < RUNS; i++) {
  const refused = await isolate("refused")
  coldRefusals.push(refused.cold)
  warmGrants.push(refused.warm)
  const granted = await isolate("granted")
  coldGrants.push(granted.cold)
  warmGrants.push(granted.warm)
}

const results = {
  coldRefusal: median(coldRefusals),
  coldGrant: median(coldGrants),
  warmGrant: median(warmGrants),
}
console.log(`CPU per exchange, median of ${RUNS} isolates each (ms):`)
console.log(`  cold refusal ${results.coldRefusal.toFixed(1)} (budget ${BUDGET_MS.coldRefusal})`)
console.log(`  cold grant   ${results.coldGrant.toFixed(1)} (not budgeted)`)
console.log(`  warm grant   ${results.warmGrant.toFixed(1)} (budget ${BUDGET_MS.warmGrant})`)
const over = (["coldRefusal", "warmGrant"] as const).filter((k) => results[k] > BUDGET_MS[k])
if (over.length > 0) {
  console.error(`over budget: ${over.join(", ")}`)
  process.exit(1)
}
