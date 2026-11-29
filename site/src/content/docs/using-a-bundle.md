---
title: Using a bundle
description: Run a command in an Amp orb or a GitHub Actions job with secrets from a Portona bundle.
---

`broker-run` mints a workload token, fetches the bundle and runs a command with the named secrets in
its environment. In an Amp orb it mints a 60-second Amp token; in a GitHub Actions job it uses the
job's OIDC token. It needs `BROKER_URL` (https) and `BROKER_AUDIENCE`, which are not
secret.

```sh
bunx broker-run --bundle outlearn/sync --env EMDASH_TOKEN,EMDASH_URL -- bun run ./scripts/sync.ts
```

## In GitHub Actions

The job needs `id-token: write`, and the environment its bundle's policy pins:

```yaml
jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: staging
    permissions:
      contents: read
      id-token: write
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
      - run: bunx broker-run --bundle outlearn/deploy --env DEPLOY_KEY -- ./scripts/deploy.sh
        env:
          BROKER_URL: https://portona.example.workers.dev
          BROKER_AUDIENCE: urn:portona:example
```

`broker-run` uses GitHub's token whenever `ACTIONS_ID_TOKEN_REQUEST_URL` is set, which GitHub does
only for jobs with `id-token: write`.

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
bundle. Amp policies pin the user and project, not a specific thread or command. GitHub policies pin
the workflow file, so anyone who can push that file to the pinned branch can change what it does
with the secrets. Keep each bundle to the
secrets one job needs.
