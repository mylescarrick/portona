import { beforeAll, describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { handleExchange, MAX_BODY_BYTES } from "../src/http"
import { Jwks } from "../src/token"
import { AUDIENCE, seed, sign, TEST_ACCESS, TestJwks, validClaims } from "./issuer"
import { capturingLogs } from "./logs"
import { startMiniflare } from "./miniflare"

const { db } = await startMiniflare()
const wrappingKey = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
let allowRequests = true
const env = {
  DB: db,
  BROKER_AUDIENCE: AUDIENCE,
  PORTONA_WRAPPING_KEY: wrappingKey,
  PORTONA_ACCESS: TEST_ACCESS,
  EXCHANGE_RATE_LIMIT: { limit: () => Promise.resolve({ success: allowRequests }) },
} as unknown as Env

beforeAll(() => seed(db, wrappingKey, [["acme/sync", "EMDASH_TOKEN", "emdash-1"]]))

const post = async (
  init: {
    token?: string
    body?: string | ReadableStream<Uint8Array>
    env?: Env
    jwks?: Layer.Layer<Jwks>
  } = {},
) => {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (init.token) headers.authorization = `Bearer ${init.token}`
  const request = new Request("https://portona.test/v1/exchange", {
    method: "POST",
    headers,
    body: init.body ?? JSON.stringify({ environment: "acme/sync" }),
  })
  const response = await Effect.runPromise(
    handleExchange(request, init.env ?? env, init.jwks ?? TestJwks),
  )
  return {
    status: response.status,
    cacheControl: response.headers.get("cache-control"),
    body: await response.text(),
  }
}

const mint = (overrides: Record<string, unknown> = {}) =>
  sign({ ...validClaims(Date.now()), ...overrides })

const auditCount = async () =>
  (await db.prepare("select count(*) as n from audit").first<{ n: number }>())!.n

// Runs `fn` and returns how many audit rows it wrote.
const auditRowsWritten = async (fn: () => Promise<unknown>) => {
  const before = await auditCount()
  await fn()
  return (await auditCount()) - before
}

describe("POST /v1/exchange", () => {
  test("returns the bundle's secrets, never cached", async () => {
    const response = await post({ token: await mint() })
    expect(response.status).toBe(200)
    expect(response.cacheControl).toBe("no-store")
    expect(JSON.parse(response.body)).toMatchObject({ secrets: { EMDASH_TOKEN: "emdash-1" } })
  })

  test("answers every refusal identically, so it reveals nothing about environments", async () => {
    const refusals = [
      await post({ token: await mint(), body: JSON.stringify({ environment: "acme/missing" }) }),
      await post({ token: await mint({ project_id: "another-project" }) }),
      await post({ token: await mint({ aud: "urn:portona:other" }) }),
      await post({
        token: await mint(),
        body: JSON.stringify({ environment: "acme/sync", names: ["EMDASH_TOKEN", "MISSING"] }),
      }),
      await post({ token: await sign(validClaims(Date.now()), { key: "other" }) }),
    ]
    for (const refusal of refusals) {
      expect(refusal).toEqual({
        status: 403,
        cacheControl: "no-store",
        body: '{"error":"refused"}',
      })
    }
  })

  test("accepts 64 names of the longest allowed length, as broker-run may send", async () => {
    const longest = Array.from({ length: 64 }, (_, i) => `N${i}`.padEnd(128, "X"))
    const response = await post({
      token: await mint(),
      body: JSON.stringify({ environment: "acme/sync", names: longest }),
    })
    // Decoded and refused as missing names, not rejected as too large.
    expect(response.status).toBe(403)
  })

  test("writes exactly one audit row per attempt with a signed token", async () => {
    expect(await auditRowsWritten(async () => post({ token: await mint() }))).toBe(1)
    expect(
      await auditRowsWritten(async () => post({ token: await mint({ user_id: "someone" }) })),
    ).toBe(1)
  })

  test("rejects requests without a bearer token or a valid body before using the token", async () => {
    const token = await mint()
    const cases = [
      { request: {}, status: 401 },
      { request: { token: "not-a-jwt" }, status: 401 },
      { request: { token, body: "{" }, status: 400 },
      { request: { token, body: JSON.stringify({ environment: "../etc" }) }, status: 400 },
      { request: { token, body: JSON.stringify({}) }, status: 400 },
      // `bundle`, which v0.7.0 no longer reads.
      { request: { token, body: JSON.stringify({ bundle: "acme/sync" }) }, status: 400 },
      // One to 64 environment variable names.
      {
        request: { token, body: JSON.stringify({ environment: "acme/sync", names: [] }) },
        status: 400,
      },
      {
        request: { token, body: JSON.stringify({ environment: "acme/sync", names: ["lower"] }) },
        status: 400,
      },
      {
        request: {
          token,
          body: JSON.stringify({
            environment: "acme/sync",
            names: Array.from({ length: 65 }, (_, i) => `N${i}`),
          }),
        },
        status: 400,
      },
      {
        request: {
          token,
          body: JSON.stringify({ environment: "a/b", x: "y".repeat(MAX_BODY_BYTES) }),
        },
        status: 413,
      },
    ]
    for (const { request, status } of cases) {
      let response: Awaited<ReturnType<typeof post>> | undefined
      expect(await auditRowsWritten(async () => (response = await post(request)))).toBe(0)
      expect(response?.status).toBe(status)
    }
    // The token was not used up.
    expect((await post({ token })).status).toBe(200)
  })

  test("a well-formed but unsigned token is refused without an audit row", async () => {
    let response: Awaited<ReturnType<typeof post>> | undefined
    for (const token of ["a.b.c", await sign(validClaims(Date.now()), { key: "other" })]) {
      expect(await auditRowsWritten(async () => (response = await post({ token })))).toBe(0)
      expect(response?.status).toBe(403)
    }
  })

  test("caps the body in bytes, also when it arrives without a length", async () => {
    const token = await mint()
    // Fewer characters than the cap, more bytes.
    const multibyte = JSON.stringify({
      environment: "acme/sync",
      x: "é".repeat(MAX_BODY_BYTES / 2),
    })
    expect(multibyte.length).toBeLessThan(MAX_BODY_BYTES)
    // Twice, a little over the cap in bytes, about half of it in characters.
    const chunk = new TextEncoder().encode("é".repeat(MAX_BODY_BYTES / 4 + 1))
    const streamed = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk)
        controller.enqueue(chunk)
        controller.close()
      },
    })
    for (const body of [multibyte, streamed]) {
      let status = 0
      expect(await auditRowsWritten(async () => ({ status } = await post({ token, body })))).toBe(0)
      expect(status).toBe(413)
    }
    expect((await post({ token })).status).toBe(200)
  })

  test("in maintenance, exchanges are refused with a 503 and write nothing", async () => {
    const maintenance = { ...env, PORTONA_MAINTENANCE: "on" } as unknown as Env
    let response: Awaited<ReturnType<typeof post>> | undefined
    const token = await mint()
    expect(
      await auditRowsWritten(async () => (response = await post({ token, env: maintenance }))),
    ).toBe(0)
    expect(response).toEqual({
      status: 503,
      cacheControl: "no-store",
      body: '{"error":"unavailable"}',
    })
    // The token was not used up.
    expect((await post({ token })).status).toBe(200)
  })

  test("rate-limited requests write nothing and leave the token usable", async () => {
    const token = await mint()
    allowRequests = false
    try {
      let status = 0
      expect(await auditRowsWritten(async () => ({ status } = await post({ token })))).toBe(0)
      expect(status).toBe(429)
    } finally {
      allowRequests = true
    }
    expect((await post({ token })).status).toBe(200)
  })

  test("a secret value reaches only a granted response, never the logs, even when decryption fails", async () => {
    const statuses: Array<number> = []
    const bodies: Array<string> = []
    const logs = await capturingLogs(async () => {
      const granted = await post({ token: await mint() })
      expect(granted.body).toContain("emdash-1")
      statuses.push(granted.status)
      for (const token of [await mint({ user_id: "someone" }), "a.b.c"]) {
        const refused = await post({ token })
        statuses.push(refused.status)
        bodies.push(refused.body)
      }
      // A row whose version no longer matches its ciphertext fails to decrypt.
      const corrupt = (by: number) =>
        db
          .prepare("update secrets set version = version + ? where name = 'EMDASH_TOKEN'")
          .bind(by)
          .run()
      await corrupt(1)
      try {
        const failed = await post({ token: await mint() })
        statuses.push(failed.status)
        bodies.push(failed.body)
      } finally {
        await corrupt(-1)
      }
    })
    expect(statuses).toEqual([200, 403, 403, 500])
    for (const body of bodies) expect(body).not.toContain("emdash-1")
    expect(logs).toContain("exchange failed")
    expect(logs).not.toContain("emdash-1")
  })

  test("an unreachable JWKS is a 503", async () => {
    const jwks = Layer.succeed(Jwks, () => () => Promise.reject(new TypeError("fetch failed")))
    expect(await post({ token: await mint(), jwks })).toEqual({
      status: 503,
      cacheControl: "no-store",
      body: '{"error":"unavailable"}',
    })
  })

  test("without a usable wrapping key, exchanges fail closed and leave the token usable", async () => {
    const token = await mint()
    const short = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
    for (const keys of [
      { PORTONA_WRAPPING_KEY: undefined },
      { PORTONA_WRAPPING_KEY: short },
      // A rotation's previous key must differ from the current one.
      { PORTONA_WRAPPING_KEY_PREVIOUS: wrappingKey },
    ]) {
      let response: Awaited<ReturnType<typeof post>> | undefined
      const broken = { ...env, ...keys } as unknown as Env
      expect(
        await auditRowsWritten(async () => (response = await post({ token, env: broken }))),
      ).toBe(0)
      expect(response).toEqual({
        status: 500,
        cacheControl: "no-store",
        body: '{"error":"internal"}',
      })
    }
    expect((await post({ token })).status).toBe(200)
  })

  test("invalid access configuration fails every exchange closed, without detail", async () => {
    const access = (environments: unknown, grants: unknown = {}) => ({ environments, grants })
    for (const broken of [
      { PORTONA_ACCESS: access({ "acme/other": { id: "nope" } }) },
      { PORTONA_ACCESS: access(TEST_ACCESS.environments, { g: { environment: "acme/sync" } }) },
    ]) {
      expect(
        await post({ token: await mint(), env: { ...env, ...broken } as unknown as Env }),
      ).toEqual({ status: 500, cacheControl: "no-store", body: '{"error":"internal"}' })
    }
  })
})
