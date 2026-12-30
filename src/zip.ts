/** ZIP files for the artifact service, which stores and gives back nothing else. */
import { createReadStream, createWriteStream, openAsBlob, statSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createDeflateRaw, createInflateRaw } from 'node:zlib'

const LOCAL_HEADER = 0x04034b50
const CENTRAL_HEADER = 0x02014b50
const END_OF_ARCHIVE = 0x06054b50
const DEFLATED = 8
const UTF8_NAMES = 0x0800
const VERSION = 20
/** 1 January 1980, the first day the format knows. The files need no other date. */
const DATE = 0x0021
/** From here on, a size needs the ZIP64 format. */
const SIZE_LIMIT = 0xffffffff
const MAX_COMMENT = 0xffff

export interface ZipSource {
  name: string
  path: string
}

/** Counts and checks the bytes that pass through. */
function meter(): { stream: Transform; crc: () => number; size: () => number } {
  let crc = 0
  let size = 0
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      crc = crc32(chunk, crc)
      size += chunk.length
      done(null, chunk)
    },
  })
  return { stream, crc: () => crc, size: () => size }
}

/** Packs files into a ZIP. The compressed data stays in files next to the sources until it is sent. */
export async function zip(sources: readonly ZipSource[]): Promise<Blob> {
  const parts: (Buffer<ArrayBuffer> | Blob)[] = []
  const directory: Buffer<ArrayBuffer>[] = []
  let offset = 0
  for (const source of sources) {
    const packed = `${source.path}.deflated`
    const read = meter()
    await pipeline(createReadStream(source.path), read.stream, createDeflateRaw(), createWriteStream(packed))
    const packedSize = statSync(packed).size
    if (read.size() >= SIZE_LIMIT || offset + packedSize >= SIZE_LIMIT) {
      throw new Error(`${source.name} is too large for an artifact of the action. The limit is 4 GB.`)
    }
    const name = Buffer.from(source.name)
    // The fields that both headers have, from the version to the length of the name.
    const common = Buffer.alloc(24)
    common.writeUInt16LE(VERSION, 0)
    common.writeUInt16LE(UTF8_NAMES, 2)
    common.writeUInt16LE(DEFLATED, 4)
    common.writeUInt16LE(DATE, 8)
    common.writeUInt32LE(read.crc(), 10)
    common.writeUInt32LE(packedSize, 14)
    common.writeUInt32LE(read.size(), 18)
    common.writeUInt16LE(name.length, 22)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOCAL_HEADER, 0)
    common.copy(local, 4)
    parts.push(local, name, await openAsBlob(packed))

    const central = Buffer.alloc(46)
    central.writeUInt32LE(CENTRAL_HEADER, 0)
    central.writeUInt16LE(VERSION, 4)
    common.copy(central, 6)
    central.writeUInt32LE(offset, 42)
    directory.push(central, name)
    offset += local.length + name.length + packedSize
  }
  const directorySize = directory.reduce((sum, part) => sum + part.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(END_OF_ARCHIVE, 0)
  end.writeUInt16LE(sources.length, 8)
  end.writeUInt16LE(sources.length, 10)
  end.writeUInt32LE(directorySize, 12)
  end.writeUInt32LE(offset, 16)
  return new Blob([...parts, ...directory, end])
}

/** Unpacks one file of a ZIP. Answers false when the archive does not hold it. */
export async function unzip(archive: string, name: string, target: string): Promise<boolean> {
  const file = await open(archive)
  try {
    const { size } = await file.stat()
    const read = async (position: number, length: number): Promise<Buffer> => {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await file.read(buffer, 0, length, position)
      if (bytesRead !== length) throw new Error(`${archive} ends too early.`)
      return buffer
    }
    const tailSize = Math.min(size, 22 + MAX_COMMENT)
    const tail = await read(size - tailSize, tailSize)
    let end = tail.length - 22
    while (end >= 0 && tail.readUInt32LE(end) !== END_OF_ARCHIVE) end--
    if (end < 0) throw new Error(`${archive} is not a ZIP file.`)
    const directory = await read(tail.readUInt32LE(end + 16), tail.readUInt32LE(end + 12))
    for (let at = 0; at + 46 <= directory.length; ) {
      const nameLength = directory.readUInt16LE(at + 28)
      const entry = directory.toString('utf8', at + 46, at + 46 + nameLength)
      if (entry === name && directory.readUInt16LE(at + 10) === DEFLATED) {
        const packedSize = directory.readUInt32LE(at + 20)
        const offset = directory.readUInt32LE(at + 42)
        const local = await read(offset, 30)
        const start = offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28)
        const written = meter()
        await pipeline(
          createReadStream(archive, { start, end: start + packedSize - 1 }),
          createInflateRaw(),
          written.stream,
          createWriteStream(target),
        )
        if (written.crc() !== directory.readUInt32LE(at + 16)) throw new Error(`${name} is damaged.`)
        return true
      }
      at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32)
    }
    return false
  } finally {
    await file.close()
  }
}
