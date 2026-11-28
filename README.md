# Portona

Portona trades a short-lived OIDC token from an automated workload for a bundle of secrets, so no
long-lived credential has to be stored where the workload runs. It runs on Cloudflare Workers, with
secrets encrypted in D1.

Named after Portunus, the Roman god of keys and doors.

Status: early prototype. The first issuer is Amp (`amp orb id-token`).

## Development

Requires Bun (the version pinned in `package.json`). For `bun run dev`, put a local master key in
`.dev.vars`:

```sh
echo "BROKER_MASTER_KEY=$(openssl rand -base64 32)" > .dev.vars
```

```sh
bun install
bun run dev        # local Worker with D1 and R2 (cf dev)
bun test
bun check          # typecheck
bun lint
bun fmt
```

Builds use the `cf` CLI and `cloudflare.config.ts`; there is no Wrangler config. The config in this
repository is for local development only.

## Deploying your own

Portona is the engine; each deployment lives in its own repository, usually private, holding its
access policies and Cloudflare settings. A deployment repository needs:

- `package.json` depending on a Portona release tarball, such as
  `https://github.com/mylescarrick/portona/releases/download/v0.1.0/portona-0.1.0.tgz`
- `cloudflare.config.ts` with the Worker's name, `DB` (D1), `BACKUPS` (R2), `BROKER_AUDIENCE`,
  `BROKER_MASTER_KEY: bindings.secret()`, `EXCHANGE_RATE_LIMIT: bindings.rateLimit(...)`, and
  `PORTONA_POLICIES: bindings.json(policies)`
- `policies.ts`, typed with `import type { Policies } from "portona/config"`

Then:

```sh
bunx portona-assemble [--mode staging]   # validates policies, writes .cloudflare/output
bunx cf deploy --prebuilt
```

Releases are built by CI when a `v*` tag is pushed.

## Using a bundle

In an Amp orb, `broker-run` mints a 60-second token, fetches the bundle and runs a command with its
secrets in the environment. It needs `BROKER_URL` and `BROKER_AUDIENCE`, which are not secret.

```sh
bunx broker-run --bundle outlearn/sync -- bun run ./scripts/sync.ts
```

`client/broker-run.ts` has no dependencies beyond Bun, so it can also be copied into a repository.

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE) or
  <https://www.apache.org/licenses/LICENSE-2.0>)
- MIT license ([LICENSE-MIT](LICENSE-MIT) or <https://opensource.org/licenses/MIT>)

at your option.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in the
work by you, as defined in the Apache-2.0 license, shall be dual licensed as above, without any
additional terms or conditions.
