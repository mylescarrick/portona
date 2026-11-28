import { test } from "bun:test"
import { Effect, Layer } from "effect"
import * as TestClock from "effect/testing/TestClock"

// When every Effect test starts, unless it moves the clock itself.
export const TEST_START = Date.parse("2026-11-28T00:00:00Z")

// bun:test stand-in for @effect/vitest's `it.effect`, which does not run under
// bun test. The test clock starts at TEST_START and moves only when a test
// adjusts it; a failed effect fails the test. `layer` provides the services
// the test needs; pass Layer.empty when it needs none.
export const effect = <E, R, LE>(
  name: string,
  body: () => Effect.Effect<void, E, R>,
  layer: Layer.Layer<R, LE>,
) =>
  test(name, () =>
    Effect.runPromise(
      TestClock.setTime(TEST_START).pipe(
        Effect.andThen(body()),
        Effect.provide(Layer.merge(TestClock.layer(), layer)),
      ),
    ),
  )
