import { ndjsonItemsFor } from "../ndjson"

export interface CommandResult<T> {
  data: T
  failed?: boolean
  errors?: string[]
  exitCode?: number
}

// Returning undefined writes nothing to stdout.
export type HumanFormatter<T> = (data: T) => string | undefined

export function serializeCommandResult<T>(result: CommandResult<T>): string {
  return `${JSON.stringify(
    {
      status: result.failed ? "error" : "success",
      data: result.data,
      errors: result.failed ? (result.errors ?? ["command failed"]) : [],
    },
    (_key, value: unknown) => {
      const items =
        value !== null && typeof value === "object"
          ? ndjsonItemsFor.get(value)
          : undefined
      return items ? { ...(value as object), items: items() } : value
    },
  )}\n`
}

export async function emitCommand<T>(
  json: boolean,
  action: () => Promise<CommandResult<T>>,
  formatHuman?: HumanFormatter<T>,
  caughtErrorExitCode = 1,
): Promise<void> {
  try {
    const result = await action()
    if (json) process.stdout.write(serializeCommandResult(result))
    else if (formatHuman) {
      const text = formatHuman(result.data)
      if (text !== undefined) process.stdout.write(`${text}\n`)
      // A formatter with no output must not hide why the command failed.
      else if (result.failed)
        process.stderr.write(
          `error: ${(result.errors?.length ? result.errors : ["command failed"]).join("\nerror: ")}\n`,
        )
    } else
      process.stdout.write(
        `${result.failed ? "error: " : ""}${JSON.stringify(result.data, null, 2)}\n`,
      )
    if (result.failed) process.exitCode = result.exitCode ?? 1
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (json)
      process.stdout.write(
        `${JSON.stringify({ status: "error", data: null, errors: [message] })}\n`,
      )
    else
      process.stderr.write(
        `${caughtErrorExitCode === 2 ? "configuration error" : "error"}: ${message}\n`,
      )
    process.exitCode = caughtErrorExitCode
  }
}
