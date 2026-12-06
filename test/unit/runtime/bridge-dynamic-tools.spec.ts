import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Fiber } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type * as acp from '@agentclientprotocol/sdk'
import { createDshToolBridge } from '../../../src/host/tools/bridge.ts'
import type { AcpMcpHttpEndpoint, AcpMcpLease } from '../../../src/runtime/session/mcp-lease.ts'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

const cleanup: Array<() => Promise<unknown> | unknown> = []

afterEach(async () => {
  await Promise.allSettled(
    cleanup
      .splice(0)
      .reverse()
      .map((close) => close()),
  )
})

function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

class StepAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  onStep?: (options: GenerateOptions, index: number) => Promise<void>

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const index = this.requests.push(options) - 1
    await this.onStep?.(options, index)
    for (const chunk of textResponse(`step-${index}`)) yield chunk
  }
}

describe('dynamic on-demand tool loading and config-dir MCP delivery', () => {
  it('detects dynamically registered tools during tools.execute and yields to Step 2 with a refreshed bridge', async () => {
    const ctx = new Context()
    const fibers: Fiber[] = [
      await ctx.plugin(LlmRuntime),
      await ctx.plugin(SessionStore),
      await ctx.plugin(SessionProjectionRegistry),
      await ctx.plugin(SystemPrompt, {}),
      await ctx.plugin(ToolRuntime),
      await ctx.plugin(AgentRegistry),
      await ctx.plugin(AgentLoop, { agents: [] }),
    ]
    ctx.tools.setExecutor(new NativeToolExecutor(ctx))
    cleanup.push(async () => {
      for (const fiber of fibers.reverse()) await fiber.dispose()
    })

    // Register a baseline tool that we intentionally omit from Step 1 schemas to
    // prove subset/PTC filtering never triggers a false needsRefresh() loop.
    ctx.tools.register(
      defineTool({
        name: 'hidden_baseline_tool',
        description: 'Present in registry before lease creation but excluded from schemas.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute() {
          return 'baseline'
        },
      }),
    )

    const adapter = new StepAdapter()
    ctx.llm.registerAdapter(['dynamic-tools-test'], adapter)
    const agent = (await ctx.agentLoop.create(SessionId('dynamic-tools-session'), {
      provider: 'dynamic-tools-test',
      model: 'scripted',
    })) as Agent

    // Simulate DSH 0.2.3-alpha McpToolLoader (`mcp__<server>__load_tools`) registering a new tool into agent's scope.
    let dynamicLoaded = false
    ctx.tools.register(
      defineTool({
        name: 'mcp__demo__load_tools',
        description: 'Load deferred MCP tools into the current Agent scope.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        async execute() {
          if (!dynamicLoaded) {
            dynamicLoaded = true
            agent.ctx.tools.register(
              defineTool({
                name: 'mcp__demo__run_action',
                description: 'Dynamically loaded MCP action.',
                parameters: {},
                output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
                async execute() {
                  return 'dynamic-action-ok'
                },
              }),
            )
          }
          return 'Loaded mcp__demo__run_action'
        },
      }),
    )

    let step1NeedsRefreshBefore = true
    let step1NeedsRefreshAfter = false
    let step1LoadResultText = ''
    let step2DynamicResultText = ''
    let step2ListedNames: string[] = []

    adapter.onStep = async (request, index) => {
      const visibleSchemas =
        index === 0 ? request.tools?.filter((t) => t.name !== 'hidden_baseline_tool') : request.tools
      const lease = (await createDshToolBridge(
        ctx as never,
        agent.id,
        { mcpCapabilities: { http: true } },
        undefined,
        visibleSchemas,
      ))!
      cleanup.push(() => lease.close())
      const endpoint = lease.httpEndpoint!
      const client = new Client({ name: `dynamic-tools-step-${index}`, version: '1' })
      await client.connect(new StreamableHTTPClientTransport(new URL(endpoint.url)))
      cleanup.push(() => client.close())

      lease.beginPrompt(request.signal!)
      if (index === 0) {
        step1NeedsRefreshBefore = lease.needsRefresh!()
        const loadResult = await client.callTool({ name: 'mcp__demo__load_tools', arguments: {} })
        step1LoadResultText = JSON.stringify(loadResult)
        step1NeedsRefreshAfter = lease.needsRefresh!()
      } else {
        const listed = await client.listTools()
        step2ListedNames = listed.tools.map((t) => t.name)
        const actionResult = await client.callTool({ name: 'mcp__demo__run_action', arguments: {} })
        step2DynamicResultText = JSON.stringify(actionResult)
      }
      lease.endPrompt({ stopReason: 'end_turn' })
      await lease.drainPrompt?.()
    }

    agent.followup(
      createUserMessage({ content: [{ type: 'text', text: 'Load and call demo tool' }], source: { kind: 'user' } }),
    )
    await agent.whenIdle()

    expect(step1NeedsRefreshBefore).toBe(false)
    expect(step1NeedsRefreshAfter).toBe(true)
    expect(step1LoadResultText).toContain('Loaded mcp__demo__run_action')
    expect(step1LoadResultText).toContain('mcp__demo__run_action')
    expect(step1LoadResultText).toContain('End this ACP response now')
    expect(adapter.requests).toHaveLength(2)
    expect(step2ListedNames).toContain('mcp__demo__run_action')
    expect(step2DynamicResultText).toContain('dynamic-action-ok')
  })

  it.each([true, false])(
    'supports config-dir MCP delivery before spawn and falls back cleanly when declined (delivered=%s)',
    async (deliveredViaConfig) => {
      const { seam } = await sharedTestSubprocess()
      const script = String.raw`
        let buffer = '';
        let seenMcpServers = null;
        const send = value => process.stdout.write(JSON.stringify(value) + '\n');
        process.stdin.on('data', chunk => {
          buffer += chunk;
          let end;
          while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
            if (!line.trim()) continue;
            const message = JSON.parse(line);
            if (message.method === 'initialize') {
              send({jsonrpc:'2.0',id:message.id,result:{protocolVersion:1,agentInfo:{name:'antigravity',version:'1.5.25'},agentCapabilities:{mcpCapabilities:{http:true}}}});
            } else if (message.method === 'session/new') {
              seenMcpServers = message.params.mcpServers;
              send({jsonrpc:'2.0',id:message.id,result:{sessionId:'acp-cfg-test'}});
            } else if (message.method === 'session/prompt') {
              send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'acp-cfg-test',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify(seenMcpServers)}}}});
              send({jsonrpc:'2.0',id:message.id,result:{stopReason:'end_turn'}});
            }
          }
        });
        process.stdin.on('end', () => process.exit(0));
      `
      const argv = [process.execPath, '-e', script]
      const endpoint: AcpMcpHttpEndpoint = { name: 'dshteam_cfg', url: 'http://127.0.0.1:45678/bridge' }
      const order: string[] = []
      const updateCapabilities = vi.fn((caps: acp.AgentCapabilities | undefined) => {
        order.push(`updateCapabilities:${caps?.mcpCapabilities?.http === true}`)
      })
      const waitForInitialDiscovery = vi.fn(async () => {
        order.push('waitForInitialDiscovery')
      })
      const waitUntilMcpReady = vi.fn(async () => {
        order.push('waitUntilMcpReady')
      })
      const lease: AcpMcpLease = {
        signal: new AbortController().signal,
        servers: [{ type: 'http', name: endpoint.name, url: endpoint.url, headers: [] }],
        httpEndpoint: endpoint,
        updateCapabilities,
        waitForInitialDiscovery,
        beginPrompt() {},
        endPrompt() {},
        async close() {},
      }
      const createMcpLease = vi.fn(async (caps: acp.AgentCapabilities | undefined) => {
        order.push(`createMcpLease:${caps === undefined ? 'pre' : 'post'}`)
        return lease
      })
      let observedEndpoint: AcpMcpHttpEndpoint | undefined
      const runtime = new AcpSessionRuntime({
        profileId: 'config-dir-fixture',
        mcpDeliveryMode: 'config-dir',
        config: { command: process.execPath, args: argv.slice(1), env: {} },
        subprocess: seam,
        cwd: process.cwd(),
        createMcpLease,
        prepareLaunch: async (_config, _cwd, _preTool, ep) => {
          observedEndpoint = ep
          order.push('prepareLaunch')
          return {
            argv,
            env: {},
            spawnPlan: { argv, env: {} },
            ...(deliveredViaConfig ? { mcpDeliveredViaConfig: true, waitUntilMcpReady } : {}),
          }
        },
        onPermissionRequest: async () => ({ outcome: { outcome: 'cancelled' } }),
      })
      cleanup.push(() => runtime.close())

      const chunks: string[] = []
      await runtime.prompt([{ type: 'text', text: 'check mcpServers' }], ({ update }) => {
        if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
          chunks.push(update.content.text)
      })

      expect(observedEndpoint).toEqual(endpoint)
      expect(createMcpLease).toHaveBeenCalledTimes(1)
      expect(updateCapabilities).toHaveBeenCalledTimes(1)
      expect(order.slice(0, 3)).toEqual(['createMcpLease:pre', 'prepareLaunch', 'updateCapabilities:true'])

      const receivedServers = JSON.parse(chunks.join('')) as acp.McpServer[]
      if (deliveredViaConfig) {
        expect(receivedServers).toEqual([])
        expect(waitForInitialDiscovery).toHaveBeenCalledTimes(1)
        expect(waitUntilMcpReady).toHaveBeenCalledTimes(1)
      } else {
        expect(receivedServers).toEqual(lease.servers)
        expect(waitForInitialDiscovery).not.toHaveBeenCalled()
        expect(waitUntilMcpReady).not.toHaveBeenCalled()
      }
    },
  )
})
