/** Google PreToolUse/PostToolUse command. Forward only the tool facts, never the user's prompt or transcript. */
import { request } from 'node:http'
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

function resolveTimeoutMs(): number {
  const raw = process.env[HOOK_TIMEOUT_ENV]
  const parsed = raw === undefined ? Number.NaN : Number(raw)
  return Number.isFinite(parsed) && parsed >= 1_000 ? parsed : HOOK_DEADLINE_MS
}

async function postFacts(socketPath: string, key: string, facts: unknown, timeoutMs: number): Promise<unknown> {
  return await new Promise<unknown>((resolve, reject) => {
    const req = request(
      {
        socketPath,
        method: 'POST',
        path: '/',
        headers: { authorization: 'Bearer ' + key },
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume()
          resolve(null)
          return
        }
        readHookJson(res).then(resolve, reject)
      },
    )
    req.once('error', reject)
    req.end(JSON.stringify(facts))
  })
}

async function decision(): Promise<Record<string, unknown>> {
  const socketPath = process.env[HOOK_SOCKET_ENV]
  const key = process.env[HOOK_KEY_ENV]
  if (!socketPath || !key) return HOOK_UNAVAILABLE
  const input = (await readHookJson(process.stdin)) as {
    hookEventName?: string
    conversationId?: unknown
    cwd?: unknown
    error?: unknown
    toolCall?: { id?: unknown; name?: unknown; args?: unknown }
  } | null
  const timeoutMs = resolveTimeoutMs()
  if (input?.hookEventName === 'PostToolUse') {
    const facts = {
      hookEventName: 'PostToolUse' as const,
      sessionId: input.conversationId,
      cwd: input.cwd,
      ...(typeof input.toolCall?.id === 'string' ? { toolCallId: input.toolCall.id } : {}),
      toolName: input.toolCall?.name,
      ...(typeof input.error === 'string' ? { error: input.error } : {}),
    }
    if (!isAgyPostHookInput(facts)) return HOOK_UNAVAILABLE
    const reply = await postFacts(socketPath, key, facts, Math.min(timeoutMs, HOOK_DEADLINE_MS))
    if (typeof reply === 'object' && reply !== null && !('decision' in reply)) return {}
    return HOOK_UNAVAILABLE
  }
  if (input?.hookEventName !== 'PreToolUse') return HOOK_UNAVAILABLE
  const facts = {
    sessionId: input.conversationId,
    cwd: input.cwd,
    ...(typeof input.toolCall?.id === 'string' ? { toolCallId: input.toolCall.id } : {}),
    toolName: input.toolCall?.name,
    args: input.toolCall?.args,
  }
  if (!isAgyHookInput(facts)) return HOOK_UNAVAILABLE

  const reply = await postFacts(socketPath, key, facts, timeoutMs)
  if (typeof reply === 'object' && reply !== null && 'decision' in reply) {
    if (reply.decision === 'deny' && 'reason' in reply && typeof reply.reason === 'string') {
      return { decision: 'deny', reason: reply.reason }
    }
    // Google's "allow" delegates to the next hook or its normal policy. It is distinct from "auto_approve".
    if (reply.decision === 'delegate') {
      const overwrite =
        'overwrite' in reply &&
        typeof reply.overwrite === 'object' &&
        reply.overwrite !== null &&
        !Array.isArray(reply.overwrite)
          ? (reply.overwrite as Record<string, unknown>)
          : undefined
      return overwrite === undefined ? { decision: 'allow' } : { decision: 'allow', overwrite }
    }
  }
  return HOOK_UNAVAILABLE
}

process.stdout.write(JSON.stringify(await decision().catch(() => HOOK_UNAVAILABLE)) + '\n')
