import { pipeline, Readable } from "node:stream"
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createInflateRaw,
} from "node:zlib"

type Encoding = "gzip" | "deflate" | "br" | "zstd"

// Every encoding listed here must have a decoder below.
export const ACCEPT_ENCODING = "gzip, deflate, br, zstd"

const MAX_ENCODINGS = 5
const ZSTD_SLICE = 4 * 1024
const OPTIONS = { chunkSize: 64 * 1024 }

// DecompressionStream expands each input chunk on the main thread. Small slices
// and regular yields keep timers, cancellation, and the TUI responsive.
async function* paced(
  input: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  let yieldedAt = performance.now()
  for await (const chunk of input)
    for (let offset = 0; offset < chunk.byteLength; offset += ZSTD_SLICE) {
      if (performance.now() - yieldedAt > 10) {
        await new Promise((resolve) => setImmediate(resolve))
        yieldedAt = performance.now()
      }
      yield chunk.subarray(offset, offset + ZSTD_SLICE)
    }
}

// RFC 1950: method 8, a window of at most 32 KiB, and a valid check value.
function isZlibHeader([cmf = 0, flg = 0]: Uint8Array): boolean {
  return (cmf & 0x0f) === 8 && cmf >> 4 <= 7 && ((cmf << 8) | flg) % 31 === 0
}

function decompress(
  input: AsyncIterable<Uint8Array>,
  encoding: Encoding,
  head: Uint8Array,
): AsyncIterable<Uint8Array> {
  // node:zlib silently accepts cut-off zstd data; DecompressionStream rejects it.
  if (encoding === "zstd")
    return (
      Readable.toWeb(Readable.from(paced(input))) as unknown as ReadableStream
    ).pipeThrough(new DecompressionStream("zstd" as CompressionFormat))
  const decoder =
    encoding === "gzip"
      ? createGunzip(OPTIONS)
      : encoding === "br"
        ? createBrotliDecompress(OPTIONS)
        : // Some servers send raw deflate without the zlib header.
          isZlibHeader(head)
          ? createInflate(OPTIONS)
          : createInflateRaw(OPTIONS)
  // Errors reach the consumer through iteration, so the callback has nothing to do.
  return pipeline(input, decoder, () => {}) as AsyncIterable<Uint8Array>
}

// Encodings in the order they were applied, or null when one is unknown.
export function parseContentEncoding(header: string | null): Encoding[] | null {
  const encodings: Encoding[] = []
  for (const value of (header ?? "").split(",")) {
    const name = value.trim().toLowerCase()
    if (name === "" || name === "identity") continue
    if (name === "gzip" || name === "x-gzip") encodings.push("gzip")
    else if (name === "deflate" || name === "br" || name === "zstd")
      encodings.push(name)
    else return null
  }
  return encodings.length > MAX_ENCODINGS ? null : encodings
}

export function decodeBody(
  source: AsyncIterable<Uint8Array>,
  encodings: readonly Encoding[],
): AsyncIterable<Uint8Array> {
  return encodings.toReversed().reduce(decodeOne, source)
}

async function* decodeOne(
  source: AsyncIterable<Uint8Array>,
  encoding: Encoding,
): AsyncGenerator<Uint8Array> {
  const chunks = source[Symbol.asyncIterator]()
  // Two bytes identify a zlib header; a one-byte body cannot hold one.
  let head: Uint8Array = new Uint8Array()
  while (head.byteLength < 2) {
    const next = await chunks.next()
    if (next.done) break
    head = head.byteLength ? Buffer.concat([head, next.value]) : next.value
  }
  // An empty body is valid with any Content-Encoding, for example after HEAD.
  if (head.byteLength === 0) return
  const input = async function* () {
    yield head
    yield* { [Symbol.asyncIterator]: () => chunks }
  }
  for await (const chunk of decompress(input(), encoding, head))
    // zlib yields Buffers, whose slice() shares memory instead of copying.
    yield new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
}
