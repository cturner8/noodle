const SECRET_MARKER_PREFIX = /^# @secret(?:\s|$)/
const SECRET_MARKER = /^# @secret\s+(\w+)$/

export function isSecretMarkerLine(line: string): boolean {
  return SECRET_MARKER_PREFIX.test(line.trim())
}

export function secretMarkerKey(line: string): string | undefined {
  return line.trim().match(SECRET_MARKER)?.[1]
}
