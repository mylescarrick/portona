---
title: Using a bundle
description: Run a command in an Amp orb with secrets from a Portona bundle.
---

In an Amp orb, `broker-run` mints a 60-second token, fetches the bundle and runs a command with the
named secrets in its environment. It needs `BROKER_URL` (https) and `BROKER_AUDIENCE`, which are not
secret.

```sh
bunx broker-run --bundle outlearn/sync --env EMDASH_TOKEN,EMDASH_URL -- bun run ./scripts/sync.ts
```

## What it guarantees

- **Only the names you ask for.** Only the names given with `--env` are passed to the command, and
  the run stops if the bundle lacks any of them. A bundle can't set `PATH` or anything else you
  didn't ask for.
- **Nothing printed or written.** It never prints values or Portona's replies, and never writes them
  to disk.
- **No forwarding.** It refuses redirects, so the token can't be sent anywhere but `BROKER_URL`. It
  refuses a `BROKER_URL` that isn't `https`, loopback excepted.
- **A faithful wrapper.** It forwards signals to the command and passes its exit code through.

`client/broker-run.ts` has no dependencies beyond Bun, so it can also be copied into a repository.

## What it can't protect

Once delivered, the command and anything it starts can read, print or send the values elsewhere. Run
only trusted commands, and don't log their environment.

Anyone who can run code as the policy's user in the policy's project can mint a token and fetch the
bundle. Policies pin the user and project, not a specific thread or command. Keep each bundle to the
secrets one job needs.
