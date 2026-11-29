# Portona

An OIDC secrets broker on Cloudflare Workers. TanStack Start (React) serves the exchange endpoint
and admin pages; Effect holds the domain logic.

## Commands

- From this directory, `bun check` typechecks, `bun lint` lints, `bun fmt` formats and `bun test`
  runs every test. These are Bun built-ins; do not add `check`, `lint`, `fmt` or `test` scripts,
  which would shadow them.
- `bun run dev` starts `cf dev` on port 5173. It prints a Local Explorer API for querying local D1
  and invoking the `scheduled` handler.
- `bun run types` regenerates `.cloudflare/types` from `cloudflare.config.ts`.
- `bun run preview:admin` builds the Worker and serves the admin pages on port 8788 with placeholder
  data behind a mocked Cloudflare Access, for screenshots (`scripts/admin-preview.ts`).

## Toolchain notes

- Use the `cf` CLI and `cloudflare.config.ts`. Never add Wrangler or a `wrangler.jsonc`.
- This package is the generic engine. Deployments, with their policies, account IDs and names,
  live in separate repositories that run `bin/portona-assemble.ts` on a release built by
  `bun run build:release`. Never add deployment-specific values here.
- `cf build --mode` is ignored for TanStack Start projects (cf 1.0.0-rc.6); `portona-assemble --mode`
  is where modes take effect.
- `cf d1 migrations apply` accepts only database IDs, also with `--local`.

## UI

- shadcn/ui (radix-nova), Tailwind CSS v4 and lucide-react. Load the `designing-portona-ui` skill
  before building or restyling any page. Add components with `bunx shadcn@4.23.1 add <name> -y`.
- UI packages are devDependencies: they are bundled into the Worker at build time, and releases ship
  the prebuilt bundle.

## HTTP

- `src/http.ts` owns `/v1/exchange`: rate limit, bearer and body checks run before any D1 write;
  every refusal returns the same 403, and broker failures return a 5xx without detail. The route
  file only passes the request and `env` to it.
- `client/broker-run.ts` must stay dependency-free beyond Bun, and must never print secret values.
- `src/server.ts` serves `/`, `/healthz` and `/v1/exchange` publicly, refuses paths containing `%`
  or `//` and `/_serverFn`, and sends every other path to `src/admin.ts`, which verifies the Access
  token (`src/access.ts`) before serving the page or the JSON API. Add a public route only by adding
  it to `PUBLIC_PATHS`. Never add TanStack server functions; privileged code lives under
  `/admin/api`. Admin responses never include secret values.
- Audit rows are written only for tokens whose signature verified; earlier failures are logged.
  `PORTONA_MAINTENANCE: "on"` refuses exchanges and admin changes without writing to D1.
- The daily cron (`scheduled` in `src/server.ts`) backs up to R2 and prunes; `src/backup.ts` owns
  the backup format and `bin/portona-restore.ts` turns a backup into a `cf d1 query --batch` file.

## Tests

- Use `bun:test` only. `@effect/vitest` does not run under `bun test`.
- `test/miniflare.ts` starts a real workerd D1 and R2 with every migration applied.
- `test/worker.test.ts` runs the built Worker in workerd (rebuilding it when `src` is newer) and
  serves the test issuer's JWKS by intercepting the Worker's outbound fetch. Under Bun, Miniflare's
  `dispatchFetch` ignores its own routing; fetch `await mf.ready` instead.

## Policies

`src/config.ts` defines the policy schema that deployments write against; the Worker receives them
in the `PORTONA_POLICIES` binding. Decode policies strictly (`onExcessProperty: "error"`) so a
misspelt claim fails instead of being dropped. Never match on `email` or `workspace_id` claims.
