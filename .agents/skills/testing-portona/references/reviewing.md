# Reviewing and slimming tests

Use this when reviewing a change's tests, auditing the suite, or making it faster. Read each test together with the production code it guards before judging it.

## Keep a test when all of these hold

- It protects a promise someone relies on: a caller, a deployment, an operator, or a security rule.
- You can name, in one line, a plausible regression that would make it fail.
- No other test already fails for that regression.
- A refactor that keeps behaviour would not break it.

## Merge or delete

- A test that restates the code it was written after, such as a constant equal to its literal or a mapper copying a field.
- A test with no real assertion: `not.toThrow()` alone, render-only, or `toBeDefined()`.
- A test that greps source files or checks that an export exists.
- A test whose fake supplies the answer it then checks.
- A test whose expected value comes from the code under test, including snapshots.
- A test that exists only to keep a test-only export or seam alive. Delete the seam with it.
- The same promise asserted at two layers, unless each layer can break it independently.
- Table rows that guard the same promise. Rows that guard different promises stay, even when they go down the same branch.

Never delete or weaken a failing test to make the suite pass. Treat the failure as a possible product bug: fix the code, or ask.

## Looking for false confidence

Slimming the suite isn't enough; also look for tests that pass when they shouldn't:

- **Wrong layer:** a negative assertion that checks a stand-in, such as audit rows, instead of the consequence, such as the token still being usable.
- **Weak probe:** an input that the safeguard and a library default both refuse.
- **Hidden effects:** a refusal checked only for its status code, where the promise is about what it left behind.

When you're unsure, break the code (`references/safeguards.md`) and see whether the test notices.

## Speed

### Typical times

Measured 29 November 2026 on an orb with 2 vCPUs and 3 GB, at 97 tests in 9 files:

- `bun test`, warm: 5.2 s, at about 380 MB peak across Bun and workerd.
- `bun test`, cold: 9.6 s. Most of the extra time is `worker.test.ts` building the Worker.
- `bun test --parallel=2`: 4.6 s warm and 8.2 s cold. It uses about 50% more CPU time and 620 MB to 1 GB.
- `bun test --parallel=4` on 2 vCPUs is no faster than `--parallel=2`.
- Per file, warm:

  | File                  | Time              |
  | --------------------- | ----------------- |
  | `exchange`            | 1.2 s             |
  | `http`                | 1.1 s             |
  | `backup`              | 0.8 s             |
  | `worker`              | 0.7 s             |
  | `admin`               | 0.6 s             |
  | `store`               | 0.6 s             |
  | `migrations`          | 0.3 s             |
  | `config` and `crypto` | under 0.01 s each |

- `bun run safeguards`: 18 s. With `--worker`: 31 s.
- `scripts/release-smoke.ts`: 3 s once the tarball is packed.

### Concurrency

- Locally, `bun test` runs files one after another. That's the cheapest on memory, and fast enough.
- CI runs `bun test --randomize --parallel=4`. Every CI run is cold and the runner has 4 vCPUs. At v0.4.0 (29 November 2026), the step took 5 s and 9 s on two runs, including the Worker build, and the release smoke test took 1 s.
- More than about 4 workers adds little. Files take 5.4 s in total and the longest takes 1.2 s, so the floor is about 1.2 s plus the start-up cost of each worker.
- Each worker starts its own workerd, which costs memory.
- `bunfig.toml` can't set `parallel`, so it stays a command-line flag.
- Don't run the tests within a file concurrently (`--concurrent`). Tests in a file share one D1, and checks such as "no audit row written" compare counts before and after.

### Keeping it fast

- Measure with a warm build: `bun test` from the repository root. The first run also builds the Worker, so measure the cold run separately.
- The main fixed cost is one Miniflare per file. Add a test to the file that already owns its area before starting a new file. Don't merge unrelated files just to save time.
- When a run gets slower, find the test that changed, such as a new rebuild, a real timeout or a sleep. Don't remove coverage to win the time back.
