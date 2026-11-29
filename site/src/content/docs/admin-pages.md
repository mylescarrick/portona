---
title: Admin pages
description: Turn on the admin pages behind Cloudflare Access to set secrets and read the audit log.
---

`/admin` lists bundles (names, versions and who last changed them, never values), sets and deletes
secrets, shows the audit log and re-encrypts secrets after a master key rotation.

## Turning them on

1. Create a Cloudflare Access application covering `/admin` and every path under it, including
   `/admin/api/*`. Check that an unauthenticated request to `/admin/api/bundles` gets Access's login,
   not a response from the Worker. Access covers only `/admin`, so `/v1/exchange` needs no bypass. If
   your Access application covers the whole hostname, add bypasses for `/v1/exchange` and `/healthz`.
2. Add the `PORTONA_ADMIN` binding: the Access team domain (`https://<team>.cloudflareaccess.com`),
   the application's audience (AUD) tag, and the lowercase emails allowed in.

Without `PORTONA_ADMIN` the admin pages are off, and an invalid value fails closed.

## Two locks, not one

The Worker doesn't rely on Access alone:

- Only `/`, `/healthz` and `/v1/exchange` are public. Every other request, the admin page included,
  must carry an Access token that verifies against the team's keys, for that application, with an
  allowed email.
- Paths containing `%` or `//` are refused, so the router can't read a path differently from that
  check.
- Requests that change anything must also send `X-Broker-Request: 1` and a same-origin `Origin`.
- There are no TanStack server functions: `/_serverFn` is refused.

## Setting secrets

A secret needs a bundle that a policy names, a name shaped like an environment variable, and a value
of at most 16 KB. Values are typed into password fields and never sent back. Each change is a
compare-and-swap on the secret's version, and its audit row, with your email as the actor, commits
in the same batch.

Policies can't be changed from the admin page. They change only through a commit and a deploy.
