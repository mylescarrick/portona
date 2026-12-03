// Runs a Portona bin's effect/cli command, keeping the bins' contract:
// - --help and --version print to stdout and exit 0;
// - a usage error, or no subcommand, prints help and the error to stderr and
//   exits 64 (EX_USAGE);
// - a Fail prints `<bin>: <message>` to stderr and exits 1.
// Only --help and --version are offered: no wizard, which would prompt for
// flags, no completions and no log level.
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { Console, Effect, Exit, Layer, Runtime, Schema } from "effect"
import { CliConfig, CliOutput, Command, GlobalFlag } from "effect/cli"
import packageJson from "../package.json" with { type: "json" }

export class Fail extends Schema.TaggedError<Fail>()("Fail", { message: Schema.String }) {}

export const fail = (message: string) => Effect.fail(new Fail({ message }))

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
    Effect.catch((error) =>
      error._tag === "Fail"
        ? Console.error(`${command.name}: ${error.message}`).pipe(Effect.as(1))
        : Effect.succeed(64),
    ),
    Effect.provide(
      Layer.mergeAll(
        BunServices.layer,
        CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] }),
        toStderr,
      ),
    ),
    BunRuntime.runMain({
      teardown: (exit, onExit) =>
        Exit.isSuccess(exit) && typeof exit.value === "number"
          ? onExit(exit.value)
          : Runtime.defaultTeardown(exit, onExit),
    }),
  )
