/**
 * DSH plugin: repair DeepSeek V4.1 Flash responses that write their planned
 * tool call as DeepSeek's native DSML markup inside the reasoning text instead
 * of emitting real tool-call blocks.
 *
 * Effective API: the `llm/stream` waterfall wraps one model call. This bridge
 * streams normal chunks through unchanged, holding only text from the first
 * DSML marker onwards, and after the terminal chunk turns a trailing DSML
 * "calls" block into real `tool-call` chunks + a `tool-calls` finish reason.
 * If the markup looks like a tool call but cannot be parsed, the finish is
 * downgraded to a retryable EMPTY_RESPONSE error so DSH's llm-retry policy
 * re-issues the request. DeepSeek V4.1 Flash on OpenCode Go can also stop
 * after emitting only reasoning. Send that through the same retry policy.
 */

export const name = 'dsml-tool-repair'
export const inject = ['llm']

import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Diagnostics live outside the module directory: the module may be a symlinked
// package inside a git checkout, and state files must not pollute it.
const PLUGIN_DIR = join(homedir(), '.dsh', 'diagnostics', 'dsml-tool-repair')
const STATE_FILE = join(PLUGIN_DIR, 'state.json')
const REPAIR_LOG = join(PLUGIN_DIR, 'repair.log')

function recordLoaded(stage) {
  try {
    mkdirSync(PLUGIN_DIR, { recursive: true })
    writeFileSync(STATE_FILE, JSON.stringify({ stage, loadedAt: new Date().toISOString(), pid: process.pid }) + '\n')
  } catch { /* diagnostics only */ }
}

recordLoaded('imported')

function recordRepair(entry) {
  try {
    mkdirSync(PLUGIN_DIR, { recursive: true })
    appendFileSync(REPAIR_LOG, JSON.stringify(entry) + '\n')
  } catch { /* diagnostics only */ }
}

const BAR = '\uFF5C'
const OPEN = '<' + BAR + 'DSML' + BAR
const CALLS_OPEN_RE = new RegExp('<' + BAR + 'DSML' + BAR + '\\s*calls>')
const CALLS_CLOSE_RE = new RegExp('</' + BAR + 'DSML' + BAR + '\\s*calls>')
const INVOKE_OPEN_RE = new RegExp('<' + BAR + 'DSML' + BAR + '\\s*invoke\\s+name="([^"]+)"\\s*>', 'g')
const INVOKE_BLOCK_RE = new RegExp('<' + BAR + 'DSML' + BAR + '\\s*invoke\\s+name="([^"]+)"\\s*>([\\s\\S]*?)</' + BAR + 'DSML' + BAR + '\\s*invoke>', 'g')
const PARAM_RE = new RegExp('<' + BAR + 'DSML' + BAR + '\\s*parameter\\s+name="([^"]+)"([^>]*)>([\\s\\S]*?)</' + BAR + 'DSML' + BAR + '\\s*parameter>', 'g')
const TAIL_LEN = 16

function newId() {
  return 'call_' + globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 24)
}

const CALLS_TAIL_RE = new RegExp('^<' + BAR + 'DSML' + BAR + '\\s*calls>([\\s\\S]*)</' + BAR + 'DSML' + BAR + '\\s*calls>$')

/** Parse a trailing DSML calls block. Returns null when `text` does not end with one. */
function parseDsmlCalls(text) {
  const open = CALLS_OPEN_RE.exec(text)
  if (!open) return null
  const start = open.index
  const tail = text.slice(start).trim()
  const bodyMatch = CALLS_TAIL_RE.exec(tail)
  if (!bodyMatch) return null
  const body = bodyMatch[1]
  const calls = []
  let invokes = 0
  let match
  INVOKE_BLOCK_RE.lastIndex = 0
  while ((match = INVOKE_BLOCK_RE.exec(body)) !== null) {
    invokes++
    const callName = match[1]
    const inner = match[2]
    const args = {}
    let param
    PARAM_RE.lastIndex = 0
    while ((param = PARAM_RE.exec(inner)) !== null) {
      const paramName = param[1]
      const attrs = param[2] || ''
      const rawValue = param[3]
      if (/\bstring="true"/.test(attrs)) args[paramName] = rawValue
      else {
        try { args[paramName] = JSON.parse(rawValue) } catch { args[paramName] = rawValue }
      }
    }
    calls.push({ name: callName, arguments: JSON.stringify(args) })
  }
  if (invokes === 0 || calls.length === 0) return null
  // Reject junk mixed with invokes rather than guessing: the remaining body
  // must be exactly those invoke blocks and whitespace.
  const stripped = body.replace(INVOKE_BLOCK_RE, '').trim()
  if (stripped !== '') return null
  return { cleanText: text.slice(0, start).replace(/\s+$/, ''), calls }
}

/** Whether a suffix begins a DSML calls block, even if malformed. */
function looksLikeDsmlCalls(text) {
  const open = CALLS_OPEN_RE.exec(text)
  if (!open) return false
  const tail = text.slice(open.index).trim()
  return CALLS_TAIL_RE.test(tail)
}

function flushDelta(chunks, index, text) {
  if (text.length > 0) chunks.push({ type: 'reasoning-delta', index, text })
}

/**
 * Transform one raw chunk stream. Streams non-DSML chunks immediately; only a
 * reasoning block that reaches a DSML marker is held until the terminal chunk.
 */
async function* repairStream(ctx, options, next) {
  const states = new Map()
  const heldEnds = new Map()
  let pendingUsage
  let pendingFinish
  let toolCallSeen = false
  let reasoningSeen = false
  let visibleTextSeen = false
  let maxIndex = -1

  const stateFor = (index) => {
    let st = states.get(index)
    if (!st) {
      st = { unemitted: '', holding: false, held: '', emittedLength: 0, blockEnd: undefined }
      states.set(index, st)
    }
    return st
  }

  function* flushNormal(st) {
    let rem = st.holding ? st.held : st.unemitted
    if (st.holding) st.held = ''
    else st.unemitted = ''
    if (rem.length > 0) {
      yield { type: 'reasoning-delta', index: st.index, text: rem }
      st.emittedLength += rem.length
    }
  }

  const releaseHeldAll = function* () {
    for (const st of states.values()) {
      if (!st.holding) continue
      yield* flushNormal(st)
      const end = st.blockEnd || (st.fullText !== undefined ? {
        type: 'block-end',
        index: st.index,
        block: { type: 'reasoning', text: st.fullText },
      } : undefined)
      st.blockEnd = undefined
      st.holding = false
      if (end) yield end
    }
  }

  for await (const chunk of next()) {
    if (typeof chunk.index === 'number' && chunk.index > maxIndex) maxIndex = chunk.index

    // A provider can supply output through deltas, a finalized block, or both.
    const block = chunk.type === 'block-end' ? chunk.block : undefined
    if (chunk.type === 'tool-call-delta' || block?.type === 'tool-call') toolCallSeen = true
    if ((chunk.type === 'text-delta' && chunk.text.trim()) ||
      (block?.type === 'text' && block.text.trim())) visibleTextSeen = true
    if ((chunk.type === 'reasoning-delta' && chunk.text.trim()) ||
      (block?.type === 'reasoning' && block.text.trim())) reasoningSeen = true

    if (chunk.type === 'block-start') {
      if (chunk.blockType === 'reasoning') {
        const st = stateFor(chunk.index)
        st.index = chunk.index
        st.fullText = ''
      } else {
        yield* releaseHeldAll()
      }
      yield chunk
      continue
    }

    if (chunk.type === 'reasoning-delta') {
      const st = stateFor(chunk.index)
      st.index = chunk.index
      st.fullText = (st.fullText ?? '') + chunk.text
      if (st.holding) {
        st.held += chunk.text
        continue
      }
      st.unemitted += chunk.text
      const marker = st.unemitted.indexOf(OPEN)
      if (marker >= 0) {
        const prefix = st.unemitted.slice(0, marker)
        if (prefix.length > 0) {
          yield { type: 'reasoning-delta', index: chunk.index, text: prefix }
          st.emittedLength += prefix.length
        }
        st.held = st.unemitted.slice(marker)
        st.unemitted = ''
        st.holding = true
      } else if (st.unemitted.length > TAIL_LEN) {
        const emit = st.unemitted.slice(0, st.unemitted.length - TAIL_LEN)
        st.unemitted = st.unemitted.slice(-TAIL_LEN)
        yield { type: 'reasoning-delta', index: chunk.index, text: emit }
        st.emittedLength += emit.length
      }
      continue
    }

    if (chunk.type === 'block-end') {
      const st = chunk.block?.type === 'reasoning' ? states.get(chunk.index) : undefined
      if (st && st.blockEnd === undefined) {
        st.blockEnd = chunk
        st.fullText = chunk.block.text
        if (!st.holding) {
          // No DSML marker reached this block: flush the small look-behind tail.
          if (st.unemitted.length > 0) {
            const tail = st.unemitted
            st.unemitted = ''
            yield { type: 'reasoning-delta', index: chunk.index, text: tail }
            st.emittedLength += tail.length
          }
          yield chunk
          st.blockEnd = undefined
        }
        continue
      }
      yield chunk
      continue
    }

    if (chunk.type === 'tool-call-delta' || chunk.type === 'text-delta') {
      yield* releaseHeldAll()
      yield chunk
      continue
    }

    if (chunk.type === 'usage') {
      pendingUsage = chunk
      continue
    }

    if (chunk.type === 'finish') {
      pendingFinish = chunk
      continue
    }

    yield chunk
  }

  // Terminal settlement.
  const finishReason = pendingFinish?.reason ?? { kind: 'stop' }
  const heldStates = [...states.values()].filter(st => st.holding)
  if (finishReason.kind === 'stop' && !toolCallSeen && heldStates.length === 1) {
    const st = heldStates[0]
    const fullText = st.fullText ?? st.held
    const parsed = parseDsmlCalls(fullText)
    if (parsed) {
      const remaining = parsed.cleanText.slice(Math.min(st.emittedLength, parsed.cleanText.length))
      if (remaining.length > 0) {
        yield { type: 'reasoning-delta', index: st.index, text: remaining }
      }
      const endBlock = st.blockEnd
      if (endBlock) {
        yield { type: 'block-end', index: st.index, block: { type: 'reasoning', text: parsed.cleanText } }
      }
      st.holding = false
      st.blockEnd = undefined
      if (typeof ctx?.logger?.info === 'function') {
        ctx.logger.info('[dsml-tool-repair] repaired %d DSML tool call(s) from reasoning for %s/%s',
          parsed.calls.length, options?.provider ?? '?', options?.model ?? '?')
      }
      recordRepair({
        time: new Date().toISOString(),
        provider: options?.provider,
        model: options?.model,
        calls: parsed.calls.length,
        names: parsed.calls.map(c => c.name),
      })
      for (const call of parsed.calls) {
        const index = ++maxIndex
        const id = newId()
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index, id, name: call.name, argumentsDelta: call.arguments }
        yield { type: 'block-end', index, block: { type: 'tool-call', id, name: call.name, arguments: call.arguments } }
      }
      if (pendingUsage) yield pendingUsage
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (looksLikeDsmlCalls(fullText)) {
      // A tool-call-shaped DSML block that cannot be parsed: let the built-in
      // llm-retry policy re-issue the call instead of silently completing.
      const remaining = st.held
      if (remaining.length > 0) yield { type: 'reasoning-delta', index: st.index, text: remaining }
      if (st.blockEnd) yield st.blockEnd
      st.holding = false
      st.blockEnd = undefined
      if (typeof ctx?.logger?.warn === 'function') {
        ctx.logger.warn('[dsml-tool-repair] malformed DSML tool call in reasoning for %s/%s; retrying',
          options?.provider ?? '?', options?.model ?? '?')
      }
      if (pendingUsage) yield pendingUsage
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: 'model wrote a DSML tool call in reasoning instead of a tool call block', code: 'EMPTY_RESPONSE' },
        },
      }
      return
    }
  }

  yield* releaseHeldAll()
  if (pendingUsage) yield pendingUsage

  // Use the harness request-retry path so completed tools stay in the prior step.
  if (pendingFinish?.reason.kind === 'stop' && reasoningSeen && !visibleTextSeen && !toolCallSeen &&
    options?.provider === 'opencode-go' && options?.model === 'opencode-go/deepseek-v4.1-flash') {
    recordRepair({
      time: new Date().toISOString(),
      provider: options.provider,
      model: options.model,
      action: 'empty-response',
    })
    yield {
      type: 'finish',
      reason: {
        kind: 'error',
        failure: {
          message: 'model stopped after reasoning without emitting text or tool calls',
          code: 'EMPTY_RESPONSE',
        },
      },
    }
    return
  }
  if (pendingFinish) yield pendingFinish
}

function attach(ctx) {
  ctx.on('llm/stream', (options, next) => repairStream(ctx, options, next), true)
}

export function apply(ctx) {
  recordLoaded('applied')
  attach(ctx)
}

export const install = attach
