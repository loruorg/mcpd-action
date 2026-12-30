/** The parts of GitHub's API that the action needs: artifacts of other runs, and comments. */
import { download, type HttpError, request, requestJson } from './http.ts'
import type { Job, PullRequest } from './job.ts'
import { list, number, object, text } from './json.ts'

const MAX_COMMENT_PAGES = 20
/** The events that run the code of a branch, and not of a pull request to it. */
const BRANCH_EVENTS = new Set(['push', 'schedule', 'workflow_dispatch'])

export class GitHub {
  readonly #job: Job
  readonly #headers: Record<string, string>

  constructor(job: Job, token: string) {
    this.#job = job
    this.#headers = {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'user-agent': 'mcpd-action',
      'x-github-api-version': '2022-11-28',
    }
  }

  #url(path: string): string {
    return `${this.#job.apiUrl}/repos/${this.#job.repository}/${path}`
  }

  #get(path: string): Promise<unknown> {
    return requestJson(this.#url(path), { headers: this.#headers })
  }

  /**
   * The newest artifact with this name that the same workflow made on a branch. A fork can name a branch
   * like ours, so its runs do not count.
   */
  async newestArtifact(name: string, branch: string): Promise<BranchArtifact | undefined> {
    const answer = object(await this.#get(`actions/artifacts?per_page=100&name=${encodeURIComponent(name)}`))
    for (const item of list(answer.artifacts)) {
      const artifact = object(item)
      const run = object(artifact.workflow_run)
      const id = number(artifact.id)
      const runId = number(run.id)
      const commit = text(run.head_sha)
      if (artifact.expired === true || id === undefined || runId === undefined || commit === undefined)
        continue
      if (run.head_branch !== branch || String(run.head_repository_id) !== this.#job.repositoryId) continue
      const details = object(await this.#get(`actions/runs/${runId}`))
      if (details.path !== this.#job.workflow || !BRANCH_EVENTS.has(text(details.event) ?? '')) continue
      return { id, commit, size: number(artifact.size_in_bytes) ?? 0 }
    }
    return undefined
  }

  async downloadArtifact(id: number, path: string): Promise<void> {
    await download(this.#url(`actions/artifacts/${id}/zip`), path, { headers: this.#headers })
  }

  /** The comment that this action wrote before with the same marker. A copy by somebody else does not count. */
  async #findComment(pull: PullRequest, marker: string): Promise<Comment | undefined> {
    const [owner, name] = this.#job.repository.split('/')
    const query = `query($owner:String!,$name:String!,$number:Int!,$before:String){
      repository(owner:$owner,name:$name){pullRequest(number:$number){comments(last:100,before:$before){
        pageInfo{hasPreviousPage startCursor} nodes{databaseId body viewerDidAuthor}}}}}`
    let before: string | null = null
    for (let page = 0; page < MAX_COMMENT_PAGES; page++) {
      const answer = object(
        await requestJson(this.#job.graphqlUrl, {
          method: 'POST',
          headers: this.#headers,
          body: JSON.stringify({ query, variables: { owner, name, number: pull.number, before } }),
        }),
      )
      const errors = list(answer.errors)
      if (errors.length > 0)
        throw new Error(`GitHub refused to list comments: ${text(object(errors[0]).message)}`)
      const found = object(object(object(object(answer.data).repository).pullRequest).comments)
      for (const node of list(found.nodes)) {
        const comment = object(node)
        const id = number(comment.databaseId)
        const body = text(comment.body)
        if (comment.viewerDidAuthor === true && id !== undefined && body?.startsWith(marker))
          return { id, body }
      }
      const pageInfo = object(found.pageInfo)
      const cursor = text(pageInfo.startCursor)
      if (pageInfo.hasPreviousPage !== true || cursor === undefined) return undefined
      before = cursor
    }
    return undefined
  }

  /**
   * Writes the comment, or updates the one that is there. `marker` starts the body and names the job;
   * `isNewer` stops an old run that ends late from replacing the report of a new one.
   */
  async writeComment(
    pull: PullRequest,
    marker: string,
    body: string,
    isNewer: (body: string) => boolean,
  ): Promise<void> {
    const existing = await this.#findComment(pull, marker)
    if (existing && isNewer(existing.body)) return
    const [method, path] = existing
      ? (['PATCH', `issues/comments/${existing.id}`] as const)
      : (['POST', `issues/${pull.number}/comments`] as const)
    // One attempt for a new comment: a second one after a lost answer would write it twice.
    await request(this.#url(path), {
      method,
      headers: this.#headers,
      body: JSON.stringify({ body }),
      attempts: existing ? 3 : 1,
    })
  }
}

export interface BranchArtifact {
  id: number
  commit: string
  size: number
}

interface Comment {
  id: number
  body: string
}

/** GitHub answers 403 or 404 when the token of the job may not do it. */
export const isRefused = (error: unknown): boolean => {
  const status = (error as Partial<HttpError> | undefined)?.status
  return status === 403 || status === 404
}
