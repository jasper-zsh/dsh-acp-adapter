/** Private exchange between the Google hook client and its owning ACP connection. */
import type { Readable } from 'node:stream'
import { ANTIGRAVITY_PRE_TOOL_GOVERNED_SET } from '../../agents/antigravity.ts'

export interface AgyPreToolUseInput {
  readonly hookEventName?: 'PreToolUse'
  readonly sessionId: string
  readonly cwd: string
  readonly toolCallId?: string
  readonly toolName: string
  readonly args: Readonly<Record<string, unknown>>
}

export interface AgyPostToolUseInput {
  readonly hookEventName: 'PostToolUse'
  readonly sessionId: string
  readonly cwd: string
  readonly toolCallId?: string
  readonly toolName: string
  readonly error?: string
}

export type AgyHookInput = AgyPreToolUseInput | AgyPostToolUseInput

export type AgyPreToolUseReply =
  | { readonly decision: 'delegate'; readonly overwrite?: Readonly<Record<string, unknown>> }
  | { readonly decision: 'deny'; readonly reason: string }

export function isAgyHookInput(value: unknown): value is AgyPreToolUseInput {
  if (typeof value !== 'object' || value === null) return false
  const input = value as Partial<AgyPreToolUseInput>
  return (
    (input.hookEventName === undefined || input.hookEventName === 'PreToolUse') &&
    typeof input.sessionId === 'string' &&
    input.sessionId.length > 0 &&
    typeof input.cwd === 'string' &&
    input.cwd.length > 0 &&
    (input.toolCallId === undefined || typeof input.toolCallId === 'string') &&
    typeof input.toolName === 'string' &&
    ANTIGRAVITY_PRE_TOOL_GOVERNED_SET.has(input.toolName) &&
    typeof input.args === 'object' &&
    input.args !== null &&
    !Array.isArray(input.args)
  )
}

export function isAgyPostHookInput(value: unknown): value is AgyPostToolUseInput {
  if (typeof value !== 'object' || value === null) return false
  const input = value as Partial<AgyPostToolUseInput>
  return (
    input.hookEventName === 'PostToolUse' &&
    typeof input.sessionId === 'string' &&
    input.sessionId.length > 0 &&
    typeof input.cwd === 'string' &&
    input.cwd.length > 0 &&
    (input.toolCallId === undefined || typeof input.toolCallId === 'string') &&
    typeof input.toolName === 'string' &&
    ANTIGRAVITY_PRE_TOOL_GOVERNED_SET.has(input.toolName) &&
    (input.error === undefined || typeof input.error === 'string')
  )
}

// A lost response might already be a denial. An approval prompt could honor an earlier grant.
export const HOOK_UNAVAILABLE = { decision: 'deny', reason: 'The tool policy could not be verified.' } as const
export const HOOK_DEADLINE_MS = 8_000
export const HOOK_APPROVAL_DEADLINE_MS = 300_000
export const HOOK_SOCKET_ENV = 'DSH_ACP_AGY_HOOK_SOCKET'
export const HOOK_KEY_ENV = 'DSH_ACP_AGY_HOOK_KEY'
export const HOOK_TIMEOUT_ENV = 'DSH_ACP_AGY_HOOK_TIMEOUT_MS'

export async function readHookJson(stream: Readable): Promise<unknown> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of stream) {
    const buffer: Buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > 256 * 1024) throw new Error('ACP_AGY_HOOK_INPUT_TOO_LARGE')
    chunks.push(buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}
