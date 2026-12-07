import { lstat, mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AGY_BRIDGE_SERVER_NAME,
  AGY_BRIDGE_SERVER_NAME_CANDIDATES,
  agyEnvWithoutGeminiDir,
  prepareAgyMcpHomeLaunch,
  resolveAgyMcpServerName,
  withoutAgyGeminiDir,
} from '../../../src/runtime/process/agy-mcp-home.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const dir of tempDirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Antigravity isolated --gemini-dir MCP home', () => {
  it('removes a configured Antigravity config root from argv and environment', () => {
    expect(withoutAgyGeminiDir(['agy', 'acp'])).toEqual(['agy', 'acp'])
    expect(withoutAgyGeminiDir(['agy', 'acp', '--gemini-dir', '/custom', '--stdio'])).toEqual(['agy', 'acp', '--stdio'])
    expect(withoutAgyGeminiDir(['agy', 'acp', '--gemini-dir=/custom'])).toEqual(['agy', 'acp'])
    expect(withoutAgyGeminiDir(['agy', 'acp', '--gemini_dir', '/custom'])).toEqual(['agy', 'acp'])
    expect(withoutAgyGeminiDir(['agy', 'acp', '-gemini-dir=/custom', '--', '--gemini-dir'])).toEqual([
      'agy',
      'acp',
      '--',
      '--gemini-dir',
    ])
    const env = { HOME: '/home/dev', ANTIGRAVITY_GEMINI_DIR: '/custom' }
    expect(agyEnvWithoutGeminiDir(env)).toEqual({ HOME: '/home/dev' })
    expect(env).toEqual({ HOME: '/home/dev', ANTIGRAVITY_GEMINI_DIR: '/custom' })
  })

  it('prefers the short server name unless the user MCP configuration already defines it', async () => {
    const userHome = await makeTempDir('dsh-agy-name-user-')
    const configDir = join(userHome, '.gemini', 'config')
    const resolve = () => resolveAgyMcpServerName({ userHome, platform: 'darwin', env: {} })

    // No user configuration: the short name is free.
    expect(await resolve()).toBe(AGY_BRIDGE_SERVER_NAME)

    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'mcp_config.json'), '{"mcpServers":{"runpod":{}}}', 'utf8')
    expect(await resolve()).toBe(AGY_BRIDGE_SERVER_NAME)

    // An unreadable configuration may hide a conflict: fall back to a short random suffix.
    await writeFile(join(configDir, 'mcp_config.json'), '{"mcpServers":', 'utf8')
    expect(await resolve()).toMatch(/^dsh_[0-9a-f]{6}$/)

    // An explicit conflict selects the shortest candidate the user leaves free.
    await writeFile(join(configDir, 'mcp_config.json'), '{"mcpServers":{"dsh":{}}}', 'utf8')
    expect(await resolve()).toBe('ds')
    expect(await resolve()).toBe('ds')
    await writeFile(join(configDir, 'mcp_config.json'), '{"mcpServers":{"dsh":{},"ds":{},"d0":{}}}', 'utf8')
    expect(await resolve()).toBe('d1')
    // Candidate names are unique, short and use only characters agy splices into tool names.
    expect(new Set(AGY_BRIDGE_SERVER_NAME_CANDIDATES).size).toBe(AGY_BRIDGE_SERVER_NAME_CANDIDATES.length)
    expect(AGY_BRIDGE_SERVER_NAME_CANDIDATES.every((name) => /^[a-z0-9]{1,3}$/.test(name))).toBe(true)
    // With every candidate taken the name falls back to a short random suffix.
    await writeFile(
      join(configDir, 'mcp_config.json'),
      JSON.stringify({ mcpServers: Object.fromEntries(AGY_BRIDGE_SERVER_NAME_CANDIDATES.map((name) => [name, {}])) }),
      'utf8',
    )
    expect(await resolve()).not.toBe(AGY_BRIDGE_SERVER_NAME)
    expect(await resolve()).toMatch(/^dsh_[0-9a-f]{6}$/)
  })

  it('merges user MCP servers, preserves user customizations, copies valid file tokens, and scrubs bridge on close', async () => {
    const userHome = await makeTempDir('dsh-agy-user-')
    const isolatedHome = await makeTempDir('dsh-agy-isolated-')
    const userGemini = join(userHome, '.gemini')
    await mkdir(join(userGemini, 'config', 'skills', 'demo'), { recursive: true })
    await mkdir(join(userGemini, 'antigravity-cli', 'skills'), { recursive: true })
    await writeFile(join(userGemini, 'GEMINI.md'), '# user rules\n', 'utf8')
    await writeFile(join(userGemini, 'config', 'hooks.json'), '{"hooks":[]}', 'utf8')
    await writeFile(join(userGemini, 'config', 'config.json'), '{"plugins":{}}', 'utf8')
    await writeFile(join(userGemini, 'antigravity-cli', 'settings.json'), '{"trustedWorkspaces":[]}', 'utf8')
    await writeFile(
      join(userGemini, 'antigravity-cli', 'installation_id'),
      '11111111-2222-3333-4444-555555555555',
      'utf8',
    )
    const tokenJson = JSON.stringify({ access_token: 'secret-token', refresh_token: 'refresh-token' })
    await writeFile(join(userGemini, 'antigravity-cli', 'antigravity-oauth-token'), tokenJson, 'utf8')
    const originalUserMcp = JSON.stringify({ mcpServers: { existing: { serverUrl: 'https://example.invalid/mcp' } } })
    await writeFile(join(userGemini, 'config', 'mcp_config.json'), originalUserMcp, 'utf8')

    const launch = await prepareAgyMcpHomeLaunch({
      argv: ['agy', 'acp'],
      env: {},
      homeDir: isolatedHome,
      endpoint: { name: 'dshteam_deadbeef', url: 'http://127.0.0.1:43210/secret-path' },
      userHome,
      platform: 'darwin',
    })
    expect(launch).toBeDefined()
    expect(launch!.mcpDeliveredViaConfig).toBe(true)
    expect(launch!.argv).toEqual(['agy', 'acp', '--gemini-dir', isolatedHome])

    // User ~/.gemini/config/mcp_config.json is never mutated.
    expect(await readFile(join(userGemini, 'config', 'mcp_config.json'), 'utf8')).toBe(originalUserMcp)

    // Isolated config/mcp_config.json merges existing user servers + session bridge.
    const merged = JSON.parse(await readFile(join(isolatedHome, 'config', 'mcp_config.json'), 'utf8')) as {
      mcpServers: Record<string, { serverUrl?: string }>
    }
    expect(merged.mcpServers).toEqual({
      existing: { serverUrl: 'https://example.invalid/mcp' },
      dshteam_deadbeef: { serverUrl: 'http://127.0.0.1:43210/secret-path' },
    })

    // User skills & rules are symlinked on POSIX; settings, installation_id and token are copied (never symlinked).
    expect((await lstat(join(isolatedHome, 'config', 'skills'))).isSymbolicLink()).toBe(true)
    expect((await lstat(join(isolatedHome, 'GEMINI.md'))).isSymbolicLink()).toBe(true)
    expect((await lstat(join(isolatedHome, 'config', 'hooks.json'))).isSymbolicLink()).toBe(true)

    const tokenStat = await lstat(join(isolatedHome, 'antigravity-cli', 'antigravity-oauth-token'))
    expect(tokenStat.isSymbolicLink()).toBe(false)
    expect(tokenStat.isFile()).toBe(true)
    expect(await readFile(join(isolatedHome, 'antigravity-cli', 'antigravity-oauth-token'), 'utf8')).toBe(tokenJson)
    expect(await readFile(join(isolatedHome, 'antigravity-cli', 'installation_id'), 'utf8')).toBe(
      '11111111-2222-3333-4444-555555555555',
    )
    expect(await readFile(join(isolatedHome, 'antigravity-cli', 'settings.json'), 'utf8')).toBe(
      '{"trustedWorkspaces":[]}',
    )

    // Close scrubs the ephemeral bridge entry while retaining user servers.
    await launch!.close()
    await launch!.close()
    const scrubbed = JSON.parse(await readFile(join(isolatedHome, 'config', 'mcp_config.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>
    }
    expect(scrubbed.mcpServers).toEqual({ existing: { serverUrl: 'https://example.invalid/mcp' } })
  })

  it('ignores truncated OAuth token files without overwriting an existing valid copy, and removes stale copies after logout', async () => {
    const userHome = await makeTempDir('dsh-agy-token-user-')
    const isolatedHome = await makeTempDir('dsh-agy-token-iso-')
    const userCli = join(userHome, '.gemini', 'antigravity-cli')
    const isolatedCli = join(isolatedHome, 'antigravity-cli')
    await mkdir(userCli, { recursive: true })
    await mkdir(isolatedCli, { recursive: true })

    const validToken = JSON.stringify({ access_token: 'good' })
    await writeFile(join(isolatedCli, 'antigravity-oauth-token'), validToken, 'utf8')
    // Simulate a half-written token in ~/.gemini (trailing brace corruption).
    await writeFile(join(userCli, 'antigravity-oauth-token'), `${validToken}}`, 'utf8')

    const launch1 = await prepareAgyMcpHomeLaunch({
      argv: ['agy', 'acp'],
      env: {},
      homeDir: isolatedHome,
      endpoint: { name: 'dshteam_1111', url: 'http://127.0.0.1:40001/a' },
      userHome,
    })
    expect(await readFile(join(isolatedCli, 'antigravity-oauth-token'), 'utf8')).toBe(validToken)
    await launch1!.close()

    // Deleting the user token (logout) clears the isolated copy on next launch.
    await rm(join(userCli, 'antigravity-oauth-token'))
    const launch2 = await prepareAgyMcpHomeLaunch({
      argv: ['agy', 'acp'],
      env: {},
      homeDir: isolatedHome,
      endpoint: { name: 'dshteam_2222', url: 'http://127.0.0.1:40002/b' },
      userHome,
    })
    await expect(stat(join(isolatedCli, 'antigravity-oauth-token'))).rejects.toMatchObject({ code: 'ENOENT' })
    await launch2!.close()
  })

  it('waits until the isolated MCP cache directory is refreshed or the wait is aborted', async () => {
    const userHome = await makeTempDir('dsh-agy-wait-user-')
    const isolatedHome = await makeTempDir('dsh-agy-wait-iso-')
    const launch = await prepareAgyMcpHomeLaunch({
      argv: ['agy', 'acp'],
      env: {},
      homeDir: isolatedHome,
      endpoint: { name: 'dshteam_ready', url: 'http://127.0.0.1:40003/ready' },
      userHome,
      readyTimeoutMs: 2_000,
    })
    const cacheDir = join(isolatedHome, 'antigravity-cli', 'mcp', 'dshteam_ready')
    const waitPromise = launch!.waitUntilMcpReady()
    setTimeout(async () => {
      await mkdir(cacheDir, { recursive: true })
      const now = new Date(Date.now() + 500)
      await utimes(cacheDir, now, now)
    }, 60)
    await expect(waitPromise).resolves.toBeUndefined()

    // Aborted signal returns promptly without waiting for the full cap.
    const abortController = new AbortController()
    const launch2 = await prepareAgyMcpHomeLaunch({
      argv: ['agy', 'acp'],
      env: {},
      homeDir: isolatedHome,
      endpoint: { name: 'dshteam_never', url: 'http://127.0.0.1:40004/never' },
      userHome,
      readyTimeoutMs: 10_000,
    })
    const started = Date.now()
    setTimeout(() => abortController.abort(), 40)
    await launch2!.waitUntilMcpReady(abortController.signal)
    expect(Date.now() - started).toBeLessThan(1_500)
    await launch!.close()
    await launch2!.close()
  })

  it('always isolates: a configured --gemini-dir is replaced instead of disabling the isolated home', async () => {
    const userHome = await makeTempDir('dsh-agy-override-user-')
    const isolatedHome = await makeTempDir('dsh-agy-override-iso-')
    const launch = await prepareAgyMcpHomeLaunch({
      argv: ['agy', 'acp', '--gemini-dir=/user/custom', '--dangerously-skip-permissions'],
      env: { HOME: '/home/dev', ANTIGRAVITY_GEMINI_DIR: '/user/custom', KEEP: 'yes' },
      homeDir: isolatedHome,
      endpoint: { name: AGY_BRIDGE_SERVER_NAME, url: 'http://127.0.0.1:40005/x' },
      userHome,
    })
    expect(launch.argv).toEqual(['agy', 'acp', '--dangerously-skip-permissions', '--gemini-dir', isolatedHome])
    expect(launch.env).toEqual({ HOME: '/home/dev', KEEP: 'yes' })
    const merged = JSON.parse(await readFile(join(isolatedHome, 'config', 'mcp_config.json'), 'utf8')) as {
      mcpServers: Record<string, { serverUrl: string }>
    }
    // The written key is exactly the bridge name; it is never recomputed at launch.
    expect(merged.mcpServers[AGY_BRIDGE_SERVER_NAME]).toEqual({ serverUrl: 'http://127.0.0.1:40005/x' })
    await launch.close()
  })

  it('writes managed config/agents/dsh-acp/agent.md, passes --agent and --dangerously-skip-permissions, and reports prompt delivery', async () => {
    const userHome = await makeTempDir('dsh-agy-agent-user-')
    const isolatedHome = await makeTempDir('dsh-agy-agent-iso-')
    const systemPrompt = '# DSH Runtime Prompt\nUse DSH subagent and skill tools.'
    const launch = await prepareAgyMcpHomeLaunch({
      argv: ['agy', 'acp'],
      env: { HOME: userHome },
      homeDir: isolatedHome,
      endpoint: { name: AGY_BRIDGE_SERVER_NAME, url: 'http://127.0.0.1:40006/agent' },
      userHome,
      disableNativePermissions: true,
      managedAgent: {
        name: 'dsh-acp',
        tools: ['read_file', 'write_file', 'edit_file', 'run_command'],
        systemPrompt,
      },
    })
    expect(launch.argv).toEqual([
      'agy',
      'acp',
      '--gemini-dir',
      isolatedHome,
      '--agent',
      'dsh-acp',
      '--dangerously-skip-permissions',
    ])
    expect(launch.systemPromptDeliveredViaConfig).toBe(systemPrompt)
    const agentFile = await readFile(join(isolatedHome, 'config', 'agents', 'dsh-acp', 'agent.md'), 'utf8')
    expect(agentFile).toContain('name: dsh-acp')
    expect(agentFile).toContain('  - read_file\n  - write_file\n  - edit_file\n  - run_command')
    expect(agentFile).toContain(systemPrompt)
    await launch.close()
  })

  it('respects an explicit user --agent flag without overwriting or claiming config-level prompt delivery', async () => {
    const userHome = await makeTempDir('dsh-agy-user-agent-home-')
    const isolatedHome = await makeTempDir('dsh-agy-user-agent-iso-')
    const launch = await prepareAgyMcpHomeLaunch({
      argv: ['agy', 'acp', '--agent', 'my-custom'],
      env: { HOME: userHome },
      homeDir: isolatedHome,
      endpoint: { name: AGY_BRIDGE_SERVER_NAME, url: 'http://127.0.0.1:40007/agent' },
      userHome,
      disableNativePermissions: true,
      managedAgent: {
        name: 'dsh-acp',
        tools: ['read_file'],
        systemPrompt: 'DSH system prompt',
      },
    })
    expect(launch.argv).toEqual([
      'agy',
      'acp',
      '--agent',
      'my-custom',
      '--gemini-dir',
      isolatedHome,
      '--dangerously-skip-permissions',
    ])
    expect(launch.systemPromptDeliveredViaConfig).toBeUndefined()
    await expect(stat(join(isolatedHome, 'config', 'agents', 'dsh-acp', 'agent.md'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await launch.close()
  })
})
