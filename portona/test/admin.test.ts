import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { Effect, Layer } from "effect"
import {
  createLocalJWKSet,
  createRemoteJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JWTPayload,
} from "jose"
import { AccessJwks } from "../src/access"
import { handleAdmin } from "../src/admin"
import type { AdminConfig } from "../src/config"
import { seed, TEST_ACCESS } from "./issuer"
import { capturingLogs } from "./logs"
import { startMiniflare } from "./miniflare"

// The admin boundary, called directly: what Access lets through must still
// carry a valid Access token for an allowed address, and changes must come
// from the admin page itself.

const TEAM = "https://acme.cloudflareaccess.com"
const ACCESS_AUD = "access-aud-tag"
const ADMIN = "admin@acme.test"
const ORIGIN = "https://portona.test"

const accessKey = await generateKeyPair("RS256")
const otherKey = await generateKeyPair("RS256")
const accessJwk = { ...(await exportJWK(accessKey.publicKey)), kid: "access", alg: "RS256" }
const TestAccessJwks = Layer.succeed(AccessJwks, (teamDomain) => {
  if (teamDomain !== TEAM) throw new Error(`asked for the keys of ${teamDomain}`)
  return createLocalJWKSet({ keys: [accessJwk] })
})

const accessToken = (overrides: JWTPayload = {}, key = accessKey) => {
  const now = Math.floor(Date.now() / 1000)
  return new SignJWT({
    iss: TEAM,
    aud: [ACCESS_AUD],
    email: ADMIN,
    type: "app",
    iat: now,
    exp: now + 600,
    ...overrides,
  })
    .setProtectedHeader({ alg: "RS256", kid: "access" })
    .sign(key.privateKey)
}

const { db } = await startMiniflare()
const wrappingKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
const WRAPPING_KEY_ID = createHash("sha256")
  .update(Buffer.from(wrappingKey, "base64"))
  .digest("hex")
  .slice(0, 16)
const SEVENS = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc="
const ADMIN_CONFIG = {
  teamDomain: TEAM,
  audience: ACCESS_AUD,
  emails: [ADMIN],
} satisfies AdminConfig
const env = {
  DB: db,
  BROKER_AUDIENCE: "urn:portona:test",
  PORTONA_WRAPPING_KEY: wrappingKey,
  PORTONA_ACCESS: TEST_ACCESS,
  PORTONA_ADMIN: ADMIN_CONFIG,
} as unknown as Env

await seed(db, wrappingKey, [["acme/sync", "EMDASH_TOKEN", "emdash-1"]], "urn:portona:test")

type Call = {
  path?: string
  method?: string
  body?: unknown
  token?: string | null
  headers?: Record<string, string>
  env?: Env
}

let pageServed = 0
const call = async ({
  path = "/admin/api/bundles",
  method,
  body,
  token,
  headers,
  env: e,
}: Call) => {
  const all: Record<string, string> = {
    origin: ORIGIN,
    "x-broker-request": "1",
    "content-type": "application/json",
    ...headers,
  }
  const jwt = token === undefined ? await accessToken() : token
  if (jwt) all["cf-access-jwt-assertion"] = jwt
  const request = new Request(`${ORIGIN}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: all,
    body: body === undefined ? null : JSON.stringify(body),
  })
  const response = await Effect.runPromise(
    handleAdmin(
      request,
      e ?? env,
      () => {
        pageServed++
        return Promise.resolve(new Response("the admin page"))
      },
      TestAccessJwks,
    ),
  )
  return { status: response.status, text: await response.text() }
}

describe("admin access", () => {
  test("an allowed admin's Access token opens the page and the API", async () => {
    const before = pageServed
    expect(await call({ path: "/admin" })).toEqual({ status: 200, text: "the admin page" })
    expect(pageServed).toBe(before + 1)
    const bundles = await call({})
    expect(bundles.status).toBe(200)
    expect(JSON.parse(bundles.text)).toMatchObject({ admin: ADMIN })
  })

  test("the allowlist ignores the case of the token's email", async () => {
    expect((await call({ token: await accessToken({ email: "Admin@ACME.test" }) })).status).toBe(
      200,
    )
  })

  const refused: Array<[string, () => Promise<string | null>]> = [
    ["no token", () => Promise.resolve(null)],
    ["a token signed by another key", () => accessToken({}, otherKey)],
    ["another team's token", () => accessToken({ iss: "https://evil.cloudflareaccess.com" })],
    ["another application's token", () => accessToken({ aud: ["other-app"] })],
    ["an expired token", () => accessToken({ exp: Math.floor(Date.now() / 1000) - 120 })],
    ["an address off the allowlist", () => accessToken({ email: "someone@acme.test" })],
    ["a token without an email", () => accessToken({ email: undefined })],
    ["a garbled token", () => Promise.resolve("not.a.jwt")],
  ]
  for (const [name, token] of refused) {
    test(`refuses ${name}, for the page and the API alike`, async () => {
      const before = pageServed
      for (const path of ["/admin", "/admin/api/bundles"]) {
        expect(await call({ path, token: await token() })).toEqual({
          status: 403,
          text: '{"error":"forbidden"}',
        })
      }
      expect(pageServed).toBe(before)
    })
  }

  test("is off without PORTONA_ADMIN, and fails closed when it is invalid", async () => {
    const { PORTONA_ADMIN: _, ...withoutAdmin } = env
    expect((await call({ env: withoutAdmin as Env })).status).toBe(404)
    const invalid = { ...env, PORTONA_ADMIN: { ...ADMIN_CONFIG, emails: [] } } as unknown as Env
    expect((await call({ env: invalid })).status).toBe(500)
  })

  test("refuses changes without X-Broker-Request or from another origin", async () => {
    const body = { bundle: "acme/sync", name: "OTHER", value: "x" }
    const forbidden = { status: 403, text: '{"error":"forbidden"}' }
    expect(
      await call({ path: "/admin/api/set", body, headers: { "x-broker-request": "" } }),
    ).toEqual(forbidden)
    expect(
      await call({ path: "/admin/api/set", body, headers: { origin: "https://evil.test" } }),
    ).toEqual(forbidden)
    expect(await call({ path: "/admin/api/set", body, headers: { origin: "" } })).toEqual(forbidden)
  })

  test("an Access JWKS answering an error is a 503, not a refusal", async () => {
    const down = Bun.serve({ port: 0, fetch: () => new Response("down", { status: 500 }) })
    try {
      const failing = Layer.succeed(AccessJwks, () =>
        createRemoteJWKSet(new URL(`http://localhost:${down.port}/certs`)),
      )
      const request = new Request(`${ORIGIN}/admin/api/bundles`, {
        headers: { "cf-access-jwt-assertion": await accessToken() },
      })
      const response = await Effect.runPromise(
        handleAdmin(request, env, () => Promise.resolve(new Response("page")), failing),
      )
      expect(response.status).toBe(503)
    } finally {
      await down.stop()
    }
  })
})

describe("admin API", () => {
  const secretRow = (name: string) =>
    db
      .prepare(
        "select version, updated_by from secrets where environment_id = 'env_acmesync' and name = ?",
      )
      .bind(name)
      .first()

  test("lists environments with their grants, secrets and federations, never values", async () => {
    const { text } = await call({})
    expect(text).not.toContain("emdash-1")
    const { bundles } = JSON.parse(text) as { bundles: Array<Record<string, unknown>> }
    expect(bundles.map((b) => b.bundle)).toEqual([
      "acme/deploy",
      "acme/sync",
      "webapp/preview",
      "webapp/production",
      "webapp/staging",
    ])
    expect(bundles[1]).toEqual({
      bundle: "acme/sync",
      environment: { id: "env_acmesync", protected: false },
      ledger: null,
      dataKeyVersion: 1,
      grants: [expect.objectContaining({ id: "amp-sync" })],
      // Other tests add secrets to acme/sync, so check only the seeded one.
      secrets: expect.arrayContaining([
        expect.objectContaining({
          name: "EMDASH_TOKEN",
          version: 1,
          updated_by: "seed",
          owner: null,
          expires_at: null,
          notes: null,
          data_key_version: 1,
          wrapping_key_id: WRAPPING_KEY_ID,
        }),
      ]) as unknown,
      federations: [],
    })
    expect(bundles[3]).toMatchObject({
      environment: { id: "env_webappprod1", protected: true },
      grants: [{ id: "gh-webapp-prod", names: ["DEPLOY_KEY"] }, { id: "amp-prod-incident" }],
    })
  })

  test("sets a secret's owner, rotation date and notes, and refuses invalid ones", async () => {
    // Its own secret, so the listing test still sees EMDASH_TOKEN without details.
    await call({
      path: "/admin/api/set",
      body: { bundle: "acme/sync", name: "DETAILED", value: "v" },
    })
    const details = (body: Record<string, unknown>) =>
      call({
        path: "/admin/api/details",
        body: {
          bundle: "acme/sync",
          name: "DETAILED",
          owner: null,
          expires_at: null,
          notes: null,
          ...body,
        },
      })
    expect(
      (
        await details({
          owner: "Myles",
          expires_at: "2027-06-30",
          notes: "Issued in EmDash settings",
        })
      ).status,
    ).toBe(200)
    expect(
      await db
        .prepare("select owner, expires_at, notes from secrets where name = 'DETAILED'")
        .first(),
    ).toEqual({ owner: "Myles", expires_at: "2027-06-30", notes: "Issued in EmDash settings" })
    const { text } = await call({ path: "/admin/api/audit" })
    expect((JSON.parse(text) as { entries: Array<unknown> }).entries[0]).toMatchObject({
      action: "details",
      names: ["DETAILED"],
    })
    for (const bad of [{ expires_at: "30/06/2027" }, { owner: "" }, { notes: "x".repeat(2001) }]) {
      expect((await details(bad)).status).toBe(400)
    }
    expect((await details({ name: "NO_SUCH_SECRET" })).status).toBe(404)
  })

  test("records federations in configured environments, and deletes them once", async () => {
    const federation = {
      bundle: "webapp/production",
      name: "entra-graph",
      provider: "entra",
      issuer: "https://token.actions.githubusercontent.com",
      subject: "repo:acme/webapp:environment:production",
      reference: "Entra app 00000000-0000-0000-0000-000000000000",
      owner: null,
      verified: true,
    }
    const save = (body: Record<string, unknown>) =>
      call({ path: "/admin/api/federation", body: { ...federation, ...body } })
    expect((await save({})).status).toBe(200)
    const listed = async () => {
      const { bundles } = JSON.parse((await call({})).text) as {
        bundles: Array<{ bundle: string; federations: Array<Record<string, unknown>> }>
      }
      return bundles.find((b) => b.bundle === "webapp/production")!.federations
    }
    expect(await listed()).toMatchObject([
      { name: "entra-graph", updated_by: ADMIN, verified_at: expect.any(String) as unknown },
    ])
    // Saving again without verifying clears the stamp.
    expect((await save({ verified: false })).status).toBe(200)
    expect((await listed())[0]).toMatchObject({ verified_at: null })
    expect(await save({ bundle: "acme/other" })).toEqual({
      status: 400,
      text: '{"error":"unknown_bundle"}',
    })
    for (const bad of [{ provider: "okta" }, { issuer: "http://example.com" }, { name: "Entra" }]) {
      expect((await save(bad)).status).toBe(400)
    }
    const del = () =>
      call({
        path: "/admin/api/federation/delete",
        body: { bundle: "webapp/production", name: "entra-graph" },
      })
    expect((await del()).status).toBe(200)
    expect((await del()).status).toBe(404)
    expect(await listed()).toEqual([])
  })

  test("sets a secret as the next version, recorded against the admin", async () => {
    const set = (value: string) =>
      call({ path: "/admin/api/set", body: { bundle: "acme/sync", name: "API_KEY", value } })
    expect(await set("one")).toEqual({ status: 200, text: '{"version":1}' })
    expect(await set("two")).toEqual({ status: 200, text: '{"version":2}' })
    expect(await secretRow("API_KEY")).toEqual({ version: 2, updated_by: ADMIN })
    const { text } = await call({ path: "/admin/api/audit" })
    expect((JSON.parse(text) as { entries: Array<unknown> }).entries[0]).toMatchObject({
      actor: ADMIN,
      action: "set",
      bundle: "acme/sync",
      names: ["API_KEY"],
    })
  })

  test("refuses an environment that isn't configured, an invalid name and an oversized value", async () => {
    const set = (body: unknown) => call({ path: "/admin/api/set", body })
    expect(await set({ bundle: "acme/other", name: "X", value: "v" })).toEqual({
      status: 400,
      text: '{"error":"unknown_bundle"}',
    })
    for (const name of ["lower", "1ST", "A-B", ""]) {
      expect((await set({ bundle: "acme/sync", name, value: "v" })).status).toBe(400)
    }
    expect(
      (await set({ bundle: "acme/sync", name: "BIG", value: "x".repeat(16 * 1024 + 1) })).status,
    ).toBe(413)
    expect(await secretRow("BIG")).toBeNull()
  })

  test("refuses changes to an environment the ledger holds under another ID, and lists why", async () => {
    // The ledger already has webapp/preview live under an older ID, as after
    // the configuration recreated the name.
    await db
      .prepare("insert into environments (id, name, first_seen_at) values (?, ?, ?)")
      .bind("env_previewold1", "webapp/preview", "2026-11-01T00:00:00.000Z")
      .run()
    const set = await call({
      path: "/admin/api/set",
      body: { bundle: "webapp/preview", name: "API_KEY", value: "v" },
    })
    expect(set).toEqual({ status: 409, text: '{"error":"environment_mismatch"}' })
    const written = await db
      .prepare(
        "select count(*) as n from secrets where environment_id in ('env_webapppreview1', 'env_previewold1')",
      )
      .first<{ n: number }>()
    expect(written!.n).toBe(0)

    const { bundles } = JSON.parse((await call({})).text) as {
      bundles: Array<{ bundle: string; ledger?: unknown }>
    }
    expect(bundles.find((b) => b.bundle === "webapp/preview")!.ledger).toMatchObject({
      kind: "recreated",
      ledger: { id: "env_previewold1", name: "webapp/preview" },
    })
  })

  test("reports the wrapping key by id, and fails closed without a usable one", async () => {
    const listed = async (keys: Record<string, string | undefined>) => {
      const { status, text } = await call({ env: { ...env, ...keys } })
      return status === 200
        ? (JSON.parse(text) as { wrappingKeyId: string; previousWrappingKeyId: string | null })
        : status
    }
    expect(await listed({})).toMatchObject({
      wrappingKeyId: WRAPPING_KEY_ID,
      previousWrappingKeyId: null,
    })
    // 32 bytes of 0x07; the id is the first 16 hex digits of their SHA-256.
    expect(await listed({ PORTONA_WRAPPING_KEY_PREVIOUS: SEVENS })).toMatchObject({
      wrappingKeyId: WRAPPING_KEY_ID,
      previousWrappingKeyId: "4bb06f8e4e3a7715",
    })
    expect(await listed({ PORTONA_WRAPPING_KEY: undefined })).toBe(500)
    expect(await listed({ PORTONA_WRAPPING_KEY: SEVENS.slice(0, 24) })).toBe(500)
  })

  test("rotates an environment's data key, keeping every secret readable", async () => {
    const set = (name: string, value: string) =>
      call({ path: "/admin/api/set", body: { bundle: "webapp/staging", name, value } })
    await set("ROTATED_A", "a")
    await set("ROTATED_B", "b")
    const before = await call({ path: "/admin/api/verify" })
    const rotate = await call({ path: "/admin/api/rotate", body: { bundle: "webapp/staging" } })
    expect(rotate.status).toBe(200)
    const result = JSON.parse(rotate.text) as { version: number; remaining: number }
    expect(result.remaining).toBe(0)
    const { bundles } = JSON.parse((await call({})).text) as {
      bundles: Array<{
        bundle: string
        dataKeyVersion: number
        secrets: Array<{ data_key_version: number }>
      }>
    }
    const staging = bundles.find((b) => b.bundle === "webapp/staging")!
    expect(staging.dataKeyVersion).toBe(result.version)
    expect(staging.secrets.every((s) => s.data_key_version === result.version)).toBe(true)
    // Same values: the digests don't change.
    const digests = (text: string) =>
      (JSON.parse(text) as { rows: Array<{ name: string; digest: string }> }).rows
        .filter((r) => r.name.startsWith("ROTATED_"))
        .map((r) => r.digest)
    expect(digests((await call({ path: "/admin/api/verify" })).text)).toEqual(digests(before.text))
    expect(await call({ path: "/admin/api/rotate", body: { bundle: "acme/other" } })).toEqual({
      status: 400,
      text: '{"error":"unknown_bundle"}',
    })
  })

  test("re-wraps every data key with a new wrapping key, and back again", async () => {
    const path = "/admin/api/rewrap"
    expect(await call({ path, body: {} })).toEqual({
      status: 409,
      text: '{"error":"no_previous_wrapping_key"}',
    })
    const rotated = {
      ...env,
      PORTONA_WRAPPING_KEY: SEVENS,
      PORTONA_WRAPPING_KEY_PREVIOUS: wrappingKey,
    } as unknown as Env
    const back = {
      ...env,
      PORTONA_WRAPPING_KEY_PREVIOUS: SEVENS,
    } as unknown as Env
    // acme/deploy keeps a data key with no secret under it.
    const empty = { bundle: "acme/deploy", name: "BRIEF" }
    await call({ path: "/admin/api/set", body: { ...empty, value: "v" } })
    await call({ path: "/admin/api/delete", body: empty })
    const inventory = async (e: Env) =>
      (
        JSON.parse((await call({ env: e })).text) as {
          wrappingKeys: Array<{ id: string; data_keys: number }>
        }
      ).wrappingKeys
    try {
      expect(await inventory(rotated)).toEqual([
        { id: WRAPPING_KEY_ID, data_keys: expect.any(Number) },
      ])
      const forward = await call({ path, body: {}, env: rotated })
      expect(forward.status).toBe(200)
      expect(JSON.parse(forward.text)).toMatchObject({ remaining: 0 })
      // Every data key moved, the empty environment's too.
      expect((await inventory(rotated)).map((k) => k.id)).toEqual(["4bb06f8e4e3a7715"])
      // With the new key alone, every secret still decrypts.
      const sevensOnly = { ...env, PORTONA_WRAPPING_KEY: SEVENS }
      const verified = JSON.parse(
        (await call({ path: "/admin/api/verify", env: sevensOnly })).text,
      ) as {
        summary: { rows: number; undecryptable: number }
        rows: Array<{ wrapping_key_id: string }>
      }
      expect(verified.summary.rows).toBeGreaterThan(0)
      expect(verified.summary.undecryptable).toBe(0)
      expect(new Set(verified.rows.map((r) => r.wrapping_key_id))).toEqual(
        new Set(["4bb06f8e4e3a7715"]),
      )
    } finally {
      // Other tests use the original key.
      expect(JSON.parse((await call({ path, body: {}, env: back })).text)).toMatchObject({
        remaining: 0,
      })
    }
  })

  test("deletes a secret once; deleting a missing one is a 404 with no audit row", async () => {
    await call({ path: "/admin/api/set", body: { bundle: "acme/sync", name: "GONE", value: "v" } })
    const del = () =>
      call({ path: "/admin/api/delete", body: { bundle: "acme/sync", name: "GONE" } })
    expect((await del()).status).toBe(200)
    expect(await secretRow("GONE")).toBeNull()
    const audits = () =>
      db.prepare("select count(*) as n from audit where action = 'delete'").first<{ n: number }>()
    const before = (await audits())!.n
    expect((await del()).status).toBe(404)
    expect((await audits())!.n).toBe(before)
  })

  test("in maintenance, changes are refused and reading still works", async () => {
    const maintenance = { ...env, PORTONA_MAINTENANCE: "on" } as unknown as Env
    const body = { bundle: "acme/sync", name: "PAUSED", value: "v" }
    expect(await call({ path: "/admin/api/set", body, env: maintenance })).toEqual({
      status: 503,
      text: '{"error":"maintenance"}',
    })
    expect(await secretRow("PAUSED")).toBeNull()
    for (const path of ["/admin/api/delete", "/admin/api/rotate", "/admin/api/rewrap"]) {
      expect((await call({ path, body, env: maintenance })).status).toBe(503)
    }
    const read = await call({ env: maintenance })
    expect(read.status).toBe(200)
    expect(JSON.parse(read.text)).toMatchObject({ maintenance: true })
  })

  test("verify answers in maintenance, and shows digests, never values", async () => {
    const maintenance = { ...env, PORTONA_MAINTENANCE: "on" } as unknown as Env
    const { status, text } = await call({ path: "/admin/api/verify", env: maintenance })
    expect(status).toBe(200)
    expect(text).not.toContain("emdash-1")
    const { rows } = JSON.parse(text) as {
      rows: Array<{ bundle: string; name: string; state: string; digest: string }>
    }
    expect(rows.find((r) => r.name === "EMDASH_TOKEN")).toMatchObject({
      bundle: "acme/sync",
      state: "ok",
      digest: expect.stringMatching(/^[0-9a-f]{32}$/) as unknown,
    })
  })

  test("a submitted value never reaches the logs or an error response, even when the write fails", async () => {
    const canary = "canary-7f3a9c"
    const set = (body: unknown, e = env) => call({ path: "/admin/api/set", body, env: e })
    // A D1 that refuses every write batch.
    const failing = new Proxy(db, {
      get: (target, prop, receiver) =>
        prop === "batch"
          ? () => Promise.reject(new Error("D1_ERROR: database is locked"))
          : (Reflect.get(target, prop, receiver) as unknown),
    })
    const responses: Array<{ status: number; text: string }> = []
    const logs = await capturingLogs(async () => {
      responses.push(await set({ bundle: "acme/sync", name: "lower", value: canary }))
      responses.push(
        await set({ bundle: "acme/sync", name: "BIG", value: canary + "x".repeat(16 * 1024) }),
      )
      responses.push(
        await set(
          { bundle: "acme/sync", name: "LOCKED", value: canary },
          {
            ...env,
            DB: failing,
          },
        ),
      )
    })
    expect(responses.map((r) => r.status)).toEqual([400, 413, 500])
    for (const { text } of responses) expect(text).not.toContain(canary)
    expect(logs).toContain("admin request failed")
    expect(logs).not.toContain(canary)
  })

  test("unknown API paths are 404 after the access check", async () => {
    expect((await call({ path: "/admin/api/nope" })).status).toBe(404)
    expect((await call({ path: "/admin/api/nope", token: null })).status).toBe(403)
  })
})
