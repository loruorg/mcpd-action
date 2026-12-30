/** Loaded before the action in a test: answers its downloads of mcpd from a folder, so each test does not repeat them. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const cache = join(tmpdir(), 'mcpd-action-releases')
const RELEASES = 'https://github.com/loruorg/mcpd/releases/'
const original = globalThis.fetch

globalThis.fetch = async (target, init) => {
  const url = String(target)
  if (!url.startsWith(RELEASES)) return original(target, init)
  const file = join(cache, url.slice(RELEASES.length).replaceAll('/', '_'))
  if (!existsSync(file)) {
    const answer = await original(target, init)
    if (!answer.ok) return answer
    mkdirSync(cache, { recursive: true })
    const part = `${file}.${process.pid}`
    writeFileSync(part, Buffer.from(await answer.arrayBuffer()))
    renameSync(part, file)
  }
  return new Response(readFileSync(file))
}
