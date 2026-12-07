/** Prepare native Agent process arguments and environment; MCP is negotiated after initialize. */
/// <reference types="node" />
import type { AcpAgentId, AcpStubAgentConfig } from '../../contract/agent-config.ts'
import { acpLaunchEnvironment } from '../../domain/session/launch-fingerprint.ts'
import { buildAcpSpawnPlan } from '../../domain/policy/sandbox.ts'
import type { AcpMcpHttpEndpoint } from '../../runtime/session/mcp-lease.ts'
import type { AcpRuntimeLaunch } from '../../runtime/session/session-runtime.ts'
import {
  ANTIGRAVITY_DEFAULT_AGENT_PROMPT,
  ANTIGRAVITY_MANAGED_AGENT_NAME,
  ANTIGRAVITY_MANAGED_AGENT_TOOLS,
  ANTIGRAVITY_PRE_TOOL_MATCHER,
} from '../../agents/antigravity.ts'
import { HOOK_APPROVAL_DEADLINE_MS } from '../../runtime/process/agy-hook-wire.ts'
import { openAgyHookWorkspace } from '../../runtime/process/agy-hook-workspace.ts'
import { prepareAgyMcpHomeLaunch, withoutAgyGeminiDir } from '../../runtime/process/agy-mcp-home.ts'
import { prepareAgyPreToolUseLaunch } from '../../runtime/process/agy-pre-tool-use.ts'

/** Python falls back to OS proxy settings only when no environment proxy wins. */
function hasExplicitProxyEnvironment(env: Record<string, string>): boolean {
  for (const name of ['http', 'https', 'all', 'no', 'ftp', 'ws', 'wss']) {
    const lower = env[`${name}_proxy`] ?? process.env[`${name}_proxy`]
    // Python gives lowercase values (including an explicit empty override)
    // precedence, and ignores uppercase HTTP_PROXY in a CGI environment.
    const upper =
      name === 'http' && (env.REQUEST_METHOD ?? process.env.REQUEST_METHOD) !== undefined
        ? undefined
        : (env[`${name.toUpperCase()}_PROXY`] ?? process.env[`${name.toUpperCase()}_PROXY`])
    if ((lower ?? upper ?? '') !== '') return true
  }
  return false
}

/** Exempt only the local endpoints required by the confirmed Agent runtime. */
function loopbackEnvironment(env: Record<string, string>, hosts: readonly string[]): Record<string, string> {
  // Read only these non-credential routing keys. The subprocess provider still
  // owns the scrubbed parent environment; profile overrides win per key.
  const parent = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy }
  const exclusions = new Set<string>()
  for (const key of ['NO_PROXY', 'no_proxy'] as const) {
    for (const item of (env[key] ?? parent[key] ?? '').split(',')) {
      const exclusion = item.trim()
      if (exclusion !== '') exclusions.add(exclusion)
    }
  }
  for (const host of hosts) exclusions.add(host)
  // HTTP libraries differ in case precedence. Both must retain every effective
  // exclusion rather than a new lowercase value shadowing an existing list.
  const noProxy = [...exclusions].join(',')
  return { ...env, NO_PROXY: noProxy, no_proxy: noProxy }
}

export interface AgyConfigMcpDeliveryOptions {
  readonly endpoint: AcpMcpHttpEndpoint
  /** Resolves the session's persistent isolated home; rejects when none can be allocated. */
  readonly resolveHomeDir: () => Promise<string>
  /** DSH assembled system prompt delivered as the managed custom agent's system prompt body. */
  readonly systemPrompt?: string
  /** When true, mount the DSH PreToolUse/PostToolUse governance hook workspace and disable agy's own prompts. */
  readonly nativeGovernance?: boolean
}

/** Antigravity has no fallback delivery: session-injected `mcpServers` are truncated by the CLI. */
export const ANTIGRAVITY_CONFIG_MCP_REQUIRED =
  'ACP_ANTIGRAVITY_CONFIG_MCP_REQUIRED: Antigravity sessions need the config-directory MCP bridge, which requires the adapter sidecar store.'

export async function prepareAgentLaunch(
  runtime: AcpAgentId | undefined,
  config: AcpStubAgentConfig,
  hook?: Pick<Parameters<typeof prepareAgyPreToolUseLaunch>[0], 'cwd' | 'onPreToolUse' | 'resolveExecutable'>,
  configMcp?: AgyConfigMcpDeliveryOptions,
): Promise<AcpRuntimeLaunch> {
  let env = await acpLaunchEnvironment({ config })
  // Discovery can initialize this process before MCP tools become available;
  // the same connection needs the bypass when its first DSH session is opened.
  if (runtime === 'codex' || runtime === 'devin') env = loopbackEnvironment(env, ['127.0.0.1'])
  // Official Antigravity connects to its own local harness at these two hosts.
  // Sending that WebSocket through a system SOCKS proxy requires an optional
  // dependency the official server does not bundle, so session/new fails.
  // Do not create a proxy environment when Python would otherwise consult OS
  // settings: NO_PROXY alone would suppress that external proxy configuration.
  if (runtime === 'antigravity' && hasExplicitProxyEnvironment(env))
    env = loopbackEnvironment(env, ['localhost', '127.0.0.1'])
  const plan = buildAcpSpawnPlan({
    mode: 'danger-full-access',
    argv: [config.command, ...config.args],
    env,
  })
  let spawnPlan: AcpRuntimeLaunch['spawnPlan'] = plan
  const closers: Array<() => Promise<void>> = []
  try {
    const useNativeGovernanceHook =
      runtime === 'antigravity' && configMcp?.nativeGovernance === true && hook !== undefined
    if (useNativeGovernanceHook) {
      const hookLaunch = await openAgyHookWorkspace(spawnPlan.argv, spawnPlan.env, hook.onPreToolUse, {
        matcher: ANTIGRAVITY_PRE_TOOL_MATCHER,
        postToolUseMatcher: '^run_command$',
        deadlineMs: HOOK_APPROVAL_DEADLINE_MS,
      })
      spawnPlan = hookLaunch
      closers.push(hookLaunch.close)
    } else if (hook !== undefined) {
      const hookLaunch = await prepareAgyPreToolUseLaunch({ ...hook, argv: spawnPlan.argv, env: spawnPlan.env })
      // Only the verified CLI receives the private hook endpoint. Host terminals
      // and filesystem handlers still inherit the profile's original environment.
      if (hookLaunch !== undefined) {
        spawnPlan = hookLaunch
        closers.push(hookLaunch.close)
      }
    }
    if (runtime === 'antigravity') {
      // Antigravity never falls back to ACP `mcpServers`: the CLI forces every
      // tool eager and silently drops what does not fit. Without an isolated
      // config home the session cannot start.
      if (configMcp === undefined) throw new Error(ANTIGRAVITY_CONFIG_MCP_REQUIRED)
      const homeDir = await configMcp.resolveHomeDir()
      const managedAgent =
        configMcp.nativeGovernance === true
          ? {
              name: ANTIGRAVITY_MANAGED_AGENT_NAME,
              tools: ANTIGRAVITY_MANAGED_AGENT_TOOLS,
              systemPrompt: configMcp.systemPrompt ?? ANTIGRAVITY_DEFAULT_AGENT_PROMPT,
            }
          : undefined
      const mcpHome = await prepareAgyMcpHomeLaunch({
        argv: spawnPlan.argv,
        env: spawnPlan.env,
        homeDir,
        endpoint: configMcp.endpoint,
        ...(managedAgent === undefined ? {} : { managedAgent }),
        ...(useNativeGovernanceHook ? { disableNativePermissions: true } : {}),
      })
      spawnPlan = { argv: mcpHome.argv, env: mcpHome.env }
      closers.push(mcpHome.close)
      return {
        argv: withoutAgyGeminiDir(plan.argv),
        env: plan.env,
        spawnPlan,
        mcpDeliveredViaConfig: true,
        ...(mcpHome.systemPromptDeliveredViaConfig === undefined
          ? {}
          : { systemPromptDeliveredViaConfig: mcpHome.systemPromptDeliveredViaConfig }),
        waitUntilMcpReady: mcpHome.waitUntilMcpReady,
        close: async () => {
          await Promise.allSettled(closers.map((close) => close()))
        },
      }
    }
  } catch (error) {
    await Promise.allSettled(closers.map((close) => close()))
    throw error
  }
  return {
    argv: plan.argv,
    env: plan.env,
    spawnPlan,
    ...(closers.length === 0
      ? {}
      : {
          close: async () => {
            await Promise.allSettled(closers.map((close) => close()))
          },
        }),
  }
}
