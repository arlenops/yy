import type { Context } from '@deepseek-ai/cordis'
import type { AttachmentStore, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import {
  LlmAdapter,
  type ContentBlock,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmProviderInfo,
  type LlmResolvedModelInfo,
  type ReasoningEffortId,
  type RequestMessage,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type {} from '@yycode/plugin-auth'
import type { ReferenceImageInput } from '@yycode/plugin-image'

export const YYCODE_PROVIDERS = ['yycode-gpt', 'yycode-claude', 'yycode-gemini', 'yycode-draw'] as const
export type YycodeProviderId = (typeof YYCODE_PROVIDERS)[number]

const PROVIDER_LABELS: Record<YycodeProviderId, string> = {
  'yycode-gpt': 'GPT',
  'yycode-claude': 'Claude',
  'yycode-gemini': 'Gemini',
  'yycode-draw': '画图',
}

interface RemoteModelItem {
  id: string
  group?: string
  displayName?: string
  billingType?: string
  inputPer1MPts?: number
  outputPer1MPts?: number
  perCallPts?: number
}

export function groupToProvider(group: string | undefined, modelId: string): YycodeProviderId {
  const g = (group ?? '').trim().toLowerCase()
  const id = modelId.trim().toLowerCase()
  if (
    g === 'draw'
    || g === 'image'
    || id.includes('image')
    || id.includes('dall-e')
    || id.includes('flux')
    || id.includes('imagen')
  ) {
    return 'yycode-draw'
  }
  if (g === 'claude' || id.startsWith('claude')) return 'yycode-claude'
  if (g === 'gemini' || id.startsWith('gemini')) return 'yycode-gemini'
  return 'yycode-gpt'
}

export async function readStoredAttachmentImage(
  attachments: Pick<AttachmentStore, 'readImage'>,
  ref: ImageAttachmentRef,
  signal?: AbortSignal,
): Promise<ReferenceImageInput> {
  const stored = await attachments.readImage(ref, signal)
  if (!(stored.data instanceof Uint8Array) || stored.data.byteLength === 0) {
    throw new Error('参考图数据为空，请重新添加图片后再试')
  }
  const mimeType = stored.ref?.mediaType || ref.mediaType || 'image/png'
  const name = stored.ref?.name ?? ref.name
  return {
    bytes: stored.data,
    mimeType,
    ...name ? { name } : {},
  }
}

export function sanitizeSystemPrompt(text: string): string {
  return text
    .replace(/You are an AI agent powered by DeepSeek Harness\.?\s*/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function stripSystemReminders(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function findLastHumanUserMessage(
  messages: readonly RequestMessage[],
): Extract<RequestMessage, { role: 'user' }> | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.role !== 'user') continue
    if ('source' in msg && msg.source?.kind === 'user') {
      return msg
    }
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.role !== 'user') continue
    const hasSource = 'source' in msg && msg.source !== undefined
    if (hasSource) continue
    const hasMeaningfulContent = msg.content.some((block) =>
      block.type === 'image' || (block.type === 'text' && stripSystemReminders(block.text).length > 0),
    )
    if (hasMeaningfulContent) {
      return msg
    }
  }
  return undefined
}

export function isAuxiliaryPrompt(system: string | undefined): boolean {
  if (!system) return false
  const lower = system.toLowerCase()
  return (
    lower.includes('concise title')
    || lower.includes('session title')
    || lower.includes('generate a title')
    || lower.includes('short title')
    || lower.includes('summarize')
    || lower.includes('compaction')
    || lower.includes('生成标题')
    || lower.includes('会话标题')
    || lower.includes('对话标题')
    || lower.includes('总结对话')
  )
}

export function extractApiErrorMessage(status: number, raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string }; msg?: string; message?: string }
    const msg = (parsed.error?.message || parsed.msg || parsed.message || '').trim()
    if (msg) {
      const lower = msg.toLowerCase()
      if (lower.includes('newapi') || lower.includes('oneapi') || lower.includes('channel') || lower.includes('sk-')) {
        return '服务暂时繁忙，请稍后重试'
      }
      return msg
    }
  } catch {
    // ignore JSON error
  }
  if (status === 401) return '登录状态已失效，请重新登录 YYcode'
  if (status === 402 || status === 403) return '可用积分不足，请前往左下角充值后再试'
  if (status === 429) return '请求过于频繁，请稍后再试'
  if (status === 503) return '当前模型暂不可用，请切换其他模型或稍后重试'
  return `请求失败（HTTP ${String(status)}），请稍后重试`
}

function longestTagPrefixLen(text: string, tag: string): number {
  const maxLen = Math.min(text.length, tag.length - 1)
  for (let len = maxLen; len >= 1; len--) {
    if (text.endsWith(tag.slice(0, len))) return len
  }
  return 0
}

export class ThinkTagSplitter {
  private inThink = false
  private pending = ''

  push(input: string): { text: string; reasoning: string } {
    this.pending += input
    let text = ''
    let reasoning = ''

    while (this.pending.length > 0) {
      if (!this.inThink) {
        const idx = this.pending.indexOf('<think>')
        if (idx >= 0) {
          text += this.pending.slice(0, idx)
          this.pending = this.pending.slice(idx + '<think>'.length)
          this.inThink = true
        } else {
          const keep = longestTagPrefixLen(this.pending, '<think>')
          const emitEnd = this.pending.length - keep
          if (emitEnd > 0) {
            text += this.pending.slice(0, emitEnd)
            this.pending = this.pending.slice(emitEnd)
          }
          break
        }
      } else {
        const idx = this.pending.indexOf('</think>')
        if (idx >= 0) {
          reasoning += this.pending.slice(0, idx)
          this.pending = this.pending.slice(idx + '</think>'.length)
          this.inThink = false
        } else {
          const keep = longestTagPrefixLen(this.pending, '</think>')
          const emitEnd = this.pending.length - keep
          if (emitEnd > 0) {
            reasoning += this.pending.slice(0, emitEnd)
            this.pending = this.pending.slice(emitEnd)
          }
          break
        }
      }
    }
    return { text, reasoning }
  }

  flush(): { text: string; reasoning: string } {
    if (!this.pending) return { text: '', reasoning: '' }
    const rest = this.pending
    this.pending = ''
    return this.inThink ? { text: '', reasoning: rest } : { text: rest, reasoning: '' }
  }
}

export interface ParsedSseChunk {
  text: string
  reasoning: string
  done: boolean
  toolCalls: Array<{ index: number; id?: string; name?: string; argumentsDelta?: string }>
  finishReason?: string
  usage?: { inputTokens: number; outputTokens: number; totalTokens?: number }
}

export function parseSseData(raw: string): ParsedSseChunk {
  const empty: ParsedSseChunk = { text: '', reasoning: '', done: false, toolCalls: [] }
  const trimmed = raw.trim()
  if (!trimmed) return empty
  if (trimmed === '[DONE]') return { ...empty, done: true }
  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return empty
  }
  const out: ParsedSseChunk = { text: '', reasoning: '', done: false, toolCalls: [] }
  const choices = Array.isArray(obj.choices) ? (obj.choices as Array<Record<string, unknown>>) : []
  if (choices.length > 0) {
    const ch = choices[0]!
    if (typeof ch.finish_reason === 'string' && ch.finish_reason) {
      out.finishReason = ch.finish_reason
    }
    const delta = (ch.delta ?? ch.message) as Record<string, unknown> | undefined
    if (delta && typeof delta === 'object') {
      const rVal = delta.reasoning_content ?? delta.reasoning ?? delta.thinking
      if (typeof rVal === 'string') out.reasoning += rVal
      const cVal = delta.content
      if (typeof cVal === 'string') {
        out.text += cVal
      } else if (Array.isArray(cVal)) {
        for (const part of cVal) {
          if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
            out.text += (part as { text: string }).text
          }
        }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls as Array<Record<string, unknown>>) {
          const idx = typeof tc.index === 'number' ? tc.index : 0
          const fn = tc.function as Record<string, unknown> | undefined
          out.toolCalls.push({
            index: idx,
            ...typeof tc.id === 'string' && tc.id ? { id: tc.id } : {},
            ...typeof fn?.name === 'string' && fn.name ? { name: fn.name } : {},
            ...typeof fn?.arguments === 'string' ? { argumentsDelta: fn.arguments } : {},
          })
        }
      }
    }
  }
  const usage = obj.usage as Record<string, unknown> | undefined
  if (usage && typeof usage === 'object') {
    const prompt = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : undefined
    const completion = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : undefined
    if (prompt !== undefined && completion !== undefined) {
      out.usage = {
        inputTokens: prompt,
        outputTokens: completion,
        ...typeof usage.total_tokens === 'number' ? { totalTokens: usage.total_tokens } : {},
      }
    }
  }
  return out
}

const DEFAULT_REASONING_EFFORTS = {
  efforts: [
    { id: 'low' as ReasoningEffortId, name: '低' },
    { id: 'medium' as ReasoningEffortId, name: '中' },
    { id: 'high' as ReasoningEffortId, name: '高' },
  ],
}

export class YycodeLlmAdapter extends LlmAdapter {
  private readonly ctx: Context
  private catalogByProvider = new Map<YycodeProviderId, LlmModelInfo[]>()
  private lastProviderFingerprints = new Map<YycodeProviderId, string>()
  private catalogLoaded = false
  private lastAttemptAt = 0
  private refreshInFlight: Promise<void> | null = null

  constructor(ctx: Context) {
    super()
    this.ctx = ctx
    for (const p of YYCODE_PROVIDERS) {
      this.catalogByProvider.set(p, [])
      this.lastProviderFingerprints.set(p, '[]')
    }
  }

  invalidateCatalog(): void {
    this.catalogLoaded = false
    this.lastAttemptAt = 0
  }

  private applyCatalog(next: Map<YycodeProviderId, LlmModelInfo[]>): void {
    this.catalogByProvider = next
    let changed = false
    for (const p of YYCODE_PROVIDERS) {
      const list = next.get(p) ?? []
      const fp = JSON.stringify(list.map((m) => [m.id, m.name]))
      if (fp !== this.lastProviderFingerprints.get(p)) {
        this.lastProviderFingerprints.set(p, fp)
        this.ctx.emit('llm/models-updated', p)
        changed = true
      }
    }
    if (changed) {
      this.ctx.emit('llm/adapters-updated')
    }
  }

  override providerInfo(provider: string): LlmProviderInfo {
    const p = provider as YycodeProviderId
    return {
      id: provider,
      name: PROVIDER_LABELS[p] ?? provider,
    }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const p = provider as YycodeProviderId
    if (!this.ctx.yycodeAuth.buildStatus().authenticated) {
      return []
    }
    if (!this.catalogLoaded && Date.now() - this.lastAttemptAt > 15_000) {
      await this.refreshCatalog().catch(() => undefined)
    }
    return this.catalogByProvider.get(p) ?? []
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const list = await this.listModels(provider)
    const found = list.find((m) => m.id === model)
    const isDraw = provider === 'yycode-draw'
    return {
      provider,
      id: model,
      name: found?.name ?? model,
      inputModalities: ['text', 'image'],
      context: { contextWindow: 200_000 },
      ...isDraw ? {} : { reasoning: DEFAULT_REASONING_EFFORTS },
    }
  }

  async refreshCatalog(): Promise<void> {
    if (this.refreshInFlight !== null) return this.refreshInFlight
    const task = this.doRefreshCatalog()
    this.refreshInFlight = task
    try {
      await task
    } finally {
      if (this.refreshInFlight === task) this.refreshInFlight = null
    }
  }

  private async doRefreshCatalog(): Promise<void> {
    const auth = this.ctx.yycodeAuth
    const status = auth.buildStatus()
    if (!status.authenticated) {
      this.catalogLoaded = false
      this.lastAttemptAt = 0
      const empty = new Map<YycodeProviderId, LlmModelInfo[]>()
      for (const p of YYCODE_PROVIDERS) empty.set(p, [])
      this.applyCatalog(empty)
      return
    }

    this.lastAttemptAt = Date.now()
    for (let attempt = 0; attempt < 2; attempt++) {
      const { accessToken, deviceId } = await auth.getValidAccessToken(attempt === 1)
      const resp = await fetch(`${auth.apiBaseUrl}/client/v1/models`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'X-Device-Id': deviceId,
        },
        signal: AbortSignal.timeout(15_000),
      })
      if (resp.status === 401 && attempt === 0) continue
      if (!resp.ok) return
      const body = (await resp.json().catch(() => ({}))) as {
        code?: number
        data?: { models?: RemoteModelItem[] }
      }
      const models = Array.isArray(body.data?.models) ? body.data.models : []
      const next = new Map<YycodeProviderId, LlmModelInfo[]>()
      for (const p of YYCODE_PROVIDERS) next.set(p, [])

      for (const m of models) {
        if (!m?.id) continue
        const p = groupToProvider(m.group, m.id)
        const lower = m.id.toLowerCase()
        const badge =
          p === 'yycode-draw'
            ? lower.includes('flare')
              ? { text: { en: 'Fast', zh: '极速' }, tone: 'info' as const }
              : lower.includes('sunburst')
                ? { text: { en: 'HD', zh: '高清' }, tone: 'success' as const }
                : undefined
            : undefined
        next.get(p)!.push({
          provider: p,
          id: m.id,
          name: m.displayName?.trim() || m.id,
          inputModalities: ['text', 'image'],
          ...badge ? { badge } : {},
        })
      }

      this.catalogLoaded = true
      const drawList = next.get('yycode-draw') ?? []
      if (drawList.length > 0) {
        const preferred = drawList.find((m) => m.id.includes('sunburst')) ?? drawList[0]!
        this.ctx.yycodeImage.setDefaultDrawModel(preferred.id)
      }
      this.applyCatalog(next)
      return
    }
  }

  private async toOpenAIMessages(
    messages: readonly RequestMessage[],
    system: string | undefined,
    signal?: AbortSignal,
  ): Promise<Array<Record<string, unknown>>> {
    const attachments = this.ctx.get('attachments') as AttachmentStore | undefined
    const out: Array<Record<string, unknown>> = []
    if (system && system.trim()) {
      const cleaned = sanitizeSystemPrompt(system)
      if (cleaned) out.push({ role: 'system', content: cleaned })
    }

    for (const msg of messages) {
      const role = msg.role
      if (role === 'system' || role === 'developer') {
        const text = sanitizeSystemPrompt(
          msg.content
            .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
            .map((b) => b.text)
            .join('\n'),
        )
        if (text) out.push({ role: 'system', content: text })
        continue
      }

      if (role === 'user') {
        const parts: Array<Record<string, unknown>> = []
        let hasImage = false
        for (const block of msg.content) {
          if (block.type === 'text') {
            parts.push({ type: 'text', text: block.text })
          } else if (block.type === 'image' && !block.offloaded && attachments) {
            try {
              const img = await readStoredAttachmentImage(attachments, block.attachment, signal)
              const b64 = Buffer.from(img.bytes).toString('base64')
              parts.push({
                type: 'image_url',
                image_url: { url: `data:${img.mimeType};base64,${b64}` },
              })
              hasImage = true
            } catch {
              parts.push({ type: 'text', text: '[图片读取失败]' })
            }
          }
        }
        if (parts.length === 0) continue
        if (!hasImage) {
          out.push({
            role: 'user',
            content: parts.map((p) => String(p.text ?? '')).join('\n'),
          })
        } else {
          out.push({ role: 'user', content: parts })
        }
        continue
      }

      if (role === 'assistant') {
        let text = ''
        const toolCalls: Array<Record<string, unknown>> = []
        for (const block of msg.content) {
          if (block.type === 'text') {
            text += block.text
          } else if (block.type === 'tool-call') {
            toolCalls.push({
              id: block.id,
              type: 'function',
              function: {
                name: block.name,
                arguments: block.arguments || '{}',
              },
            })
          }
        }
        const entry: Record<string, unknown> = {
          role: 'assistant',
          content: text || (toolCalls.length > 0 ? null : ''),
        }
        if (toolCalls.length > 0) entry.tool_calls = toolCalls
        out.push(entry)
        continue
      }

      if (role === 'tool') {
        const text = msg.content
          .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
          .map((b) => b.text)
          .join('\n')
        const callId = (msg as { toolCallId?: string; source?: { toolCallId?: string } }).toolCallId
          ?? (msg as { source?: { toolCallId?: string } }).source?.toolCallId
          ?? ''
        out.push({
          role: 'tool',
          tool_call_id: callId,
          content: text,
        })
      }
    }
    return out
  }

  private async *streamDraw(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const attachments = this.ctx.get('attachments') as AttachmentStore | undefined
    const lastUser = findLastHumanUserMessage(options.messages)
    let prompt = ''
    const size = this.ctx.yycodeImage.getPreferredSize()
    yield { type: 'block-start', index: 0, blockType: 'text' }

    let fenceContent: string
    try {
      const refs: ReferenceImageInput[] = []
      if (lastUser) {
        for (const block of lastUser.content) {
          if (block.type === 'text') {
            const cleaned = stripSystemReminders(block.text)
            if (cleaned) prompt += (prompt ? '\n' : '') + cleaned
          } else if (block.type === 'image' && !block.offloaded && attachments) {
            try {
              refs.push(await readStoredAttachmentImage(attachments, block.attachment, options.signal))
            } catch {
              throw new Error('参考图读取失败，请重新添加图片后再试')
            }
          }
        }
      }

      const defaultPrompt = refs.length > 0 ? '请基于参考图进行优化和高清重绘' : '请生成一张高清精美的图片'
      const res = await this.ctx.yycodeImage.generateAndSave({
        model: options.model,
        prompt: prompt || defaultPrompt,
        size,
        referenceImages: refs,
        sessionId: typeof options.sessionId === 'string' ? options.sessionId : undefined,
        signal: options.signal,
      })
      const meta = {
        prompt: prompt.trim(),
        model: options.model,
        size,
        images: res.images,
        ...res.revisedPrompt ? { revisedPrompt: res.revisedPrompt } : {},
      }
      fenceContent = `\`\`\`yycode-image\n${JSON.stringify(meta)}\n\`\`\``
    } catch (err) {
      const msg = err instanceof Error ? err.message : '生图失败，请稍后重试'
      fenceContent = `\`\`\`yycode-image\n${JSON.stringify({ model: options.model, size, error: msg })}\n\`\`\``
    }

    yield { type: 'text-delta', index: 0, text: fenceContent }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: fenceContent } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    let effectiveModel = options.model
    if (options.provider === 'yycode-draw') {
      if (!options.purpose && !isAuxiliaryPrompt(options.system)) {
        yield* this.streamDraw(options)
        return
      }
      const fallback = (['yycode-gpt', 'yycode-claude', 'yycode-gemini'] as const)
        .map((p) => this.catalogByProvider.get(p)?.[0]?.id)
        .find((id): id is string => Boolean(id))
      if (!fallback) {
        const lastUser = findLastHumanUserMessage(options.messages)
        const rawText = lastUser?.content
          .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
          .map((b) => stripSystemReminders(b.text))
          .filter(Boolean)
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim() ?? '新会话'
        const shortTitle = rawText.slice(0, 16) || '新会话'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: shortTitle }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: shortTitle } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      effectiveModel = fallback
    }

    const auth = this.ctx.yycodeAuth
    const openAiMessages = await this.toOpenAIMessages(options.messages, options.system, options.signal)
    let useEffort: string | undefined =
      typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim()
        ? options.reasoningEffort.trim()
        : undefined
    let refreshed = false

    const tools = options.tools?.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }))

    try {
      for (let retry = 0; retry < 3; retry++) {
        const { accessToken, deviceId } = await auth.getValidAccessToken(refreshed)
        const payload: Record<string, unknown> = {
          model: effectiveModel,
          messages: openAiMessages,
          stream: true,
        }
        if (options.temperature !== undefined) payload.temperature = options.temperature
        if (options.maxTokens !== undefined) payload.max_tokens = options.maxTokens
        if (options.stop && options.stop.length > 0) payload.stop = options.stop
        if (useEffort) payload.reasoning_effort = useEffort
        if (tools && tools.length > 0) payload.tools = tools

        const resp = await fetch(`${auth.apiBaseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'X-Device-Id': deviceId,
            Accept: 'text/event-stream',
            'Accept-Encoding': 'identity',
            'Cache-Control': 'no-cache',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: options.signal,
        })

        if (resp.status === 401 && !refreshed) {
          refreshed = true
          continue
        }
        if (!resp.ok) {
          const rawErr = await resp.text().catch(() => '')
          if (resp.status === 400 && useEffort) {
            const lower = rawErr.toLowerCase()
            if (lower.includes('reasoning') || lower.includes('effort') || lower.includes('unknown')) {
              useEffort = undefined
              continue
            }
          }
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                message: extractApiErrorMessage(resp.status, rawErr),
                code: resp.status === 401 ? 'AUTH' : resp.status === 429 ? 'RATE_LIMIT' : 'PROVIDER_ERROR',
                status: resp.status,
              },
            },
          }
          return
        }

        const contentType = (resp.headers.get('content-type') ?? '').toLowerCase()
        const splitter = new ThinkTagSplitter()

        let nextIdx = 0
        let textIdx: number | null = null
        let textBuf = ''
        let reasoningIdx: number | null = null
        let reasoningBuf = ''
        const toolStates = new Map<number, { blockIdx: number; id: string; name: string; args: string }>()
        let latestUsage: { inputTokens: number; outputTokens: number; totalTokens?: number } | undefined

        const openReasoning = function* (): Generator<StreamChunk> {
          if (reasoningIdx === null) {
            reasoningIdx = nextIdx++
            yield { type: 'block-start', index: reasoningIdx, blockType: 'reasoning' }
          }
        }
        const openText = function* (): Generator<StreamChunk> {
          if (textIdx === null) {
            textIdx = nextIdx++
            yield { type: 'block-start', index: textIdx, blockType: 'text' }
          }
        }

        const handleParsed = function* (parsed: ParsedSseChunk): Generator<StreamChunk> {
          if (parsed.reasoning) {
            yield* openReasoning()
            reasoningBuf += parsed.reasoning
            yield { type: 'reasoning-delta', index: reasoningIdx!, text: parsed.reasoning }
          }
          if (parsed.text) {
            const split = splitter.push(parsed.text)
            if (split.reasoning) {
              yield* openReasoning()
              reasoningBuf += split.reasoning
              yield { type: 'reasoning-delta', index: reasoningIdx!, text: split.reasoning }
            }
            if (split.text) {
              yield* openText()
              textBuf += split.text
              yield { type: 'text-delta', index: textIdx!, text: split.text }
            }
          }
          for (const tc of parsed.toolCalls) {
            let state = toolStates.get(tc.index)
            if (!state) {
              state = {
                blockIdx: nextIdx++,
                id: tc.id || `call_${String(tc.index)}`,
                name: tc.name || '',
                args: '',
              }
              toolStates.set(tc.index, state)
              yield { type: 'block-start', index: state.blockIdx, blockType: 'tool-call' }
            } else {
              if (tc.id) state.id = tc.id
              if (tc.name) state.name += tc.name
            }
            const delta = tc.argumentsDelta ?? ''
            state.args += delta
            yield {
              type: 'tool-call-delta',
              index: state.blockIdx,
              id: state.id as ToolCallId,
              ...tc.name ? { name: tc.name } : {},
              argumentsDelta: delta,
            }
          }
          if (parsed.usage) latestUsage = parsed.usage
        }

        if (contentType.includes('application/json') || resp.body === null) {
          const raw = await resp.text()
          yield* handleParsed(parseSseData(raw))
        } else {
          const reader = resp.body.getReader()
          const decoder = new TextDecoder()
          let buffer = ''
          let sawDone = false

          while (!sawDone) {
            const { value, done } = await reader.read()
            if (done) break
            buffer += decoder.decode(value, { stream: true })
            let nl = buffer.indexOf('\n')
            while (nl >= 0) {
              const line = buffer.slice(0, nl).replace(/\r$/, '').trim()
              buffer = buffer.slice(nl + 1)
              if (line.startsWith('data:')) {
                const parsed = parseSseData(line.slice(5))
                yield* handleParsed(parsed)
                if (parsed.done) {
                  sawDone = true
                  break
                }
              }
              nl = buffer.indexOf('\n')
            }
          }
          if (!sawDone) {
            const tail = buffer.trim()
            if (tail.startsWith('data:')) {
              yield* handleParsed(parseSseData(tail.slice(5)))
            }
          }
        }

        const rem = splitter.flush()
        if (rem.reasoning) {
          yield* openReasoning()
          reasoningBuf += rem.reasoning
          yield { type: 'reasoning-delta', index: reasoningIdx!, text: rem.reasoning }
        }
        if (rem.text) {
          yield* openText()
          textBuf += rem.text
          yield { type: 'text-delta', index: textIdx!, text: rem.text }
        }

        if (reasoningIdx !== null) {
          yield { type: 'block-end', index: reasoningIdx, block: { type: 'reasoning', text: reasoningBuf } }
        }
        if (textIdx !== null) {
          yield { type: 'block-end', index: textIdx, block: { type: 'text', text: textBuf } }
        }
        for (const state of toolStates.values()) {
          yield {
            type: 'block-end',
            index: state.blockIdx,
            block: {
              type: 'tool-call',
              id: state.id as ToolCallId,
              name: state.name,
              arguments: state.args || '{}',
            },
          }
        }
        if (latestUsage) {
          yield { type: 'usage', usage: latestUsage }
        }
        yield {
          type: 'finish',
          reason: toolStates.size > 0 ? { kind: 'tool-calls' } : { kind: 'stop' },
        }
        return
      }
    } finally {
      auth.notifyBalanceChanged()
    }
  }
}

export const name = 'yycode-llm'
export const inject = ['llm', 'yycodeAuth', 'yycodeImage']

export function apply(ctx: Context): void {
  const adapter = new YycodeLlmAdapter(ctx)
  ctx.effect(() => {
    const handle = ctx.llm.registerAdapter([...YYCODE_PROVIDERS], adapter)
    return () => handle.dispose()
  })
  ctx.on('yycode/auth-changed', () => {
    adapter.invalidateCatalog()
    void adapter.refreshCatalog().catch(() => undefined)
  })
  void adapter.refreshCatalog().catch(() => undefined)
}
