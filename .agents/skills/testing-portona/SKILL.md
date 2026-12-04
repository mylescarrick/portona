---
name: testing-portona
description: "How Portona is tested: which tests to write, at which boundary, how to prove a safeguard works, and how to keep the suite small and fast. Use whenever writing, changing, reviewing, deleting or speeding up tests in this repository, when a test fails after a change, when adding a feature, security rule or migration that needs tests, when cutting a release, or when discussing how Portona should be tested."
---

# Testing Portona

Portona is a secrets broker. Its tests prove who gets secrets, what gets recorded and what never leaks, and they keep proving it as the code changes. Every test is a cost that later changes pay, so keep the tests that guard a promise and no others.

## Principles

1. **Tests protect promises, not code.** Each test checks one promise Portona makes to a caller, a deployment or an operator, through its public interface. Its name states the promise ("answers every refusal identically"). A refactor that keeps behaviour does not break it.
2. **Evidence must tell right from wrong.** Pick inputs that the correct code and a plausible wrong version handle differently, and test both sides of every boundary (a lifetime of 3600 s and 3601 s). A probe that passes with the safeguard removed proves nothing.
3. **List the ways it can fail before writing the code.** For a new safeguard or feature, list the attacker's attempts and the operator's mistakes first, then write the fewest tests that fail for each.
4. **Prove the consequence, not a stand-in for it.** "Wrote nothing" means the token is still usable, so use it again. "Never leaks" means a canary value is absent from the response, the logs and the error output. Assert what the promise is about; don't add every side-effect check to every refusal.
5. **Run the real thing; fake only what we don't run.** D1 and R2 run in workerd through Miniflare, and JWTs, crypto and `jose` are real. Fake external services (issuer JWKS, Access certs, GitHub's token endpoint, the rate limiter) at the network or binding edge, and keep each fake dumb: it never decides the outcome the test checks.
6. **Test at the cheapest boundary that can break the promise.** Add a test at a second layer only for a failure that layer can cause on its own.
7. **Each test owns its state and its time.** Shared seed data is read-only. A test that writes uses its own bundle or cleans up. Time comes from `TestClock` or minted claims, and there is no real network. CI runs the suite in random order.
8. **Few and literal.**
   - Expected values come from the spec or a worked example, never from the code under test.
   - Before committing a test, name in one line the regression only it catches; if you can't, merge it or drop it.
   - There is no coverage target.
   - When the suite's time jumps, find out why rather than chasing a number.

## Where a test goes

- **Domain** (`exchange`, `store`, `crypto`, `config`, `backup`): was the request accepted or refused, for what reason, and what was recorded? Use Effect tests with real D1.
- **HTTP handlers** (`handleExchange`, `handleAdmin`): what does the caller see? This covers status, body, headers, identical refusals and nothing written before the checks.
- **Built Worker in workerd** (`test/worker.test.ts`): is it wired correctly? This covers routes and path spellings, the Access gate, bindings, the cron, and the real `broker-run` client.
- **Stack** (`test/stack.test.ts`): what `portona/stack` declares, read from its declarations without planning: removal policies, the Access path, bindings and that no key is declared. Planning or deploying needs Cloudflare and happens on staging.
- **Release** (`scripts/release-smoke.ts`): can a deployment install the packed tarball, declare it with `portona/stack` and run it?
- **Staging** (in the deployment repository): only what workerd can't show, such as edge Access, live JWKS, cron scheduling and hosted migrations.

## Writing tests for a change

1. Before the code, write the failure list in the plan or commit message:

   ```text
   Promise: <what Portona guarantees, to whom>
   Ways it could fail:
   1. <input or action> -> <wrong observable outcome>
   Already caught by: <test, or none>
   Tests to write: <the fewest that fail for every remaining way>
   ```

2. Write the tests and watch each fail before the code makes it pass. For a fix, the test fails on the unfixed code.
3. For a security rule, break it on purpose once and watch the named test fail. If the rule is in a safeguard area, add a mutation entry (see `references/safeguards.md`).
4. Run `bun test` from the repository root. Before pushing, also run `bun test --randomize`.

## Gotchas this suite has already hit

- **Counting audit rows to prove "wrote nothing".** A malformed or rate-limited request can write no audit row and still use up the token. Exchange the token again afterwards.
- **Probes that pass for the wrong reason.**
  - `jose` refuses HS256 against an RSA key even without Portona's algorithm allowlist.
  - The runtime collapses `//admin` before the Worker sees it, so a 403 there doesn't show the Worker's `//` refusal.
- **Order dependence.** One test listed a bundle that another test wrote to, and it failed under `--randomize`. Give every writing test its own bundle, such as `acme/<topic>`.
- **A stale built Worker.** `worker.test.ts` rebuilds when a build input is newer than the bundle. If you change something it doesn't watch, run `bun run --cwd portona build`.
- **Tooling.**
  - Use `bun:test` only: `@effect/vitest` doesn't run under `bun test`.
  - Under Bun, Miniflare's `dispatchFetch` ignores its own routing, so fetch `await mf.ready` instead.
- **Coverage.** Bun's coverage report leaves out code that runs inside workerd (`src/server.ts`, the admin route) or in subprocesses (the restore CLI). Don't treat the missing lines as untested.

## References

- `references/boundaries.md`: the test helpers, the fakes, and how to write a test at each layer, with examples. Read it when choosing where a test goes or writing one.
- `references/safeguards.md`: the mutation checks (`bun run safeguards`): what qualifies, what "caught" means, and how to add an entry. Read it when adding or changing a security rule, or refactoring code that a safeguard covers.
- `references/reviewing.md`: what to keep, merge or delete, overlap between layers, the suite's typical times and the concurrency settings. Read it when reviewing a change's tests, slimming the suite, speeding it up, or when a run seems slow.
- `references/release-and-staging.md`: the release smoke test, migration upgrades, and the minimum staging check. Read it when cutting a release or changing the build, `portona/stack`, migrations, backups or anything else workerd can't show.
