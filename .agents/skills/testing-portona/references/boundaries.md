# Boundaries and helpers

Every path here is relative to `portona/`.

## Helpers

- **`test/miniflare.ts`**
  - `startMiniflare()` gives a fresh workerd D1 and R2 with every migration applied. Call it once per file, at the top level; it disposes after the file's tests.
  - `applyMigrations(db)` applies the migrations to a D1 you made yourself.
- **`test/effect.ts`**: `effect(name, body, layer)` is the `bun:test` version of an Effect test.
  - The test clock starts at `TEST_START` (`2026-11-28T00:00:00Z`) and moves only when the test calls `TestClock.adjust`.
  - A failed effect fails the test.
  - Pass `Layer.empty` when the test needs no services.
- **`test/issuer.ts`**: the stand-in issuer.
  - Signing: `sign(claims, { key, kid })` signs real tokens: `key` is `"issuer"` (RS256), `"pq"` (ML-DSA-65), `"es"` (ES256, which Portona refuses) or `"other"` (a key the JWKS lacks). `signHs256` and `unsigned` build the forged ones.
  - Claims: `validClaims(nowMs)` gives Amp claims for `acme/sync`; `githubClaims(nowMs)` gives GitHub Actions claims for `acme/deploy`.
  - `TEST_ACCESS` holds the environments and grants, as a deployment would write them; `envId(name)` gives an environment's ID.
  - `TestJwks` serves the issuer's public keys (`jwks`); `AUDIENCE` is the audience to mint for.
  - `seed(db, wrappingKey, [[environment, name, value]], audience?)` stores secrets the way the Worker does, data key included.

## Domain tests

Effect tests against real D1, with the services provided as layers. Each file builds its layer once:

```ts
const { db } = await startMiniflare()
const layer = Layer.mergeAll(
  Layer.succeed(Db, db),
  Layer.effect(Access, loadAccess(TEST_ACCESS)),
  TestJwks,
  Layer.effect(
    Wrapping,
    Effect.map(importWrappingKey(wrappingKey, AUDIENCE), (current) => ({ current })),
  ),
)

effect(
  "a jti that was already used",
  () =>
    Effect.gen(function* () {
      const token = yield* mint()
      yield* exchange({ token, bundle: "acme/sync", audience: AUDIENCE })
      yield* expectRefused(token, "replayed_jti")
    }),
  layer,
)
```

Time-based rules use `TestClock.adjust`, never `Date.now()`, so the boundary sits exactly where the test says.

## HTTP handler tests

Call `handleExchange(request, env, jwks)` or `handleAdmin(request, env, servePage, accessJwks)` with a real `Request` and an `env` object built from Miniflare bindings. Assert the whole visible answer: `{ status, cacheControl, body }`. Fake the rate limiter as `{ limit: () => Promise.resolve({ success }) }`.

## Built Worker tests

`test/worker.test.ts` loads `.cloudflare/output/v1/workers/default` into Miniflare. It rebuilds the Worker first when any build input is newer than the bundle.

- Outbound fetches (issuer JWKS, Access certs) are answered by `dev.outboundService`.
- The cron is triggered with `fetch(new URL("/cdn-cgi/local/scheduled", url))`.
- The real client is called with `run()` from `client/broker-run.ts`.

Put a test here only when the wiring could break it: routing, bindings, the cron, or the client talking to a real Worker.

## Fakes

- Fake only at the network or binding edge:
  - **Issuer JWKS:** the `Jwks` layer, or the outbound service in the built Worker.
  - **Access certs:** the `AccessJwks` layer.
  - **GitHub's token endpoint, and any server that answers with an error:** `Bun.serve({ port: 0, ... })`.
  - **The rate limiter:** the binding object.
- A fake returns fixed data. It never contains the rule under test.
- Never fake D1, R2, crypto or `jose`.

## State

- Rows seeded at the top of a file are read-only to its tests.
- A test that writes uses its own bundle (`acme/race`, `acme/rotate`) or restores what it changed.
- Never assert on a whole shared table or list. Assert on the rows the test created.
- Prove "nothing was written" by comparing counts before and after, never by an absolute count.

## Reading and writing tables directly

- **Reading directly is fine** for stored contracts (`audit`, `used_jti`, stored `secrets` rows, backups), for fixtures the test controls, and for side effects that public APIs hide. That includes future tables.
- **Everything else** goes through `exchange`, `loadBundle` with `decrypt`, or the admin API.
- **Writing rows directly** is only for building an attack or legacy state, such as a swapped ciphertext or an old-schema row before an upgrade. Restore whatever was changed.

## Pure decision tables

Cheap, isolated tables suit dense, pure rules with many real edge cases, such as policy decoding, crypto limits and grant matching. Test them through an exported contract. Never export something just so a test can reach it, and never test a private helper.
