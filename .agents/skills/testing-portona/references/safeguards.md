# Safeguard mutation checks

`portona/scripts/safeguards.ts` breaks chosen safeguards on purpose and checks that the test named for each one notices. Its job is to find tests that would give false confidence. It is not a list of every rule: most rules are guarded well enough by ordinary tests, and listing them all would make a second, slower suite.

## Running it

From `portona/`:

```sh
bun run safeguards                 # entries that need no Worker build, about 20 s
bun run safeguards --worker        # also the entries that rebuild the Worker, about 30 s
bun run safeguards --only jti-retention,admin-allowlist
bun run safeguards --help          # lists the entries
```

Run the entries for an area whenever you change its code or its tests, such as `--only previous-key,ciphertext-binding` for a crypto change. Run `--worker` before tagging a release.

## What each outcome means

- **`caught`:** the named test passed on the unchanged code, and with the mutation it failed in its own checks. That means a failed `expect`, or an Effect test's effect failing.
- **`SURVIVED`:** the test still passes with the safeguard broken. Either the test doesn't check the promise (fix or replace the test) or the safeguard does nothing (ask before removing it). The script doesn't decide which.
- **`stale`:** the text to break no longer appears exactly once. The code moved. Update the entry in the same change.
- **`baseline`:** the test name doesn't select exactly one test that passes. Make the name more specific, or fix the test.
- **`error`:** the run failed outside the test, in an import, the build or file-level setup. That doesn't prove anything; change the mutation so the code still loads.
- **`timeout`:** the run took more than 3 minutes.

The script exits non-zero unless every selected entry is `caught`.

## Which safeguards get an entry

Add an entry when all three are true:

- If the safeguard broke silently, someone could get a secret they shouldn't, see a secret value, write to D1 without a verified identity, or lose the ability to recover.
- A one-line mutation can break it the way a plausible bug or refactor would.
- Its test could plausibly pass for the wrong reason. Typical cases are a library refusing the input anyway, a stand-in check such as counting audit rows, or a race.

Leave everything else to ordinary tests. That includes rules where a plain refusal test is obviously enough, such as error wording, status codes, layout and input caps.

## Adding an entry

Each entry is an object in `SAFEGUARDS`:

```ts
{
  id: "jti-retention",
  rule: "A used jti is kept until no clock could still accept its token",
  file: "src/exchange.ts",
  find: "claimJti(replayKey(claims), claims.exp + CLOCK_SKEW_SECONDS)",
  replace: "claimJti(replayKey(claims), claims.exp)",
  test: ["test/exchange.test.ts", "keeps a used jti through the clock skew"],
}
```

- **`id`:** a stable label, used with `--only`.
- **`find`:** the exact text to break. It must appear exactly once in `file`. Choose the smallest change a real bug would make, and keep the code loading.
- **`test`:** the one test that must fail, as its file and a substring of its name that selects only that test. When a mutation is caught by several tests, name the one written for that safeguard.
- **`worker`:** set `worker: true` when the test runs the built Worker. Each such mutation rebuilds the Worker, about 5 s.

Run the new entry with `--only <id>` and see `caught` before committing it.

## How it stays safe to run

- It works on a temporary copy of the workspace. Sources are copied, and dependencies are linked from the checkout except `node_modules/.vite`.
- The Worker build and Vite's cache stay inside the copy, and the copy is deleted afterwards.
- An interrupted run can't leave a mutation in your checkout.
