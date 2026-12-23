import { rename } from "node:fs/promises"

const RETRY_LIMIT_MS = 2000

// Windows refuses to replace a file while another process has it open, so a
// concurrent Noodle command can make an ordinary rename fail for a moment.
export async function replaceFile(
  from: string,
  to: string,
  move: typeof rename = rename,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const started = Date.now()
  while (true) {
    try {
      return await move(from, to)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ""
      if (
        platform !== "win32" ||
        !["EPERM", "EACCES", "EBUSY"].includes(code) ||
        Date.now() - started >= RETRY_LIMIT_MS
      )
        throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 10 + Math.random() * 40))
  }
}
