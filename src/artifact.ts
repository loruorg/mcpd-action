/** Stores files with the workflow run, over the service that GitHub's own upload action uses. */
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { HttpError, request, requestJson } from './http.ts'
import { object, text } from './json.ts'
import { zip } from './zip.ts'

const SERVICE = 'twirp/github.actions.results.api.v1.ArtifactService'
/** The version of the protocol. It has to be the one that GitHub's client sends. */
const PROTOCOL = 7
const ZIP_TYPE = 'application/zip'

export interface Ids {
  workflow_run_backend_id: string
  workflow_job_run_backend_id: string
}

/** The service knows the job by two ids that are in the runner's token. */
export function idsFromToken(token: string): Ids {
  const claims = object(JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString() || '{}'))
  for (const scope of (text(claims.scp) ?? '').split(' ')) {
    const [name, run, job] = scope.split(':')
    if (name === 'Actions.Results' && run && job) {
      return { workflow_run_backend_id: run, workflow_job_run_backend_id: job }
    }
  }
  throw new Error("The runner's token names no job.")
}

export async function uploadArtifact(name: string, paths: readonly string[]): Promise<void> {
  const service = process.env.ACTIONS_RESULTS_URL
  const token = process.env.ACTIONS_RUNTIME_TOKEN
  if (!service || !token)
    throw new Error('This GitHub server does not offer the artifact service to actions.')
  const call = async (method: string, body: object): Promise<Record<string, unknown>> => {
    const answer = object(
      await requestJson(new URL(`${SERVICE}/${method}`, service).href, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
    if (answer.ok !== true) throw new Error(`The artifact service refused ${method}.`)
    return answer
  }

  const files = paths.filter((path) => existsSync(path) && statSync(path).size > 0)
  if (files.length === 0) throw new Error('There is no database to store.')
  const content = await zip(files.map((path) => ({ name: basename(path), path })))
  const hash = createHash('sha256')
  for await (const chunk of content.stream()) hash.update(chunk)

  const artifact = { ...idsFromToken(token), name }
  const created = await call('CreateArtifact', { ...artifact, version: PROTOCOL, mime_type: ZIP_TYPE }).catch(
    (error: unknown) => {
      if (error instanceof HttpError && error.status === 409) {
        throw new Error(
          `The workflow run already has an artifact "${name}". Set artifact-name in one of the jobs.`,
        )
      }
      throw error
    },
  )
  const target = text(created.signed_upload_url)
  if (target === undefined) throw new Error('The artifact service gave no address for the upload.')
  await request(target, {
    method: 'PUT',
    headers: { 'x-ms-blob-type': 'BlockBlob', 'content-type': ZIP_TYPE },
    body: content,
    timeoutMs: 300_000,
  })
  await call('FinalizeArtifact', {
    ...artifact,
    size: String(content.size),
    hash: `sha256:${hash.digest('hex')}`,
  })
}
