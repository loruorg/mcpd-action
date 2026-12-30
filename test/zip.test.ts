import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { unzip, zip } from '../src/zip.ts'

const folder = mkdtempSync(join(tmpdir(), 'zip-'))

test('a file comes out of the archive as it went in', async () => {
  const contents = { 'mcpd.db': randomBytes(300_000), 'mcpd.runs.db': Buffer.from('small') }
  for (const [name, content] of Object.entries(contents)) writeFileSync(join(folder, name), content)
  const packed = await zip(Object.keys(contents).map((name) => ({ name, path: join(folder, name) })))
  const archive = join(folder, 'a.zip')
  writeFileSync(archive, Buffer.from(await packed.arrayBuffer()))
  for (const [name, content] of Object.entries(contents)) {
    assert.equal(await unzip(archive, name, join(folder, 'out')), true)
    assert.deepEqual(readFileSync(join(folder, 'out')), content)
  }
  assert.equal(await unzip(archive, 'other.db', join(folder, 'out')), false)
})

test('a damaged archive is an error', async () => {
  const path = join(folder, 'text')
  writeFileSync(path, 'some text that is long enough to damage'.repeat(20))
  const bytes = Buffer.from(await (await zip([{ name: 'text', path }])).arrayBuffer())
  const crc = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 16
  bytes.writeUInt32LE(1, crc)
  const archive = join(folder, 'damaged.zip')
  writeFileSync(archive, bytes)
  await assert.rejects(unzip(archive, 'text', join(folder, 'out')), /damaged/)
  writeFileSync(archive, 'not a zip at all, only text')
  await assert.rejects(unzip(archive, 'text', join(folder, 'out')), /not a ZIP/)
})
