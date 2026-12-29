import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute, join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from '@yycode/plugin-auth'

export type ImageSizeOption = string

export interface ReferenceImageInput {
  readonly bytes: Uint8Array
  readonly mimeType: string
  readonly name?: string
}

export interface GeneratedImageItem {
  readonly id: string
  readonly fileName: string
  readonly url: string
  readonly mimeType: string
  readonly model: string
  readonly size: ImageSizeOption
  readonly savedWorkspacePath?: string
}

export interface GenerateAndSaveResult {
  readonly images: GeneratedImageItem[]
  readonly revisedPrompt?: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    yycodeImage: YycodeImageService
  }
}

export const CUSTOM_SIZE_MIN = 256
export const CUSTOM_SIZE_MAX = 4096

export const VALID_SIZES: readonly ImageSizeOption[] = [
  'auto',
  '1024x1024',
  '1536x1024',
  '1024x1536',
  '1536x1152',
  '1152x1536',
  '2048x2048',
  '2048x1152',
  '1152x2048',
  '2048x1536',
  '1536x2048',
  '2560x1440',
  '1440x2560',
  '3840x2160',
  '2160x3840',
]

export function isDedicatedImagesApiModel(model: string): boolean {
  const lower = model.trim().toLowerCase()
  return lower.startsWith('gpt-image-') || lower === 'gpt-image' || lower.startsWith('dall-e-')
}

export function detectImageMime(b64: string, declaredFormat?: string | null): string {
  if (declaredFormat) {
    const lower = declaredFormat.trim().toLowerCase()
    if (lower.includes('jpeg') || lower.includes('jpg')) return 'image/jpeg'
    if (lower.includes('webp')) return 'image/webp'
    if (lower.includes('gif')) return 'image/gif'
    if (lower.includes('png')) return 'image/png'
  }
  const trimmed = b64.trimStart()
  if (trimmed.startsWith('/9j/')) return 'image/jpeg'
  if (trimmed.startsWith('UklGR')) return 'image/webp'
  if (trimmed.startsWith('R0lGOD')) return 'image/gif'
  return 'image/png'
}

export function mimeToExt(mime: string): string {
  const lower = mime.toLowerCase()
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg'
  if (lower.includes('webp')) return 'webp'
  if (lower.includes('gif')) return 'gif'
  return 'png'
}

function normalizeEditFilename(rawName: string | undefined, mime: string, index: number): string {
  const expectedExt = mimeToExt(mime)
  const trimmed = (rawName ?? '').trim()
  if (!trimmed) return `ref_${String(index)}.${expectedExt}`
  const dotIdx = trimmed.lastIndexOf('.')
  const curExt = dotIdx >= 0 ? trimmed.slice(dotIdx + 1).toLowerCase() : ''
  const matches = curExt === expectedExt || (expectedExt === 'jpg' && curExt === 'jpeg')
  if (matches) return trimmed
  const stem = dotIdx > 0 ? trimmed.slice(0, dotIdx) : trimmed
  return `${stem || `ref_${String(index)}`}.${expectedExt}`
}

export function buildImageEditFormData(params: {
  model: string
  prompt: string
  size: ImageSizeOption
  refs: readonly ReferenceImageInput[]
}): FormData {
  const form = new FormData()
  form.append('model', params.model)
  form.append('prompt', params.prompt)
  form.append('n', '1')
  if (params.size && params.size !== 'auto') {
    form.append('size', params.size)
  }
  for (let i = 0; i < params.refs.length; i++) {
    const ref = params.refs[i]!
    if (!(ref.bytes instanceof Uint8Array) || ref.bytes.byteLength === 0) {
      throw new Error('参考图数据无效，请重新添加图片后再试')
    }
    const mime = ref.mimeType || 'image/png'
    const fname = normalizeEditFilename(ref.name, mime, i)
    const copy = new Uint8Array(ref.bytes.byteLength)
    copy.set(ref.bytes)
    const blob = new Blob([copy], { type: mime })
    form.append(params.refs.length > 1 ? 'image[]' : 'image', blob, fname)
  }
  return form
}

function extToMime(fileName: string): string {
  const lower = fileName.toLowerCase()
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.gif')) return 'image/gif'
  return 'image/png'
}

function safeSegment(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '')
  return cleaned.slice(0, 80) || fallback
}

export function normalizeImageSize(raw: string | undefined, fallback: ImageSizeOption = '1024x1024'): ImageSizeOption {
  const cleaned = (raw ?? '').trim().toLowerCase()
  if (!cleaned) return fallback
  if (cleaned === 'auto') return 'auto'
  const normalized = cleaned.replace(/\s*[x×]\s*/g, 'x')
  const match = /^(\d{3,4})x(\d{3,4})$/.exec(normalized)
  if (!match) return fallback
  const w = Number(match[1])
  const h = Number(match[2])
  if (!Number.isInteger(w) || !Number.isInteger(h)) return fallback
  if (w < CUSTOM_SIZE_MIN || w > CUSTOM_SIZE_MAX || h < CUSTOM_SIZE_MIN || h > CUSTOM_SIZE_MAX) {
    return fallback
  }
  return `${String(w)}x${String(h)}`
}

function extractApiError(status: number, raw: string): string {
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: string }; msg?: string; message?: string }
    const msg = (parsed.error?.message || parsed.msg || parsed.message || '').trim()
    if (msg) {
      const lower = msg.toLowerCase()
      if (lower.includes('newapi') || lower.includes('oneapi') || lower.includes('channel') || lower.includes('sk-')) {
        return '生图服务暂时繁忙，请稍后重试'
      }
      return msg
    }
  } catch {
    // ignore JSON error
  }
  if (status === 401) return '登录状态已失效，请重新登录 YYcode'
  if (status === 402 || status === 403) return '可用积分不足或暂无权限调用该模型，请前往充值'
  if (status === 429) return '请求过于频繁，请稍后再试'
  if (status === 503) return '当前画图模型暂不可用，请切换模型或稍后重试'
  return `生图请求失败（HTTP ${String(status)}）`
}

export interface RawImageCandidate {
  readonly bytes: Buffer
  readonly mimeType: string
  readonly isThought?: boolean
}

export function stripThinkBlocks(text: string): string {
  return text
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '')
    .replace(/<thought\b[^>]*>[\s\S]*?<\/thought>/gi, '')
}

function sha256HexBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex').toLowerCase()
}

export function selectFinalGeneratedImages(
  candidates: readonly RawImageCandidate[],
  refs: readonly ReferenceImageInput[],
  requestedCount = 1,
): Array<{ bytes: Buffer; mimeType: string }> {
  if (candidates.length === 0) return []
  const refHashes = new Set<string>()
  for (const ref of refs) {
    if (ref.bytes instanceof Uint8Array && ref.bytes.byteLength > 0) {
      refHashes.add(sha256HexBytes(ref.bytes))
    }
  }

  // Deduplicate by SHA-256 keeping the last occurrence so ordering reflects final refinement.
  const dedupMap = new Map<string, { bytes: Buffer; mimeType: string }>()
  for (const item of candidates) {
    if (item.isThought) continue
    const digest = sha256HexBytes(item.bytes)
    if (refHashes.has(digest)) continue
    if (dedupMap.has(digest)) {
      dedupMap.delete(digest)
    }
    dedupMap.set(digest, { bytes: item.bytes, mimeType: item.mimeType })
  }

  let selected = [...dedupMap.values()]
  if (selected.length === 0) {
    const nonThought = candidates.filter((item) => !item.isThought)
    if (nonThought.length > 0) {
      const last = nonThought[nonThought.length - 1]!
      selected = [{ bytes: last.bytes, mimeType: last.mimeType }]
    } else {
      const last = candidates[candidates.length - 1]!
      selected = [{ bytes: last.bytes, mimeType: last.mimeType }]
    }
  }

  if (requestedCount <= 1 && selected.length > 1) {
    return [selected[selected.length - 1]!]
  }
  if (requestedCount > 1 && selected.length > requestedCount) {
    return selected.slice(selected.length - requestedCount)
  }
  return selected
}

function extractImagesFromText(text: string): string[] {
  const out: string[] = []
  const mdRe = /!\[[^\]]*\]\((https?:\/\/[^\s)]+|data:image\/[^\s)]+)\)/g
  let match: RegExpExecArray | null
  while ((match = mdRe.exec(text)) !== null) {
    const u = match[1]
    if (u && !out.includes(u)) out.push(u)
  }
  const dataRe = /data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/g
  while ((match = dataRe.exec(text)) !== null) {
    const u = match[0]
    if (!out.includes(u)) out.push(u)
  }
  return out
}

function decodeDataUrl(dataUrl: string): { bytes: Buffer; mimeType: string } | null {
  const comma = dataUrl.indexOf(',')
  if (comma <= 5 || !dataUrl.startsWith('data:')) return null
  const meta = dataUrl.slice(5, comma)
  const mimeType = meta.split(';')[0]?.trim() || 'image/png'
  const b64 = dataUrl.slice(comma + 1).trim()
  try {
    return { bytes: Buffer.from(b64, 'base64'), mimeType }
  } catch {
    return null
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody) => {
    const chunks: Buffer[] = []
    let total = 0
    req.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total <= 64 * 1024) chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        const parsed: unknown = raw ? JSON.parse(raw) : {}
        resolveBody(typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {})
      } catch {
        resolveBody({})
      }
    })
    req.on('error', () => resolveBody({}))
  })
}

export class YycodeImageService extends Service {
  readonly imagesRoot: string
  private readonly prefsPath: string
  private preferredSize: ImageSizeOption = '1024x1024'
  private defaultDrawModel = 'gpt-image-2.6-sunburst'

  constructor(ctx: Context) {
    super(ctx, 'yycodeImage')
    const home = resolveDshHome()
    this.imagesRoot = join(home, 'images')
    this.prefsPath = join(home, 'yycode-image-prefs.json')
    mkdirSync(this.imagesRoot, { recursive: true, mode: 0o700 })
    this.loadPrefs()
  }

  private loadPrefs(): void {
    try {
      const parsed = JSON.parse(readFileSync(this.prefsPath, 'utf8')) as { size?: string }
      this.preferredSize = normalizeImageSize(parsed.size, '1024x1024')
    } catch {
      this.preferredSize = '1024x1024'
    }
  }

  getPreferredSize(): ImageSizeOption {
    return this.preferredSize
  }

  setPreferredSize(size: string): ImageSizeOption {
    this.preferredSize = normalizeImageSize(size, this.preferredSize)
    try {
      writeFileSync(this.prefsPath, `${JSON.stringify({ size: this.preferredSize }, null, 2)}\n`, { mode: 0o600 })
    } catch {
      // ignore disk write error
    }
    return this.preferredSize
  }

  setDefaultDrawModel(model: string): void {
    if (model.trim()) this.defaultDrawModel = model.trim()
  }

  getDefaultDrawModel(): string {
    return this.defaultDrawModel
  }

  private async fetchRawImages(
    model: string,
    prompt: string,
    size: ImageSizeOption,
    refs: readonly ReferenceImageInput[],
    signal?: AbortSignal,
  ): Promise<{ rawImages: Array<{ bytes: Buffer; mimeType: string }>; revisedPrompt?: string }> {
    const auth = this.ctx.yycodeAuth
    const baseUrl = auth.apiBaseUrl
    const timeoutSig = AbortSignal.timeout(300_000)
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig

    const parsePayload = async (rawText: string): Promise<{ rawImages: Array<{ bytes: Buffer; mimeType: string }>; revisedPrompt?: string }> => {
      const out: RawImageCandidate[] = []
      let revisedPrompt: string | undefined
      const val = JSON.parse(rawText) as {
        output_format?: string
        data?: Array<{
          b64_json?: string
          url?: string
          revised_prompt?: string
          output_format?: string
          thought?: boolean
          is_thought?: boolean
          type?: string
          role?: string
        }>
      }
      const items = Array.isArray(val.data) ? val.data : []
      for (const item of items) {
        if (!revisedPrompt && typeof item.revised_prompt === 'string' && item.revised_prompt.trim()) {
          revisedPrompt = item.revised_prompt.trim()
        }
        const isThought =
          item.thought === true ||
          item.is_thought === true ||
          item.type === 'thought' ||
          item.type === 'thinking' ||
          item.role === 'thought'
        if (typeof item.b64_json === 'string' && item.b64_json.trim()) {
          const trimmed = item.b64_json.trim()
          if (trimmed.startsWith('data:image/')) {
            const decoded = decodeDataUrl(trimmed)
            if (decoded) out.push({ ...decoded, isThought })
          } else {
            const mimeType = detectImageMime(trimmed, item.output_format ?? val.output_format)
            out.push({ bytes: Buffer.from(trimmed, 'base64'), mimeType, isThought })
          }
        } else if (typeof item.url === 'string' && item.url.trim()) {
          const dl = await fetch(item.url.trim(), { signal: combinedSignal })
          if (dl.ok) {
            const mimeType = (dl.headers.get('content-type') || 'image/png').split(';')[0]!.trim()
            const ab = await dl.arrayBuffer()
            out.push({ bytes: Buffer.from(ab), mimeType, isThought })
          }
        }
      }
      return {
        rawImages: selectFinalGeneratedImages(out, refs, 1),
        ...revisedPrompt !== undefined ? { revisedPrompt } : {},
      }
    }

    let lastStatus = 0
    let lastError = '生成图片失败，请稍后重试'

    for (let attempt = 0; attempt < 2; attempt++) {
      const { accessToken, deviceId } = await auth.getValidAccessToken(attempt === 1)
      const editForm = refs.length > 0
        ? buildImageEditFormData({ model, prompt, size, refs })
        : null
      let resp: Response
      try {
        if (editForm) {
          resp = await fetch(`${baseUrl}/v1/images/edits`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'X-Device-Id': deviceId,
            },
            body: editForm,
            signal: combinedSignal,
          })
        } else {
          const genBody: Record<string, unknown> = { model, prompt, n: 1 }
          if (size !== 'auto') genBody.size = size
          resp = await fetch(`${baseUrl}/v1/images/generations`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'X-Device-Id': deviceId,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(genBody),
            signal: combinedSignal,
          })
        }
      } catch (err) {
        console.error('[yycode-image] request failed:', err)
        if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
          throw new Error('画图超时或已取消，请稍后重试')
        }
        const msg = err instanceof Error ? err.message.toLowerCase() : ''
        if (msg.includes('terminated') || msg.includes('econnreset') || msg.includes('fetch failed') || msg.includes('socket') || msg.includes('http2')) {
          throw new Error('画图服务连接中断，请稍后重试')
        }
        throw new Error('生成图片失败，请稍后重试')
      }

      if (resp.status === 401 && attempt === 0) continue
      const rawText = await resp.text().catch(() => '')
      if (!resp.ok) {
        lastStatus = resp.status
        lastError = extractApiError(resp.status, rawText)
        break
      }
      if (!rawText) {
        lastError = '画图服务返回为空，请稍后重试'
        break
      }
      const parsed = await parsePayload(rawText)
      if (parsed.rawImages.length > 0 || isDedicatedImagesApiModel(model)) {
        return parsed
      }
      break
    }

    const isHardClientError = lastStatus === 401 || lastStatus === 402 || lastStatus === 403 || lastStatus === 429
    if (isHardClientError || isDedicatedImagesApiModel(model)) {
      throw new Error(lastError)
    }

    // Fallback for chat-based image models (e.g. gemini-*-image)
    const parts: Array<Record<string, unknown>> = [{ type: 'text', text: prompt }]
    for (const ref of refs) {
      const mime = ref.mimeType || 'image/png'
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${mime};base64,${Buffer.from(ref.bytes).toString('base64')}` },
      })
    }
    const { accessToken, deviceId } = await auth.getValidAccessToken(false)
    const fbResp = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'X-Device-Id': deviceId,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: refs.length === 0 ? prompt : parts }],
        stream: false,
      }),
      signal: combinedSignal,
    })
    if (!fbResp.ok) throw new Error(lastError)
    const fbJson = (await fbResp.json().catch(() => ({}))) as {
      choices?: Array<{ message?: { content?: string } }>
    }
    const text = fbJson.choices?.[0]?.message?.content ?? ''
    const cleanedText = stripThinkBlocks(text)
    const urls = extractImagesFromText(cleanedText)
    const finalUrls = urls.length > 0 ? urls : extractImagesFromText(text)
    const out: RawImageCandidate[] = []
    for (const u of finalUrls) {
      if (u.startsWith('data:image/')) {
        const dec = decodeDataUrl(u)
        if (dec) out.push(dec)
      } else {
        const dl = await fetch(u, { signal: combinedSignal })
        if (dl.ok) {
          const mimeType = (dl.headers.get('content-type') || 'image/png').split(';')[0]!.trim()
          out.push({ bytes: Buffer.from(await dl.arrayBuffer()), mimeType })
        }
      }
    }
    const finalImages = selectFinalGeneratedImages(out, refs, 1)
    return { rawImages: finalImages, ...cleanedText.trim() && finalImages.length === 0 ? { revisedPrompt: cleanedText.trim() } : {} }
  }

  async generateAndSave(params: {
    model: string
    prompt: string
    size?: string
    referenceImages?: readonly ReferenceImageInput[]
    sessionId?: string
    outputPath?: string
    workspaceDir?: string
    signal?: AbortSignal
  }): Promise<GenerateAndSaveResult> {
    const prompt = params.prompt.trim()
    if (!prompt) throw new Error('请输入画面描述')
    const size = normalizeImageSize(params.size, this.preferredSize)
    const safeSession = safeSegment(params.sessionId, 'default')
    const sessionDir = join(this.imagesRoot, safeSession)
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 })

    try {
      const { rawImages, revisedPrompt } = await this.fetchRawImages(
        params.model,
        prompt,
        size,
        params.referenceImages ?? [],
        params.signal,
      )
      const items: GeneratedImageItem[] = []
      for (let i = 0; i < rawImages.length; i++) {
        const img = rawImages[i]!
        const id = `img_${randomUUID().slice(0, 12)}`
        const ext = mimeToExt(img.mimeType)
        const fileName = `${id}.${ext}`
        writeFileSync(join(sessionDir, fileName), img.bytes, { mode: 0o600 })

        let savedWorkspacePath: string | undefined
        if (i === 0 && params.outputPath && params.outputPath.trim()) {
          const rawOut = params.outputPath.trim()
          const targetPath = isAbsolute(rawOut)
            ? resolve(rawOut)
            : resolve(params.workspaceDir ?? process.cwd(), rawOut)
          try {
            mkdirSync(resolve(targetPath, '..'), { recursive: true })
            writeFileSync(targetPath, img.bytes)
            savedWorkspacePath = targetPath
          } catch {
            // Keep generated image in YYcode image store even if workspace path failed
          }
        }

        items.push({
          id,
          fileName,
          url: `/api/yycode/images/file/${encodeURIComponent(safeSession)}/${encodeURIComponent(fileName)}`,
          mimeType: img.mimeType,
          model: params.model,
          size,
          ...savedWorkspacePath !== undefined ? { savedWorkspacePath } : {},
        })
      }
      return { images: items, ...revisedPrompt !== undefined ? { revisedPrompt } : {} }
    } finally {
      this.ctx.yycodeAuth.notifyBalanceChanged()
    }
  }
}

export const name = 'yycode-image'
export const inject = ['yycodeAuth']

export function apply(ctx: Context): void {
  const service = new YycodeImageService(ctx)

  ctx.inject(['webServer'], (scope) => {
    const disposers = [
      scope.webServer.register({
        kind: 'prefix',
        path: '/api/yycode/images/file',
        auth: 'required',
        handler: (req, res) => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const rel = url.pathname.replace(/^\/api\/yycode\/images\/file\/?/, '')
          const parts = rel.split('/').filter(Boolean)
          if (parts.length !== 2) {
            res.writeHead(404)
            res.end('Not Found')
            return
          }
          const dir = safeSegment(decodeURIComponent(parts[0]!), '')
          const file = safeSegment(decodeURIComponent(parts[1]!), '')
          if (!dir || !file) {
            res.writeHead(400)
            res.end('Bad Path')
            return
          }
          const full = join(service.imagesRoot, dir, file)
          if (!existsSync(full)) {
            res.writeHead(404)
            res.end('Not Found')
            return
          }
          const buf = readFileSync(full)
          const headers: Record<string, string | number> = {
            'Content-Type': extToMime(file),
            'Content-Length': buf.byteLength,
            'Cache-Control': 'private, max-age=31536000, immutable',
          }
          if (url.searchParams.get('download') === '1') {
            headers['Content-Disposition'] = `attachment; filename="YYcode-${file}"`
          }
          res.writeHead(200, headers)
          res.end(buf)
        },
      }),
      scope.webServer.register({
        kind: 'exact',
        path: '/api/yycode/images/prefs',
        auth: 'required',
        handler: async (req, res) => {
          if (req.method === 'POST') {
            const body = await readJsonBody(req)
            const next = service.setPreferredSize(typeof body.size === 'string' ? body.size : '1024x1024')
            sendJson(res, 200, { size: next })
            return
          }
          sendJson(res, 200, { size: service.getPreferredSize() })
        },
      }),
    ]
    scope.effect(() => () => {
      for (const dispose of disposers) dispose()
    })
  })

  ctx.inject(['tools'], (scope) => {
    const tool = defineTool({
      name: 'generate_image',
      description: '使用 YYcode 画图模型生成高清图片，自动保存到本地缓存；若传入 output_path 也会同步写入指定路径。返回结果包含可直接在回复中展示的 ```yycode-image ... ``` 代码块，请在最终回复中原样包含该代码块以便用户预览和二次编辑。',
      parameters: {
        prompt: { type: 'string', description: '详细的中文或英文画面描述' },
        size: {
          type: 'string',
          description: '图片尺寸：支持 auto（自动），常用预设（如 1024x1024、1536x1024、1024x1536、1536x1152、1152x1536、2048x2048、2048x1152、1152x2048、2048x1536、1536x2048、2560x1440、1440x2560、3840x2160、2160x3840）以及自定义 宽x高（256–4096）',
        },
        model: { type: 'string', description: '可选画图模型 ID，不填则使用默认画图模型' },
        output_path: { type: 'string', description: '可选，同步保存图片到项目或本地的相对/绝对文件路径' },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            fence: { type: 'string' },
            count: { type: 'number' },
            savedPath: { type: 'string' },
          },
          required: ['fence', 'count'],
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: `已成功生成 ${String(value.count)} 张图片${value.savedPath ? `，并保存至 ${value.savedPath}` : ''}。请在你的回复中完整输出下面代码块以便界面直接展示图片卡片：\n${value.fence}`,
          },
        ],
      },
      timeoutMs: 310_000,
      async execute(args, exec) {
        const model = typeof args.model === 'string' && args.model.trim()
          ? args.model.trim()
          : service.getDefaultDrawModel()
        const sessionId = exec.agent?.session?.id
        const result = await service.generateAndSave({
          model,
          prompt: args.prompt,
          size: args.size,
          sessionId: typeof sessionId === 'string' ? sessionId : undefined,
          outputPath: args.output_path,
          signal: exec.signal,
        })
        if (result.images.length === 0) {
          throw new Error(result.revisedPrompt || '未返回图片结果，请换个描述或模型重试')
        }
        const meta = {
          prompt: args.prompt,
          model,
          size: normalizeImageSize(args.size, service.getPreferredSize()),
          images: result.images,
          ...result.revisedPrompt ? { revisedPrompt: result.revisedPrompt } : {},
        }
        const fence = `\`\`\`yycode-image\n${JSON.stringify(meta)}\n\`\`\``
        const firstPath = result.images[0]?.savedWorkspacePath
        return {
          fence,
          count: result.images.length,
          ...firstPath ? { savedPath: firstPath } : {},
        }
      },
    })
    scope.effect(() => scope.tools.register(tool))
  })
}
