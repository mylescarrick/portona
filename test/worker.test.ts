import { afterAll, expect, test } from "bun:test"
import { Glob } from "bun"
import { Effect, Layer } from "effect"
import { Miniflare, Response as MiniflareResponse } from "miniflare"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import { statSync } from "node:fs"
import { BrokerError, run } from "../client/broker-run"
import { importMasterKey, MasterKeys } from "../src/crypto"
import { Db, setSecret } from "../src/store"
import { AMP_ISSUER } from "../src/token"
import { AUDIENCE, jwk, sign, TEST_POLICIES, validClaims } from "./issuer"
import { applyMigrations } from "./miniflare"

// End to end: the built Worker running in workerd, called by the client.
// Amp's JWKS is served from the test issuer by intercepting the Worker's
// outbound fetch.

const out = ".cloudflare/output/v1/workers/default"
const mtime = (path: string) => statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0
const newestSource = Math.max(
  ...[...new Glob("src/**/*.{ts,tsx}").scanSync()].map(mtime),
  mtime("cloudflare.config.ts"),
)
if (mtime(`${out}/bundle/index.js`) < newestSource) {
  const build = Bun.spawnSync(["bunx", "cf", "build"], { env: { ...process.env, CF_QUIET: "1" } })
  if (build.exitCode !== 0) throw new Error(`cf build failed\n${build.stderr.toString()}`)
}

const built = (await Bun.file(`${out}/worker.config.json`).json()) as {
  compatibilityDate: string
  compatibilityFlags: Array<string>
}
const modules: Record<string, { type: "esm"; contents: string }> = {}
for (const file of new Glob("**/*.js").scanSync(`${out}/bundle`)) {
  modules[file] = { type: "esm", contents: await Bun.file(`${out}/bundle/${file}`).text() }
}

// A stand-in for the Cloudflare Access team in front of /admin.
const ACCESS_TEAM = "https://acme.cloudflareaccess.com"
const ACCESS_AUD = "access-aud-tag"
const ADMIN = "admin@acme.test"
const accessKey = await generateKeyPair("RS256")
const accessJwk = { ...(await exportJWK(accessKey.publicKey)), kid: "access", alg: "RS256" }
const accessToken = () =>
  new SignJWT({ email: ADMIN })
    .setProtectedHeader({ alg: "RS256", kid: "access" })
    .setIssuer(ACCESS_TEAM)
    .setAudience(ACCESS_AUD)
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(accessKey.privateKey)

const masterKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const mf = new Miniflare({
  // Serves /cdn-cgi/local/scheduled, to run the cron.
  unsafeTriggerHandlers: true,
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
          PORTONA_ADMIN: {
            type: "json",
            value: { teamDomain: ACCESS_TEAM, audience: ACCESS_AUD, emails: [ADMIN] },
          },
          EXCHANGE_RATE_LIMIT: {
            type: "rate-limit",
            namespace: "1",
            simple: { limit: 100, period: 60 },
          },
        },
      },
      dev: {
        outboundService: {
          type: "fetcher",
          handler: (request) =>
            request.url === `${AMP_ISSUER}/jwks.json`
              ? MiniflareResponse.json({ keys: [jwk] })
              : request.url === `${ACCESS_TEAM}/cdn-cgi/access/certs`
                ? MiniflareResponse.json({ keys: [accessJwk] })
                : new MiniflareResponse("not found", { status: 404 }),
        },
      },
    },
  ],
})
afterAll(() => mf.dispose())

const db = await mf.getD1Database("DB")
await applyMigrations(db)
await Effect.runPromise(
  setSecret({ bundle: "acme/sync", name: "EMDASH_TOKEN", value: "emdash-1", actor: "seed" }).pipe(
    Effect.provide(
      Layer.merge(
        Layer.succeed(Db, db),
        Layer.effect(
          MasterKeys,
          Effect.map(importMasterKey(masterKey), (current) => ({ current })),
        ),
      ),
    ),
  ),
)
const url = String(await mf.ready)

const mintToken =
  (overrides: Record<string, unknown> = {}) =>
  async (audience: string) =>
    sign({ ...validClaims(Date.now()), aud: audience, ...overrides })

// Exits 7 only if the secret reached the command's environment.
const checkSecret = ["bun", "-e", "process.exit(process.env.EMDASH_TOKEN === 'emdash-1' ? 7 : 1)"]

test("the client runs a command with the bundle's secrets and passes its exit code through", async () => {
  const code = await run({
    url,
    audience: AUDIENCE,
    bundle: "acme/sync",
    command: checkSecret,
    mintToken: mintToken(),
  })
  expect(code).toBe(7)
})

test("the client stops without running the command when Portona refuses", async () => {
  const attempt = run({
    url,
    audience: AUDIENCE,
    bundle: "acme/sync",
    command: ["bun", "-e", "process.exit(9)"],
    mintToken: mintToken({ project_id: "another-project" }),
  })
  await expect(attempt).rejects.toThrow(
    new BrokerError("Portona refused acme/sync: HTTP 403 refused"),
  )
})

test("the admin API answers only with an Access token, verified against the team's certs", async () => {
  const bundles = (headers: Record<string, string>) =>
    fetch(new URL("/admin/api/bundles", url), { headers })
  expect((await bundles({})).status).toBe(403)
  const response = await bundles({ "cf-access-jwt-assertion": await accessToken() })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ admin: ADMIN })
})

test("the admin page shell is served only through the Access check", async () => {
  expect((await fetch(new URL("/admin", url))).status).toBe(403)
  expect((await fetch(new URL("/ADMIN/", url))).status).toBe(403)
  const page = await fetch(new URL("/admin", url), {
    headers: { "cf-access-jwt-assertion": await accessToken() },
  })
  expect(page.status).toBe(200)
  expect(await page.text()).toContain("<html")
})

test("server functions are not served", async () => {
  for (const path of ["/_serverFn/anything", "/_SERVERFN/x"]) {
    const response = await fetch(new URL(path, url), { method: "POST" })
    expect(response.status).toBe(404)
  }
})

test("the daily cron writes an encrypted backup to R2", async () => {
  const response = await fetch(new URL("/cdn-cgi/local/scheduled", url))
  expect(response.status).toBe(200)
  const backups = await (await mf.getR2Bucket("BACKUPS")).list({ prefix: "backups/" })
  expect(backups.objects.map((o) => o.key)).toEqual([
    `backups/${new Date().toISOString().slice(0, 10)}.json`,
  ])
  const text = await (await (await mf.getR2Bucket("BACKUPS")).get(backups.objects[0].key))!.text()
  expect(text).toContain("EMDASH_TOKEN")
  expect(text).not.toContain("emdash-1")
})
