# Portona

Portona trades a short-lived OIDC token from an automated workload for a bundle of secrets, so no
long-lived credential has to be stored where the workload runs. It runs on Cloudflare Workers, with
secrets encrypted in D1.

Named after Portunus, the Roman god of keys and doors.

Status: early prototype. The first issuer is Amp (`amp orb id-token`).

## Development

Requires Bun (the version pinned in `package.json`).

```sh
bun install
bun run dev        # local Worker with D1 and R2 (cf dev)
bun test
bun check          # typecheck
bun lint
bun fmt
```

Builds use the `cf` CLI and `cloudflare.config.ts`; there is no Wrangler config.

```sh
bun run build          # production: portona
bun run build:staging  # staging: portona-staging
```

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE) or
  <https://www.apache.org/licenses/LICENSE-2.0>)
- MIT license ([LICENSE-MIT](LICENSE-MIT) or <https://opensource.org/licenses/MIT>)

at your option.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in the
work by you, as defined in the Apache-2.0 license, shall be dual licensed as above, without any
additional terms or conditions.
