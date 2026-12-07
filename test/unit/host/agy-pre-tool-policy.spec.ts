import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import { ApprovalReviewScope } from '../../../src/host/approval-review/scope.ts'
import {
  createAcpNativePermissionHandler,
  type AcpPermissionAuditRecord,
} from '../../../src/domain/policy/permissions.ts'
import { agyPreToolPolicy } from '../../../src/host/composition/agy-pre-tool-policy.ts'
import AcpPermissionPolicy from '../../../src/host/composition/external-permission-policy.ts'
import { auditTimelineRowOf } from '../../../src/host/composition/audit-row.ts'
import type { AcpPreToolDenialAuditData } from '../../../src/domain/policy/events.ts'
import type { AcpPreToolPolicyDecision } from '../../../src/contract/permission-policy.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

async function setup() {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(AcpPermissionPolicy)
  const session = Session.create(SessionId('pre-tool-test'))
  const agent = { ctx, session, id: session.id, status: 'running' } as Agent
  let owner = agent
  ctx.provide('agents', { get: () => owner } as never)
  const append = vi.fn(async (_event: AcpPreToolDenialAuditData) => {})
  const handlers = agyPreToolPolicy(ctx, session.id, append)
  const controller = new AbortController()
  const call = { toolCallId: 'call-1', kind: 'execute' as const, rawInput: { CommandLine: 'echo test' } }
  const evaluate = () => handlers.onAgyPreToolUse!('acp-id', call, controller.signal)
  return {
    ctx,
    agent,
    append,
    has: handlers.hasAgyPreToolPolicy!,
    evaluate,
    controller,
    replace: () => {
      owner = { ...agent } as Agent
    },
  }
}

it('enables only matching scoped providers; isolates native approval and durably records the one-time denial', async () => {
  const f = await setup()
  const native = vi.fn(async () => 'not-applicable' as const)
  f.ctx.on('dsh-acp/binary-permission-policy', native)
  const sibling = { ...f.agent, id: SessionId('another-session') } as Agent
  createScope(f.ctx, sibling).ctx.on('dsh-acp/pre-tool-policy', async () => ({
    decision: 'deny-once',
    reason: 'other',
  }))
  expect(f.has()).toBe(false)
  expect(await f.evaluate()).toEqual({ decision: 'delegate' })
  const remove = f.ctx.on('dsh-acp/pre-tool-policy', async (req) => {
    expect(req.agent).toBe(f.agent)
    expect(req.profile).toBe('antigravity')
    expect(req).not.toHaveProperty('requestId')
    expect(req.params).not.toHaveProperty('options')
    expect(Object.isFrozen(req.params.toolCall.rawInput)).toBe(true)
    return { decision: 'deny-once', reason: 'POL-abc123 password=private' }
  })
  expect(f.has()).toBe(true)
  const denied = await f.evaluate()
  expect(denied).toMatchObject({ decision: 'deny', reason: expect.stringContaining('POL-abc123') })
  expect(JSON.stringify(denied)).not.toContain('private')
  expect(f.append).toHaveBeenCalledTimes(1)
  const data = f.append.mock.calls[0]![0]
  expect(data).toMatchObject({
    phase: 'pre-tool',
    source: 'agy-pre-tool-use',
    outcome: 'deny-once',
    agentSessionId: 'acp-id',
    toolCallId: 'call-1',
    reason: denied.decision === 'deny' && denied.reason,
  })
  expect(data).not.toHaveProperty('requestId')
  expect(data).not.toHaveProperty('optionId')
  expect(
    auditTimelineRowOf({
      kind: 'permission',
      schemaVersion: 2,
      dshSessionId: f.agent.id,
      recordId: 'row-1',
      time: 1,
      seq: 1,
      data,
    }),
  ).toMatchObject({
    category: 'permission',
    summaryCode: 'permission.pre-tool-denied',
  })
  expect(native).not.toHaveBeenCalled()
  remove()
  expect(f.has()).toBe(false)
})

it('delegates ordinary abstention and refuses a grant or unavailable policy without routing a native answer', async () => {
  const f = await setup()
  const remove = f.ctx.on('dsh-acp/pre-tool-policy', async (_req, next) => next())
  expect(await f.evaluate()).toEqual({ decision: 'delegate' })
  remove()
  f.ctx.on('dsh-acp/pre-tool-policy', async () => 'allow-once' as AcpPreToolPolicyDecision)
  expect(await f.evaluate()).toMatchObject({ decision: 'deny' })
  expect(f.append).not.toHaveBeenCalled()
})

it('withholds the policy reason if durable audit fails or the owner is replaced during the append', async () => {
  const f = await setup()
  f.ctx.on('dsh-acp/pre-tool-policy', async () => ({ decision: 'deny-once', reason: 'private-reference' }))
  f.append.mockRejectedValueOnce(new Error('audit offline'))
  expect(await f.evaluate()).toMatchObject({
    decision: 'deny',
    reason: expect.not.stringContaining('private-reference'),
  })
  f.append.mockImplementationOnce(async () => {
    f.replace()
  })
  expect(await f.evaluate()).toMatchObject({
    decision: 'deny',
    reason: expect.not.stringContaining('private-reference'),
  })
})

it('cancels an outstanding provider before committing its answer for a stopped prompt', async () => {
  const f = await setup()
  const entered = Promise.withResolvers<void>()
  const done = Promise.withResolvers<AcpPreToolPolicyDecision>()
  f.ctx.on('dsh-acp/pre-tool-policy', async (req) => {
    entered.resolve()
    req.signal.addEventListener('abort', () => done.resolve({ decision: 'deny-once', reason: 'late' }), { once: true })
    return done.promise
  })
  const pending = f.evaluate()
  await entered.promise
  f.controller.abort()
  expect(await pending).toMatchObject({ decision: 'deny', reason: expect.not.stringContaining('late') })
  expect(f.append).not.toHaveBeenCalled()
})

it('returns Antigravity approval to its native owner after replacing an opted-in OpenCode executable', async () => {
  const f = await setup()
  const spawn = vi.fn(() => {
    throw new Error('Unexpected AI review')
  })
  const scope = new ApprovalReviewScope('personal', spawn, vi.fn())
  const old = { name: 'OpenCode', command: 'opencode', args: ['acp'], env: {}, openCodeReviewModel: 'local/review' }
  const agy = { ...old, name: 'Antigravity', command: 'agy', runtime: 'antigravity' as const }
  const approval = vi.fn(async () => 'rejected' as const)
  const records: AcpPermissionAuditRecord[] = []
  const call = {
    toolCallId: 'cmd',
    name: 'run_command',
    kind: 'execute' as const,
    rawInput: { CommandLine: 'echo fixture' },
  }
  try {
    scope.configure(old, old.openCodeReviewModel)
    scope.configure(agy, agy.openCodeReviewModel)
    expect(await f.evaluate()).toEqual({ decision: 'delegate' })
    const answer = await scope.handle(
      agy,
      {
        agent: { name: 'Antigravity ACP Server', version: '1.5.12' },
        humanOnly: false,
        task: () => 'Print the fixture text.',
        current: () => true,
        toolCall: call,
      },
      'en',
      f.controller.signal,
      (settings, signal) =>
        createAcpNativePermissionHandler({
          ...settings,
          permissionProfile: 'antigravity',
          nativeQuestionProfile: 'antigravity',
          getAgent: () => f.agent,
          approval: { request: approval },
          audit: {
            append: async (record) => {
              records.push(record)
            },
          },
        })(
          {
            sessionId: 'acp-id',
            toolCall: call,
            options: [
              { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
              { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
            ],
          },
          signal,
        ),
    )
    expect(answer).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(approval).toHaveBeenCalledTimes(1)
    expect(spawn).not.toHaveBeenCalled()
    expect(records.map((r) => r.data.phase)).toEqual(['asked', 'decided'])
    expect(records[1]?.data).toMatchObject({ decisionVia: 'native-approval', selectedOptionKind: 'reject_once' })
  } finally {
    await scope.close()
  }
})

it('governs Antigravity native write_file, edit_file and run_command through DSH sandboxPolicy, sandbox.confine and approval', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-agy-gov-'))
  const workspace = join(root, 'workspace')
  const outside = join(homedir(), '.dsh-agy-outside-probe')
  await mkdir(workspace, { recursive: true })
  await symlink(outside, join(workspace, 'escape-link'))

  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(AcpPermissionPolicy)
  const session = Session.create(SessionId('pre-tool-gov'))
  const agent = { ctx, session, id: session.id, status: 'running' } as Agent
  ctx.provide('agents', { get: () => agent } as never)

  let mode: 'read-only' | 'workspace-write' | 'danger-full-access' = 'workspace-write'
  ctx.provide('sandboxPolicy', {
    resolve: () => ({ mode, workspaceRoot: workspace }),
  } as never)

  const confine = vi.fn(async (argv: readonly string[]) => ({
    argv: ['/usr/bin/sandbox-exec', '-p', '(version 1)', '--', ...argv],
    enforcement: 'full' as const,
    denialSignatures: ['operation not permitted'],
    runnerFailureRules: [],
  }))
  ctx.provide('sandbox', { confine } as never)

  const approvalRequest = vi.fn(async () => 'rejected' as 'allowed-once' | 'rejected')
  ctx.provide('approval', { request: approvalRequest } as never)

  const append = vi.fn(async (_event: AcpPreToolDenialAuditData) => {})
  const handlers = agyPreToolPolicy(ctx, session.id, append, { nativeGovernance: true })
  const signal = new AbortController().signal

  try {
    expect(handlers.hasAgyPreToolPolicy!()).toBe(true)

    // 1. workspace-write allows writes inside workspace without prompting.
    const insideWrite = await handlers.onAgyPreToolUse!(
      'acp-1',
      { toolCallId: 'w-1', kind: 'edit', rawInput: { Path: join(workspace, 'ok.txt') } },
      signal,
      { sessionId: 'acp-1', cwd: workspace, toolName: 'write_file', args: { Path: join(workspace, 'ok.txt') } },
    )
    expect(insideWrite).toEqual({ decision: 'delegate' })
    expect(approvalRequest).not.toHaveBeenCalled()

    // 2. workspace-write blocks symlink escape outside workspace unless DSH approval grants once.
    const escapeWrite = await handlers.onAgyPreToolUse!(
      'acp-1',
      { toolCallId: 'w-2', kind: 'edit', rawInput: { Path: join(workspace, 'escape-link', 'new.txt') } },
      signal,
      {
        sessionId: 'acp-1',
        cwd: workspace,
        toolName: 'write_file',
        args: { Path: join(workspace, 'escape-link', 'new.txt') },
      },
    )
    expect(escapeWrite).toMatchObject({ decision: 'deny' })
    expect(approvalRequest).toHaveBeenCalledTimes(1)
    expect(append).toHaveBeenCalledTimes(1)

    // 3. read-only escalates edit_file through DSH approval; allowed-once delegates.
    mode = 'read-only'
    approvalRequest.mockResolvedValueOnce('allowed-once')
    const approvedEdit = await handlers.onAgyPreToolUse!(
      'acp-1',
      { toolCallId: 'e-1', kind: 'edit', rawInput: { Path: join(workspace, 'ok.txt') } },
      signal,
      { sessionId: 'acp-1', cwd: workspace, toolName: 'edit_file', args: { Path: join(workspace, 'ok.txt') } },
    )
    expect(approvedEdit).toEqual({ decision: 'delegate' })
    expect(approvalRequest).toHaveBeenCalledTimes(2)

    // 4. run_command under read-only/workspace-write is confined via ctx.sandbox.confine and returned as overwrite.
    const confinedCmd = await handlers.onAgyPreToolUse!(
      'acp-1',
      { toolCallId: 'c-1', kind: 'execute', rawInput: { CommandLine: 'ls -la' } },
      signal,
      { sessionId: 'acp-1', cwd: workspace, toolName: 'run_command', args: { CommandLine: 'ls -la' } },
    )
    expect(confine).toHaveBeenCalledTimes(1)
    expect(confinedCmd).toMatchObject({
      decision: 'delegate',
      overwrite: { CommandLine: expect.stringContaining('/usr/bin/sandbox-exec') },
    })

    // 5. When OS sandbox confinement fails, run_command fails closed via DSH approval.
    confine.mockRejectedValueOnce(new Error('sandbox unavailable'))
    approvalRequest.mockResolvedValueOnce('rejected')
    const unconfinedDenied = await handlers.onAgyPreToolUse!(
      'acp-1',
      { toolCallId: 'c-2', kind: 'execute', rawInput: { CommandLine: 'rm -rf /tmp/x' } },
      signal,
      { sessionId: 'acp-1', cwd: workspace, toolName: 'run_command', args: { CommandLine: 'rm -rf /tmp/x' } },
    )
    expect(unconfinedDenied).toMatchObject({ decision: 'deny' })

    // 6. danger-full-access delegates directly without sandbox.confine or approval.
    mode = 'danger-full-access'
    const fullCmd = await handlers.onAgyPreToolUse!(
      'acp-1',
      { toolCallId: 'c-3', kind: 'execute', rawInput: { CommandLine: 'echo full' } },
      signal,
      { sessionId: 'acp-1', cwd: workspace, toolName: 'run_command', args: { CommandLine: 'echo full' } },
    )
    expect(fullCmd).toEqual({ decision: 'delegate' })
    expect(confine).toHaveBeenCalledTimes(2)

    // 7. External dsh-acp/pre-tool-policy denial still takes precedence even in danger-full-access.
    const remove = ctx.on('dsh-acp/pre-tool-policy', async () => ({
      decision: 'deny-once',
      reason: 'ORG-POLICY-42',
    }))
    try {
      const orgDenied = await handlers.onAgyPreToolUse!(
        'acp-1',
        { toolCallId: 'c-4', kind: 'execute', rawInput: { CommandLine: 'echo blocked' } },
        signal,
        { sessionId: 'acp-1', cwd: workspace, toolName: 'run_command', args: { CommandLine: 'echo blocked' } },
      )
      expect(orgDenied).toMatchObject({ decision: 'deny', reason: expect.stringContaining('ORG-POLICY-42') })
    } finally {
      remove()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
