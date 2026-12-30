/** Installs the mcpd binary, and starts and stops the one that lives as long as the job. */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, openSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'
import { printForeign, SettingError } from './actions.ts'
import { download, HttpError, request } from './http.ts'

const RELEASES = 'https://github.com/loruorg/mcpd/releases'
/** The port that mcpd and its SDKs use when nobody names one. */
const DEFAULT_PORT = 4317
/** With a longer pause each time, this waits half a minute for GitHub to come back. */
const DOWNLOAD_ATTEMPTS = 6
const START_LIMIT_MS = 30_000
const STOP_LIMIT_MS = 15_000

const run = promisify(execFile)

/** The name of the release archive for this runner. Absent where mcpd has no build. */
export function releaseTarget(platform = process.platform, arch = process.arch): string | undefined {
  const cpu = { x64: 'x86_64', arm64: 'aarch64' }[arch as string]
  const system = { linux: 'unknown-linux-musl', darwin: 'apple-darwin' }[platform as string]
  return cpu && system ? `${cpu}-${system}` : undefined
}

export interface Archive {
  file: string
  version: string
  sha256: string
}

/** Finds the archive of a target in the text of a release's SHA256SUMS. */
export function findArchive(sums: string, target: string): Archive | undefined {
  for (const line of sums.split('\n')) {
    const [, sha256, file] = /^([0-9a-f]{64})\s+\*?(\S+)$/.exec(line.trim()) ?? []
    if (sha256 === undefined || file === undefined) continue
    const end = `-${target}.tar.gz`
    if (!file.startsWith('mcpd-') || !file.endsWith(end)) continue
    const version = file.slice('mcpd-'.length, -end.length)
    if (/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) return { file, version, sha256 }
  }
  return undefined
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash('sha256')
  await pipeline(createReadStream(path), hash)
  return hash.digest('hex')
}

export interface Binary {
  path: string
  version: string
}

/** Downloads a release of mcpd, checks it against the release's SHA256SUMS and unpacks it. */
export async function install(version: string, folder: string): Promise<Binary> {
  const target = releaseTarget()
  if (!target) {
    throw new SettingError(
      `mcpd has no build for ${process.platform} on ${process.arch}. Run the job on Linux or macOS, or set endpoint to an mcpd outside the job.`,
    )
  }
  // The address with `latest` redirects to the newest release, so no request counts against the API limit.
  const release = version === 'latest' ? `${RELEASES}/latest/download` : `${RELEASES}/download/v${version}`
  const sums = await request(`${release}/SHA256SUMS`, { attempts: DOWNLOAD_ATTEMPTS }).catch(
    (error: unknown) => {
      if (error instanceof HttpError && error.status === 404) {
        throw new SettingError(`mcpd has no release ${version}. The releases are at ${RELEASES}.`)
      }
      throw error
    },
  )
  const archive = findArchive(await sums.text(), target)
  if (!archive) throw new Error(`The release ${version} of mcpd has no archive for ${target}.`)

  mkdirSync(folder, { recursive: true })
  const path = join(folder, archive.file)
  await download(`${RELEASES}/download/v${archive.version}/${archive.file}`, path, {
    attempts: DOWNLOAD_ATTEMPTS,
  })
  const sha256 = await sha256Of(path)
  if (sha256 !== archive.sha256) {
    rmSync(path, { force: true })
    throw new Error(`${archive.file} does not match its checksum in SHA256SUMS, so it was not used.`)
  }
  await run('tar', ['-xzf', path, '-C', folder, '--strip-components', '1'])
  rmSync(path, { force: true })
  return { path: join(folder, 'mcpd'), version: archive.version }
}

const listenOn = (port: number): Promise<number | undefined> =>
  new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(undefined))
    probe.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      const address = probe.address()
      probe.close(() => resolve(typeof address === 'object' && address !== null ? address.port : undefined))
    })
  })

async function freePort(): Promise<number> {
  const port = (await listenOn(DEFAULT_PORT)) ?? (await listenOn(0))
  if (port === undefined) throw new Error('No free port was found on 127.0.0.1.')
  return port
}

export interface Daemon {
  pid: number
  endpoint: string
  folder: string
}

export const databasePath = (folder: string): string => join(folder, 'mcpd.db')

/** A step of the job can leave the daemon as a process that ended and that nobody collected. */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  const stat = `/proc/${pid}/stat`
  return !existsSync(stat) || !/^\d+ \(.*\) [ZX] /s.test(readFileSync(stat, 'utf8'))
}

/** Starts mcpd on this machine only, with its database in `folder`. It outlives this step. */
export async function start(
  binary: string,
  folder: string,
  project: string,
  settings: NodeJS.ProcessEnv = {},
): Promise<Daemon> {
  mkdirSync(folder, { recursive: true })
  const log = join(folder, 'mcpd.log')
  const port = await freePort()
  const endpoint = `http://127.0.0.1:${port}`
  const output = openSync(log, 'a')
  // Only what a program needs to run. The job's MCPD_ variables are for the agent, and its secrets for nobody.
  const env: NodeJS.ProcessEnv = { ...settings }
  for (const name of ['PATH', 'HOME', 'TMPDIR', 'RUNNER_TRACKING_ID']) {
    if (process.env[name] !== undefined) env[name] = process.env[name]
  }
  const child = spawn(
    binary,
    [
      'serve',
      '--listen',
      `127.0.0.1:${port}`,
      '--data',
      databasePath(folder),
      '--project',
      project || 'default',
    ],
    { cwd: folder, detached: true, stdio: ['ignore', output, output], env },
  )
  let ended = false
  child.once('error', () => {
    ended = true
  })
  child.once('exit', () => {
    ended = true
  })
  const deadline = Date.now() + START_LIMIT_MS
  while (!ended && Date.now() < deadline) {
    const answer = await fetch(`${endpoint}/readyz`, { signal: AbortSignal.timeout(2000) }).catch(
      () => undefined,
    )
    if (answer?.ok && child.pid !== undefined) {
      child.unref()
      return { pid: child.pid, endpoint, folder }
    }
    await sleep(100)
  }
  child.kill('SIGKILL')
  if (existsSync(log)) printForeign(readFileSync(log, 'utf8').slice(-4000))
  throw new Error('mcpd did not start. Its log is above.')
}

/** Stops the daemon and waits, so that the database file is complete. */
export async function stop(pid: number): Promise<void> {
  if (!isRunning(pid)) return
  process.kill(pid, 'SIGTERM')
  const deadline = Date.now() + STOP_LIMIT_MS
  while (isRunning(pid)) {
    if (Date.now() > deadline) {
      process.kill(pid, 'SIGKILL')
      return
    }
    await sleep(50)
  }
}
