import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import {
  ANTIGRAVITY_PRUNED_PROMPT_SECTIONS,
  antigravityDeclaredToolName,
  antigravityDeclaredToolNameBudget,
} from '../../../src/agents/antigravity.ts'
import { AGY_BRIDGE_SERVER_NAME } from '../../../src/runtime/process/agy-mcp-home.ts'
import { installExternalAgentContext } from '../../../src/host/composition/external-agent-context.ts'

describe('ACP delegation context at Host request admission', () => {
  it.each(['acp-test', 'deepseek', 'acp-unknown'])(
    'preserves the correct permission guidance through assemble and refresh (%s)',
    async (provider) => {
      const ctx = new Context()
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt, {})
      let policy = 'before'
      ctx.systemPrompt.variable('provider', () => provider)
      ctx.systemPrompt.context({
        name: 'subagent:delegation',
        order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
        text: 'Native delegated children cannot request interactive approval.',
      })
      ctx.systemPrompt.context({
        name: 'approval:policy',
        order: ctx.systemPrompt.getContextOrder('APPROVAL_POLICY'),
        text: () => policy,
      })
      installExternalAgentContext(ctx, (route) => route === 'acp-test')
      try {
        const accepted = await ctx.systemPrompt.assemble()
        policy = 'after'
        const refreshed = ctx.systemPrompt.refreshContext(accepted)
        expect(refreshed.contexts.find((entry) => entry.name === 'approval:policy')?.text).toBe('after')
        if (provider === 'acp-test') {
          expect(refreshed.contexts.find((entry) => entry.name === 'dsh-acp:tool-policy-scope')?.text).toContain(
            'applies only to DSH tools',
          )
          expect(accepted.contexts.find((entry) => entry.name === 'dsh-acp:delegation')?.text).toContain(
            'wait for the host decision before proceeding',
          )
          expect(refreshed.contexts.find((entry) => entry.name === 'dsh-acp:delegation')?.text).toContain(
            'wait for the host decision before proceeding',
          )
          expect(refreshed.contexts.some((entry) => entry.name === 'subagent:delegation')).toBe(false)
          expect(JSON.stringify(refreshed.contexts)).not.toContain('cannot request interactive approval')
        } else {
          expect(refreshed.contexts.find((entry) => entry.name === 'subagent:delegation')?.text).toBe(
            'Native delegated children cannot request interactive approval.',
          )
          expect(refreshed.contexts.some((entry) => entry.name === 'dsh-acp:delegation')).toBe(false)
        }
        const restore = ctx.systemPrompt.suppressRuntimeContext()
        expect(ctx.systemPrompt.refreshContext(accepted).contexts).toEqual([])
        restore()
        const nextRequest = ctx.systemPrompt.refreshContext(await ctx.systemPrompt.assemble())
        expect(nextRequest.contexts).toEqual(refreshed.contexts)
        expect(nextRequest.contexts.filter((entry) => entry.name.endsWith(':delegation'))).toHaveLength(1)
      } finally {
        await ctx.fiber.dispose()
      }
    },
  )

  it('prunes overlapping tool sections, rewrites file-reference & over-budget aliases on Antigravity only', async () => {
    const longTool = 'mcp__ONES-Hemory-Team__get_testcase_library_module_hierarchy_details'
    const expectedAlias = antigravityDeclaredToolName(
      longTool,
      antigravityDeclaredToolNameBudget(AGY_BRIDGE_SERVER_NAME),
    )
    expect(expectedAlias).not.toBe(longTool)

    const runFor = async (provider: string, runtime: 'antigravity' | 'claude' | undefined) => {
      const ctx = new Context()
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt, {})
      ctx.provide('tools', {
        getAll: () => [{ name: longTool }, { name: 'web_fetch' }],
      } as never)
      ctx.systemPrompt.variable('provider', () => provider)
      for (const section of ANTIGRAVITY_PRUNED_PROMPT_SECTIONS) {
        ctx.systemPrompt.section({ name: section, order: 100, text: `Guidance for ${section}` })
      }
      ctx.systemPrompt.section({ name: 'tool:web_fetch', order: 101, text: 'Use web_fetch to read URLs.' })
      ctx.systemPrompt.section({
        name: 'context:file-reference',
        order: 102,
        text: 'When the user writes @path, use the read tool to inspect it.',
      })
      ctx.systemPrompt.section({
        name: 'plugin:mcp-guide',
        order: 103,
        text: `Call ${longTool} when querying testcases.`,
      })
      ctx.systemPrompt.context({
        name: 'approval:policy',
        order: ctx.systemPrompt.getContextOrder('APPROVAL_POLICY'),
        text: 'ask',
      })
      installExternalAgentContext(ctx, (route) =>
        route === provider && runtime !== undefined ? { owned: true, runtime } : { owned: false },
      )
      try {
        return await ctx.systemPrompt.assemble()
      } finally {
        await ctx.fiber.dispose()
      }
    }

    const agy = await runFor('acp-agy', 'antigravity')
    for (const section of ANTIGRAVITY_PRUNED_PROMPT_SECTIONS) {
      expect(agy.sections.some((entry) => entry.name === section)).toBe(false)
    }
    expect(agy.sections.find((entry) => entry.name === 'tool:web_fetch')?.text).toBe('Use web_fetch to read URLs.')
    expect(agy.sections.find((entry) => entry.name === 'context:file-reference')?.text).toBe(
      'When the user writes @path, use the read_file tool to inspect it.',
    )
    expect(agy.sections.find((entry) => entry.name === 'plugin:mcp-guide')?.text).toBe(
      `Call ${expectedAlias} when querying testcases.`,
    )
    expect(agy.contexts.find((entry) => entry.name === 'dsh-acp:tool-policy-scope')?.text).toContain(
      'govern both DSH MCP tools and this Agent’s native file and command tools',
    )

    const claude = await runFor('acp-claude', 'claude')
    for (const section of ANTIGRAVITY_PRUNED_PROMPT_SECTIONS) {
      expect(claude.sections.some((entry) => entry.name === section)).toBe(true)
    }
    expect(claude.sections.find((entry) => entry.name === 'context:file-reference')?.text).toContain(
      'use the read tool',
    )
    expect(claude.sections.find((entry) => entry.name === 'plugin:mcp-guide')?.text).toContain(longTool)
  })
})
