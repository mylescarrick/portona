import { spyOn } from "bun:test"

// Runs `fn` and returns everything it wrote to the console, for checking
// that a secret value never reaches the logs.
export async function capturingLogs(fn: () => Promise<void>) {
  const lines: Array<string> = []
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    spyOn(console, level).mockImplementation((...args: Array<unknown>) => {
      lines.push(args.map((arg) => (typeof arg === "string" ? arg : Bun.inspect(arg))).join(" "))
    }),
  )
  try {
    await fn()
  } finally {
    for (const spy of spies) spy.mockRestore()
  }
  return lines.join("\n")
}
