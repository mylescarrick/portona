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
  `https://github.com/mylescarrick/portona/releases/download/v0.4.1/portona-0.4.1.tgz`
- `cloudflare.config.ts` with the Worker's name, `DB` (D1), `BACKUPS` (R2), `BROKER_AUDIENCE`,
  `BROKER_MASTER_KEY: bindings.secret()`, `EXCHANGE_RATE_LIMIT: bindings.rateLimit(...)`, and
  `PORTONA_ACCESS: bindings.json(access)` or `PORTONA_POLICIES: bindings.json(policies)`
- `access.ts` typed with `import type { Access } from "portona/config"`, or `policies.ts` typed with
  `Policies` (see the docs' Environments and grants)
- Optionally `PORTONA_ADMIN: bindings.json({ teamDomain, audience, emails } satisfies AdminConfig)`
  to turn on the admin pages (see below)

Then:

```sh
bunx --no-install portona-assemble [--mode staging]   # validates access, writes .cloudflare/output
bunx --no-install cf deploy --prebuilt
```

Releases are built by CI when a `v*` tag is pushed. When upgrading, apply new migrations from
`node_modules/portona/migrations` before deploying (`cf d1 migrations apply <database-id> --dir
<absolute path to node_modules/portona/migrations>`, run from outside the repository), and roll back
with a Cloudflare version rollback, which keeps the old bindings. The docs' Deploying your own page
has the full steps.

## Admin pages

`/admin` lists bundles (names, versions and who last changed them, never values), sets and deletes
secrets, shows the audit log and re-encrypts secrets after a master key rotation. Turn it on with:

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
`backups/YYYY-MM-DD.json`, and deletes backups older than 90 days. Format 2 (v0.6.4) holds the
environment ledger, every secrets row, each environment's wrapped data keys and the copies under
them, and every federation; `portona-restore` reads it and the earlier format 1. D1 Time Travel also keeps 30
days of history.

**Keep every master key for as long as a backup may need it.** Each row records the id of the key
that encrypted it (the first 16 hex digits of the key's SHA-256). After rotating, archive the old
key with its id for at least 90 days.

### Maintenance

With `PORTONA_MAINTENANCE: bindings.text("on")` in the deployment's config, the Worker refuses
exchanges (503) and admin changes, and writes nothing to D1 for them; the admin page shows a banner.
The daily cron does nothing either, so it can't replace the day's backup with a copy of a database
mid-recovery, or record the configured environments ahead of the ledger being restored.
It is a binding rather than a database row, so restoring or rolling back the database cannot turn
it off. Remove it and deploy to reopen.

### Recovering

1. **Turn maintenance on** and deploy. Check that `POST /v1/exchange` returns 503.
2. **Recover**, in one of three ways:
   - **Restore a backup in place**, to undo changes to some secrets. Each backed-up secret replaces
     the row of the same bundle and name; other rows, and the record of used tokens, are kept. The
     environment ledger and data keys only fill gaps, secrets of a name retired since they were
     written are skipped, and a data-keyed copy comes back only beside the data key it was
     encrypted with. The batch runs as one transaction and adds a `restore` audit row.

     ```sh
     bunx --no-install portona-restore backups/2026-11-28.json > restore.json
     bunx --no-install cf d1 query <database-id> --batch @restore.json
     ```

   - **Restore into a fresh database**, to get exactly the backup's rows: create a D1 database,
     apply the migrations, run the same two commands against it, then point `DB` at it.
   - **Roll back with Time Travel** (`cf d1 time-travel restore`), which rolls back every table.
3. **Keep maintenance on for 61 minutes** (the longest token lifetime plus clock skew) after a fresh
   database or a Time Travel rollback. Both lose the record of which tokens were already used, so a
   token used before the recovery could otherwise be replayed until it expires. An in-place restore
   keeps that record and can reopen once checked.
4. **Check the keys.** The Worker decrypts rows under `BROKER_MASTER_KEY` and
   `BROKER_MASTER_KEY_PREVIOUS` only. On the admin page, Keys lists the master key ids in use; if a
   restore brought back rows under an archived key, set the two keys to match, re-encrypt (see
   below), and confirm no rows remain on the older key before switching keys again.
5. **Turn maintenance off** and deploy.

## Rotating the master key

Finish each rotation before starting the next, so rows are never under more than two keys.

1. Set the new key as `BROKER_MASTER_KEY` and the old one as `BROKER_MASTER_KEY_PREVIOUS`, and
   deploy. New writes use the new key; old rows still decrypt.
2. Wait a few minutes for Workers on the old version to finish, since they still write with the old
   key.
3. On the admin page, re-encrypt. Rows move to the new key and keep their versions, and the result
   says how many remain on an older key. Repeat until none remain.
4. Check `/admin/api/verify`: every row on the new key id, every digest as before the rotation.
5. Archive the old key by id (see above), then remove `BROKER_MASTER_KEY_PREVIOUS` and deploy.

Save the new key with its id before setting it. A rollback or restore from before step 3 brings rows
back under the old key, which decrypts only while it is `BROKER_MASTER_KEY_PREVIOUS`; after step 5,
set it again from the archive and re-encrypt. Re-encryption stops with an error at the first row
that decrypts under neither key. If a key is lost, rows under it are gone: only secrets with a current data-keyed copy, in an
environment whose reads switched to data keys, still reach exchanges. Set a new key with no previous
key, then set each secret again (the docs' "Rotating the master key" page has the steps).

## Using an environment

In an Amp orb or a GitHub Actions job, `broker-run` mints a token, fetches the named secrets and runs
a command with them in its environment. It needs `BROKER_URL` (https) and `BROKER_AUDIENCE`, which are not
secret.

```sh
bun add https://github.com/mylescarrick/portona/releases/download/v0.4.1/portona-0.4.1.tgz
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
