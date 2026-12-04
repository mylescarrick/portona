# Portona

Portona trades a short-lived OIDC token from an automated workload for a bundle of secrets, so no
long-lived credential has to be stored where the workload runs. It runs on Cloudflare Workers, with
secrets encrypted in D1.

Named after Portunus, the Roman god of keys and doors.

Status: early prototype. The first issuer is Amp (`amp orb id-token`).

## Development

Requires Bun (the version pinned in `package.json`). For `bun run dev`, put a local wrapping key in
`.dev.vars`:

```sh
echo "PORTONA_WRAPPING_KEY=$(openssl rand -base64 32)" > .dev.vars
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
repository is for local development and the release build only.

## Keys

Each environment's secrets are encrypted with AES-256-GCM under that environment's own data key, and
each data key is wrapped by the Worker's one secret, `PORTONA_WRAPPING_KEY`. `portona-keys init`
generates that key, escrows it with [age](https://age-encryption.org) to the post-quantum recipients
(ML-KEM-768 + X25519) in the deployment repository's `portona-recipients.pub`, pushes the escrow,
and only then sets the Worker secret. `portona-keys rotate` and `portona-keys recover` rotate and
recover it. The docs' Wrapping key escrow and Rotating keys pages have the steps.

## Deploying your own

Portona is the engine; each deployment lives in its own repository, usually private, holding its
access configuration and Cloudflare settings. It depends on a release tarball, such as
`https://github.com/mylescarrick/portona/releases/download/v0.7.0/portona-0.7.0.tgz`, and declares
each stage in `alchemy.run.ts` with `portona/stack`, which deploys the release's prebuilt Worker
with its D1 database, migrations, backup bucket, rate limit, cron and, optionally, a Cloudflare
Access application on `/admin`. `access.ts` is typed with
`import type { Access } from "portona/config"`. Releases are built by CI when a `v*` tag is pushed.
The docs' Deploying your own page has the full steps.

## Admin pages

`/admin` lists environments (secret names, versions and who last changed them, never values), sets
and deletes secrets, shows the audit log, rotates data keys and re-wraps them after a wrapping key
rotation. Turn it on with `admin` in `portona/stack`, or by hand with:

1. A Cloudflare Access application covering `/admin` and every path under it, including
   `/admin/api/*`. Check that an unauthenticated request to `/admin/api/bundles` gets Access's login,
   not a response from the Worker. Access covers only `/admin`, so `/v1/exchange` needs no bypass; if
   your Access application covers the whole hostname, add bypasses for `/v1/exchange` and `/healthz`.
2. The `PORTONA_ADMIN` binding: the Access team domain (`https://<team>.cloudflareaccess.com`), the
   application's audience (AUD) tag, and the lowercase emails allowed in.

The Worker does not rely on Access alone. Only `/`, `/healthz` and `/v1/exchange` are public; every
other request, the admin page included, must carry an Access token that verifies against the team's
keys, for that application, with an allowed email. Paths containing `%` or `//` are refused, so the
router cannot read a path differently from that check. Requests that change anything must also send
`X-Broker-Request: 1` and a same-origin `Origin`. There are no TanStack server functions:
`/_serverFn` is refused.

## Backups and recovery

A daily cron writes one snapshot of the database, still encrypted, to the `BACKUPS` bucket as
`backups/YYYY-MM-DD.json` (format 3: the environment ledger, the wrapped data keys, every secret and
every federation), and deletes backups older than 90 days. D1 Time Travel also keeps 30 days of
history. `portona-restore` turns a backup into a D1 batch, and `PORTONA_MAINTENANCE` closes
exchanges, admin changes and the cron while you recover. Keep the wrapping key's escrow and at least
one recipient's age identity for as long as any backup needs that key. The docs' Backups and
recovery page has the steps.

## Using an environment

In an Amp orb or a GitHub Actions job, `broker-run` mints a token, fetches the named secrets and runs
a command with them in its environment. It needs `BROKER_URL` (https) and `BROKER_AUDIENCE`, which are not
secret.

```sh
bun add https://github.com/mylescarrick/portona/releases/download/v0.7.0/portona-0.7.0.tgz
./node_modules/.bin/broker-run --environment outlearn/sync --env EMDASH_TOKEN,EMDASH_URL -- bun run ./scripts/sync.ts
```

Portona isn't published to npm, so never run a bare `bunx broker-run`: when it isn't installed,
that downloads whatever npm package has the name and hands it your workload's token.

Portona returns only the `--env` names, refusing the request if any isn't granted or has no secret,
and only those names are passed to the command, so an environment cannot set `PATH` or anything
else you didn't ask for. It refuses redirects
and never prints values or Portona's replies. `client/broker-run.ts` has no dependencies beyond Bun,
so it can also be copied into a repository.

## License

Licensed under either of

- Apache License, Version 2.0 ([LICENSE-APACHE](LICENSE-APACHE) or
  <https://www.apache.org/licenses/LICENSE-2.0>)
- MIT license ([LICENSE-MIT](LICENSE-MIT) or <https://opensource.org/licenses/MIT>)

at your option.

Unless you explicitly state otherwise, any contribution intentionally submitted for inclusion in the
work by you, as defined in the Apache-2.0 license, shall be dual licensed as above, without any
additional terms or conditions.
