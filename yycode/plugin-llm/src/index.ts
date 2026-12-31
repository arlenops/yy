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
  type TokenUsage,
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

export interface ClassifiedProviderError {
  code: string
  message: string
}

export function scrubProviderErrorMessage(rawMessage: string): string {
  const msg = rawMessage.trim()
  if (!msg) return ''
  const lower = msg.toLowerCase()
  if (lower.includes('newapi') || lower.includes('oneapi') || lower.includes('channel') || lower.includes('sk-')) {
    return '服务暂时繁忙，请稍后重试'
  }
  return msg
}

export function extractApiErrorMessage(status: number, raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string } | string; msg?: string; message?: string }
    const rawMsg =
      typeof parsed.error === 'string'
        ? parsed.error
        : (parsed.error?.message || parsed.msg || parsed.message || '')
    const scrubbed = scrubProviderErrorMessage(rawMsg)
    if (scrubbed) return scrubbed
  } catch {
    // ignore JSON error
  }
  if (status === 401) return '登录状态已失效，请重新登录 YYcode'
  if (status === 402 || status === 403) return '可用积分不足，请前往左下角充值后再试'
  if (status === 429) return '请求过于频繁，请稍后再试'
  if (status === 503) return '当前模型暂不可用，请切换其他模型或稍后重试'
  return `请求失败（HTTP ${String(status)}），请稍后重试`
}

export function classifyProviderError(
  status: number | undefined,
  raw: string,
  errorObj?: { message?: string; type?: string; code?: string },
): ClassifiedProviderError {
  let rawMessage = errorObj?.message ?? ''
  let type = errorObj?.type ?? ''
  let errCode = errorObj?.code ?? ''

  if (!rawMessage || !type || !errCode) {
    try {
      const parsed = JSON.parse(raw) as {
        error?: { message?: string; type?: string; code?: string } | string
        msg?: string
        message?: string
      }
      if (typeof parsed.error === 'string') {
        if (!rawMessage) rawMessage = parsed.error
      } else if (parsed.error && typeof parsed.error === 'object') {
        if (!rawMessage && typeof parsed.error.message === 'string') rawMessage = parsed.error.message
        if (!type && typeof parsed.error.type === 'string') type = parsed.error.type
        if (!errCode && typeof parsed.error.code === 'string') errCode = parsed.error.code
      }
      if (!rawMessage && typeof parsed.msg === 'string') rawMessage = parsed.msg
      if (!rawMessage && typeof parsed.message === 'string') rawMessage = parsed.message
    } catch {
      // ignore JSON error
    }
  }

  const detail = `${type} ${errCode} ${rawMessage}`.toLowerCase()
  const isQuota =
    status === 402
    || detail.includes('insufficient_quota')
    || detail.includes('quota')
    || detail.includes('balance')
    || detail.includes('credits')
    || rawMessage.includes('积分不足')
    || rawMessage.includes('额度')
  const isRateLimit =
    status === 429
    || detail.includes('rate_limit')
    || detail.includes('rate limit')
  const isContextOverflow =
    detail.includes('context_length_exceeded')
    || detail.includes('context_window_exceeded')
    || detail.includes('maximum context length')
    || detail.includes('too long for this model')
    || detail.includes('prompt is too long')
    || /exceeds?.{0,40}context/.test(detail)

  let code: string
  if (status === 401) {
    code = 'AUTH'
  } else if (isQuota) {
    code = 'QUOTA'
  } else if (status === 403) {
    code = 'AUTH'
  } else if (isRateLimit) {
    code = 'RATE_LIMIT'
  } else if (isContextOverflow) {
    code = 'CONTEXT_WINDOW_EXCEEDED'
  } else if (status === 400 || status === 413) {
    code = 'INVALID_REQUEST'
  } else if (
    status === undefined
    || status >= 500
    || ['api_error', 'overloaded_error', 'server_error'].includes(type.toLowerCase())
  ) {
    code = 'SERVER'
  } else {
    code = `HTTP_${String(status)}`
  }

  const scrubbed = scrubProviderErrorMessage(rawMessage)
  let message = scrubbed
  if (!message) {
    if (status !== undefined) {
      message = extractApiErrorMessage(status, raw)
    } else if (code === 'QUOTA') {
      message = '可用积分不足，请前往左下角充值后再试'
    } else if (code === 'RATE_LIMIT') {
      message = '请求过于频繁，请稍后再试'
    } else if (code === 'CONTEXT_WINDOW_EXCEEDED') {
      message = '当前对话内容过长，超出模型上下文限制'
    } else {
      message = '服务暂时繁忙，请稍后重试'
    }
  }
  return { code, message }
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

export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 180_000

export interface ParsedSseError {
  message: string
  type?: string
  code?: string
}

export interface ParsedSseChunk {
  text: string
  reasoning: string
  done: boolean
  toolCalls: Array<{ index: number; id?: string; name?: string; argumentsDelta?: string }>
  finishReason?: string
  usage?: TokenUsage
  error?: ParsedSseError
}

function asNonNegInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.trunc(value)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseUsageObject(usage: unknown): TokenUsage | undefined {
  if (!isPlainRecord(usage)) return undefined
  const promptTokensField = asNonNegInt(usage.prompt_tokens)
  const promptRaw = promptTokensField ?? asNonNegInt(usage.input_tokens)
  const completionRaw = asNonNegInt(usage.completion_tokens) ?? asNonNegInt(usage.output_tokens)
  if (promptRaw === undefined || completionRaw === undefined) return undefined

  const rawTotal = asNonNegInt(usage.total_tokens)
  const promptDetails = isPlainRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined
  const completionDetails = isPlainRecord(usage.completion_tokens_details) ? usage.completion_tokens_details : undefined

  const cacheRead =
    asNonNegInt(promptDetails?.cached_tokens)
    ?? asNonNegInt(usage.prompt_cache_hit_tokens)
    ?? asNonNegInt(usage.cache_read_input_tokens)
    ?? asNonNegInt(usage.cached_tokens)
    ?? asNonNegInt(usage.cached_content_token_count)
    ?? 0
  const cacheWrite =
    asNonNegInt(usage.cache_creation_input_tokens)
    ?? asNonNegInt(promptDetails?.cache_creation_tokens)
    ?? asNonNegInt(promptDetails?.cache_write_tokens)
    ?? asNonNegInt(usage.prompt_cache_creation_tokens)
    ?? 0
  const reasoningRaw =
    asNonNegInt(completionDetails?.reasoning_tokens)
    ?? asNonNegInt(usage.reasoning_tokens)
  const validReasoning = reasoningRaw !== undefined && reasoningRaw <= completionRaw ? reasoningRaw : undefined

  const hasPromptTokensField = promptTokensField !== undefined
  const isDisjointPrompt =
    !hasPromptTokensField
    || (cacheRead + cacheWrite > promptRaw)
    || (rawTotal !== undefined && (cacheRead > 0 || cacheWrite > 0) && rawTotal === promptRaw + cacheRead + cacheWrite + completionRaw)

  let inputTokens: number
  let cacheReadTokens: number
  let cacheWriteTokens: number
  let totalTokens: number

  if (isDisjointPrompt) {
    inputTokens = promptRaw
    cacheReadTokens = cacheRead
    cacheWriteTokens = cacheWrite
    totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens + completionRaw
  } else {
    cacheReadTokens = Math.min(cacheRead, promptRaw)
    cacheWriteTokens = Math.min(cacheWrite, Math.max(0, promptRaw - cacheReadTokens))
    inputTokens = promptRaw - cacheReadTokens - cacheWriteTokens
    if (cacheReadTokens > 0 || cacheWriteTokens > 0) {
      totalTokens = promptRaw + completionRaw
    } else if (rawTotal !== undefined && rawTotal >= promptRaw + completionRaw) {
      totalTokens = rawTotal
    } else {
      totalTokens = promptRaw + completionRaw
    }
  }

  return {
    inputTokens,
    outputTokens: completionRaw,
    totalTokens,
    ...cacheReadTokens > 0 ? { cacheReadTokens } : {},
    ...cacheWriteTokens > 0 ? { cacheWriteTokens } : {},
    ...validReasoning !== undefined ? { reasoningTokens: validReasoning } : {},
  }
}

export function applyClaudeCacheControl(
  messages: readonly Record<string, unknown>[],
): Array<Record<string, unknown>> {
  const out = messages.slice()

  // Breakpoint 1: cache long leading system prompt
  if (out.length > 0) {
    const first = out[0]!
    if (first.role === 'system' && typeof first.content === 'string' && first.content.length >= 1024) {
      out[0] = {
        ...first,
        content: [
          {
            type: 'text',
            text: first.content,
            cache_control: { type: 'ephemeral' },
          },
        ],
      }
    }
  }

  // Breakpoint 2: cache latest user message (index > 0)
  for (let i = out.length - 1; i > 0; i--) {
    const msg = out[i]!
    if (msg.role !== 'user') continue
    if (typeof msg.content === 'string' && msg.content.length > 0) {
      out[i] = {
        ...msg,
        content: [
          {
            type: 'text',
            text: msg.content,
            cache_control: { type: 'ephemeral' },
          },
        ],
      }
      break
    }
    if (Array.isArray(msg.content) && msg.content.length > 0) {
      const parts = msg.content.slice() as Array<Record<string, unknown>>
      const lastIdx = parts.length - 1
      const lastPart = parts[lastIdx]
      if (isPlainRecord(lastPart)) {
        parts[lastIdx] = {
          ...lastPart,
          cache_control: { type: 'ephemeral' },
        }
        out[i] = { ...msg, content: parts }
        break
      }
    }
  }

  return out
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
  if (typeof obj.error === 'string' && obj.error.trim()) {
    out.error = { message: obj.error.trim() }
    return out
  }
  if (obj.error && typeof obj.error === 'object') {
    const errObj = obj.error as Record<string, unknown>
    const errMsg = typeof errObj.message === 'string' ? errObj.message.trim() : ''
    const errType = typeof errObj.type === 'string' && errObj.type.trim() ? errObj.type.trim() : undefined
    const errCode = typeof errObj.code === 'string' && errObj.code.trim() ? errObj.code.trim() : undefined
    out.error = {
      message: errMsg || errCode || errType || '模型服务返回异常',
      ...errType ? { type: errType } : {},
      ...errCode ? { code: errCode } : {},
    }
    return out
  }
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
  const parsedUsage = parseUsageObject(obj.usage)
  if (parsedUsage) {
    out.usage = parsedUsage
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
  private readonly streamIdleTimeoutMs: number
  private catalogByProvider = new Map<YycodeProviderId, LlmModelInfo[]>()
  private lastProviderFingerprints = new Map<YycodeProviderId, string>()
  private catalogLoaded = false
  private lastAttemptAt = 0
  private refreshInFlight: Promise<void> | null = null

  constructor(ctx: Context, options?: { streamIdleTimeoutMs?: number }) {
    super()
    this.ctx = ctx
    this.streamIdleTimeoutMs = options?.streamIdleTimeoutMs ?? DEFAULT_STREAM_IDLE_TIMEOUT_MS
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
    const leadingSystemParts: string[] = []
    if (system && system.trim()) {
      const cleaned = sanitizeSystemPrompt(system)
      if (cleaned) leadingSystemParts.push(cleaned)
    }
    let startedConversation = false
    const pendingToolImages: Array<Record<string, unknown>> = []

    const flushLeadingSystem = (): void => {
      if (leadingSystemParts.length > 0) {
        out.push({ role: 'system', content: leadingSystemParts.join('\n\n') })
        leadingSystemParts.length = 0
      }
    }
    const flushPendingToolImages = (): void => {
      if (pendingToolImages.length > 0) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: '[工具返回的图片内容，请结合上方工具结果继续处理]' },
            ...pendingToolImages,
          ],
        })
        pendingToolImages.length = 0
      }
    }

    for (const msg of messages) {
      const role = msg.role
      if (role !== 'tool') {
        flushPendingToolImages()
      }

      if (role === 'system' || role === 'developer') {
        const text = sanitizeSystemPrompt(
          msg.content
            .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
            .map((b) => b.text)
            .join('\n'),
        )
        if (!text) continue
        if (!startedConversation) {
          leadingSystemParts.push(text)
        } else {
          const reminder = text.replaceAll('</system-reminder>', '<\\/system-reminder>')
          out.push({ role: 'user', content: `<system-reminder>\n${reminder}\n</system-reminder>` })
        }
        continue
      }

      flushLeadingSystem()
      startedConversation = true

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
        const textParts: string[] = []
        let addedImage = false
        for (const block of msg.content) {
          if (block.type === 'text') {
            textParts.push(block.text)
          } else if (block.type === 'image' && !block.offloaded && attachments) {
            try {
              const img = await readStoredAttachmentImage(attachments, block.attachment, signal)
              const b64 = Buffer.from(img.bytes).toString('base64')
              pendingToolImages.push({
                type: 'image_url',
                image_url: { url: `data:${img.mimeType};base64,${b64}` },
              })
              addedImage = true
            } catch {
              textParts.push('[图片读取失败]')
            }
          }
        }
        let text = textParts.join('\n')
        if (!text && addedImage) {
          text = '(工具返回了图片，请查看下方图片)'
        }
        const callId =
          (msg as { toolCallId?: string; source?: { callId?: string; toolCallId?: string } }).toolCallId
          ?? (msg as { source?: { callId?: string; toolCallId?: string } }).source?.callId
          ?? (msg as { source?: { toolCallId?: string } }).source?.toolCallId
          ?? ''
        out.push({
          role: 'tool',
          tool_call_id: callId,
          content: text,
        })
      }
    }
    flushPendingToolImages()
    flushLeadingSystem()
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
    let useStreamOptions = true
    let usePromptCacheKey =
      options.provider === 'yycode-gpt'
      && typeof options.sessionId === 'string'
      && options.sessionId.trim().length > 0
    let useClaudeCacheControl = options.provider === 'yycode-claude'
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
      for (let retry = 0; retry < 5; retry++) {
        if (options.signal?.aborted) {
          yield {
            type: 'finish',
            reason: {
              kind: 'aborted',
              failure: { code: 'ABORTED', message: '请求已取消' },
            },
          }
          return
        }

        const attemptController = new AbortController()
        let idleTimedOut = false
        let idleTimer: ReturnType<typeof setTimeout> | undefined
        const clearIdleTimer = (): void => {
          if (idleTimer !== undefined) {
            clearTimeout(idleTimer)
            idleTimer = undefined
          }
        }
        const resetIdleTimer = (): void => {
          clearIdleTimer()
          if (this.streamIdleTimeoutMs > 0 && Number.isFinite(this.streamIdleTimeoutMs)) {
            idleTimer = setTimeout(() => {
              idleTimedOut = true
              attemptController.abort()
            }, this.streamIdleTimeoutMs)
          }
        }
        const onExternalAbort = (): void => {
          attemptController.abort()
        }
        options.signal?.addEventListener('abort', onExternalAbort, { once: true })

        let shouldContinue = false
        try {
          const { accessToken, deviceId } = await auth.getValidAccessToken(refreshed)
          const payload: Record<string, unknown> = {
            model: effectiveModel,
            messages: useClaudeCacheControl ? applyClaudeCacheControl(openAiMessages) : openAiMessages,
            stream: true,
          }
          if (useStreamOptions) payload.stream_options = { include_usage: true }
          if (usePromptCacheKey) payload.prompt_cache_key = `yycode:${String(options.sessionId).trim()}`
          if (options.temperature !== undefined) payload.temperature = options.temperature
          if (options.maxTokens !== undefined) payload.max_tokens = options.maxTokens
          if (options.stop && options.stop.length > 0) payload.stop = options.stop
          if (useEffort) payload.reasoning_effort = useEffort
          if (tools && tools.length > 0) payload.tools = tools

          resetIdleTimer()
          let resp: Response
          try {
            resp = await fetch(`${auth.apiBaseUrl}/v1/chat/completions`, {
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
              signal: attemptController.signal,
            })
          } catch {
            if (options.signal?.aborted) {
              yield {
                type: 'finish',
                reason: { kind: 'aborted', failure: { code: 'ABORTED', message: '请求已取消' } },
              }
              return
            }
            if (idleTimedOut) {
              yield {
                type: 'finish',
                reason: { kind: 'error', failure: { code: 'TIMEOUT', message: '模型响应超时，正在重试' } },
              }
              return
            }
            yield {
              type: 'finish',
              reason: { kind: 'error', failure: { code: 'TRANSPORT', message: '网络连接中断，正在重试' } },
            }
            return
          }

          if (resp.status === 401 && !refreshed) {
            refreshed = true
            shouldContinue = true
          } else if (!resp.ok) {
            const rawErr = await resp.text().catch(() => '')
            if (resp.status === 400) {
              const lower = rawErr.toLowerCase()
              const isUnsupportedParam400 =
                lower.includes('unknown')
                || lower.includes('unrecognized')
                || lower.includes('extra_forbidden')
                || lower.includes('not supported')
                || lower.includes('unsupported')
                || lower.includes('invalid')
                || lower.includes('cannot unmarshal')
                || lower.includes('must be a string')
              // Prefer explicit parameter name matches before generic fallback.
              if (useEffort && (lower.includes('reasoning') || lower.includes('effort'))) {
                useEffort = undefined
                shouldContinue = true
              } else if (usePromptCacheKey && lower.includes('prompt_cache_key')) {
                usePromptCacheKey = false
                shouldContinue = true
              } else if (useStreamOptions && (lower.includes('stream_options') || lower.includes('include_usage'))) {
                useStreamOptions = false
                shouldContinue = true
              } else if (useClaudeCacheControl && lower.includes('cache_control')) {
                useClaudeCacheControl = false
                shouldContinue = true
              } else if (useEffort && (lower.includes('unknown') || lower.includes('unrecognized'))) {
                useEffort = undefined
                shouldContinue = true
              } else if (usePromptCacheKey && isUnsupportedParam400) {
                usePromptCacheKey = false
                shouldContinue = true
              } else if (useStreamOptions && isUnsupportedParam400) {
                useStreamOptions = false
                shouldContinue = true
              } else if (useClaudeCacheControl && isUnsupportedParam400) {
                useClaudeCacheControl = false
                shouldContinue = true
              }
            }
            if (!shouldContinue) {
              const classified = classifyProviderError(resp.status, rawErr)
              yield {
                type: 'finish',
                reason: {
                  kind: 'error',
                  failure: {
                    message: classified.message,
                    code: classified.code,
                    status: resp.status,
                  },
                },
              }
              return
            }
          }

          if (shouldContinue) continue

          const contentType = (resp.headers.get('content-type') ?? '').toLowerCase()
          const splitter = new ThinkTagSplitter()

          let nextIdx = 0
          let textIdx: number | null = null
          let textBuf = ''
          let reasoningIdx: number | null = null
          let reasoningBuf = ''
          const toolStates = new Map<number, { blockIdx: number; id: string; name: string; args: string }>()
          let latestUsage: TokenUsage | undefined
          let lastFinishReason: string | undefined
          let sawDone = false
          let streamError: ParsedSseError | undefined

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
            if (parsed.error) {
              streamError = parsed.error
              return
            }
            if (parsed.finishReason) {
              lastFinishReason = parsed.finishReason
            }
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
            sawDone = true
            let raw = ''
            try {
              resetIdleTimer()
              raw = await resp.text()
            } catch {
              if (options.signal?.aborted) {
                yield {
                  type: 'finish',
                  reason: { kind: 'aborted', failure: { code: 'ABORTED', message: '请求已取消' } },
                }
                return
              }
              if (idleTimedOut) {
                yield {
                  type: 'finish',
                  reason: { kind: 'error', failure: { code: 'TIMEOUT', message: '模型响应超时，正在重试' } },
                }
                return
              }
              yield {
                type: 'finish',
                reason: { kind: 'error', failure: { code: 'TRANSPORT', message: '网络连接中断，正在重试' } },
              }
              return
            }
            const parsed = parseSseData(raw)
            if (parsed.error) {
              const classified = classifyProviderError(undefined, JSON.stringify({ error: parsed.error }), parsed.error)
              yield {
                type: 'finish',
                reason: { kind: 'error', failure: { code: classified.code, message: classified.message } },
              }
              return
            }
            yield* handleParsed(parsed)
          } else {
            const reader = resp.body.getReader()
            const decoder = new TextDecoder()
            let buffer = ''

            try {
              while (!sawDone) {
                resetIdleTimer()
                let readRes: ReadableStreamReadResult<Uint8Array>
                try {
                  readRes = await reader.read()
                } catch {
                  if (options.signal?.aborted) {
                    yield {
                      type: 'finish',
                      reason: { kind: 'aborted', failure: { code: 'ABORTED', message: '请求已取消' } },
                    }
                    return
                  }
                  if (idleTimedOut) {
                    yield {
                      type: 'finish',
                      reason: { kind: 'error', failure: { code: 'TIMEOUT', message: '模型响应超时，正在重试' } },
                    }
                    return
                  }
                  yield {
                    type: 'finish',
                    reason: { kind: 'error', failure: { code: 'TRANSPORT', message: '网络连接中断，正在重试' } },
                  }
                  return
                }
                if (readRes.done) break
                buffer += decoder.decode(readRes.value, { stream: true })
                let nl = buffer.indexOf('\n')
                while (nl >= 0) {
                  const line = buffer.slice(0, nl).replace(/\r$/, '').trim()
                  buffer = buffer.slice(nl + 1)
                  if (line.startsWith('data:')) {
                    const parsed = parseSseData(line.slice(5))
                    if (parsed.error) {
                      await reader.cancel().catch(() => undefined)
                      const classified = classifyProviderError(undefined, JSON.stringify({ error: parsed.error }), parsed.error)
                      yield {
                        type: 'finish',
                        reason: { kind: 'error', failure: { code: classified.code, message: classified.message } },
                      }
                      return
                    }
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
                  const parsed = parseSseData(tail.slice(5))
                  if (parsed.error) {
                    const classified = classifyProviderError(undefined, JSON.stringify({ error: parsed.error }), parsed.error)
                    yield {
                      type: 'finish',
                      reason: { kind: 'error', failure: { code: classified.code, message: classified.message } },
                    }
                    return
                  }
                  if (parsed.done) sawDone = true
                  yield* handleParsed(parsed)
                }
              }
            } finally {
              clearIdleTimer()
              reader.releaseLock()
            }
          }

          if (streamError) {
            const classified = classifyProviderError(undefined, JSON.stringify({ error: streamError }), streamError)
            yield {
              type: 'finish',
              reason: { kind: 'error', failure: { code: classified.code, message: classified.message } },
            }
            return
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

          const emitBlocksAndUsage = function* (): Generator<StreamChunk> {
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
          }

          // Branch A: model emitted tool calls
          if (toolStates.size > 0) {
            if (lastFinishReason === 'length') {
              yield* emitBlocksAndUsage()
              yield { type: 'finish', reason: { kind: 'max-tokens' } }
              return
            }
            for (const state of toolStates.values()) {
              if (!state.name.trim()) {
                yield {
                  type: 'finish',
                  reason: { kind: 'error', failure: { code: 'INVALID_TOOL_ARGUMENTS', message: '模型工具参数不完整，正在重试' } },
                }
                return
              }
              const trimmedArgs = state.args.trim()
              if (trimmedArgs) {
                let parsedArgs: unknown
                try {
                  parsedArgs = JSON.parse(trimmedArgs)
                } catch {
                  yield {
                    type: 'finish',
                    reason: { kind: 'error', failure: { code: 'INVALID_TOOL_ARGUMENTS', message: '模型工具参数不完整，正在重试' } },
                  }
                  return
                }
                if (typeof parsedArgs !== 'object' || parsedArgs === null || Array.isArray(parsedArgs)) {
                  yield {
                    type: 'finish',
                    reason: { kind: 'error', failure: { code: 'INVALID_TOOL_ARGUMENTS', message: '模型工具参数不完整，正在重试' } },
                  }
                  return
                }
              }
            }
            yield* emitBlocksAndUsage()
            yield { type: 'finish', reason: { kind: 'tool-calls' } }
            return
          }

          // Branch B: no tool calls
          if (lastFinishReason === 'length') {
            yield* emitBlocksAndUsage()
            yield { type: 'finish', reason: { kind: 'max-tokens' } }
            return
          }
          if (textBuf.trim().length === 0) {
            if (lastFinishReason === 'content_filter') {
              yield {
                type: 'finish',
                reason: { kind: 'error', failure: { code: 'CONTENT_REFUSED', message: '内容触发安全策略限制，请调整表述后重试' } },
              }
              return
            }
            if (!sawDone && !lastFinishReason) {
              yield {
                type: 'finish',
                reason: { kind: 'error', failure: { code: 'TRANSPORT', message: '模型流式连接意外中断，正在重试' } },
              }
              return
            }
            yield {
              type: 'finish',
              reason: { kind: 'error', failure: { code: 'EMPTY_RESPONSE', message: '模型本次未返回有效回复，正在重试' } },
            }
            return
          }

          yield* emitBlocksAndUsage()
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        } finally {
          clearIdleTimer()
          options.signal?.removeEventListener('abort', onExternalAbort)
        }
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
