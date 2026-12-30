/** Requests with a time limit, and with new attempts when the server was not to blame for good. */
import { createWriteStream } from 'node:fs'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { messageOf } from './actions.ts'

/** An answer that is not a success. */
export class HttpError extends Error {
  readonly status: number

  constructor(url: string, status: number, body: string) {
    // The page that a proxy shows to people says nothing in a log.
    const reason = body.trimStart().startsWith('<') ? '' : body.slice(0, 300)
    super(`${new URL(url).host} answered ${status}${reason === '' ? '' : `: ${reason}`}`)
    this.status = status
  }
}

export interface Request extends RequestInit {
  timeoutMs?: number
  attempts?: number
}

const isTemporary = (status: number): boolean => status === 429 || status >= 500

export async function request(url: string, options: Request = {}): Promise<Response> {
  const { timeoutMs = 30_000, attempts = 3, ...init } = options
  for (let attempt = 1; ; attempt++) {
    let failure: Error
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
      if (response.ok) return response
      failure = new HttpError(url, response.status, await response.text().catch(() => ''))
      if (!isTemporary(response.status)) throw failure
    } catch (error) {
      if (error instanceof HttpError) throw error
      const cause = error instanceof Error && error.cause !== undefined ? `, ${messageOf(error.cause)}` : ''
      failure = new Error(`${new URL(url).host} did not answer: ${messageOf(error)}${cause}`)
    }
    if (attempt >= attempts) throw failure
    await sleep(1000 * 2 ** (attempt - 1))
  }
}

export async function requestJson(url: string, options?: Request): Promise<unknown> {
  return (await request(url, options)).json()
}

/** Writes the answer to a file as it arrives, so a large one does not fill the memory. */
export async function download(url: string, path: string, options?: Request): Promise<void> {
  const response = await request(url, { timeoutMs: 300_000, ...options })
  if (!response.body) throw new Error(`${new URL(url).host} sent an empty answer.`)
  await pipeline(Readable.from(response.body), createWriteStream(path))
}
