# Portona

An OIDC secrets broker on Cloudflare Workers. TanStack Start (React) serves the exchange endpoint
and admin pages; Effect holds the domain logic.

## Commands

- `bun check` typechecks, `bun lint` lints, `bun fmt` formats, `bun test` runs every test. These are
  Bun built-ins; do not add `check`, `lint`, `fmt` or `test` scripts, which would shadow them.
- `bun run dev` starts `cf dev` on port 5173. It prints a Local Explorer API for querying local D1
  and invoking the `scheduled` handler.
- `bun run types` regenerates `.cloudflare/types` from `cloudflare.config.ts`.

## Toolchain notes

- Use the `cf` CLI and `cloudflare.config.ts`. Never add Wrangler or a `wrangler.jsonc`.
- `cf build --mode` is ignored for TanStack Start projects (cf 1.0.0-rc.6). Staging builds go through
  `bun run build:staging`, which calls Vite with `--mode staging`; deploy that output with
  `cf deploy --prebuilt`.
- `cf d1 migrations apply` accepts only database IDs, also with `--local`.

## Tests

- Use `bun:test` only. `@effect/vitest` does not run under `bun test`.
- `test/miniflare.ts` starts a real workerd D1 and R2 with every migration applied.

## Policies

Access policies live in `src/policies.ts` and change only through a reviewed commit. Never match on
`email` or `workspace_id` claims.
