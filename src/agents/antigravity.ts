import { createHash } from 'node:crypto'
import type { ToolCallUpdate } from '@agentclientprotocol/sdk'
import { plainToolRecord, qualifiedMcpTool } from './mcp-tool.ts'

/** Refined Antigravity wrapper's documented executable override. */
export const antigravityCompatibility = {
  executableOverrideEnv: 'REFINED_AGY_ACP_BIN',
  probeModelConfigOptions: true,
} as const

/**
 * Single Source of Truth for Antigravity native tool governance.
 *
 * Antigravity keeps its own file, command, background-task, web-search, checklist,
 * and question primitives (plus auto-attached lazy MCP tools `call_mcp_tool`,
 * `list_resources`, `read_resource`), while DSH keeps host-owned collaboration,
 * scheduling, skills, web_fetch, and external MCP servers.
 */
export const ANTIGRAVITY_MANAGED_AGENT_NAME = 'dsh-acp'

export const ANTIGRAVITY_MANAGED_AGENT_TOOLS = [
  'read_file',
  'write_file',
  'edit_file',
  'run_command',
  'manage_task',
  'search_web',
  'update_steps',
  'ask_question',
] as const

/** Overlapping DSH tools permanently hidden from the MCP bridge for Antigravity. */
export const ANTIGRAVITY_EXCLUDED_DSH_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'read_image',
  'write',
  'edit',
  'apply_patch',
  'bash',
  'pwsh',
  'glob',
  'grep',
  'job_list',
  'job_output',
  'job_kill',
  'todo_write',
  'ask_user_question',
  'web_search',
])

/** Canonical DSH `systemPrompt` sections permanently pruned at `system-prompt/assemble` for Antigravity. */
export const ANTIGRAVITY_PRUNED_PROMPT_SECTIONS: ReadonlySet<string> = new Set([
  'tool:bash',
  'tool:pwsh',
  'tool:read',
  'tool:write',
  'tool:edit',
  'tool:apply_patch',
  'tool:glob',
  'tool:grep',
  'tool:jobs',
  'tool:web_search',
])

/** Antigravity native tools governed by DSH sandbox/approval policy through PreToolUse hooks. */
export const ANTIGRAVITY_PRE_TOOL_GOVERNED_TOOLS = [
  'run_command',
  'manage_task',
  'read_file',
  'write_file',
  'edit_file',
  'search_web',
] as const

export const ANTIGRAVITY_PRE_TOOL_GOVERNED_SET: ReadonlySet<string> = new Set(ANTIGRAVITY_PRE_TOOL_GOVERNED_TOOLS)

export const ANTIGRAVITY_PRE_TOOL_MATCHER = `^(${ANTIGRAVITY_PRE_TOOL_GOVERNED_TOOLS.join('|')})$`

export const ANTIGRAVITY_DEFAULT_AGENT_PROMPT =
  'You are an AI coding assistant running inside DeepSeek Harness (DSH). Use your native tools for local file, command, background task, web search, checklist, and question operations, and use the session DSH MCP server for DSH skills, subagents, schedules, web_fetch, and external MCP tools.'

/** Match only the observed Antigravity interaction transport signature; this is not permission authority. */
export function isAntigravityInteractionCall(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const call = value as Record<string, unknown>
  if (
    typeof call.toolCallId !== 'string' ||
    !/^interaction_[0-9a-f]{8}$/.test(call.toolCallId) ||
    typeof call.title !== 'string' ||
    call.title.trim() === '' ||
    call.name != null ||
    call.kind != null
  )
    return false

  const rawInput = call.rawInput
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) return false
  const prototype = Object.getPrototypeOf(rawInput)
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(rawInput).length !== 0) return false

  const meta = call._meta
  if (meta != null) {
    if (typeof meta !== 'object' || Array.isArray(meta)) return false
    const metadata = meta as Record<string, unknown>
    if (
      [
        'mcp',
        'is_mcp_tool_call',
        'server',
        'serverName',
        'tool',
        'toolName',
        'claudeCode',
        'cognition.ai/toolName',
      ].some((key) => key in metadata)
    )
      return false
  }
  return !['server', 'serverName', 'tool', 'toolName', 'mcp', 'is_mcp_tool_call'].some((key) => key in call)
}

/** Only the matching MCP envelope can identify an advertised Antigravity tool. */
export function antigravityToolIdentity(
  call: ToolCallUpdate,
  serverName: string,
): {
  tool?: string
  source?: 'antigravity-meta' | 'name'
} {
  if (isAntigravityInteractionCall(call)) return {}
  const metadata = plainToolRecord(call._meta)
  const mcp = plainToolRecord(metadata?.mcp)
  const hasMetadataIdentity =
    metadata !== undefined &&
    ['mcp', 'is_mcp_tool_call', 'server', 'serverName', 'tool', 'toolName'].some((key) => Object.hasOwn(metadata, key))
  if (metadata === undefined || mcp === undefined) {
    return {
      ...(call.name == null ? {} : { source: 'name' }),
      ...(hasMetadataIdentity ? { source: 'antigravity-meta' } : {}),
    }
  }

  const server = mcp.server
  const tool = mcp.tool
  if (typeof server !== 'string' || server.length === 0 || server !== serverName) return { source: 'antigravity-meta' }
  if (typeof tool !== 'string' || tool.length === 0) return { source: 'antigravity-meta' }
  const metaMatches = (record: Record<string, unknown>, key: string, expected: string): boolean =>
    !Object.hasOwn(record, key) || record[key] === expected
  const nameMatches =
    call.name == null ||
    call.name === tool ||
    call.name === `mcp__${serverName}__${tool}` ||
    call.name === `${serverName}_${tool}`
  const claudeCode = plainToolRecord(metadata.claudeCode)
  const claudeIdentityValid =
    !Object.hasOwn(metadata, 'claudeCode') ||
    (claudeCode !== undefined &&
      Object.hasOwn(claudeCode, 'toolName') &&
      qualifiedMcpTool(serverName, claudeCode.toolName) === tool)
  const devinIdentityValid =
    !Object.hasOwn(metadata, 'cognition.ai/toolName') ||
    qualifiedMcpTool(serverName, metadata['cognition.ai/toolName']) === tool

  if (
    !nameMatches ||
    (Object.hasOwn(metadata, 'is_mcp_tool_call') && metadata.is_mcp_tool_call !== true) ||
    !metaMatches(metadata, 'server', server) ||
    !metaMatches(metadata, 'serverName', server) ||
    !metaMatches(metadata, 'tool', tool) ||
    !metaMatches(metadata, 'toolName', tool) ||
    !metaMatches(mcp, 'serverName', server) ||
    !metaMatches(mcp, 'toolName', tool) ||
    !claudeIdentityValid ||
    !devinIdentityValid
  )
    return { source: 'antigravity-meta' }
  return { tool, source: 'antigravity-meta' }
}

/**
 * Unwrap Antigravity's native lazy MCP invocation envelope (`call_mcp_tool`) when
 * it targets this session's bridge `serverName`.
 * - Returns `undefined` for non-wrapper calls and for valid `call_mcp_tool` calls
 *   targeting an unrelated MCP server (so external user MCP servers stay native).
 * - Returns `{}` for a malformed or conflicting wrapper targeting this server (or
 *   a `call_mcp_tool` without a valid `ServerName`), blocking fallback to remembered
 *   presentation or title-only hints.
 */
export function antigravityDeferredInput(
  call: ToolCallUpdate,
  serverName: string,
):
  | {
      tool?: string
      params?: Record<string, unknown>
    }
  | undefined {
  if (isAntigravityInteractionCall(call)) return undefined
  const input = plainToolRecord(call.rawInput)
  const hasEnvelopeFields =
    input !== undefined && (Object.hasOwn(input, 'ServerName') || Object.hasOwn(input, 'ToolName'))
  if (call.name !== 'call_mcp_tool' && !hasEnvelopeFields) return undefined
  if (input === undefined) return {}

  const server = input.ServerName
  if (typeof server !== 'string' || server.length === 0) return {}
  // Calls targeting another MCP server (e.g. a user-configured server in mcp_config.json)
  // are outside this bridge's authority.
  if (server !== serverName) return undefined

  if (call.name != null && call.name !== 'call_mcp_tool') return {}
  const tool = input.ToolName
  if (typeof tool !== 'string' || tool.length === 0) return {}
  if (
    Object.hasOwn(input, 'Arguments') &&
    input.Arguments !== undefined &&
    plainToolRecord(input.Arguments) === undefined
  )
    return {}
  const params =
    Object.hasOwn(input, 'Arguments') && input.Arguments !== undefined ? plainToolRecord(input.Arguments)! : {}

  // Any explicit MCP metadata attached alongside the wrapper must agree byte-for-byte.
  const metadata = plainToolRecord(call._meta)
  if (call._meta != null && metadata === undefined) return {}
  if (metadata !== undefined) {
    const mcp = plainToolRecord(metadata.mcp)
    if (Object.hasOwn(metadata, 'mcp') && metadata.mcp !== undefined && mcp === undefined) return {}
    const metaMatches = (record: Record<string, unknown>, key: string, expected: string): boolean =>
      !Object.hasOwn(record, key) || record[key] === expected
    if (
      (Object.hasOwn(metadata, 'is_mcp_tool_call') && metadata.is_mcp_tool_call !== true) ||
      !metaMatches(metadata, 'server', serverName) ||
      !metaMatches(metadata, 'serverName', serverName) ||
      !metaMatches(metadata, 'tool', tool) ||
      !metaMatches(metadata, 'toolName', tool) ||
      (mcp !== undefined &&
        (!metaMatches(mcp, 'server', serverName) ||
          !metaMatches(mcp, 'serverName', serverName) ||
          !metaMatches(mcp, 'tool', tool) ||
          !metaMatches(mcp, 'toolName', tool)))
    )
      return {}
  }

  return { tool, params }
}

/**
 * Longest native tool name Antigravity still declares. It prefixes every MCP tool
 * with `mcp_<server>_` and rejects a declared name beyond 64 characters outright.
 */
export const ANTIGRAVITY_DECLARED_TOOL_NAME_MAX = 64

export function antigravityDeclaredToolNameBudget(serverName: string): number {
  return ANTIGRAVITY_DECLARED_TOOL_NAME_MAX - `mcp_${serverName}_`.length
}

/**
 * Derive a deterministic, readable declared name that fits Antigravity's
 * 64-character `mcp_<server>_<tool>` limit without colliding with existing names.
 */
export function antigravityDeclaredToolName(name: string, budget: number, reserved?: ReadonlySet<string>): string {
  if (name.length <= budget) return name
  const digest = createHash('sha256').update(name).digest('hex')
  for (let hashLen = 6; hashLen <= digest.length; hashLen += 2) {
    const suffix = `_${digest.slice(0, hashLen)}`
    const prefixBudget = budget - suffix.length
    let alias: string
    if (prefixBudget >= 4) {
      const rawPrefix = name.slice(0, prefixBudget).replace(/_+$/, '')
      const prefix = rawPrefix.length > 0 ? rawPrefix : name.slice(0, prefixBudget)
      alias = `${prefix}${suffix}`
    } else if (budget >= 10) {
      alias = `dsh_x_${digest.slice(0, Math.min(budget - 6, digest.length))}`
    } else {
      alias = digest.slice(0, Math.max(1, budget))
    }
    if (alias.length <= budget && !reserved?.has(alias)) return alias
  }
  return name
}

export type AntigravityStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed'
export type AcpPlanEntryStatus = 'pending' | 'in_progress' | 'completed' | 'skipped' | 'failed'

export interface AntigravityStepItem {
  readonly title: string
  readonly status: AntigravityStepStatus
}

export interface AcpPlanEntry {
  readonly content: string
  readonly status: AcpPlanEntryStatus
}

const ANTIGRAVITY_STEP_STATUSES = new Set<string>(['pending', 'in_progress', 'done', 'skipped', 'failed'])

/** Extract Antigravity's native `update_steps` checklist payload for plan projection. */
export function extractAntigravityStepsUpdate(call: {
  readonly name?: unknown
  readonly title?: unknown
  readonly rawInput?: unknown
}): readonly AntigravityStepItem[] | undefined {
  const isStepsCall = call.name === 'update_steps' || call.title === 'update_steps' || call.title === 'Run update_steps'
  if (!isStepsCall) return undefined
  const input = plainToolRecord(call.rawInput)
  if (input === undefined || !Array.isArray(input.steps)) return undefined
  const items: AntigravityStepItem[] = []
  for (const entry of input.steps) {
    const rec = plainToolRecord(entry)
    if (rec === undefined || typeof rec.title !== 'string') return undefined
    const title = rec.title.trim()
    if (title.length === 0) return undefined
    if (typeof rec.status !== 'string' || !ANTIGRAVITY_STEP_STATUSES.has(rec.status)) return undefined
    items.push({ title, status: rec.status as AntigravityStepStatus })
  }
  return items
}

export function antigravityStepsToPlanEntries(steps: readonly AntigravityStepItem[]): readonly AcpPlanEntry[] {
  return steps.map((step) => ({
    content: step.title,
    status: step.status === 'done' ? 'completed' : step.status,
  }))
}

/** Map 5-state ACP plan entries onto DSH's 3-state native todo dock schema without losing semantics. */
export function planEntriesToNativeTodos(
  entries: readonly AcpPlanEntry[],
): readonly { readonly content: string; readonly status: 'pending' | 'in_progress' | 'completed' }[] {
  const seen = new Set<string>()
  const result: Array<{ readonly content: string; readonly status: 'pending' | 'in_progress' | 'completed' }> = []
  for (const entry of entries) {
    const base =
      entry.status === 'skipped'
        ? `[skipped] ${entry.content}`
        : entry.status === 'failed'
          ? `[failed] ${entry.content}`
          : entry.content
    let content = base.trim()
    if (content.length === 0) continue
    // DSH's todo_write projection expects unique content strings.
    if (seen.has(content)) {
      let suffix = 2
      while (seen.has(`${content} (${suffix})`)) suffix += 1
      content = `${content} (${suffix})`
    }
    seen.add(content)
    const status = entry.status === 'in_progress' ? 'in_progress' : entry.status === 'pending' ? 'pending' : 'completed'
    result.push({ content, status })
  }
  return result
}

/** An unqualified title may identify a presentation row, never a permission. */
export function antigravityTitledTool(title: unknown, serverName: string): string | undefined {
  const prefix = `${serverName}_`
  return typeof title === 'string' && title.startsWith(prefix) ? title.slice(prefix.length) : undefined
}

export function antigravityPresentationTool(call: ToolCallUpdate, serverName: string): string | undefined {
  const name = antigravityTitledTool(call.title, serverName)
  return name !== undefined &&
    (call.name == null ||
      call.name === name ||
      call.name === `mcp__${serverName}__${name}` ||
      call.name === `${serverName}_${name}`)
    ? name
    : undefined
}
