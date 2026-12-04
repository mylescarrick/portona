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
- This package is the generic engine. Deployments, with their access configuration, account IDs
  and names, live in separate repositories that declare their stages with `portona/stack` around a
  release built by `bun run build:release`. Never add deployment-specific values here.
- The engine's own build has no modes; a deployment's stages are where they take effect.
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
  The backup is one snapshot (format 3), read in one batch: the ledger, `data_keys`, `secrets` and
  federations. A restore reads format 3 only; v0.7.0 started afresh. It restores a data key,
  secret or federation only where the target ledger holds the backup's exact ID and name live, so
  nothing lands as an orphan for a later registration to adopt, restores a secret only beside the exact data key it was
  encrypted with, and makes a restored data key `decrypt_only` when the environment already has an
  active one. When a later release changes the format, keep reading format 3 and freeze a fixture
  of it in `test/fixtures`.

## Tests

- Load the `testing-portona` skill before writing, changing, reviewing, deleting or speeding up
  tests, and when deciding how to test a change or a release. It holds the testing principles, where
  each kind of test goes, the helpers, and the safeguard mutation checks (`bun run safeguards`).

## Access

`src/config.ts` defines the schema deployments write against: environments, each with an ID, and
grants in the `PORTONA_ACCESS` binding; `src/policies.ts` loads it and decides each request
(`allowedBy`). Decode it strictly
(`onExcessProperty: "error"`) so a misspelt claim or field fails instead of being dropped. Never
match on `email` or `workspace_id` claims. Grants only ever add access: never let one grant narrow
or veto another, and check every requested name before decrypting anything.

Secrets and federations are stored by environment name, so every exchange or admin change first
checks the environment against the environment ledger (`recordEnvironment` in
`src/ledger.ts`), after the token or admin is verified. A conflict is refused, never repaired: only
`portona-ledger retire` changes a name's ID.

## Keys

One key chain: `PORTONA_WRAPPING_KEY` (a Worker secret) wraps each environment's data keys
(`data_keys`), and each secret is encrypted under its environment's active data key, all
AES-256-GCM with authenticated data binding audience, environment ID, version and key ids
(`src/crypto.ts`, `src/store.ts`). A data key is created only for an ID the ledger holds live. One
data key per environment is `active`; `POST /admin/api/rotate` makes a new one and re-encrypts the
environment's secrets onto it, and `POST /admin/api/rewrap` re-wraps every data key under the
current wrapping key while `PORTONA_WRAPPING_KEY_PREVIOUS` is set. Neither may overwrite a newer
write, and every write under a data key (`setSecret`, a rotation's re-encrypt) applies only while
that data key is still `active`, in the same statement, so a rotation can never delete the key a
write committed under. Completion of a wrapping-key rotation is counted in data keys
(`listWrappingKeyIds`), never inferred from secrets: an environment with no secrets still has one.

`bin/portona-keys.ts` creates (`init`), rotates (`rotate`) and recovers (`recover`) the wrapping
key. From a clean checkout at `origin/main`, it encrypts the key with age (`age-encryption`, in
process) to every `age1pq1` post-quantum recipient in that branch's `portona-recipients.pub`
(`src/escrow.ts`, format `portona-escrow/3`; the encrypted record binds account, Worker, binding
and key id, and `recover` checks it), commits and pushes that escrow to `keys/`, checks origin
holds it, and only then sets the Worker secret. Never accept a recipient that isn't post-quantum.
It needs no password manager, so an agent with a cf login and push access can run it. Keys travel
to `cf` on stdin, never as arguments, are never printed, and cf's output is never relayed. Never
let a key reach a Worker before origin holds its escrow, never overwrite or delete an escrow, and
never replace a wrapping key except through `rotate`, which keeps the old one as
`PORTONA_WRAPPING_KEY_PREVIOUS`. `rotate` takes the live key id from the Keys view (`--current`;
cf lists secret names only) and accepts only the escrow committed on `origin/main` that names it.
`recover` refuses a key that isn't 32 bytes or an escrow of another binding. Tests open escrows with the real `age` binary, pinned by hash in
`.agents/setup` and CI. The docs pages `wrapping-key-escrow.mdx` and `rotating-keys.md` describe
the flows, with the escrow diagram (`site/src/components/EscrowDiagram.astro`); change them with
the code.

Issuer tokens and Access tokens are verified against `SIGNATURE_ALGORITHMS` in `src/token.ts`
(RS256 and ML-DSA). ML-DSA needs the `webcrypto_modern_algorithms` compatibility flag; keep it in
`cloudflare.config.ts`.

`GET /admin/api/verify` (`src/verify.ts`) decrypts every secret inside the Worker and reports, per
row, whether it decrypts, with an HMAC digest under a key derived from the wrapping key in place of
the value. Digests don't depend on the data keys, so restore drills compare them across a data-key
rotation, a restore or a Time Travel rollback; a wrapping-key rotation changes them. Never replace
the HMAC with a plain hash: values can be short enough to guess.

## Stack

`src/stack.ts`, exported as `portona/stack`, declares a deployment stage's Cloudflare resources with
Alchemy (`alchemy` and `@alchemy.run/cloudflare`, exact-pinned devDependencies and optional peers).
It deploys the release's `dist/worker` with `bundle: false`, so what deploys is what release smoke
ran. Keep its rules:

- Never declare a key. `PORTONA_WRAPPING_KEY` and `PORTONA_WRAPPING_KEY_PREVIOUS` are set by
  `portona-keys`, outside any deploy tool, so they never reach its state.
- The Worker (which holds the wrapping key), D1 and R2 are `protect`ed.
- Access covers `<host>/admin` only; never set the Worker's own `access` prop, which gates every
  path.
- Decode `access` and `admin` as strictly as the Worker does, before declaring anything.

`test/stack.test.ts` checks what it declares without planning: a plan calls the Cloudflare API even
for new resources, so never run `alchemy plan` or `deploy` without the user's approval and a
login. Run the CLI with `DO_NOT_TRACK=1`.

## Migrations

Migrations in `migrations/` only add tables and nullable columns, so the previous release keeps
working on a migrated database and a rollback needs no down-migration.
