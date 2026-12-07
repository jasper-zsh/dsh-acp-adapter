/** Isolated persistent `--gemini-dir` workspace for Antigravity config-delivered MCP bridges. */
/// <reference types="node" />
import { randomBytes, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const AGY_APP_DATA_DIR = 'antigravity-cli'
const TOKEN_FILENAME = 'antigravity-oauth-token'
const MAX_SYNC_FILE_BYTES = 1024 * 1024
const MCP_READY_POLL_INTERVAL_MS = 50
const DEFAULT_MCP_READY_TIMEOUT_MS = 5_000

const USER_SKILL_DIRS: ReadonlyArray<readonly string[]> = [
  ['config', 'skills'],
  ['skills'],
  [AGY_APP_DATA_DIR, 'skills'],
]

const USER_LINKED_FILES: ReadonlyArray<readonly string[]> = [
  ['AGENTS.md'],
  ['GEMINI.md'],
  ['config', 'skills.json'],
  ['config', 'hooks.json'],
]

const USER_COPIED_FILES: ReadonlyArray<readonly string[]> = [
  ['config', 'config.json'],
  [AGY_APP_DATA_DIR, 'settings.json'],
  [AGY_APP_DATA_DIR, 'installation_id'],
]

export interface AgyMcpEndpoint {
  readonly name: string
  readonly url: string
}

export interface AgyManagedAgentOptions {
  readonly name: string
  readonly tools: readonly string[]
  readonly systemPrompt?: string
}

export interface AgyMcpHomeLaunch {
  readonly argv: readonly string[]
  readonly env: Record<string, string>
  readonly mcpDeliveredViaConfig: true
  readonly systemPromptDeliveredViaConfig?: string
  waitUntilMcpReady(signal?: AbortSignal): Promise<void>
  close(): Promise<void>
}

export interface PrepareAgyMcpHomeOptions {
  readonly argv: readonly string[]
  readonly env: Record<string, string>
  readonly homeDir: string
  readonly endpoint: AgyMcpEndpoint
  /** Optional DSH-managed custom agent written into `config/agents/<name>/agent.md`. */
  readonly managedAgent?: AgyManagedAgentOptions
  /** When true (DSH PreToolUse hook owns permissions), pass `--dangerously-skip-permissions`. */
  readonly disableNativePermissions?: boolean
  /** Override user home directory (defaults to HOME/USERPROFILE/os.homedir()). */
  readonly userHome?: string
  /** Override platform for testing symlink vs copy behavior. */
  readonly platform?: NodeJS.Platform
  /** Override readiness polling cap in milliseconds. */
  readonly readyTimeoutMs?: number
}

function isMissingError(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? (error as NodeJS.ErrnoException).code : undefined
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resolveUserHome(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    const profile = env.USERPROFILE ?? process.env.USERPROFILE
    if (profile) return profile
    const drive = env.HOMEDRIVE ?? process.env.HOMEDRIVE
    const homePath = env.HOMEPATH ?? process.env.HOMEPATH
    if (drive && homePath) return `${drive}${homePath}`
    return homedir()
  }
  return env.HOME ?? process.env.HOME ?? homedir()
}

/** Preferred Antigravity MCP server name for the session bridge. */
export const AGY_BRIDGE_SERVER_NAME = 'dsh'
const AGY_GEMINI_DIR_ENV = 'ANTIGRAVITY_GEMINI_DIR'
const SHORT_NAME_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'

/**
 * Bridge server names, shortest first, tried in order against the servers the user
 * already defines. Lowercase letters and digits only: the name is spliced into
 * every declared tool name.
 */
export const AGY_BRIDGE_SERVER_NAME_CANDIDATES: readonly string[] = [
  AGY_BRIDGE_SERVER_NAME,
  'ds',
  // `d0`…`d9`, `da`…`dz`, without the `ds` listed above.
  ...[...SHORT_NAME_ALPHABET].filter((suffix) => suffix !== 's').map((suffix) => `d${suffix}`),
  ...[...SHORT_NAME_ALPHABET],
]

function hasExplicitAgentFlag(argv: readonly string[]): boolean {
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (arg === '--') break
    if (arg === '--agent' || arg.startsWith('--agent=')) return true
  }
  return false
}

function hasDangerouslySkipPermissionsFlag(argv: readonly string[]): boolean {
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (arg === '--') break
    if (arg === '--dangerously-skip-permissions') return true
  }
  return false
}

function formatManagedAgentMarkdown(agent: AgyManagedAgentOptions): string {
  const toolLines = agent.tools.map((tool) => `  - ${tool}`).join('\n')
  const body = (agent.systemPrompt ?? '').trim()
  return [
    '---',
    `name: ${agent.name}`,
    'description: DSH-managed Antigravity primary agent.',
    'mainAgent: true',
    'subagent: false',
    'tools:',
    toolLines,
    '---',
    ...(body.length > 0 ? [body] : []),
    '',
  ].join('\n')
}

async function writeManagedAgentDefinition(
  isolatedHomeDir: string,
  agent: AgyManagedAgentOptions,
  platform: NodeJS.Platform,
): Promise<void> {
  const agentDir = join(isolatedHomeDir, 'config', 'agents', agent.name)
  await ensureDirectoryPrivate(agentDir, platform)
  await writeFileAtomically(join(agentDir, 'agent.md'), formatManagedAgentMarkdown(agent), 0o600)
}

function isGeminiDirFlag(arg: string): boolean {
  const normalized = arg.replaceAll('_', '-')
  return (
    normalized === '--gemini-dir' ||
    normalized === '-gemini-dir' ||
    normalized.startsWith('--gemini-dir=') ||
    normalized.startsWith('-gemini-dir=')
  )
}

/**
 * Remove a configured Antigravity config root. The bridge always owns an isolated
 * `--gemini-dir`; a user-supplied one is replaced rather than shared, because the
 * session's MCP connection is written into that directory.
 */
export function withoutAgyGeminiDir(argv: readonly string[]): readonly string[] {
  const result: string[] = []
  let skipValue = false
  for (const [index, arg] of argv.entries()) {
    // After `--` every argument is positional and cannot configure the CLI.
    if (arg === '--') return [...result, ...argv.slice(index)]
    if (skipValue) {
      skipValue = false
      continue
    }
    if (isGeminiDirFlag(arg)) {
      if (!arg.includes('=')) skipValue = true
      continue
    }
    result.push(arg)
  }
  return result
}

/** A copy of the environment without a configured Antigravity config root. */
export function agyEnvWithoutGeminiDir(env: Readonly<Record<string, string>>): Record<string, string> {
  const result: Record<string, string> = { ...env }
  delete result[AGY_GEMINI_DIR_ENV]
  return result
}

/**
 * Name the session bridge so Antigravity's declared tool names stay short:
 * `mcp_<server>_<tool>` must fit 64 characters. The configuration file is written
 * by this adapter from the same server list, so the first candidate the user does
 * not define is known to be free. Only an unreadable user configuration hides
 * possible conflicts; that case keeps a short random suffix.
 */
export async function resolveAgyMcpServerName(options: {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly userHome?: string
  readonly platform?: NodeJS.Platform
}): Promise<string> {
  const platform = options.platform ?? process.platform
  const userHome = options.userHome ?? resolveUserHome(options.env ?? process.env, platform)
  const state = await readUserMcpConfigState(join(userHome, '.gemini'))
  const taken = state.config.mcpServers
  // An unreadable configuration may hide a conflict.
  if (!state.valid) return `${AGY_BRIDGE_SERVER_NAME}_${randomBytes(3).toString('hex')}`
  const defined = isPlainRecord(taken) ? taken : {}
  return (
    AGY_BRIDGE_SERVER_NAME_CANDIDATES.find((name) => !Object.hasOwn(defined, name)) ??
    `${AGY_BRIDGE_SERVER_NAME}_${randomBytes(3).toString('hex')}`
  )
}

async function writeFileAtomically(filePath: string, data: string | Buffer, mode = 0o600): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
  const tempPath = `${filePath}.${process.pid}-${randomUUID()}.tmp`
  try {
    await writeFile(tempPath, data, { mode, flag: 'wx' })
    await rename(tempPath, filePath)
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined)
    throw error
  }
}

async function readBoundedFile(filePath: string): Promise<Buffer | null> {
  try {
    const info = await stat(filePath)
    if (!info.isFile() || info.size > MAX_SYNC_FILE_BYTES) return null
    return await readFile(filePath)
  } catch (error) {
    if (isMissingError(error)) return null
    return null
  }
}

async function linkOrSyncEntry(
  linkPath: string,
  targetPath: string,
  kind: 'dir' | 'file',
  platform: NodeJS.Platform,
): Promise<void> {
  const targetInfo = await stat(targetPath).catch(() => null)
  const targetExists = targetInfo !== null && (kind === 'dir' ? targetInfo.isDirectory() : targetInfo.isFile())
  if (kind === 'file' && platform === 'win32') {
    if (!targetExists) {
      await rm(linkPath, { force: true }).catch(() => undefined)
      return
    }
    const bytes = await readBoundedFile(targetPath)
    if (bytes !== null) await writeFileAtomically(linkPath, bytes, 0o600)
    return
  }

  const existing = await lstat(linkPath).catch(() => null)
  if (existing?.isSymbolicLink()) {
    const resolvedTarget = await readlink(linkPath)
      .then((value) => resolve(dirname(linkPath), value))
      .catch(() => undefined)
    const same =
      resolvedTarget !== undefined &&
      (platform === 'win32'
        ? resolvedTarget.toLowerCase() === resolve(targetPath).toLowerCase()
        : resolvedTarget === resolve(targetPath))
    if (targetExists && same) return
    // Remove stale or dangling symlinks so agy mkdir/stat never fails on them.
    await unlink(linkPath).catch(() => undefined)
  } else if (existing !== null) {
    if (!targetExists) return
    if (kind === 'dir' && existing.isDirectory()) {
      // Only replace an empty placeholder directory created by agy.
      await rmdir(linkPath).catch(() => undefined)
      if ((await lstat(linkPath).catch(() => null)) !== null) return
    } else if (kind === 'file' && existing.isFile() && existing.size === 0) {
      await unlink(linkPath).catch(() => undefined)
    } else {
      return
    }
  }
  if (!targetExists) return
  await mkdir(dirname(linkPath), { recursive: true, mode: 0o700 })
  await symlink(targetPath, linkPath, kind === 'dir' ? (platform === 'win32' ? 'junction' : 'dir') : 'file').catch(
    () => undefined,
  )
}

async function syncCopiedUserFile(sourcePath: string, destinationPath: string): Promise<void> {
  const bytes = await readBoundedFile(sourcePath)
  if (bytes === null) {
    // Only remove a stale copy when the source file itself is absent.
    const sourceMissing = await stat(sourcePath).then(
      () => false,
      (error: unknown) => isMissingError(error),
    )
    if (sourceMissing) await rm(destinationPath, { force: true }).catch(() => undefined)
    return
  }
  const existing = await readBoundedFile(destinationPath)
  if (existing !== null && existing.equals(bytes)) return
  await writeFileAtomically(destinationPath, bytes, 0o600)
}

/**
 * Copy `~/.gemini/antigravity-cli/antigravity-oauth-token` when present as complete JSON.
 * Never symlink: `agy` rewrites the file in place on refresh, and a symlink would allow
 * concurrent sessions to corrupt `~/.gemini` or undo a logout/account switch.
 */
async function syncFileTokenCopy(userGeminiDir: string, isolatedHomeDir: string): Promise<void> {
  const sourcePath = join(userGeminiDir, AGY_APP_DATA_DIR, TOKEN_FILENAME)
  const destinationPath = join(isolatedHomeDir, AGY_APP_DATA_DIR, TOKEN_FILENAME)
  const bytes = await readBoundedFile(sourcePath)
  if (bytes === null) {
    const sourceMissing = await stat(sourcePath).then(
      () => false,
      (error: unknown) => isMissingError(error),
    )
    if (sourceMissing) await rm(destinationPath, { force: true }).catch(() => undefined)
    return
  }
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'))
    if (!isPlainRecord(parsed)) return
  } catch {
    // Source may be mid-rewrite; leave any existing valid copy untouched.
    return
  }
  const existing = await readBoundedFile(destinationPath)
  if (existing !== null && existing.equals(bytes)) {
    await chmod(destinationPath, 0o600).catch(() => undefined)
    return
  }
  await writeFileAtomically(destinationPath, bytes, 0o600)
}

interface UserMcpConfigState {
  readonly config: Record<string, unknown>
  /** False when a present user configuration could not be parsed. */
  readonly valid: boolean
}

async function readUserMcpConfigState(userGeminiDir: string): Promise<UserMcpConfigState> {
  const bytes = await readBoundedFile(join(userGeminiDir, 'config', 'mcp_config.json'))
  if (bytes === null || bytes.length === 0) return { config: {}, valid: true }
  try {
    const parsed: unknown = JSON.parse(bytes.toString('utf8'))
    return { config: isPlainRecord(parsed) ? parsed : {}, valid: true }
  } catch {
    return { config: {}, valid: false }
  }
}

async function readUserMcpConfig(userGeminiDir: string): Promise<Record<string, unknown>> {
  return (await readUserMcpConfigState(userGeminiDir)).config
}

async function writeMergedMcpConfig(
  isolatedHomeDir: string,
  userConfig: Record<string, unknown>,
  endpoint: AgyMcpEndpoint | undefined,
): Promise<void> {
  const baseServers = isPlainRecord(userConfig.mcpServers) ? { ...userConfig.mcpServers } : {}
  const nextServers: Record<string, unknown> = { ...baseServers }
  if (endpoint !== undefined) {
    nextServers[endpoint.name] = { serverUrl: endpoint.url }
  }
  const payload: Record<string, unknown> = {
    ...userConfig,
    mcpServers: nextServers,
  }
  await writeFileAtomically(join(isolatedHomeDir, 'config', 'mcp_config.json'), JSON.stringify(payload, null, 2), 0o600)
}

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  await new Promise<void>((resolveSleep) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolveSleep()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolveSleep()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function ensureDirectoryPrivate(dirPath: string, platform: NodeJS.Platform): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 })
  if (platform !== 'win32') await chmod(dirPath, 0o700).catch(() => undefined)
}

/**
 * Prepare a persistent isolated `--gemini-dir` containing the session's local HTTP MCP
 * bridge in `config/mcp_config.json`, while preserving the user's `~/.gemini` skills,
 * rules, settings, installation id and (when file-backed) OAuth token copy.
 */
export async function prepareAgyMcpHomeLaunch(options: PrepareAgyMcpHomeOptions): Promise<AgyMcpHomeLaunch> {
  const { homeDir, endpoint } = options
  // A configured `--gemini-dir` / `ANTIGRAVITY_GEMINI_DIR` is never shared: the
  // session bridge is written into the directory agy is pointed at.
  const argv = withoutAgyGeminiDir(options.argv)
  const env = agyEnvWithoutGeminiDir(options.env)

  const platform = options.platform ?? process.platform
  const userHome = options.userHome ?? resolveUserHome(env, platform)
  const userGeminiDir = join(userHome, '.gemini')
  const isolatedHomeDir = resolve(homeDir)
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_MCP_READY_TIMEOUT_MS

  await ensureDirectoryPrivate(isolatedHomeDir, platform)
  await ensureDirectoryPrivate(join(isolatedHomeDir, 'config'), platform)
  await ensureDirectoryPrivate(join(isolatedHomeDir, AGY_APP_DATA_DIR), platform)

  // Mark migration complete so fresh isolated dirs skip legacy migration warnings.
  const migratedPath = join(isolatedHomeDir, 'config', '.migrated')
  await copyFile(join(userGeminiDir, 'config', '.migrated'), migratedPath, constants.COPYFILE_EXCL).catch(async () => {
    await writeFile(migratedPath, '', { mode: 0o600, flag: 'wx' }).catch(() => undefined)
  })

  for (const segments of USER_SKILL_DIRS) {
    await linkOrSyncEntry(join(isolatedHomeDir, ...segments), join(userGeminiDir, ...segments), 'dir', platform).catch(
      () => undefined,
    )
  }
  for (const segments of USER_LINKED_FILES) {
    await linkOrSyncEntry(join(isolatedHomeDir, ...segments), join(userGeminiDir, ...segments), 'file', platform).catch(
      () => undefined,
    )
  }
  for (const segments of USER_COPIED_FILES) {
    await syncCopiedUserFile(join(userGeminiDir, ...segments), join(isolatedHomeDir, ...segments)).catch(
      () => undefined,
    )
  }
  await syncFileTokenCopy(userGeminiDir, isolatedHomeDir).catch(() => undefined)

  const userMcpConfig = await readUserMcpConfig(userGeminiDir)
  await writeMergedMcpConfig(isolatedHomeDir, userMcpConfig, endpoint)

  const launchArgv = [...argv, '--gemini-dir', isolatedHomeDir]
  let systemPromptDeliveredViaConfig: string | undefined
  if (options.managedAgent !== undefined && !hasExplicitAgentFlag(argv)) {
    await writeManagedAgentDefinition(isolatedHomeDir, options.managedAgent, platform)
    launchArgv.push('--agent', options.managedAgent.name)
    if (options.managedAgent.systemPrompt !== undefined) {
      systemPromptDeliveredViaConfig = options.managedAgent.systemPrompt
    }
  }
  if (options.disableNativePermissions === true && !hasDangerouslySkipPermissionsFlag(launchArgv)) {
    launchArgv.push('--dangerously-skip-permissions')
  }

  const spawnedAt = Date.now()
  const serverCacheDir = join(isolatedHomeDir, AGY_APP_DATA_DIR, 'mcp', endpoint.name)

  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    closing ??= (async () => {
      // Remove the ephemeral localhost bridge entry while preserving user servers cleanly.
      const latestUserConfig = await readUserMcpConfig(userGeminiDir)
      await writeMergedMcpConfig(isolatedHomeDir, latestUserConfig, undefined).catch(() => undefined)
    })()
    return closing
  }

  const waitUntilMcpReady = async (signal?: AbortSignal): Promise<void> => {
    const deadline = Date.now() + readyTimeoutMs
    while (Date.now() < deadline) {
      if (signal?.aborted) return
      const info = await stat(serverCacheDir).catch(() => null)
      if (info !== null && info.isDirectory() && info.mtimeMs >= spawnedAt) return
      const remaining = deadline - Date.now()
      if (remaining <= 0) return
      await sleepAbortable(Math.min(MCP_READY_POLL_INTERVAL_MS, remaining), signal)
    }
  }

  return {
    argv: launchArgv,
    env,
    mcpDeliveredViaConfig: true,
    ...(systemPromptDeliveredViaConfig === undefined ? {} : { systemPromptDeliveredViaConfig }),
    waitUntilMcpReady,
    close,
  }
}
