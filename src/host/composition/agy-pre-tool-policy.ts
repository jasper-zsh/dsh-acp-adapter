import { existsSync, lstatSync, readlinkSync } from 'node:fs'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import { canonicalPath, writableRoots } from '@deepseek-ai/dsh-sandbox'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { AgyPreToolUseInput, AgyPreToolUseReply } from '../../runtime/process/agy-hook-wire.ts'
import type { AcpSessionRuntimeOptions } from '../../runtime/session/session-runtime.ts'
import { createPreToolDenialAudit, type AcpPreToolDenialAuditData } from '../../domain/policy/events.ts'
import { permissionCopy } from '../../domain/policy/permission-copy.ts'
import { hostLocale } from './host-locale.ts'
import type {} from './external-permission-policy.ts'

function posixShellQuote(arg: string): string {
  return "'" + arg.replaceAll("'", "'\\''") + "'"
}

function resolveCanonicalTargetPath(rawTarget: string, cwd: string, depth = 0): string {
  const absolute = path.isAbsolute(rawTarget) ? path.normalize(rawTarget) : path.resolve(cwd, rawTarget)
  if (depth > 40) throw new Error('Too many levels of symbolic links')
  if (existsSync(absolute)) return canonicalPath(absolute)
  // Walk up using lstat so both live and dangling symlinks are resolved before comparing writable roots.
  const trailing: string[] = []
  let probe = absolute
  while (true) {
    let entryStat: ReturnType<typeof lstatSync> | undefined
    try {
      entryStat = lstatSync(probe)
    } catch {
      entryStat = undefined
    }
    if (entryStat !== undefined) {
      if (entryStat.isSymbolicLink()) {
        if (existsSync(probe)) return path.join(canonicalPath(probe), ...trailing)
        const linkTarget = readlinkSync(probe)
        const resolvedLink = path.isAbsolute(linkTarget)
          ? path.normalize(linkTarget)
          : path.resolve(path.dirname(probe), linkTarget)
        return resolveCanonicalTargetPath(path.join(resolvedLink, ...trailing), cwd, depth + 1)
      }
      return path.join(canonicalPath(probe), ...trailing)
    }
    const parent = path.dirname(probe)
    if (parent === probe) return path.join(probe, ...trailing)
    trailing.unshift(path.basename(probe))
    probe = parent
  }
}

function isWithinRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function extractWriteTargetPath(args: Readonly<Record<string, unknown>>): string | undefined {
  for (const key of ['Path', 'TargetFile', 'path', 'file_path']) {
    const value = args[key]
    if (typeof value === 'string' && value.trim().length > 0) return value
  }
  return undefined
}

function resolvePosixShell(): string {
  if (process.platform === 'darwin' && existsSync('/bin/zsh')) return '/bin/zsh'
  if (existsSync('/bin/bash')) return '/bin/bash'
  return '/bin/sh'
}

async function requestDshApproval(
  ctx: Context,
  agent: Agent,
  toolName: string,
  callId: string,
  reason: string,
  displayReason: { readonly en: string; readonly [locale: string]: string },
  signal: AbortSignal,
): Promise<'allowed' | 'denied'> {
  const approval = ctx.get('approval', false)
  if (approval === undefined) return 'denied'
  try {
    const outcome = await approval.request({
      agent,
      toolName,
      callId: callId as ToolCallId,
      reason,
      displayReason,
      signal,
    })
    return outcome === 'allowed-once' ? 'allowed' : 'denied'
  } catch {
    return 'denied'
  }
}

async function evaluateDshNativeGovernance(
  ctx: Context,
  agent: Agent,
  sessionId: string,
  toolCallId: string,
  hookInput: AgyPreToolUseInput,
  signal: AbortSignal,
  append: (event: AcpPreToolDenialAuditData) => Promise<void>,
  current: () => boolean,
): Promise<AgyPreToolUseReply> {
  const sandboxPolicy = ctx.get('sandboxPolicy', false)
  if (sandboxPolicy === undefined) return { decision: 'delegate' }
  let policy: SandboxExecutionPolicy
  try {
    policy = sandboxPolicy.resolve({ session: agent.session })
  } catch {
    return { decision: 'deny', reason: 'DSH sandbox policy could not be resolved for this session.' }
  }

  const denyWithAudit = async (reason: string): Promise<AgyPreToolUseReply> => {
    const audit = createPreToolDenialAudit(sessionId, toolCallId, reason)
    if (!audit.reason) return { decision: 'deny', reason }
    await append(audit).catch(() => undefined)
    return current() ? { decision: 'deny', reason: audit.reason } : { decision: 'deny', reason }
  }

  if (hookInput.toolName === 'write_file' || hookInput.toolName === 'edit_file') {
    if (policy.mode === 'danger-full-access') return { decision: 'delegate' }
    const targetRaw = extractWriteTargetPath(hookInput.args)
    if (targetRaw === undefined) {
      return denyWithAudit(`Denied ${hookInput.toolName}: target path is missing under DSH ${policy.mode} policy.`)
    }
    if (policy.mode === 'workspace-write') {
      let roots: readonly string[]
      let target: string
      try {
        roots = writableRoots(policy)
        target = resolveCanonicalTargetPath(targetRaw, hookInput.cwd)
      } catch (error) {
        return denyWithAudit(
          `Denied ${hookInput.toolName}: could not verify path under DSH ${policy.mode} policy (${error instanceof Error ? error.message : String(error)}).`,
        )
      }
      if (roots.some((root) => isWithinRoot(target, root))) return { decision: 'delegate' }
    }
    const reason = `Allow ${hookInput.toolName} on ${targetRaw} outside DSH ${policy.mode} sandbox`
    const displayReason = {
      en: reason,
      zh: `允许在 DSH ${policy.mode} 沙箱范围外执行 ${hookInput.toolName}：${targetRaw}`,
    }
    const approved = await requestDshApproval(ctx, agent, hookInput.toolName, toolCallId, reason, displayReason, signal)
    if (!current()) return { decision: 'deny', reason: 'Session stopped while awaiting DSH approval.' }
    return approved === 'allowed'
      ? { decision: 'delegate' }
      : denyWithAudit(`Denied ${hookInput.toolName} on ${targetRaw} by DSH ${policy.mode} policy.`)
  }

  if (hookInput.toolName === 'run_command') {
    if (policy.mode === 'danger-full-access') return { decision: 'delegate' }
    const commandLine = hookInput.args.CommandLine
    if (typeof commandLine !== 'string' || commandLine.length === 0) {
      return denyWithAudit(`Denied run_command: missing CommandLine under DSH ${policy.mode} policy.`)
    }
    const sandbox = ctx.get('sandbox', false)
    if (sandbox !== undefined) {
      try {
        const confined = await sandbox.confine(
          [resolvePosixShell(), '-c', commandLine],
          { ...policy, mode: policy.mode },
          signal,
        )
        if (!current()) return { decision: 'deny', reason: 'Session stopped while confining command.' }
        if (confined.argv.length > 0) {
          const wrapped = `exec ${confined.argv.map(posixShellQuote).join(' ')}`
          return { decision: 'delegate', overwrite: { CommandLine: wrapped } }
        }
      } catch {
        // Fall through to fail-closed DSH approval escalation when OS sandboxing is unavailable.
      }
    }
    const snippet = commandLine.slice(0, 160)
    const reason = `Allow unconfined command under DSH ${policy.mode} policy: ${snippet}`
    const displayReason = {
      en: reason,
      zh: `允许在 DSH ${policy.mode} 策略下无沙箱执行命令：${snippet}`,
    }
    const approved = await requestDshApproval(ctx, agent, 'run_command', toolCallId, reason, displayReason, signal)
    if (!current()) return { decision: 'deny', reason: 'Session stopped while awaiting DSH approval.' }
    return approved === 'allowed'
      ? { decision: 'delegate' }
      : denyWithAudit(
          `Denied run_command under DSH ${policy.mode} policy (DSH sandbox unavailable or escalation rejected).`,
        )
  }

  // `read_file`, `manage_task`, `search_web` have no direct file-write effect under DSH sandboxPolicy.
  return { decision: 'delegate' }
}

/** The pre-execution hook owns its own audit. Native cards and their options are created later by the CLI. */
export function agyPreToolPolicy(
  ctx: Context,
  dshSessionId: SessionId,
  append: (event: AcpPreToolDenialAuditData) => Promise<void>,
  options?: { readonly nativeGovernance?: boolean },
): Pick<AcpSessionRuntimeOptions, 'hasAgyPreToolPolicy' | 'onAgyPreToolUse'> {
  const nativeGovernance = options?.nativeGovernance === true
  const currentAgent = () => ctx.get('agents', false)?.get(dshSessionId)
  return {
    hasAgyPreToolPolicy() {
      const agent = currentAgent()
      if (agent === undefined) return false
      if (nativeGovernance) return true
      return ctx.get('acpPermissionPolicy', false)?.hasPreToolPolicy(agent) === true
    },
    async onAgyPreToolUse(sessionId, toolCall, signal, hookInput) {
      const agent = currentAgent()
      const policy = ctx.get('acpPermissionPolicy', false)
      const unavailable = {
        decision: 'deny' as const,
        reason: permissionCopy(hostLocale(ctx)).permissionPolicyUnavailable,
      }
      if (signal.aborted || agent?.status !== 'running') return unavailable
      const current = () => !signal.aborted && agent.status === 'running' && currentAgent() === agent

      if (policy?.hasPreToolPolicy(agent)) {
        try {
          const decision = await policy.evaluatePreTool({
            agent,
            profile: 'antigravity',
            params: { sessionId, toolCall },
            signal,
          })
          if (!current()) return unavailable
          if (decision !== 'not-applicable') {
            if (typeof decision !== 'object') return unavailable
            const audit = createPreToolDenialAudit(sessionId, toolCall.toolCallId, decision.reason)
            if (!audit.reason) return unavailable
            await append(audit)
            return current() ? { decision: 'deny', reason: audit.reason } : unavailable
          }
        } catch {
          // A known denial is irrevocable even when its durable append fails.
          return unavailable
        }
      } else if (!nativeGovernance) {
        return { decision: 'delegate' }
      }

      if (!nativeGovernance || hookInput === undefined) return { decision: 'delegate' }
      return evaluateDshNativeGovernance(ctx, agent, sessionId, toolCall.toolCallId, hookInput, signal, append, current)
    },
  }
}
