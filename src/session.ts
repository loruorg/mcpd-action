/** What the start of the job leaves for its end. The runner keeps it out of reach of the steps between. */
import { readState, saveState } from './actions.ts'

const NAME = 'session'

export interface Session {
  startedAt: string
  endpoint: string
  /** The mcpd in the job. Absent when the runs go to one outside. */
  daemon?: { pid: number; folder: string }
  /** Marks the runs of this job among those of others. Absent for the mcpd in the job. */
  marker?: string
  binary?: string
  baseline?: { branch: string; commit: string }
  /** Why nothing was recorded. */
  problem?: string
}

export const saveSession = (session: Session): void => saveState(NAME, JSON.stringify(session))

/** Absent when the start failed on a wrong setting, which it has reported. */
export function readSession(): Session | undefined {
  const value = readState(NAME)
  return value === '' ? undefined : (JSON.parse(value) as Session)
}
