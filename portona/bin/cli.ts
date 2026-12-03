// Runs a Portona bin's effect/cli command, keeping the bins' contract:
// - --help and --version print to stdout and exit 0;
// - a usage error, or no subcommand, prints help and the error to stderr and
//   exits 64 (EX_USAGE);
// - a Fail, or any other failure or defect, prints `<bin>: <message>` to
//   stderr and exits 1, with no stack trace; an interruption exits 130;
// - stdout carries only what `write` puts there, and a failed write fails.
// Only --help and --version are offered: no wizard, which would prompt for
// flags, no completions and no log level.
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Cause, Console, Effect, Exit, Layer, Option, Runtime, Schema } from "effect"
import { CliConfig, CliOutput, Command, GlobalFlag } from "effect/cli"
import packageJson from "../package.json" with { type: "json" }

export class Fail extends Schema.TaggedError<Fail>()("Fail", { message: Schema.String }) {}

export const fail = (message: string) => Effect.fail(new Fail({ message }))

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

// Writes the command's output to stdout, failing if it can't all be written.
export const write = (text: string) =>
  Effect.tryPromise({
    try: () => Bun.write(Bun.stdout, text),
    catch: (error) => new Fail({ message: `couldn't write to stdout: ${messageOf(error)}` }),
  })

const toStderr = CliOutput.layerPresenter({
  present: (event) =>
    event._tag === "InvalidInvocation" || (event._tag === "Help" && event.reason === "Implicit")
      ? Effect.gen(function* () {
          const formatter = yield* CliOutput.Formatter
          yield* Console.error(formatter.formatHelpDoc(event.helpDoc))
          if (event._tag === "InvalidInvocation") {
            yield* Console.error(formatter.formatErrors(event.errors))
          }
        })
      : CliOutput.defaultPresenter.present(event),
})

export const main = <Name extends string, Input, ContextInput>(
  command: Command.Command<Name, Input, ContextInput, Fail, Command.Environment>,
) =>
  Command.run(command, { version: packageJson.version }).pipe(
    Effect.as(0),
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause)
      const error = Cause.findErrorOption(cause)
      // effect/cli has already printed help and the error for a usage error.
      if (Option.isSome(error) && error.value._tag !== "Fail") return Effect.succeed(64)
      const message = Option.isSome(error) ? error.value.message : messageOf(Cause.squash(cause))
      return Console.error(`${command.name}: ${message}`).pipe(Effect.as(1))
    }),
    Effect.provide(
      Layer.mergeAll(
        BunServices.layer,
        CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] }),
        toStderr,
      ),
    ),
    BunRuntime.runMain({
      disableErrorReporting: true,
      teardown: (exit, onExit) =>
        Exit.isSuccess(exit) && typeof exit.value === "number"
          ? onExit(exit.value)
          : Runtime.defaultTeardown(exit, onExit),
    }),
  )
