/** One private customization workspace and policy endpoint per verified agy process. */
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  HOOK_DEADLINE_MS,
  HOOK_KEY_ENV,
  HOOK_SOCKET_ENV,
  HOOK_TIMEOUT_ENV,
  HOOK_UNAVAILABLE,
  isAgyHookInput,
  isAgyPostHookInput,
  readHookJson,
} from './agy-hook-wire.ts'
import type { AgyPostToolUseInput, AgyPreToolUseInput, AgyPreToolUseReply } from './agy-hook-wire.ts'

type AgyHookEvaluator = (input: AgyPreToolUseInput, signal: AbortSignal) => Promise<AgyPreToolUseReply>
type AgyPostHookHandler = (input: AgyPostToolUseInput, signal: AbortSignal) => Promise<void>

export interface AgyHookWorkspaceOptions {
  readonly matcher?: string
  readonly postToolUseMatcher?: string
  readonly deadlineMs?: number
  readonly onPostToolUse?: AgyPostHookHandler
}

export interface AgyHookLaunch {
  readonly argv: readonly string[]
  readonly env: Record<string, string>
  close(): Promise<void>
}

function shellQuote(path: string): string {
  return "'" + path.replaceAll("'", "'\\''") + "'"
}

export async function openAgyHookWorkspace(
  argv: readonly string[],
  env: Record<string, string>,
  evaluate: AgyHookEvaluator,
  options?: AgyHookWorkspaceOptions,
): Promise<AgyHookLaunch> {
  // Darwin's per-user TMPDIR can exceed its UNIX socket path limit. mkdtemp creates a private 0700 directory.
  const root = await mkdtemp('/tmp/dsh-agy-')
  const socketPath = join(root, 'policy.sock')
  const customizations = join(root, 'workspace')
  const key = randomBytes(32).toString('hex')
  const deadlineMs = options?.deadlineMs ?? HOOK_DEADLINE_MS
  const hookTimeoutSeconds = Math.max(12, Math.ceil(deadlineMs / 1_000) + 4)
  const lifetime = new AbortController()
  const evaluating = new Set<Promise<unknown>>()
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/' || req.headers.authorization !== 'Bearer ' + key) {
      res.writeHead(403).end()
      return
    }
    const client = new AbortController()
    res.once('close', () => client.abort())
    const signal = AbortSignal.any([lifetime.signal, client.signal, AbortSignal.timeout(deadlineMs)])
    const postToolUseEnabled = options?.onPostToolUse !== undefined || options?.postToolUseMatcher !== undefined
    let reply: AgyPreToolUseReply | Record<string, never> = HOOK_UNAVAILABLE
    try {
      const input = await readHookJson(req)
      if (postToolUseEnabled && isAgyPostHookInput(input) && !signal.aborted) {
        const accepted = Promise.resolve().then(() => options?.onPostToolUse?.(input, signal))
        evaluating.add(accepted)
        try {
          await accepted
        } finally {
          evaluating.delete(accepted)
        }
        reply = {}
      } else if (isAgyHookInput(input) && !signal.aborted) {
        const accepted = Promise.resolve().then(() => evaluate(input, signal))
        evaluating.add(accepted)
        try {
          reply = await accepted
        } finally {
          evaluating.delete(accepted)
        }
      }
    } catch {
      // Keep the command denied when the policy result is unknown.
    }
    if (!signal.aborted) res.end(JSON.stringify(reply))
  })
  server.requestTimeout = deadlineMs
  server.headersTimeout = Math.min(deadlineMs, 30_000)
  let closing: Promise<void> | undefined
  function close() {
    return (closing ??= (async () => {
      lifetime.abort()
      if (server.listening) {
        const stopped = new Promise<void>((resolve) => server.close(() => resolve()))
        server.closeAllConnections()
        await stopped
      }
      await Promise.allSettled(evaluating)
      await rm(root, { recursive: true, force: true })
    })())
  }
  try {
    await mkdir(join(customizations, '.agents'), { recursive: true, mode: 0o700 })
    const hookClient = fileURLToPath(new URL('./agy-hook-client.js', import.meta.url))
    const command = '/usr/bin/env ELECTRON_RUN_AS_NODE=1 ' + shellQuote(process.execPath) + ' ' + shellQuote(hookClient)
    const hooks: Record<string, unknown> = {
      dshAcpAdapterPolicy: {
        enabled: true,
        PreToolUse: [
          {
            matcher: options?.matcher ?? '^run_command$',
            hooks: [{ type: 'command', command, timeout: hookTimeoutSeconds }],
          },
        ],
        ...(options?.postToolUseMatcher === undefined
          ? {}
          : {
              PostToolUse: [
                {
                  matcher: options.postToolUseMatcher,
                  hooks: [{ type: 'command', command, timeout: 10 }],
                },
              ],
            }),
      },
    }
    await writeFile(join(customizations, '.agents', 'hooks.json'), JSON.stringify(hooks), { mode: 0o600, flag: 'wx' })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(socketPath, () => {
        server.off('error', reject)
        resolve()
      })
    })
    await chmod(socketPath, 0o600)
    return {
      argv: [...argv, '--add-dir', customizations],
      env: {
        ...env,
        [HOOK_SOCKET_ENV]: socketPath,
        [HOOK_KEY_ENV]: key,
        ...(deadlineMs === HOOK_DEADLINE_MS ? {} : { [HOOK_TIMEOUT_ENV]: String(deadlineMs) }),
      },
      close,
    }
  } catch (error) {
    await close()
    throw error
  }
}
