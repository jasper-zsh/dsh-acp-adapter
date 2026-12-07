import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type * as acp from '@agentclientprotocol/sdk'
import {
  executableOverrideEnvFor,
  excludedBridgeToolsFor,
  sessionCompatibilityOptions,
} from '../../../src/agents/compatibility.ts'
import {
  formatAntigravityAskQuestionResult,
  normalizeAntigravityPresentation,
  resolveAntigravityNativeTool,
} from '../../../src/host/tools/antigravity.ts'
import {
  ANTIGRAVITY_DECLARED_TOOL_NAME_MAX,
  ANTIGRAVITY_EXCLUDED_DSH_TOOLS,
  ANTIGRAVITY_MANAGED_AGENT_TOOLS,
  ANTIGRAVITY_PRE_TOOL_GOVERNED_TOOLS,
  ANTIGRAVITY_PRUNED_PROMPT_SECTIONS,
  antigravityDeclaredToolName,
  antigravityDeclaredToolNameBudget,
  antigravityDeferredInput,
  antigravityStepsToPlanEntries,
  extractAntigravityStepsUpdate,
  isAntigravityInteractionCall,
  planEntriesToNativeTodos,
} from '../../../src/agents/antigravity.ts'
import { createDshToolBridge } from '../../../src/host/tools/bridge.ts'
import { activitiesForNotification } from '../../../src/host/composition/notification-activities.ts'

describe('antigravity MCP adapter and schema parsing', () => {
  it('fingerprints the executable variable consumed by the confirmed wrapper', () => {
    expect(executableOverrideEnvFor('antigravity')).toBe('REFINED_AGY_ACP_BIN')
  })

  describe('native tool resolution', () => {
    it('uses exact native names before presentation-only kind and input hints', () => {
      expect(resolveAntigravityNativeTool({ kind: 'execute' })).toBe('bash')
      expect(resolveAntigravityNativeTool({ rawInput: { CommandLine: 'echo 1' } })).toBe('bash')

      expect(resolveAntigravityNativeTool({ kind: 'read' })).toBe('read')
      expect(resolveAntigravityNativeTool({ rawInput: { AbsolutePath: '/a/b.ts' } })).toBe('read')

      expect(resolveAntigravityNativeTool({ kind: 'edit' })).toBe('edit')
      expect(resolveAntigravityNativeTool({ rawInput: { TargetFile: '/a/b.ts' } })).toBe('edit')
      expect(resolveAntigravityNativeTool({ rawInput: { TargetContent: 'code' } })).toBe('edit')

      expect(resolveAntigravityNativeTool({ name: 'ask_question' })).toBe('ask_question')
      expect(resolveAntigravityNativeTool({ name: 'view_file', kind: 'edit' })).toBe('read')
      expect(resolveAntigravityNativeTool({ name: 'write_to_file', kind: 'read' })).toBe('edit')
      expect(resolveAntigravityNativeTool({ name: 'replace_file_content', kind: 'read' })).toBe('edit')
      expect(resolveAntigravityNativeTool({ name: 'multi_replace', kind: 'read' })).toBe('edit')
      expect(resolveAntigravityNativeTool({ name: 'client_edit_file', kind: 'read', rawInput: { path: '/a' } })).toBe(
        'edit',
      )
      expect(resolveAntigravityNativeTool({ title: 'ask_question' })).toBe('ask_question')
      expect(resolveAntigravityNativeTool({ rawInput: { questions: [] } })).toBe('ask_question')
      expect(
        resolveAntigravityNativeTool({ name: 'edit', kind: 'execute', rawInput: { questions: [], path: '/a' } }),
      ).toBe('edit')

      expect(resolveAntigravityNativeTool({ kind: 'other', title: 'random' })).toBeUndefined()
    })
  })

  describe('observed interaction question identity', () => {
    const question = {
      toolCallId: 'interaction_30c0e13e',
      status: 'pending',
      title: 'dshteam_123_glob',
      rawInput: {},
    }

    it('recognizes the exact id/title/empty-input shape without using option kinds', () => {
      expect(isAntigravityInteractionCall(question)).toBe(true)
      expect(isAntigravityInteractionCall({ ...question, title: 'glob' })).toBe(true)
    })

    it('rejects calls with explicit MCP identity or native tool fields', () => {
      for (const impostor of [
        { ...question, name: 'dshteam_123_unknown' },
        { ...question, kind: 'execute' },
        { ...question, _meta: { mcp: null } },
        { ...question, _meta: { serverName: 'dshteam_123', toolName: 'unknown' } },
        { ...question, rawInput: { command: 'printf nope' } },
        { ...question, toolCallId: 'interaction_bad' },
      ])
        expect(isAntigravityInteractionCall(impostor)).toBe(false)
    })
  })

  describe('formatAntigravityAskQuestionResult', () => {
    it('formats direct answers payload', () => {
      const formatted = formatAntigravityAskQuestionResult({
        answers: [{ selected: ['Option 1'] }, { selected: ['Option 2'], custom: 'Custom text' }],
      })
      expect(formatted).toBe('A1: Option 1\nA2: Option 2, Custom text')
    })

    it('formats stringified JSON answers', () => {
      const json = JSON.stringify({
        answers: [{ selected: ['(Recommended) Approve'] }],
      })
      expect(formatAntigravityAskQuestionResult(json)).toBe('A1: (Recommended) Approve')
    })

    it('formats answers embedded in MCP content blocks', () => {
      const result = {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ answers: [{ selected: ['Yes'] }] }),
          },
        ],
      }
      expect(formatAntigravityAskQuestionResult(result)).toBe('A1: Yes')
    })

    it('preserves additional text and provider errors after an answer block', () => {
      expect(
        formatAntigravityAskQuestionResult({
          content: [
            { type: 'text', text: JSON.stringify({ answers: [{ selected: ['BETA'] }] }) },
            { type: 'text', text: 'Provider follow-up detail' },
          ],
        }),
      ).toBe('A1: BETA\nProvider follow-up detail')
      expect(
        formatAntigravityAskQuestionResult({
          isError: true,
          content: [{ type: 'text', text: 'Encountered retryable error from model provider' }],
          answers: [{ selected: ['BETA'] }],
        }),
      ).toBe('Encountered retryable error from model provider')
      expect(formatAntigravityAskQuestionResult({ isError: true, error: { message: 'Provider unavailable' } })).toBe(
        'Provider unavailable',
      )
    })

    it('preserves direct and stringified result text alongside answers', () => {
      expect(
        formatAntigravityAskQuestionResult({ answers: [{ selected: ['BETA'] }], text: 'Provider follow-up detail' }),
      ).toBe('A1: BETA\nProvider follow-up detail')
      expect(
        formatAntigravityAskQuestionResult(
          JSON.stringify({
            answers: [{ selected: ['BETA'] }],
            content: [{ type: 'text', text: 'Provider follow-up detail' }],
          }),
        ),
      ).toBe('A1: BETA\nProvider follow-up detail')
    })

    it('does not turn nested provider-error answer payloads into successful answers', () => {
      expect(
        formatAntigravityAskQuestionResult({
          content: [
            {
              type: 'text',
              text: JSON.stringify({ answers: [{ selected: ['BETA'] }], isError: true, error: 'Provider unavailable' }),
            },
          ],
        }),
      ).toBe('Provider unavailable')
      expect(
        formatAntigravityAskQuestionResult({
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                answers: [{ selected: ['BETA'] }],
                isError: true,
                text: 'Retry detail',
                error: 'Provider unavailable',
              }),
            },
          ],
        }),
      ).toBe('Retry detail\nProvider unavailable')
    })

    it('preserves unknown nested answer payloads as their original text', () => {
      const rawText = JSON.stringify({ answers: [{ selected: ['BETA'] }], content: [{ type: 'text', text: 'extra' }] })
      expect(formatAntigravityAskQuestionResult({ content: [{ type: 'text', text: rawText }] })).toBe(rawText)
      const rawError = JSON.stringify({
        isError: true,
        text: 'Retry',
        error: 'Denied',
        content: [{ type: 'text', text: 'more context' }],
      })
      expect(formatAntigravityAskQuestionResult({ content: [{ type: 'text', text: rawError }] })).toBe(rawError)
    })

    it('falls back to string or empty representation for non-answer payloads', () => {
      expect(formatAntigravityAskQuestionResult(null)).toBe('')
      expect(formatAntigravityAskQuestionResult('plain string')).toBe('plain string')
      expect(formatAntigravityAskQuestionResult({ text: 'text fallback' })).toBe('text fallback')
    })
  })

  describe('normalizeAntigravityPresentation', () => {
    it('normalizes bash input and output with content creation', () => {
      const normalized = normalizeAntigravityPresentation(
        { CommandLine: 'git status', Cwd: '/workspace' },
        { combinedOutput: 'Clean\n', exitCode: 0 },
        undefined,
        'bash',
      )

      expect(normalized.title).toBe('git status')
      expect(normalized.rawInput).toEqual({
        CommandLine: 'git status',
        Cwd: '/workspace',
        command: 'git status',
        cwd: '/workspace',
      })
      expect(normalized.rawOutput).toEqual({
        combinedOutput: 'Clean\n',
        formatted_output: 'Clean\n',
        exitCode: 0,
        exit_code: 0,
      })
      expect(normalized.content).toEqual([{ type: 'content', content: { type: 'text', text: 'Clean\n' } }])
    })

    it('extracts command title from output when input command is absent', () => {
      const normalized = normalizeAntigravityPresentation({}, { commandLine: 'pnpm test' }, undefined, 'bash')
      expect(normalized.title).toBe('pnpm test')
    })

    it('normalizes read and edit paths', () => {
      const readNormalized = normalizeAntigravityPresentation(
        { AbsolutePath: '/path/file.ts' },
        undefined,
        undefined,
        'read',
      )
      expect(readNormalized.title).toBeUndefined()
      expect(readNormalized.rawInput).toEqual({
        AbsolutePath: '/path/file.ts',
        path: '/path/file.ts',
        file_path: '/path/file.ts',
      })

      const editNormalized = normalizeAntigravityPresentation(
        { TargetFile: '/path/file.ts', CodeContent: 'new content' },
        undefined,
        undefined,
        'edit',
      )
      expect(editNormalized.rawInput).toEqual({
        TargetFile: '/path/file.ts',
        CodeContent: 'new content',
        path: '/path/file.ts',
        file_path: '/path/file.ts',
      })
    })

    it('preserves retryable provider error messages in rawOutput', () => {
      const normalized = normalizeAntigravityPresentation(
        {},
        'Encountered retryable error from model provider: Agent execution terminated due to error',
        undefined,
        'read',
      )
      expect(normalized.rawOutput).toBe(
        'Encountered retryable error from model provider: Agent execution terminated due to error',
      )
    })
  })

  describe('deferred call_mcp_tool identity and presentation unwrapping', () => {
    const cleanups: Array<() => Promise<unknown>> = []
    afterEach(async () => {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    })

    it('advertises config-dir MCP delivery for Antigravity sessions', () => {
      expect(sessionCompatibilityOptions('antigravity')).toMatchObject({ mcpDeliveryMode: 'config-dir' })
      expect(sessionCompatibilityOptions('codex')).not.toHaveProperty('mcpDeliveryMode')
    })

    it('unwraps valid call_mcp_tool envelopes targeting this session bridge', () => {
      expect(
        antigravityDeferredInput(
          {
            toolCallId: 'lazy-1',
            name: 'call_mcp_tool',
            title: 'MCP Tool glob',
            rawInput: { ServerName: 'dshteam_abc', ToolName: 'glob', Arguments: { pattern: '*.ts' } },
          },
          'dshteam_abc',
        ),
      ).toEqual({ tool: 'glob', params: { pattern: '*.ts' } })

      expect(
        antigravityDeferredInput(
          {
            toolCallId: 'lazy-2',
            name: 'call_mcp_tool',
            rawInput: { ServerName: 'dshteam_abc', ToolName: 'working_directory' },
          },
          'dshteam_abc',
        ),
      ).toEqual({ tool: 'working_directory', params: {} })

      expect(
        antigravityDeferredInput(
          {
            toolCallId: 'lazy-3',
            name: 'call_mcp_tool',
            rawInput: { ServerName: 'dshteam_abc', ToolName: 'glob', Arguments: { pattern: '*.md' } },
            _meta: { is_mcp_tool_call: true, mcp: { server: 'dshteam_abc', tool: 'glob' } },
          },
          'dshteam_abc',
        ),
      ).toEqual({ tool: 'glob', params: { pattern: '*.md' } })
    })

    it('ignores call_mcp_tool calls targeting other user MCP servers and rejects conflicting or malformed wrappers', () => {
      // Unrelated user MCP server stays outside bridge ownership.
      expect(
        antigravityDeferredInput(
          {
            toolCallId: 'other-mcp',
            name: 'call_mcp_tool',
            rawInput: { ServerName: 'runpod', ToolName: 'list-pods', Arguments: {} },
          },
          'dshteam_abc',
        ),
      ).toBeUndefined()

      // Malformed or conflicting wrappers return `{}` (blocking fallback).
      for (const invalid of [
        { toolCallId: 'bad-1', name: 'call_mcp_tool', rawInput: {} },
        { toolCallId: 'bad-2', name: 'call_mcp_tool', rawInput: { ServerName: 'dshteam_abc' } },
        { toolCallId: 'bad-3', name: 'call_mcp_tool', rawInput: { ServerName: 'dshteam_abc', ToolName: '' } },
        {
          toolCallId: 'bad-4',
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'dshteam_abc', ToolName: 'glob', Arguments: ['not-an-object'] },
        },
        {
          toolCallId: 'bad-5',
          name: 'run_command',
          rawInput: { ServerName: 'dshteam_abc', ToolName: 'glob', Arguments: {} },
        },
        {
          toolCallId: 'bad-6',
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'dshteam_abc', ToolName: 'glob', Arguments: {} },
          _meta: { mcp: { server: 'dshteam_abc', tool: 'bash' } },
        },
        {
          toolCallId: 'bad-7',
          name: 'call_mcp_tool',
          rawInput: { ServerName: 'dshteam_abc', ToolName: 'glob', Arguments: {} },
          _meta: { is_mcp_tool_call: false },
        },
      ] satisfies acp.ToolCallUpdate[]) {
        expect(antigravityDeferredInput(invalid, 'dshteam_abc')).toEqual({})
      }
    })

    it('verifies permissions, revokes on removal, and unwraps presentation through the live Antigravity tool bridge', async () => {
      const owner = new Context()
      cleanups.push(() => owner.fiber.dispose())
      const agent = { id: 'agy-lazy-agent', inbox: { nextStep: [], nextTurn: [] } }
      const definitions = new Map(
        ['glob', 'read'].map((name) => [
          name,
          { name, description: name, parameters: { type: 'object' as const, properties: {} } },
        ]),
      )
      const tools = {
        get: (name: string) => definitions.get(name),
        executable: (name: string) => definitions.get(name),
      }
      owner.provide('tools', tools as never)
      const listeners = new Map<string, () => void>()
      const ctx = {
        inject: owner.inject.bind(owner),
        get: (name: string) =>
          name === 'tools'
            ? tools
            : name === 'agents'
              ? { get: (id: string) => (id === agent.id ? agent : undefined) }
              : undefined,
        on: (name: string, callback: () => void) => {
          listeners.set(name, callback)
          return () => listeners.delete(name)
        },
      } as unknown as Context

      const lease = await createDshToolBridge(ctx, agent.id, { mcpCapabilities: { http: true } }, 'antigravity', [
        ...definitions.values(),
      ])
      if (lease === undefined) throw new Error('Expected Antigravity bridge lease')
      cleanups.push(() => lease.close())
      lease.beginPrompt(new AbortController().signal)
      const serverName = lease.httpEndpoint!.name

      const lazyCall: acp.ToolCallUpdate = {
        toolCallId: 'call-1',
        name: 'call_mcp_tool',
        title: 'MCP Tool glob',
        rawInput: { ServerName: serverName, ToolName: 'glob', Arguments: { pattern: 'src/**/*.ts' } },
      }
      const presented = lease.presentTool!(lazyCall)
      expect(presented).toMatchObject({
        name: 'glob',
        title: 'glob',
        kind: 'search',
        rawInput: { pattern: 'src/**/*.ts' },
      })

      const request: acp.RequestPermissionRequest = {
        sessionId: 'acp',
        toolCall: lazyCall,
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      }
      const inspection = await lease.inspectPermission!(request)
      expect(inspection).toMatchObject({
        reason: 'approval-required',
        toolName: 'glob',
        identitySource: 'antigravity-deferred-input',
        structuredIdentityPresent: true,
      })
      const permSignal = lease.permissionSignal!(request)
      expect(permSignal?.aborted).toBe(false)
      expect(lease.validatePermissionDecision!(request)).toBe(true)

      // Conflicting wrapper reusing the same toolCallId must not fall back to remembered 'glob'.
      const conflictingCall: acp.ToolCallUpdate = {
        toolCallId: 'call-1',
        name: 'call_mcp_tool',
        rawInput: { ServerName: serverName, ToolName: 'glob', Arguments: 'bad' },
      }
      expect(lease.presentTool!(conflictingCall)).toEqual(conflictingCall)
      expect(
        await lease.inspectPermission!({
          ...request,
          toolCall: conflictingCall,
        }),
      ).toMatchObject({
        reason: 'identity-unmatched',
        identitySource: 'antigravity-deferred-input',
      })

      // Unrelated external MCP server remains native/unmatched.
      const externalCall: acp.ToolCallUpdate = {
        toolCallId: 'call-ext',
        name: 'call_mcp_tool',
        rawInput: { ServerName: 'runpod', ToolName: 'list-pods', Arguments: {} },
      }
      expect(lease.presentTool!(externalCall)).toEqual(externalCall)
      expect(await lease.inspectPermission!({ ...request, toolCall: externalCall })).toMatchObject({
        reason: 'identity-unmatched',
      })

      // Revoking 'glob' aborts its pending permission fence.
      definitions.delete('glob')
      listeners.get('tools/change')!()
      expect(permSignal?.aborted).toBe(true)
      expect(lease.validatePermissionDecision!(request)).toBe(false)
    })
    it('budgets declared names from the server prefix and keeps native names within budget', () => {
      expect(antigravityDeclaredToolNameBudget('dsh')).toBe(ANTIGRAVITY_DECLARED_TOOL_NAME_MAX - 'mcp_dsh_'.length)
      expect(antigravityDeclaredToolNameBudget('dshteam_0123456789abcdef')).toBe(35)
    })

    it('lists over-long tools under a stable alias and maps calls, permissions and display back to the native name', async () => {
      const owner = new Context()
      cleanups.push(() => owner.fiber.dispose())
      const agent = { id: 'agy-alias-agent', inbox: { nextStep: [], nextTurn: [] } }
      const longName = 'mcp__hotmail__get-mail-attachment-content'
      const definitions = new Map(
        [longName, 'short_tool', 'mcp__hotmail__list-mail-attachments'].map((name) => [
          name,
          { name, description: `does ${name}`, parameters: { type: 'object' as const, properties: {} } },
        ]),
      )
      const tools = {
        get: (name: string) => definitions.get(name),
        executable: (name: string) => definitions.get(name),
      }
      owner.provide('tools', tools as never)
      const ctx = {
        inject: owner.inject.bind(owner),
        get: (name: string) =>
          name === 'tools'
            ? tools
            : name === 'agents'
              ? { get: (id: string) => (id === agent.id ? agent : undefined) }
              : undefined,
        on: () => () => undefined,
      } as unknown as Context

      // A 20-character server name leaves a 39-character budget: only the 40-character name exceeds it.
      const lease = await createDshToolBridge(
        ctx,
        agent.id,
        { mcpCapabilities: { http: true } },
        'antigravity',
        [...definitions.values()],
        undefined,
        undefined,
        { serverName: 'dsh_0123456789abcdef' },
      )
      if (lease === undefined) throw new Error('Expected Antigravity bridge lease')
      cleanups.push(() => lease.close())
      const serverName = lease.httpEndpoint!.name
      expect(serverName).toBe('dsh_0123456789abcdef')
      lease.beginPrompt(new AbortController().signal)

      const rpc = async (method: string, params: Record<string, unknown> = {}) => {
        const response = await fetch(lease.httpEndpoint!.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        const text = await response.text()
        const data = text
          .split('\n')
          .filter((line) => line.startsWith('data:'))
          .map((line) => JSON.parse(line.slice(5).trim()))
          .find((message) => message.id === 1)
        return data ?? JSON.parse(text)
      }

      const listed = (await rpc('tools/list')).result.tools as Array<{ name: string; description: string }>
      const byName = new Map(listed.map((tool) => [tool.name, tool]))
      expect(listed).toHaveLength(3)
      // Names within budget are untouched, including one that exactly fills 64 characters.
      expect(byName.has('short_tool')).toBe(true)
      expect(byName.has('mcp__hotmail__list-mail-attachments')).toBe(true)
      expect(byName.has(longName)).toBe(false)
      const alias = listed.find((tool) => tool.description.startsWith(`[DSH tool: ${longName}]`))!.name
      expect(alias).toBe(antigravityDeclaredToolName(longName, antigravityDeclaredToolNameBudget(serverName)))
      expect(alias).toMatch(/^mcp__hotmail__[a-z0-9_-]+_[0-9a-f]{6}$/)
      expect(`mcp_${serverName}_${alias}`.length).toBeLessThanOrEqual(ANTIGRAVITY_DECLARED_TOOL_NAME_MAX)

      // A native-length Antigravity would reject the unaliased name; ours is declared.
      expect(`mcp_${serverName}_${longName}`.length).toBeGreaterThan(ANTIGRAVITY_DECLARED_TOOL_NAME_MAX)

      // The alias is stable across a rebuilt bridge (same name -> same alias).
      const rebuilt = await createDshToolBridge(
        ctx,
        agent.id,
        { mcpCapabilities: { http: true } },
        'antigravity',
        [...definitions.values()],
        undefined,
        undefined,
        { serverName },
      )
      if (rebuilt === undefined) throw new Error('Expected rebuilt bridge lease')
      cleanups.push(() => rebuilt.close())

      const lazyCall: acp.ToolCallUpdate = {
        toolCallId: 'alias-1',
        name: 'call_mcp_tool',
        title: `MCP Tool ${alias}`,
        rawInput: { ServerName: serverName, ToolName: alias, Arguments: { id: 'a1' } },
      }
      expect(lease.presentTool!(lazyCall)).toMatchObject({ name: longName, rawInput: { id: 'a1' } })
      const inspection = await lease.inspectPermission!({
        sessionId: 'acp',
        toolCall: lazyCall,
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      })
      expect(inspection).toMatchObject({
        reason: 'approval-required',
        toolName: longName,
        identitySource: 'antigravity-deferred-input',
      })

      // tools/call resolves the alias to the admitted tool instead of reporting it unavailable.
      const unknown = await rpc('tools/call', { name: 'dsh_x_0000000000', arguments: {} })
      expect(JSON.stringify(unknown)).toContain('ACP_TEAM_TOOL_UNAVAILABLE')
      const viaAlias = await rpc('tools/call', { name: alias, arguments: { id: 'a1' } })
      expect(JSON.stringify(viaAlias)).not.toContain('ACP_TEAM_TOOL_UNAVAILABLE')
    })

    it('keeps native tool names for other Agents and for Antigravity without a pinned name', async () => {
      const owner = new Context()
      cleanups.push(() => owner.fiber.dispose())
      const agent = { id: 'agy-plain-agent', inbox: { nextStep: [], nextTurn: [] } }
      const longName = 'mcp__hotmail__get-mail-attachment-content'
      const definitions = new Map(
        [longName].map((name) => [
          name,
          { name, description: name, parameters: { type: 'object' as const, properties: {} } },
        ]),
      )
      const tools = {
        get: (name: string) => definitions.get(name),
        executable: (name: string) => definitions.get(name),
      }
      owner.provide('tools', tools as never)
      const ctx = {
        inject: owner.inject.bind(owner),
        get: (name: string) =>
          name === 'tools'
            ? tools
            : name === 'agents'
              ? { get: (id: string) => (id === agent.id ? agent : undefined) }
              : undefined,
        on: () => () => undefined,
      } as unknown as Context
      const lease = await createDshToolBridge(ctx, agent.id, { mcpCapabilities: { http: true } }, 'antigravity', [
        ...definitions.values(),
      ])
      if (lease === undefined) throw new Error('Expected bridge lease')
      cleanups.push(() => lease.close())
      expect(lease.httpEndpoint!.name).toMatch(/^dshteam_[0-9a-f]{16}$/)
      const response = await fetch(lease.httpEndpoint!.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
      const text = await response.text()
      expect(text).toContain(`"name":"${longName}"`)
      expect(text).not.toContain('dsh_x_')
    })

    it('permanently excludes overlapping DSH tools on Antigravity bridge while preserving web_fetch and other agents', async () => {
      const owner = new Context()
      cleanups.push(() => owner.fiber.dispose())
      const agent = { id: 'agy-filter-agent', inbox: { nextStep: [], nextTurn: [] } }
      const names = [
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
        'web_fetch',
        'skill',
        'subagent',
      ]
      const definitions = new Map(
        names.map((name) => [
          name,
          { name, description: name, parameters: { type: 'object' as const, properties: {} } },
        ]),
      )
      const tools = {
        get: (name: string) => definitions.get(name),
        executable: (name: string) => definitions.get(name),
      }
      owner.provide('tools', tools as never)
      const ctx = {
        inject: owner.inject.bind(owner),
        get: (name: string) =>
          name === 'tools'
            ? tools
            : name === 'agents'
              ? { get: (id: string) => (id === agent.id ? agent : undefined) }
              : undefined,
        on: () => () => undefined,
      } as unknown as Context

      expect(excludedBridgeToolsFor('antigravity')).toBe(ANTIGRAVITY_EXCLUDED_DSH_TOOLS)
      expect(excludedBridgeToolsFor('claude')).toBeUndefined()
      expect(excludedBridgeToolsFor('codex')).toBeUndefined()

      const listTools = async (url: string) => {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        })
        const text = await response.text()
        const data =
          text
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => JSON.parse(line.slice(5).trim()))
            .find((message) => message.id === 1) ?? JSON.parse(text)
        return (data.result.tools as Array<{ name: string }>).map((tool) => tool.name)
      }

      const agyLease = await createDshToolBridge(
        ctx,
        agent.id,
        { mcpCapabilities: { http: true } },
        'antigravity',
        [...definitions.values()],
        undefined,
        undefined,
        { serverName: 'dsh' },
        excludedBridgeToolsFor('antigravity'),
      )
      if (agyLease === undefined) throw new Error('Expected Antigravity bridge lease')
      cleanups.push(() => agyLease.close())
      expect(await listTools(agyLease.httpEndpoint!.url)).toEqual(['skill', 'subagent', 'web_fetch'])

      const claudeLease = await createDshToolBridge(
        ctx,
        agent.id,
        { mcpCapabilities: { http: true } },
        'claude',
        [...definitions.values()],
        undefined,
        undefined,
        undefined,
        excludedBridgeToolsFor('claude'),
      )
      if (claudeLease === undefined) throw new Error('Expected Claude bridge lease')
      cleanups.push(() => claudeLease.close())
      expect(await listTools(claudeLease.httpEndpoint!.url)).toEqual([...names].sort())
    })
  })

  describe('native governance invariants and 5-state update_steps projection', () => {
    it('keeps managed tools, excluded DSH tools, pruned sections and governed PreToolUse tools consistent', () => {
      expect(ANTIGRAVITY_MANAGED_AGENT_TOOLS).not.toContain('call_mcp_tool')
      expect(ANTIGRAVITY_MANAGED_AGENT_TOOLS).not.toContain('list_resources')
      expect(ANTIGRAVITY_MANAGED_AGENT_TOOLS).not.toContain('read_resource')
      for (const governed of ANTIGRAVITY_PRE_TOOL_GOVERNED_TOOLS) {
        expect(ANTIGRAVITY_MANAGED_AGENT_TOOLS).toContain(governed)
      }
      expect(ANTIGRAVITY_EXCLUDED_DSH_TOOLS.has('web_fetch')).toBe(false)
      expect(ANTIGRAVITY_PRUNED_PROMPT_SECTIONS.has('tool:web_fetch')).toBe(false)
      expect(ANTIGRAVITY_EXCLUDED_DSH_TOOLS.has('web_search')).toBe(true)
      expect(ANTIGRAVITY_PRUNED_PROMPT_SECTIONS.has('tool:web_search')).toBe(true)
    })

    it('normalizes update_steps into 5-state plan activities and 3-state native todos', () => {
      const steps = [
        { title: 'Inspect repository', status: 'done' },
        { title: 'Implement hook policy', status: 'in_progress' },
        { title: 'Skip manual probe', status: 'skipped' },
        { title: 'Old migration step', status: 'failed' },
        { title: 'Verify build', status: 'pending' },
      ]
      const extracted = extractAntigravityStepsUpdate({
        name: 'update_steps',
        rawInput: { steps },
      })
      expect(extracted).toHaveLength(5)
      const entries = antigravityStepsToPlanEntries(extracted!)
      expect(entries).toEqual([
        { content: 'Inspect repository', status: 'completed' },
        { content: 'Implement hook policy', status: 'in_progress' },
        { content: 'Skip manual probe', status: 'skipped' },
        { content: 'Old migration step', status: 'failed' },
        { content: 'Verify build', status: 'pending' },
      ])
      expect(planEntriesToNativeTodos(entries)).toEqual([
        { content: 'Inspect repository', status: 'completed' },
        { content: 'Implement hook policy', status: 'in_progress' },
        { content: '[skipped] Skip manual probe', status: 'completed' },
        { content: '[failed] Old migration step', status: 'completed' },
        { content: 'Verify build', status: 'pending' },
      ])

      const updates = activitiesForNotification(
        {
          sessionId: 'acp-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'steps-1',
            title: 'update_steps',
            kind: 'other',
            status: 'completed',
            rawInput: { steps },
          },
        },
        'fallback-1',
      )
      expect(updates).toHaveLength(1)
      expect(updates[0]).toMatchObject({
        kind: 'plan',
        rawDetail: JSON.stringify(entries),
        display: { plan: entries },
      })
    })
  })
})
