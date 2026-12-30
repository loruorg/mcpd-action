/** What a GitHub runner gives an action: inputs, environment files and log commands. */
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'

/** A setting that the user has to correct. It fails the job at once. */
export class SettingError extends Error {}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function input(name: string): string {
  return (process.env[`INPUT_${name.toUpperCase()}`] ?? '').trim()
}

export function booleanInput(name: string): boolean {
  const value = input(name).toLowerCase()
  if (value === 'true') return true
  if (value === 'false' || value === '') return false
  throw new SettingError(`${name} must be true or false, not "${value}".`)
}

export function amountInput(name: string): number | undefined {
  const value = input(name)
  if (value === '') return undefined
  if (!/^\d+(\.\d+)?$/.test(value))
    throw new SettingError(`${name} must be a number such as 0.5, not "${value}".`)
  return Number(value)
}

export function countInput(name: string): number | undefined {
  const value = amountInput(name)
  if (value !== undefined && !Number.isSafeInteger(value)) {
    throw new SettingError(`${name} must be a whole number, not "${value}".`)
  }
  return value
}

const SECONDS = { s: 1, m: 60, h: 3600 }

/** A time such as `90s`, `5m` or `1h` in milliseconds. A plain number is seconds. */
export function durationInput(name: string): number | undefined {
  const value = input(name)
  if (value === '') return undefined
  const found = /^(\d+(?:\.\d+)?)\s*([smh]?)$/.exec(value)
  if (!found) throw new SettingError(`${name} must be a time such as 90s or 5m, not "${value}".`)
  const unit = (found[2] || 's') as keyof typeof SECONDS
  return Number(found[1]) * SECONDS[unit] * 1000
}

/** Adds a value to one of the files that the runner reads after the step. */
function append(file: 'GITHUB_ENV' | 'GITHUB_OUTPUT' | 'GITHUB_STATE', name: string, value: string): void {
  const path = process.env[file]
  if (!path) throw new Error(`${file} is not set. The action runs only in a GitHub Actions job.`)
  const end = `end-${randomUUID()}`
  appendFileSync(path, `${name}<<${end}\n${value}\n${end}\n`)
}

export const setEnv = (name: string, value: string): void => append('GITHUB_ENV', name, value)
export const setOutput = (name: string, value: string): void => append('GITHUB_OUTPUT', name, value)
export const saveState = (name: string, value: string): void => append('GITHUB_STATE', name, value)
export const readState = (name: string): string => process.env[`STATE_${name}`] ?? ''

export function addPath(folder: string): void {
  const path = process.env.GITHUB_PATH
  if (path) appendFileSync(path, `${folder}\n`)
}

/** The runner reads a command from one line, so a value may not end the line. */
const commandData = (text: string): string =>
  text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')

export function annotate(level: 'notice' | 'warning' | 'error', text: string): void {
  process.stdout.write(`::${level} title=mcpd::${commandData(text)}\n`)
}

export function mask(value: string): void {
  if (value !== '') process.stdout.write(`::add-mask::${commandData(value)}\n`)
}

export function info(text: string): void {
  process.stdout.write(`${text}\n`)
}

/** Prints text of another program. The runner obeys no command that is in it. */
export function printForeign(text: string): void {
  const token = randomUUID()
  process.stdout.write(`::stop-commands::${token}\n${text}\n::${token}::\n`)
}

/** Runs one part of the action. What it throws fails the step with one line. */
export async function step(work: () => Promise<void>): Promise<void> {
  try {
    await work()
  } catch (error) {
    annotate('error', messageOf(error))
    process.exitCode = 1
  }
}
