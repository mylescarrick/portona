# Portona

An OIDC secrets broker on Cloudflare Workers, built on Effect. `src/server.ts` is a plain fetch
handler: it sends `/v1/exchange` straight to `src/http.ts`, and the admin page is an Effect UI app in
`ui/`. There is no React or page framework in the Worker.

## Commands

- From this directory, `bun check` typechecks, `bun lint` lints, `bun fmt` formats and `bun test`
  runs every test. These are Bun built-ins; do not add `check`, `lint`, `fmt` or `test` scripts,
  which would shadow them.
- `bun run dev` starts `cf dev` on port 5173. It prints a Local Explorer API for querying local D1
  and invoking the `scheduled` handler.
  It serves the admin page's app from the last `bun run build`; rebuild after changing `ui/`.
- `bun run types` regenerates `.cloudflare/types` from `cloudflare.config.ts`.
- `bun run preview:admin` builds the Worker and serves the admin pages on port 8788 with placeholder
  data behind a mocked Cloudflare Access, for screenshots (`scripts/admin-preview.ts`).
- `bun run cpu-budget [runs]` measures the built Worker's CPU per exchange in workerd and fails above
  Workers Free's 10 ms for a cold refusal or a warm grant. Run `bun run build` first. Run it before
  and after any change to what the exchange loads, and compare the two.

## Toolchain notes

- Use the `cf` CLI and `cloudflare.config.ts`. Never add Wrangler or a `wrangler.jsonc`.
- This package is the generic engine. Deployments, with their policies, account IDs and names,
  live in separate repositories that run `bin/portona-assemble.ts` on a release built by
  `bun run build:release`. Never add deployment-specific values here.
- The engine's own build has no modes; `portona-assemble --mode` is where a deployment's modes take
  effect.
- `cf d1 migrations apply` accepts only database IDs, also with `--local`.
- `portona-keys`, `portona-restore` and `portona-ledger` are `effect/cli` commands run through
  `main` in `bin/cli.ts`, which keeps their contract: usage errors exit 64 with help on stderr, and
  any failure or defect prints `<bin>: <message>` to stderr, with no stack trace, and exits 1.
  Stdout carries only the command's output (a batch, a key, or `--help`), written with `write`,
  which fails the command if stdout can't take it. Required string flags use
  `Schema.NonEmptyString`. `client/broker-run.ts` stays dependency-free.

## UI

- The admin page is an Effect UI app (`effect/ui`, public preview) in `ui/`, rendered in the
  browser only. `ui/app.ts` is the root component, `ui/pages.ts` its three pages as view functions,
  `ui/forms.ts` the three forms, and `ui/data.ts` the Queries and Commands over the typed admin
  client in `ui/api.ts`, which is built from `src/admin-api.ts`. Load the `designing-portona-ui`
  skill before building or restyling any page.
- `bun run build` builds `ui/main.ts` with Vite into `public/admin-ui/` (ignored by git), which
  `cf build` ships as static assets: engine code only, never data. `src/admin-shell.ts` is the HTML
  page that loads them, served for `/admin` and `/admin/*` only after the Access check.
- A secret's value is `Schema.Redacted` in the form's Model, its messages and the Command that
  saves it, and is unwrapped only to fill its input. The `ui-value-redacted` safeguard checks it.
- Test components with `HtmlPlay` on `TestHost` under `bun:test` (`test/ui.test.ts`), over a fake
  `HttpClient`, never a fake of the app's own services. `@effect/ui-devtools` must never ship:
  release smoke fails if the admin bundle contains it.
- `bun check` needs a zero-argument query's `args` written with a return type
  (`(): Record<string, never> => ({})`); tsc accepts it bare.
- UI packages are devDependencies: they are bundled at build time, and releases ship the prebuilt
  bundle.

## HTTP

- `src/http.ts` owns `/v1/exchange`: rate limit, bearer and body checks run before any D1 write;
  every refusal returns the same 403, and broker failures return a 5xx without detail.
  `src/server.ts` calls it directly, and nothing else loads on an isolate's first exchange. The exchange's services (keys and access configuration) are built once
  per isolate, keyed by `env`.
- `answerFailures` in `src/http.ts` is the one table that turns failures into responses for the
  exchange and for `src/admin.ts`'s own checks. Add a new failure there, never as a `catchTag` in
  a handler.
- The keys come from the Worker's secrets through `PortonaKeys`, an Effect `Config`, and stay
  `Redacted` until they are imported.
- `client/broker-run.ts` must stay dependency-free beyond Bun, and must never print secret values.
- The admin page's built browser code (`/admin-ui/*`: JS, CSS and fonts) is a static asset, served
  before the Worker runs and so outside the Access check. It holds engine code only, the same code
  as this public repository; never put data, config or the shell's HTML there.
- `src/server.ts` serves `/`, `/healthz` and `/v1/exchange` publicly, refuses paths containing `%`
  or `//` and `/_serverFn`, and sends every other path to `src/admin.ts`, which verifies the Access
  token (`src/access.ts`) before serving the admin page's shell or the JSON API. Add a public route
  only by adding it to `PUBLIC_PATHS`. Never add server functions or another RPC surface;
  privileged code lives under `/admin/api`. Admin responses never include secret values.
- The admin API is an Effect `HttpApi`: `src/admin-api.ts` holds its endpoints and schemas only,
  so the page can share it, and `src/admin-server.ts` its handlers. `src/admin.ts` checks Access,
  the CSRF header, maintenance and the body size first, then imports `admin-server` lazily, so
  exchanges never load it. Each API failure is a `Schema.Error` with one status that encodes as
  `{"error": "<code>"}`; a body that doesn't decode is a 400 `bad_request` and is never logged.
  Any field that can be absent is `optionalKey`, left out rather than set to `undefined`, which
  the JSON codec would send as `null`. Secret values decode straight to `Redacted`.
- Audit rows are written only for tokens whose signature verified; earlier failures are logged.
  `PORTONA_MAINTENANCE: "on"` refuses exchanges and admin changes without writing to D1, and the
  daily cron skips every task.
- The daily cron (`scheduled` in `src/server.ts`) backs up to R2 and prunes; `src/backup.ts` owns
  the backup format and `bin/portona-restore.ts` turns a backup into a `cf d1 query --batch` file.
  The backup is one snapshot (format 2), read in one batch: the ledger, `secrets`, `data_keys`,
  `secrets_v2` and federations. A restore reads formats 1 and 2, and keeps each older format's
  frozen fixture in `test/fixtures`. It never restores a data key or copy of a retired environment
  ID, and restores a copy only beside the exact data key it was encrypted with.

## Tests

- Load the `testing-portona` skill before writing, changing, reviewing, deleting or speeding up
  tests, and when deciding how to test a change or a release. It holds the testing principles, where
  each kind of test goes, the helpers, and the safeguard mutation checks (`bun run safeguards`).

## Access

`src/config.ts` defines the schema deployments write against: environments and grants in the
`PORTONA_ACCESS` binding, and the older one-grant-per-bundle `PORTONA_POLICIES`; `src/policies.ts`
merges both and decides each request (`allowedBy`). Decode both strictly
(`onExcessProperty: "error"`) so a misspelt claim or field fails instead of being dropped. Never
match on `email` or `workspace_id` claims. Grants only ever add access: never let one grant narrow
or veto another, and check every requested name before decrypting anything.

Secrets and federations are stored by environment name, so every exchange or admin change of an
environment with an ID first checks it against the environment ledger (`recordEnvironment` in
`src/ledger.ts`), after the token or admin is verified. A conflict is refused, never repaired: only
`portona-ledger retire` changes a name's ID.

## Keys

`bin/portona-keys.ts` creates the wrapping key (`PORTONA_WRAPPING_KEY`): from a clean checkout at
`origin/main`, it encrypts the key to every RSA public key in that branch's `portona-recipients.pub`
(`src/escrow.ts`, RSA-OAEP with SHA-256 and a label binding account, Worker, binding and key id),
commits and pushes that escrow to `keys/`, checks origin holds it, and only then sets the Worker
secret. It needs no password manager, so an agent with a cf login and push access can run it. Keys
travel to `cf` on stdin, never as arguments, are never printed, and cf's output is never relayed.
Never let a key reach a Worker before origin holds its escrow, never overwrite or delete an escrow,
and never replace an existing wrapping key. `portona-keys recover` opens an escrow with one
recipient's private key, and reads format 1 (v0.6.1) as well as 2. The docs page
`wrapping-key-escrow.mdx` describes the whole flow, with its diagram
(`site/src/components/EscrowDiagram.astro`); change it with the code.

With a wrapping key bound, admin writes to an environment with an ID also write `secrets_v2` under
the environment's data key, in the same batch and only if the `secrets` write applied. Until the M3
cutover, `secrets` stays complete, so any earlier release can be redeployed.

The backfill (`src/backfill.ts`, `POST /admin/api/backfill`) copies `secrets` rows of configured
environments the ledger holds, with a compare-and-swap on version and IV, and quarantines every
other row, never adopting it. Once all of an environment's rows have a current copy it sets
`environments.data_key_reads_at`, and exchanges then read a copy only while its version and
`legacy_iv` match the `secrets` row (`loadBundle`). Exchanges load the wrapping key only to read
copies: if it fails to load, or a copy fails to decrypt, they read the `secrets` row instead.

`GET /admin/api/verify` (`src/verify.ts`) decrypts every `secrets` row and its copy inside the
Worker and reports, per row, whether each decrypts and whether they agree, with an HMAC digest
under a key derived from the wrapping key in place of the value. Digests don't depend on the master
key, so restore drills compare them across a rotation, a restore or a Time Travel rollback. Never
replace the HMAC with a plain hash: values can be short enough to guess.

## Stack

`src/stack.ts`, exported as `portona/stack`, declares a deployment stage's Cloudflare resources with
Alchemy (`alchemy` and `@alchemy.run/cloudflare`, exact-pinned devDependencies and optional peers).
It deploys the release's `dist/worker` with `bundle: false`, so what deploys is what release smoke
ran. Keep its rules:

- Never declare a key. `BROKER_MASTER_KEY` and `PORTONA_WRAPPING_KEY` are set outside any deploy
  tool, so they never reach its state.
- The Worker (which holds the keys), D1 and R2 are `protect`ed.
- Access covers `<host>/admin` only; never set the Worker's own `access` prop, which gates every
  path.
- Decode `access`, `policies` and `admin` as strictly as the Worker does, before declaring anything.

`test/stack.test.ts` checks what it declares without planning: a plan calls the Cloudflare API even
for new resources, so never run `alchemy plan` or `deploy` without the user's approval and a
login. Run the CLI with `DO_NOT_TRACK=1`.

## Migrations

Migrations in `migrations/` only add tables and nullable columns, so the previous release keeps
working on a migrated database and a rollback needs no down-migration.
