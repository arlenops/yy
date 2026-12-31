import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { gzipSync } from 'node:zlib'
import {
  confirmHotPluginBoot,
  failHotPluginBoot,
  readHotPluginState,
  selectHotPluginRelease,
  validateHotReleaseDir,
} from '../../apps/desktop-host/src/hot-plugins.ts'
import { resolveDesktopPaths } from '../../apps/desktop/src/paths.ts'
import { computePopoverPosition } from '../plugin-auth/src/client/popoverPosition.ts'
import { migrateLegacyYycodeSession, verifyCallbackState } from '../plugin-auth/src/index.ts'
import { buildImageEditFormData, detectImageMime, isDedicatedImagesApiModel, mimeToExt, normalizeImageSize, selectFinalGeneratedImages, stripThinkBlocks } from '../plugin-image/src/index.ts'
import { applyClaudeCacheControl, classifyProviderError, extractApiErrorMessage, findLastHumanUserMessage, groupToProvider, isAuxiliaryPrompt, parseSseData, parseUsageObject, readStoredAttachmentImage, sanitizeSystemPrompt, stripSystemReminders, ThinkTagSplitter, YycodeLlmAdapter } from '../plugin-llm/src/index.ts'
import { createUpdaterStore, INITIAL_STATUS } from '../plugin-updater/src/client/updateStore.ts'
import {
  activatePendingHotRelease,
  buildMacSeamlessUpdateScript,
  compareSemver,
  HOT_REQUIRED_FILES,
  isAllowedDownloadUrl,
  parseAndValidateHotBundle,
  resolveMacAppBundlePath,
  sanitizeInstallerFilename,
  sanitizeUpdateFilename,
  stageHotBundleRelease,
  type YycodeHotBundleFile,
} from '../plugin-updater/src/index.ts'

describe('yycode plugin helpers', () => {
  it('verifies browser login callback state strictly in constant time', () => {
    assert.equal(verifyCallbackState('abc123', 'abc123'), true)
    assert.equal(verifyCallbackState('abc123', 'abc124'), false)
    assert.equal(verifyCallbackState('abc123', 'abc12'), false)
    assert.equal(verifyCallbackState(null, 'abc123'), false)
    assert.equal(verifyCallbackState('abc123', null), false)
    assert.equal(verifyCallbackState('', ''), false)
  })

  it('detects dedicated image models and image MIME types', () => {
    assert.equal(isDedicatedImagesApiModel('gpt-image-2.6-sunburst'), true)
    assert.equal(isDedicatedImagesApiModel('GPT-IMAGE-2.5'), true)
    assert.equal(isDedicatedImagesApiModel('gpt-image'), true)
    assert.equal(isDedicatedImagesApiModel('dall-e-3'), true)
    assert.equal(isDedicatedImagesApiModel('gemini-2.5-flash-image'), false)
    assert.equal(isDedicatedImagesApiModel('gpt-6.3-astra'), false)

    assert.equal(detectImageMime('/9j/4AAQ'), 'image/jpeg')
    assert.equal(detectImageMime('UklGRh4A'), 'image/webp')
    assert.equal(detectImageMime('R0lGODlh'), 'image/gif')
    assert.equal(detectImageMime('iVBORw0K'), 'image/png')
    assert.equal(detectImageMime('iVBORw0K', 'webp'), 'image/webp')
    assert.equal(mimeToExt('image/jpeg'), 'jpg')
    assert.equal(mimeToExt('image/webp'), 'webp')
    assert.equal(mimeToExt('image/png'), 'png')
  })

  it('maps groups and model ids to yycode providers', () => {
    assert.equal(groupToProvider('draw', 'custom-x'), 'yycode-draw')
    assert.equal(groupToProvider('', 'gpt-image-2.6-flare'), 'yycode-draw')
    assert.equal(groupToProvider('claude', 'claude-opus-5-6'), 'yycode-claude')
    assert.equal(groupToProvider('gemini', 'gemini-4-carbon'), 'yycode-gemini')
    assert.equal(groupToProvider('', 'gpt-6.3-astra'), 'yycode-gpt')
  })

  it('splits streamed <think> tags safely across chunks', () => {
    const splitter = new ThinkTagSplitter()
    const a = splitter.push('前缀<thi')
    assert.deepEqual(a, { text: '前缀', reasoning: '' })
    const b = splitter.push('nk>先分析</thi')
    assert.deepEqual(b, { text: '', reasoning: '先分析' })
    const c = splitter.push('nk>正式答案')
    assert.deepEqual(c, { text: '正式答案', reasoning: '' })
    assert.deepEqual(splitter.flush(), { text: '', reasoning: '' })
  })

  it('parses SSE chunks for reasoning, text, tool calls, usage, and [DONE]', () => {
    const p1 = parseSseData('{"choices":[{"delta":{"reasoning_content":"思考","content":"你好"}}]}')
    assert.equal(p1.reasoning, '思考')
    assert.equal(p1.text, '你好')
    assert.equal(p1.done, false)

    const p2 = parseSseData('{"choices":[{"delta":{"thinking":"claude思考"}}]}')
    assert.equal(p2.reasoning, 'claude思考')

    const p3 = parseSseData('{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"generate_image","arguments":"{\\"prompt\\":"}}]}}]}')
    assert.equal(p3.toolCalls.length, 1)
    assert.equal(p3.toolCalls[0]?.id, 'c1')
    assert.equal(p3.toolCalls[0]?.name, 'generate_image')

    const p4 = parseSseData('{"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}')
    assert.deepEqual(p4.usage, { inputTokens: 10, outputTokens: 5, totalTokens: 15 })

    assert.equal(parseSseData('[DONE]').done, true)
  })

  it('scrubs internal upstream error strings', () => {
    assert.equal(
      extractApiErrorMessage(400, '{"error":{"message":"可用积分不足，请前往充值"}}'),
      '可用积分不足，请前往充值',
    )
    assert.equal(
      extractApiErrorMessage(502, '{"error":{"message":"newapi channel 1 failed sk-xyz"}}'),
      '服务暂时繁忙，请稍后重试',
    )
  })

  it('prevents catalog refresh event storms when unauthenticated or when a provider group is empty', async () => {
    const events: string[] = []
    let authenticated = false
    let fetchCount = 0
    const origFetch = globalThis.fetch

    const fakeCtx = {
      yycodeAuth: {
        apiBaseUrl: 'https://example.invalid',
        buildStatus: () => ({ authenticated }),
        getValidAccessToken: async () => ({ accessToken: 'tok', deviceId: 'dev' }),
      },
      yycodeImage: {
        setDefaultDrawModel: () => undefined,
      },
      emit: (name: string) => { events.push(name) },
    }

    globalThis.fetch = (async () => {
      fetchCount++
      return new Response(
        JSON.stringify({
          code: 200,
          data: {
            models: [{ id: 'gpt-6.3-astra', group: 'gpt', displayName: 'GPT 6.3 Astra' }],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }) as typeof fetch

    try {
      const adapter = new YycodeLlmAdapter(fakeCtx as never)
      assert.deepEqual(await adapter.listModels('yycode-gpt'), [])
      assert.deepEqual(await adapter.listModels('yycode-draw'), [])
      await adapter.refreshCatalog()
      assert.equal(events.length, 0)
      assert.equal(fetchCount, 0)

      authenticated = true
      await adapter.refreshCatalog()
      assert.equal(fetchCount, 1)
      assert.deepEqual(events, ['llm/models-updated', 'llm/adapters-updated'])

      events.length = 0
      assert.deepEqual(await adapter.listModels('yycode-draw'), [])
      assert.equal(fetchCount, 1)
      assert.equal(events.length, 0)

      assert.equal((await adapter.listModels('yycode-gpt')).length, 1)
      assert.equal(fetchCount, 1)
      assert.equal(events.length, 0)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('strips upstream DeepSeek Harness identity opener from cached system prompts', () => {
    const cleaned = sanitizeSystemPrompt(
      'You are an AI agent powered by DeepSeek Harness.\n\n你是 YYcode 编程与工作助手。\n\n\n请用中文回答。',
    )
    assert.equal(cleaned, '你是 YYcode 编程与工作助手。\n\n请用中文回答。')
    assert.equal(sanitizeSystemPrompt('You are an AI agent powered by DeepSeek Harness.'), '')
  })

  it('gives draw models a full 200k context window so switching never fails compaction', async () => {
    const fakeCtx = {
      yycodeAuth: {
        apiBaseUrl: 'https://example.invalid',
        buildStatus: () => ({ authenticated: false }),
      },
      yycodeImage: { setDefaultDrawModel: () => undefined },
      emit: () => undefined,
    }
    const adapter = new YycodeLlmAdapter(fakeCtx as never)
    const info = await adapter.resolveModel('yycode-draw', 'gpt-image-2.5')
    assert.equal(info.context.contextWindow, 200_000)
    assert.ok(info.context.contextWindow > 32_768)
  })

  it('detects auxiliary title/summary prompts so draw models are never called for titles', () => {
    assert.equal(isAuxiliaryPrompt('Generate a concise title for this conversation.'), true)
    assert.equal(isAuxiliaryPrompt('请根据首条消息生成会话标题'), true)
    assert.equal(isAuxiliaryPrompt('Summarize the preceding conversation for compaction.'), true)
    assert.equal(isAuxiliaryPrompt('你是 YYcode 编程与工作助手，请用简体中文交流。'), false)
    assert.equal(isAuxiliaryPrompt(undefined), false)
  })

  it('compares semver labels and validates updater download urls and filenames safely', () => {
    assert.equal(compareSemver('1.1.0', '1.0.0'), 1)
    assert.equal(compareSemver('v1.2.0', '1.1.9'), 1)
    assert.equal(compareSemver('1.1.0', '1.1.0-rc.1'), 1)
    assert.equal(compareSemver('1.0.10', '1.0.2'), 1)
    assert.equal(compareSemver('1.1.0', 'v1.1.0'), 0)

    assert.equal(isAllowedDownloadUrl('https://yycode.dkai.top/downloads/YYcode-1.1.0-win-x64-setup.exe'), true)
    assert.equal(isAllowedDownloadUrl('http://evil.example.com/setup.exe', 'https://yycode.dkai.top'), false)
    assert.equal(isAllowedDownloadUrl('http://127.0.0.1:13100/downloads/a.exe', 'http://127.0.0.1:13100'), true)
    assert.equal(isAllowedDownloadUrl('file:///tmp/setup.exe'), false)

    assert.equal(
      sanitizeInstallerFilename('https://yycode.dkai.top/downloads/YYcode-1.1.0-win-x64-setup.exe', 'win32'),
      'YYcode-1.1.0-win-x64-setup.exe',
    )
    assert.equal(
      sanitizeInstallerFilename('https://yycode.dkai.top/downloads/YYcode-1.1.0-mac-arm64.dmg', 'darwin'),
      'YYcode-1.1.0-mac-arm64.dmg',
    )
    assert.equal(sanitizeInstallerFilename('https://yycode.dkai.top/downloads/../../evil.exe', 'win32'), null)
    assert.equal(sanitizeInstallerFilename('https://yycode.dkai.top/downloads/bad.bat', 'win32'), null)
    assert.equal(sanitizeInstallerFilename('https://yycode.dkai.top/downloads/YYcode.exe', 'darwin'), null)
  })

  it('emits fresh snapshot references when updater modal opens, closes, or updates status', () => {
    const store = createUpdaterStore()
    let notifications = 0
    const unsubscribe = store.subscribe(() => {
      notifications += 1
    })
    try {
      const s0 = store.getSnapshot()
      assert.equal(s0.manualModalOpen, false)
      assert.equal(Object.is(s0, store.getInitialSnapshot()), true)

      const s1 = store.openManualModal()
      assert.equal(s1.manualModalOpen, true)
      assert.equal(Object.is(s0, s1), false)
      assert.equal(Object.is(store.getSnapshot(), s1), true)
      assert.equal(notifications, 1)

      // Idempotent open does not notify again
      const s1Again = store.openManualModal()
      assert.equal(Object.is(s1, s1Again), true)
      assert.equal(notifications, 1)

      // setStatus without explicit flag preserves manualModalOpen
      const s2 = store.setStatus({ ...INITIAL_STATUS, hasUpdate: true, latestVersion: '1.2.0' })
      assert.equal(s2.manualModalOpen, true)
      assert.equal(s2.status.latestVersion, '1.2.0')
      assert.equal(Object.is(s1, s2), false)
      assert.equal(notifications, 2)

      // closeManualModal returns a strictly new snapshot reference
      const s3 = store.closeManualModal()
      assert.equal(s3.manualModalOpen, false)
      assert.equal(Object.is(s2, s3), false)
      assert.equal(Object.is(store.getSnapshot(), s3), true)
      assert.equal(notifications, 3)

      // setStatus with explicit false closes modal
      store.openManualModal()
      const s4 = store.setStatus({ ...INITIAL_STATUS, dismissed: true }, false)
      assert.equal(s4.manualModalOpen, false)
      assert.equal(s4.status.dismissed, true)
    } finally {
      unsubscribe()
    }
  })

  it('reads StoredImageAttachment using data and ref.mediaType and rejects empty bytes', async () => {
    const sampleBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    const ref = {
      attachmentId: 'sha256:abc' as never,
      mediaType: 'image/png' as const,
      bytes: sampleBytes.byteLength,
      width: 1,
      height: 1,
      name: 'dog.png',
    }
    const img = await readStoredAttachmentImage(
      { readImage: async () => ({ ref, data: sampleBytes }) },
      ref,
    )
    assert.deepEqual(img.bytes, sampleBytes)
    assert.equal(img.mimeType, 'image/png')
    assert.equal(img.name, 'dog.png')

    await assert.rejects(
      () => readStoredAttachmentImage(
        { readImage: async () => ({ ref, data: new Uint8Array(0) }) },
        ref,
      ),
      /参考图数据为空/,
    )
  })

  it('passes stored.data reference images through stream() in yycode-draw mode', async () => {
    const sampleBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4])
    const ref = {
      attachmentId: 'sha256:def' as never,
      mediaType: 'image/jpeg' as const,
      bytes: sampleBytes.byteLength,
      width: 1024,
      height: 1024,
      name: 'golden.jpg',
    }
    let captured: { model: string; prompt: string; referenceImages?: ReadonlyArray<{ bytes: Uint8Array; mimeType: string; name?: string }> } | undefined
    const fakeCtx = {
      get: (key: string) => (key === 'attachments'
        ? { readImage: async () => ({ ref, data: sampleBytes }) }
        : undefined),
      yycodeImage: {
        getPreferredSize: () => '1024x1024' as const,
        generateAndSave: async (params: typeof captured) => {
          captured = params
          return {
            images: [{
              id: 'img_1',
              fileName: 'img_1.png',
              url: '/api/yycode/images/file/s1/img_1.png',
              mimeType: 'image/png',
              model: 'gpt-image-2.6-sunburst',
              size: '1024x1024' as const,
            }],
          }
        },
      },
      yycodeAuth: {
        apiBaseUrl: 'https://example.invalid',
        buildStatus: () => ({ authenticated: true }),
      },
      emit: () => undefined,
    }
    const adapter = new YycodeLlmAdapter(fakeCtx as never)
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'yycode-draw',
      model: 'gpt-image-2.6-sunburst',
      messages: [{
        role: 'user',
        content: [
          { type: 'image', attachment: ref },
          { type: 'text', text: '再加一只狗上去' },
        ],
      }],
    } as never)) {
      chunks.push(chunk)
    }

    assert.ok(captured)
    assert.equal(captured.prompt, '再加一只狗上去')
    assert.equal(captured.referenceImages?.length, 1)
    assert.deepEqual(captured.referenceImages?.[0]?.bytes, sampleBytes)
    assert.equal(captured.referenceImages?.[0]?.mimeType, 'image/jpeg')
    assert.equal(captured.referenceImages?.[0]?.name, 'golden.jpg')
    const combined = chunks.map((c) => ('text' in c ? c.text : '')).join('')
    assert.equal(combined.includes('"error"'), false)
    assert.equal(combined.includes('img_1.png'), true)
  })

  it('builds valid FormData for single and multi image edits and normalizes filenames', () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71])
    const single = buildImageEditFormData({
      model: 'gpt-image-2.6-sunburst',
      prompt: '再加一只狗上去',
      size: '1024x1024',
      refs: [{ bytes: pngBytes, mimeType: 'image/png', name: 'photo.heic' }],
    })
    assert.equal(single.get('model'), 'gpt-image-2.6-sunburst')
    assert.equal(single.get('image[]'), null)
    const singleFile = single.get('image') as File
    assert.ok(singleFile instanceof File)
    assert.equal(singleFile.name, 'photo.png')
    assert.equal(singleFile.type, 'image/png')

    const multi = buildImageEditFormData({
      model: 'gpt-image-2.6-sunburst',
      prompt: '合成两只狗',
      size: '1536x1024',
      refs: [
        { bytes: pngBytes, mimeType: 'image/png' },
        { bytes: new Uint8Array([255, 216, 255]), mimeType: 'image/jpeg', name: 'second.jpeg' },
      ],
    })
    assert.equal(multi.get('image'), null)
    const multiFiles = multi.getAll('image[]') as File[]
    assert.equal(multiFiles.length, 2)
    assert.equal(multiFiles[0]?.name, 'ref_0.png')
    assert.equal(multiFiles[1]?.name, 'second.jpeg')

    assert.throws(
      () => buildImageEditFormData({
        model: 'gpt-image-2.6-sunburst',
        prompt: 'bad',
        size: '1024x1024',
        refs: [{ bytes: undefined as unknown as Uint8Array, mimeType: 'image/png' }],
      }),
      /参考图数据无效/,
    )
    assert.throws(
      () => buildImageEditFormData({
        model: 'gpt-image-2.6-sunburst',
        prompt: 'empty',
        size: '1024x1024',
        refs: [{ bytes: new Uint8Array(0), mimeType: 'image/png' }],
      }),
      /参考图数据无效/,
    )
  })

  it('normalizes auto, presets, and custom image sizes and omits size field for auto', () => {
    assert.equal(normalizeImageSize('auto'), 'auto')
    assert.equal(normalizeImageSize(' AUTO '), 'auto')
    assert.equal(normalizeImageSize('1536x1152'), '1536x1152')
    assert.equal(normalizeImageSize('2048x1152'), '2048x1152')
    assert.equal(normalizeImageSize('2560x1440'), '2560x1440')
    assert.equal(normalizeImageSize('3840x2160'), '3840x2160')
    assert.equal(normalizeImageSize('1280 × 720'), '1280x720')
    assert.equal(normalizeImageSize('256x256'), '256x256')
    assert.equal(normalizeImageSize('4096x4096'), '4096x4096')
    assert.equal(normalizeImageSize('100x100', '1024x1024'), '1024x1024')
    assert.equal(normalizeImageSize('5000x5000', '1024x1024'), '1024x1024')
    assert.equal(normalizeImageSize('abc', '1024x1024'), '1024x1024')

    const bytes = new Uint8Array([137, 80, 78, 71])
    const autoForm = buildImageEditFormData({
      model: 'gpt-image-2.6-sunburst',
      prompt: 'auto size',
      size: 'auto',
      refs: [{ bytes, mimeType: 'image/png', name: 'a.png' }],
    })
    assert.equal(autoForm.get('size'), null)

    const hdForm = buildImageEditFormData({
      model: 'gpt-image-2.6-sunburst',
      prompt: 'hd size',
      size: '2560x1440',
      refs: [{ bytes, mimeType: 'image/png', name: 'a.png' }],
    })
    assert.equal(hdForm.get('size'), '2560x1440')
  })

  it('selects real human user message and strips system-reminder blocks for yycode-draw', async () => {
    assert.equal(
      stripSystemReminders('<system-reminder>\nCurrent time: 2026-12-29\n</system-reminder>\n\n画一个电商主图，卖西瓜的'),
      '画一个电商主图，卖西瓜的',
    )
    assert.equal(
      stripSystemReminders('<system-reminder>\nonly meta\n</system-reminder>'),
      '',
    )

    const sampleBytes = new Uint8Array([137, 80, 78, 71, 9, 8, 7])
    const ref = {
      attachmentId: 'sha256:melon' as never,
      mediaType: 'image/png' as const,
      bytes: sampleBytes.byteLength,
      width: 1024,
      height: 1024,
      name: 'base.png',
    }
    const messages = [
      { role: 'system', content: [{ type: 'text', text: 'You are assistant' }], source: { kind: 'system-prompt' } },
      {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>\nCurrent runtime context: workspace\n</system-reminder>' }],
        source: { kind: 'runtime-context', form: 'snapshot', sections: [] },
      },
      {
        role: 'user',
        content: [
          { type: 'image', attachment: ref },
          { type: 'text', text: '画一个电商主图，卖西瓜的' },
        ],
        source: { kind: 'user' },
      },
      {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>\nCurrent time: 2026-12-29 00:10:00\n</system-reminder>' }],
        source: { kind: 'time-context', form: 'snapshot', sections: [] },
      },
      {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>\nToday is Tuesday.\n</system-reminder>' }],
        source: { kind: 'latest-reminder', form: 'snapshot', sections: [] },
      },
    ]

    const picked = findLastHumanUserMessage(messages as never)
    assert.ok(picked)
    assert.equal('source' in picked ? picked.source?.kind : undefined, 'user')

    let captured: { prompt: string; referenceImages?: ReadonlyArray<{ bytes: Uint8Array; mimeType: string }> } | undefined
    const fakeCtx = {
      get: (key: string) => (key === 'attachments'
        ? { readImage: async () => ({ ref, data: sampleBytes }) }
        : undefined),
      yycodeImage: {
        getPreferredSize: () => '1024x1024' as const,
        generateAndSave: async (params: typeof captured) => {
          captured = params
          return {
            images: [{
              id: 'img_melon',
              fileName: 'img_melon.png',
              url: '/api/yycode/images/file/s1/img_melon.png',
              mimeType: 'image/png',
              model: 'gpt-image-2.5-sunburst',
              size: '1024x1024' as const,
            }],
          }
        },
      },
      yycodeAuth: {
        apiBaseUrl: 'https://example.invalid',
        buildStatus: () => ({ authenticated: true }),
      },
      emit: () => undefined,
    }
    const adapter = new YycodeLlmAdapter(fakeCtx as never)

    // Main draw path must skip trailing synthetic messages and keep prompt + ref intact
    for await (const _chunk of adapter.stream({
      provider: 'yycode-draw',
      model: 'gpt-image-2.5-sunburst',
      messages,
    } as never)) {
      // consume stream
    }
    assert.ok(captured)
    assert.equal(captured.prompt, '画一个电商主图，卖西瓜的')
    assert.equal(captured.referenceImages?.length, 1)
    assert.deepEqual(captured.referenceImages?.[0]?.bytes, sampleBytes)

    // Auxiliary request with options.purpose must NOT invoke streamDraw
    let auxCalledDraw = false
    const auxCtx = {
      ...fakeCtx,
      yycodeImage: {
        getPreferredSize: () => '1024x1024' as const,
        generateAndSave: async () => {
          auxCalledDraw = true
          return { images: [] }
        },
      },
    }
    const auxAdapter = new YycodeLlmAdapter(auxCtx as never)
    const auxChunks = []
    for await (const chunk of auxAdapter.stream({
      provider: 'yycode-draw',
      model: 'gpt-image-2.5-sunburst',
      purpose: 'timeline-report',
      messages,
    } as never)) {
      auxChunks.push(chunk)
    }
    assert.equal(auxCalledDraw, false)
    const auxText = auxChunks.map((c) => ('text' in c ? c.text : '')).join('')
    assert.equal(auxText.includes('画一个电商主图，卖西瓜的'), true)
    assert.equal(auxText.includes('system-reminder'), false)
  })
})

function buildSampleHotFiles(version = '1.1.4'): Record<string, YycodeHotBundleFile> {
  const map: Record<string, YycodeHotBundleFile> = {}
  const pkgNameMap: Record<string, string> = {
    'bundle-yycode': '@yycode/bundle-yycode',
    'plugin-brand': '@yycode/plugin-brand',
    'plugin-auth': '@yycode/plugin-auth',
    'plugin-image': '@yycode/plugin-image',
    'plugin-llm': '@yycode/plugin-llm',
    'plugin-updater': '@yycode/plugin-updater',
  }
  for (const relPath of HOT_REQUIRED_FILES) {
    const dirName = relPath.split('/')[0] ?? ''
    let body = `// stub ${relPath} v${version}\nexport const name = ${JSON.stringify(dirName)};\n`
    if (relPath.endsWith('/package.json')) {
      body = `${JSON.stringify({ name: pkgNameMap[dirName], version }, null, 2)}\n`
    } else if (relPath.endsWith('.yml')) {
      body = '[]\n'
    }
    const buf = Buffer.from(body, 'utf8')
    map[relPath] = {
      sha256: createHash('sha256').update(buf).digest('hex').toLowerCase(),
      contentBase64: buf.toString('base64'),
    }
  }
  return map
}

function makeHotGz(
  version: string,
  minBaseVersion: string,
  files: Record<string, YycodeHotBundleFile>,
): { gz: Buffer; sha256: string } {
  const raw = Buffer.from(JSON.stringify({ schemaVersion: 1, version, minBaseVersion, files }), 'utf8')
  const gz = gzipSync(raw)
  return { gz, sha256: createHash('sha256').update(gz).digest('hex').toLowerCase() }
}

describe('yycode dual-track updater and hot-plugin loader', () => {
  it('validates hot update filenames separately from full installers', () => {
    assert.equal(
      sanitizeUpdateFilename('https://yycode.dkai.top/downloads/yycode-hot-1.1.4.yyhot.gz', 'darwin', 'hot'),
      'yycode-hot-1.1.4.yyhot.gz',
    )
    assert.equal(
      sanitizeUpdateFilename('https://yycode.dkai.top/downloads/YYcode-1.1.4.dmg', 'darwin', 'hot'),
      null,
    )
    assert.equal(
      sanitizeUpdateFilename('https://yycode.dkai.top/downloads/../evil.yyhot.gz', 'darwin', 'hot'),
      null,
    )
    assert.equal(
      sanitizeInstallerFilename('https://yycode.dkai.top/downloads/YYcode-1.1.4-win-x64.exe', 'win32'),
      'YYcode-1.1.4-win-x64.exe',
    )
  })

  it('parses, validates, stages, and activates valid hot bundles while rejecting tampered inputs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'yycode-hot-stage-'))
    try {
      const files = buildSampleHotFiles('1.1.4')
      const { gz, sha256 } = makeHotGz('1.1.4', '1.1.3', files)
      const parsed = parseAndValidateHotBundle(gz, '1.1.4')
      assert.equal(parsed.version, '1.1.4')

      // Path traversal must be rejected
      const badTraversal = makeHotGz('1.1.4', '1.1.3', {
        ...files,
        'plugin-brand/../../evil.js': files['plugin-brand/lib/index.js']!,
      })
      assert.throws(() => parseAndValidateHotBundle(badTraversal.gz, '1.1.4'), /非法路径/)

      // Missing required file must be rejected
      const missingFiles = { ...files }
      delete missingFiles['plugin-updater/lib/client.js']
      const badMissing = makeHotGz('1.1.4', '1.1.3', missingFiles)
      assert.throws(() => parseAndValidateHotBundle(badMissing.gz, '1.1.4'), /缺少必需文件/)

      // File checksum mismatch must be rejected
      const badFileSha = makeHotGz('1.1.4', '1.1.3', {
        ...files,
        'plugin-llm/lib/index.js': {
          sha256: '0'.repeat(64),
          contentBase64: files['plugin-llm/lib/index.js']!.contentBase64,
        },
      })
      assert.throws(() => parseAndValidateHotBundle(badFileSha.gz, '1.1.4'), /SHA-256/)

      const gzPath = join(root, 'yycode-hot-1.1.4.yyhot.gz')
      writeFileSync(gzPath, gz)
      const hotRoot = join(root, 'hot-plugins')

      // Outer sha256 mismatch rejected
      await assert.rejects(
        () => stageHotBundleRelease(hotRoot, gzPath, 'f'.repeat(64), '1.1.4', '1.1.3'),
        /SHA-256/,
      )
      // Base version below minBaseVersion rejected
      await assert.rejects(
        () => stageHotBundleRelease(hotRoot, gzPath, sha256, '1.1.4', '1.1.2'),
        /底座版本/,
      )

      const staged = await stageHotBundleRelease(hotRoot, gzPath, sha256, '1.1.4', '1.1.3')
      assert.equal(validateHotReleaseDir(staged.releaseDir), true)
      activatePendingHotRelease(hotRoot, staged.version, staged.minBaseVersion)

      const state = readHotPluginState(hotRoot)
      assert.equal(state.pendingVersion, '1.1.4')
      assert.equal(state.bootAttempts, 0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('enforces hot-plugin boot confirmation, boot-loop rollback, immediate failure rollback, and base retirement', async () => {
    const root = mkdtempSync(join(tmpdir(), 'yycode-hot-state-'))
    try {
      const hotRoot = join(root, 'hot-plugins')
      const stageVer = async (ver: string) => {
        const files = buildSampleHotFiles(ver)
        const { gz, sha256 } = makeHotGz(ver, '1.1.3', files)
        const gzPath = join(root, `hot-${ver}.yyhot.gz`)
        writeFileSync(gzPath, gz)
        return stageHotBundleRelease(hotRoot, gzPath, sha256, ver, '1.1.3')
      }

      // 1.1.4 staged and confirmed active
      await stageVer('1.1.4')
      activatePendingHotRelease(hotRoot, '1.1.4', '1.1.3')
      const sel1 = selectHotPluginRelease(hotRoot, '1.1.3')
      assert.ok(sel1)
      assert.equal(sel1.version, '1.1.4')
      assert.equal(sel1.isPending, true)
      assert.equal(readHotPluginState(hotRoot).bootAttempts, 1)
      confirmHotPluginBoot(hotRoot, '1.1.4')
      assert.equal(readHotPluginState(hotRoot).activeVersion, '1.1.4')
      assert.equal(readHotPluginState(hotRoot).pendingVersion, null)
      assert.equal(readHotPluginState(hotRoot).bootAttempts, 0)

      // 1.1.5 pending crashes twice without confirm -> auto rollback to active 1.1.4
      await stageVer('1.1.5')
      activatePendingHotRelease(hotRoot, '1.1.5', '1.1.3')
      assert.equal(selectHotPluginRelease(hotRoot, '1.1.3')?.version, '1.1.5')
      assert.equal(selectHotPluginRelease(hotRoot, '1.1.3')?.version, '1.1.5')
      const fallbackSel = selectHotPluginRelease(hotRoot, '1.1.3')
      assert.ok(fallbackSel)
      assert.equal(fallbackSel.version, '1.1.4')
      assert.equal(readHotPluginState(hotRoot).failedVersions.includes('1.1.5'), true)
      confirmHotPluginBoot(hotRoot, '1.1.4')

      // 1.1.6 fails immediately via failHotPluginBoot -> next boot falls back to 1.1.4
      await stageVer('1.1.6')
      activatePendingHotRelease(hotRoot, '1.1.6', '1.1.3')
      assert.equal(selectHotPluginRelease(hotRoot, '1.1.3')?.version, '1.1.6')
      failHotPluginBoot(hotRoot, '1.1.6')
      assert.equal(selectHotPluginRelease(hotRoot, '1.1.3')?.version, '1.1.4')
      assert.equal(readHotPluginState(hotRoot).failedVersions.includes('1.1.6'), true)
      confirmHotPluginBoot(hotRoot, '1.1.4')

      // Newer full installer (base 1.2.0) retires older active hot release (1.1.4)
      assert.equal(selectHotPluginRelease(hotRoot, '1.2.0'), null)
      assert.equal(readHotPluginState(hotRoot).activeVersion, null)
      assert.equal(existsSync(join(hotRoot, 'releases', '1.1.4')), false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('resolves writable macOS app bundles safely and builds injection-free seamless update script', () => {
    assert.equal(
      resolveMacAppBundlePath('/Applications/YYcode.app/Contents/MacOS/YYcode', false).ok,
      false,
    )
    assert.equal(
      resolveMacAppBundlePath('/Volumes/YYcode 1.1.2/YYcode.app/Contents/MacOS/YYcode', true).ok,
      false,
    )
    assert.equal(
      resolveMacAppBundlePath('/private/var/folders/x/T/AppTranslocation/ABC/d/YYcode.app/Contents/MacOS/YYcode', true).ok,
      false,
    )

    const sandbox = mkdtempSync(join(tmpdir(), 'yycode-app-bundle-'))
    try {
      const appDir = join(sandbox, 'YYcode.app')
      const binPath = join(appDir, 'Contents', 'MacOS', 'YYcode')
      mkdirSync(dirname(binPath), { recursive: true })
      writeFileSync(binPath, '')
      const writable = resolveMacAppBundlePath(binPath, true)
      assert.equal(writable.ok, true)
      if (writable.ok) {
        assert.equal(writable.appPath, appDir)
      }

      if (typeof process.getuid === 'function' && process.getuid() !== 0) {
        chmodSync(appDir, 0o555)
        try {
          assert.equal(resolveMacAppBundlePath(binPath, true).ok, false)
        } finally {
          chmodSync(appDir, 0o755)
        }
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }

    const script = buildMacSeamlessUpdateScript()
    assert.equal(script.includes('hdiutil attach "$DMG_PATH" -nobrowse -readonly -mountpoint "$MOUNT_POINT"'), true)
    assert.equal(script.includes('/usr/bin/ditto "$SRC_APP" "$STAGED_APP"'), true)
    assert.equal(script.includes('com.apple.quarantine'), true)
    assert.equal(script.includes('BACKUP_APP'), true)
    assert.equal(script.includes('/usr/bin/open "$TARGET_APP"'), true)
    assert.equal(script.includes('trap cleanup EXIT'), true)
  })

  it('tracks updateKind and seamlessInstallSupported in UpdaterStore', () => {
    const store = createUpdaterStore()
    assert.equal(store.getSnapshot().status.updateKind, 'none')
    assert.equal(store.getSnapshot().status.seamlessInstallSupported, false)

    store.setStatus({
      ...INITIAL_STATUS,
      hasUpdate: true,
      updateKind: 'hot',
      latestVersion: '1.1.4',
      fullDownloadUrl: 'https://yycode.dkai.top/downloads/YYcode-1.1.3-mac-arm64.dmg',
      seamlessInstallSupported: true,
      phase: 'ready',
    }, true)
    const snap = store.getSnapshot()
    assert.equal(snap.manualModalOpen, true)
    assert.equal(snap.status.updateKind, 'hot')
    assert.equal(snap.status.seamlessInstallSupported, true)
    assert.equal(snap.status.fullDownloadUrl, 'https://yycode.dkai.top/downloads/YYcode-1.1.3-mac-arm64.dmg')
  })

  it('computes safe popover menu coordinates for expanded, compact, and narrow viewports', () => {
    // Expanded sidebar: pops cleanly above the footer trigger
    const expanded = computePopoverPosition(
      { left: 10, right: 260, top: 720, bottom: 768, width: 250 },
      { width: 1280, height: 800 },
      true,
    )
    assert.deepEqual(expanded, { left: 10, bottom: 88, width: 250 })

    // Compact sidebar: pops to the right of the avatar aligned with bottom
    const compact = computePopoverPosition(
      { left: 12, right: 46, top: 740, bottom: 774, width: 34 },
      { width: 1280, height: 800 },
      false,
    )
    assert.deepEqual(compact, { left: 56, bottom: 26, width: 248 })

    // Narrow viewport clamping keeps menu inside left/right/bottom margins
    const clampedWide = computePopoverPosition(
      { left: 200, right: 320, top: 790, bottom: 820, width: 120 },
      { width: 260, height: 800 },
      true,
    )
    assert.deepEqual(clampedWide, { left: 12, bottom: 18, width: 240 })

    const clampedCompact = computePopoverPosition(
      { left: 220, right: 254, top: 760, bottom: 798, width: 34 },
      { width: 260, height: 800 },
      false,
    )
    assert.deepEqual(clampedCompact, { left: 8, bottom: 12, width: 248 })
  })

  it('filters thinking drafts, echoed reference images, and duplicates when selecting final generated images', () => {
    const draft1 = Buffer.from('draft-thin-cat')
    const echoedRef = Buffer.from('original-fat-cat')
    const finalImg = Buffer.from('final-thin-cat')

    // Real-world edit incident: [draft, echoedRef, finalImg] with ref=echoedRef -> keeps only finalImg
    const picked = selectFinalGeneratedImages(
      [
        { bytes: draft1, mimeType: 'image/png' },
        { bytes: echoedRef, mimeType: 'image/png' },
        { bytes: finalImg, mimeType: 'image/png' },
      ],
      [{ bytes: echoedRef, mimeType: 'image/png' }],
      1,
    )
    assert.equal(picked.length, 1)
    assert.deepEqual(picked[0]?.bytes, finalImg)

    // Excludes explicitly marked thought images even if they appear last
    const noThought = selectFinalGeneratedImages(
      [
        { bytes: finalImg, mimeType: 'image/png' },
        { bytes: draft1, mimeType: 'image/png', isThought: true },
      ],
      [],
      1,
    )
    assert.equal(noThought.length, 1)
    assert.deepEqual(noThought[0]?.bytes, finalImg)

    // Deduplicates identical outputs and preserves final occurrence ordering for requestedCount > 1
    const deduped = selectFinalGeneratedImages(
      [
        { bytes: draft1, mimeType: 'image/png' },
        { bytes: finalImg, mimeType: 'image/png' },
        { bytes: draft1, mimeType: 'image/png' },
      ],
      [],
      2,
    )
    assert.equal(deduped.length, 2)
    assert.deepEqual(deduped[0]?.bytes, finalImg)
    assert.deepEqual(deduped[1]?.bytes, draft1)

    // Fallback when upstream only returns bytes matching the input reference
    const onlyRef = selectFinalGeneratedImages(
      [{ bytes: echoedRef, mimeType: 'image/png' }],
      [{ bytes: echoedRef, mimeType: 'image/png' }],
      1,
    )
    assert.equal(onlyRef.length, 1)
    assert.deepEqual(onlyRef[0]?.bytes, echoedRef)

    // stripThinkBlocks removes draft URLs inside <think>/<thought> blocks
    const rawReply = '<think>草稿图 ![draft](https://example.com/draft.png)</think><thought>![t](https://example.com/t.png)</thought>完成：![final](https://example.com/final.png)'
    const cleaned = stripThinkBlocks(rawReply)
    assert.equal(cleaned.includes('draft.png'), false)
    assert.equal(cleaned.includes('t.png'), false)
    assert.equal(cleaned.includes('final.png'), true)
  })

  it('migrates only valid legacy yycode-session.json once without copying sessions or overriding logout', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'yycode-migrate-'))
    try {
      // 1. Copies valid session only, never copies sessions/ and leaves legacy untouched
      const legacy1 = join(tempRoot, 'legacy-1')
      const target1 = join(tempRoot, 'target-1')
      mkdirSync(join(legacy1, 'sessions'), { recursive: true })
      writeFileSync(join(legacy1, 'sessions', 'old-chat.jsonl'), '{"msg":"secret"}\n')
      writeFileSync(
        join(legacy1, 'yycode-session.json'),
        JSON.stringify({ deviceId: 'dev-1', refreshToken: 'tok-1', username: 'alice' }),
      )
      assert.equal(migrateLegacyYycodeSession(target1, legacy1), true)
      assert.equal(existsSync(join(target1, '.session-migrated')), true)
      assert.equal(existsSync(join(target1, 'sessions')), false)
      assert.equal(existsSync(join(legacy1, 'yycode-session.json')), true)
      assert.deepEqual(
        JSON.parse(readFileSync(join(target1, 'yycode-session.json'), 'utf8')),
        { deviceId: 'dev-1', refreshToken: 'tok-1', username: 'alice' },
      )

      // 2. Deleting target session (logout) does not re-import on subsequent launch
      unlinkSync(join(target1, 'yycode-session.json'))
      assert.equal(migrateLegacyYycodeSession(target1, legacy1), false)
      assert.equal(existsSync(join(target1, 'yycode-session.json')), false)

      // 3. Existing target session is never overwritten
      const target2 = join(tempRoot, 'target-2')
      mkdirSync(target2, { recursive: true })
      writeFileSync(
        join(target2, 'yycode-session.json'),
        JSON.stringify({ deviceId: 'dev-new', refreshToken: 'tok-new', username: 'bob' }),
      )
      assert.equal(migrateLegacyYycodeSession(target2, legacy1), false)
      assert.deepEqual(
        JSON.parse(readFileSync(join(target2, 'yycode-session.json'), 'utf8')),
        { deviceId: 'dev-new', refreshToken: 'tok-new', username: 'bob' },
      )
      assert.equal(existsSync(join(target2, '.session-migrated')), true)

      // 4. Corrupt or incomplete legacy files are safely ignored
      const legacyBad = join(tempRoot, 'legacy-bad')
      const targetBad = join(tempRoot, 'target-bad')
      mkdirSync(legacyBad, { recursive: true })
      writeFileSync(join(legacyBad, 'yycode-session.json'), '{not-json')
      assert.equal(migrateLegacyYycodeSession(targetBad, legacyBad), false)
      assert.equal(existsSync(join(targetBad, 'yycode-session.json')), false)
      assert.equal(existsSync(join(targetBad, '.session-migrated')), true)

      const legacyIncomplete = join(tempRoot, 'legacy-incomplete')
      const targetIncomplete = join(tempRoot, 'target-incomplete')
      mkdirSync(legacyIncomplete, { recursive: true })
      writeFileSync(join(legacyIncomplete, 'yycode-session.json'), JSON.stringify({ deviceId: 'dev-only' }))
      assert.equal(migrateLegacyYycodeSession(targetIncomplete, legacyIncomplete), false)
      assert.equal(existsSync(join(targetIncomplete, 'yycode-session.json')), false)
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  it('resolves desktop home to ~/.yycode by default and respects explicit DSH_HOME', () => {
    const prevHome = process.env.DSH_HOME
    try {
      delete process.env.DSH_HOME
      const defaults = resolveDesktopPaths()
      assert.equal(defaults.home, join(homedir(), '.yycode'))
      assert.equal(defaults.profile, join(homedir(), '.yycode', 'profiles', 'desktop'))
      assert.equal(defaults.lock, join(homedir(), '.yycode', 'profiles', 'desktop', 'lock'))

      const custom = '/tmp/yycode-custom-home-test'
      process.env.DSH_HOME = custom
      const overridden = resolveDesktopPaths()
      assert.equal(overridden.home, custom)
      assert.equal(overridden.profile, join(custom, 'profiles', 'desktop'))
    } finally {
      if (prevHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevHome
    }
  })

  it('parses inline SSE errors and classifies provider errors cleanly', () => {
    const e1 = parseSseData('{"error":{"message":"server busy","type":"overloaded_error","code":"busy"}}')
    assert.deepEqual(e1.error, { message: 'server busy', type: 'overloaded_error', code: 'busy' })

    const e2 = parseSseData('{"type":"error","error":{"message":"rate limit hit","type":"rate_limit_error"}}')
    assert.deepEqual(e2.error, { message: 'rate limit hit', type: 'rate_limit_error' })

    const e3 = parseSseData('{"error":"plain error text"}')
    assert.deepEqual(e3.error, { message: 'plain error text' })

    assert.equal(classifyProviderError(401, '{"error":{"message":"bad key"}}').code, 'AUTH')
    assert.equal(classifyProviderError(403, '{"error":{"message":"forbidden"}}').code, 'AUTH')
    assert.equal(classifyProviderError(402, '{"error":{"message":"insufficient balance"}}').code, 'QUOTA')
    assert.equal(classifyProviderError(400, '{"error":{"message":"可用积分不足，请充值"}}').code, 'QUOTA')
    assert.equal(classifyProviderError(429, '{"error":{"message":"too many requests"}}').code, 'RATE_LIMIT')
    assert.equal(classifyProviderError(400, '{"error":{"message":"maximum context length is 200000"}}').code, 'CONTEXT_WINDOW_EXCEEDED')
    assert.equal(classifyProviderError(400, '{"error":{"message":"invalid parameter foo"}}').code, 'INVALID_REQUEST')
    assert.equal(classifyProviderError(502, '{"error":{"message":"newapi channel 3 failed sk-secret"}}').code, 'SERVER')
    assert.equal(
      classifyProviderError(502, '{"error":{"message":"newapi channel 3 failed sk-secret"}}').message,
      '服务暂时繁忙，请稍后重试',
    )
    assert.equal(
      classifyProviderError(undefined, '', { type: 'overloaded_error', message: 'overloaded' }).code,
      'SERVER',
    )
  })

  it('surfaces retryable failures instead of fake stop on empty, truncated, errored, or invalid-tool streams', async () => {
    const origFetch = globalThis.fetch
    const makeCtx = () => ({
      yycodeAuth: {
        apiBaseUrl: 'https://example.invalid',
        buildStatus: () => ({ authenticated: true }),
        getValidAccessToken: async () => ({ accessToken: 'tok', deviceId: 'dev' }),
        notifyBalanceChanged: () => undefined,
      },
      yycodeImage: { setDefaultDrawModel: () => undefined },
      get: () => undefined,
      emit: () => undefined,
    })

    const sseResponse = (body: string) => new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })

    const collectFinish = async (adapter: YycodeLlmAdapter) => {
      const chunks = []
      for await (const ch of adapter.stream({
        provider: 'yycode-gpt',
        model: 'gpt-test',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) {
        chunks.push(ch)
      }
      return chunks.at(-1)
    }

    try {
      const adapter = new YycodeLlmAdapter(makeCtx() as never)

      // 1. 200 SSE returning only [DONE] -> EMPTY_RESPONSE
      globalThis.fetch = (async () => sseResponse('data: [DONE]\n\n')) as typeof fetch
      const f1 = await collectFinish(adapter)
      assert.equal(f1?.type, 'finish')
      assert.equal(f1?.reason.kind, 'error')
      if (f1?.type === 'finish' && f1.reason.kind === 'error') {
        assert.equal(f1.reason.failure.code, 'EMPTY_RESPONSE')
      }

      // 2. 200 SSE with reasoning only and no text/tool calls -> EMPTY_RESPONSE
      globalThis.fetch = (async () => sseResponse(
        'data: {"choices":[{"delta":{"reasoning_content":"hmm"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      )) as typeof fetch
      const f2 = await collectFinish(adapter)
      assert.equal(f2?.type, 'finish')
      assert.equal(f2?.reason.kind, 'error')
      if (f2?.type === 'finish' && f2.reason.kind === 'error') {
        assert.equal(f2.reason.failure.code, 'EMPTY_RESPONSE')
      }

      // 3. Truncated stream without [DONE] or finish_reason -> TRANSPORT
      globalThis.fetch = (async () => sseResponse(
        'data: {"choices":[{"delta":{"reasoning_content":"thinking..."}}]}\n\n',
      )) as typeof fetch
      const f3 = await collectFinish(adapter)
      assert.equal(f3?.type, 'finish')
      assert.equal(f3?.reason.kind, 'error')
      if (f3?.type === 'finish' && f3.reason.kind === 'error') {
        assert.equal(f3.reason.failure.code, 'TRANSPORT')
      }

      // 4. Inline SSE error -> SERVER
      globalThis.fetch = (async () => sseResponse(
        'data: {"error":{"type":"overloaded_error","message":"upstream overloaded"}}\n\n',
      )) as typeof fetch
      const f4 = await collectFinish(adapter)
      assert.equal(f4?.type, 'finish')
      assert.equal(f4?.reason.kind, 'error')
      if (f4?.type === 'finish' && f4.reason.kind === 'error') {
        assert.equal(f4.reason.failure.code, 'SERVER')
      }

      // 5. HTTP 502/503 -> SERVER
      for (const status of [502, 503]) {
        globalThis.fetch = (async () => new Response('{"error":{"message":"bad gateway"}}', {
          status,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch
        const f5 = await collectFinish(adapter)
        assert.equal(f5?.type, 'finish')
        assert.equal(f5?.reason.kind, 'error')
        if (f5?.type === 'finish' && f5.reason.kind === 'error') {
          assert.equal(f5.reason.failure.code, 'SERVER')
          assert.equal(f5.reason.failure.status, status)
        }
      }

      // 6. finish_reason: "length" -> max-tokens
      globalThis.fetch = (async () => sseResponse(
        'data: {"choices":[{"delta":{"content":"partial text"},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n',
      )) as typeof fetch
      const f6 = await collectFinish(adapter)
      assert.equal(f6?.type, 'finish')
      assert.deepEqual(f6?.reason, { kind: 'max-tokens' })

      // 7. Truncated invalid tool JSON when finish_reason !== 'length' -> INVALID_TOOL_ARGUMENTS
      globalThis.fetch = (async () => sseResponse(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read","arguments":"{\\"path\\":"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n',
      )) as typeof fetch
      const f7 = await collectFinish(adapter)
      assert.equal(f7?.type, 'finish')
      assert.equal(f7?.reason.kind, 'error')
      if (f7?.type === 'finish' && f7.reason.kind === 'error') {
        assert.equal(f7.reason.failure.code, 'INVALID_TOOL_ARGUMENTS')
      }

      // 8. Mid-conversation content_filter -> CONTENT_REFUSED
      globalThis.fetch = (async () => sseResponse(
        'data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\ndata: [DONE]\n\n',
      )) as typeof fetch
      const f8 = await collectFinish(adapter)
      assert.equal(f8?.type, 'finish')
      assert.equal(f8?.reason.kind, 'error')
      if (f8?.type === 'finish' && f8.reason.kind === 'error') {
        assert.equal(f8.reason.failure.code, 'CONTENT_REFUSED')
      }
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('converts mid-conversation system/developer messages to reminders and preserves tool images after tool blocks', async () => {
    const origFetch = globalThis.fetch
    let capturedBody: { messages?: Array<Record<string, unknown>> } | null = null
    const pngBytes = new Uint8Array([137, 80, 78, 71])

    const fakeCtx = {
      yycodeAuth: {
        apiBaseUrl: 'https://example.invalid',
        buildStatus: () => ({ authenticated: true }),
        getValidAccessToken: async () => ({ accessToken: 'tok', deviceId: 'dev' }),
        notifyBalanceChanged: () => undefined,
      },
      yycodeImage: { setDefaultDrawModel: () => undefined },
      get: (key: string) => {
        if (key !== 'attachments') return undefined
        return {
          readImage: async () => ({
            data: pngBytes,
            ref: { mediaType: 'image/png', name: 'page-1.png' },
          }),
        }
      },
      emit: () => undefined,
    }

    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<Record<string, unknown>> }
      return new Response(
        'data: {"choices":[{"delta":{"content":"收到图片"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
      )
    }) as typeof fetch

    try {
      const adapter = new YycodeLlmAdapter(fakeCtx as never)
      const chunks = []
      for await (const ch of adapter.stream({
        provider: 'yycode-claude',
        model: 'claude-sonnet-5-5',
        system: 'Leading system',
        messages: [
          {
            role: 'developer',
            content: [{ type: 'text', text: 'Pre-convo dev rule' }],
          },
          {
            role: 'user',
            content: [{ type: 'text', text: '看下 PDF' }],
          },
          {
            role: 'assistant',
            content: [
              { type: 'tool-call', id: 'tc1' as never, name: 'document_render', arguments: '{}' },
              { type: 'tool-call', id: 'tc2' as never, name: 'read', arguments: '{}' },
            ],
          },
          {
            role: 'tool',
            toolCallId: undefined as never,
            source: { kind: 'tool', callId: 'tc1' } as never,
            content: [
              {
                type: 'image',
                attachment: { id: 'att1', mediaType: 'image/png', bytes: 4, width: 1, height: 1 } as never,
              },
            ],
          },
          {
            role: 'tool',
            toolCallId: 'tc2' as never,
            content: [{ type: 'text', text: 'ok' }],
          },
          {
            role: 'system',
            content: [{ type: 'text', text: 'Mid note </system-reminder>' }],
          },
        ] as never,
      })) {
        chunks.push(ch)
      }

      assert.equal(chunks.at(-1)?.type, 'finish')
      const msgs = capturedBody?.messages ?? []
      // Leading system + developer merged into one leading system message
      assert.equal(msgs[0]?.role, 'system')
      assert.equal(msgs[0]?.content, 'Leading system\n\nPre-convo dev rule')
      assert.equal(msgs[1]?.role, 'user')
      assert.equal(msgs[2]?.role, 'assistant')
      // Both tool messages stay contiguous with tool_call_id preserved (including source.callId fallback)
      assert.equal(msgs[3]?.role, 'tool')
      assert.equal(msgs[3]?.tool_call_id, 'tc1')
      assert.equal(msgs[3]?.content, '(工具返回了图片，请查看下方图片)')
      assert.equal(msgs[4]?.role, 'tool')
      assert.equal(msgs[4]?.tool_call_id, 'tc2')
      assert.equal(msgs[4]?.content, 'ok')
      // Tool images flushed strictly after the contiguous tool block
      assert.equal(msgs[5]?.role, 'user')
      assert.ok(Array.isArray(msgs[5]?.content))
      assert.equal((msgs[5]?.content as Array<{ type: string }>)[1]?.type, 'image_url')
      // Mid-conversation system converted to user <system-reminder> with escaped closing tag (and Claude cache_control breakpoint)
      assert.equal(msgs[6]?.role, 'user')
      assert.deepEqual(msgs[6]?.content, [
        {
          type: 'text',
          text: '<system-reminder>\nMid note <\\/system-reminder>\n</system-reminder>',
          cache_control: { type: 'ephemeral' },
        },
      ])
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('enables tool-skill and Windows/Office guidance in bundle-yycode cordis.patch.yml', () => {
    const patchPath = join(import.meta.dirname, '..', 'bundle-yycode', 'cordis.patch.yml')
    const patch = readFileSync(patchPath, 'utf8')
    assert.ok(patch.includes('id: tool-skill'))
    assert.ok(patch.includes('@deepseek-ai/dsh-tool-skill'))
    assert.ok(patch.includes('id: tool-document'))
    assert.ok(patch.includes('npm.cmd'))
    assert.ok(patch.includes('load_workspace_dependencies'))
    assert.ok(patch.includes('pypdf'))
    assert.ok(!patch.includes('createRequire(baseUrl)'))
  })

  it('parses prompt cache and reasoning tokens across OpenAI, Gemini, DeepSeek, and Claude usage formats', () => {
    // 1. OpenAI / Gemini / NewAPI standard (inclusive prompt_tokens)
    const u1 = parseSseData(JSON.stringify({
      usage: {
        prompt_tokens: 50000,
        completion_tokens: 1200,
        total_tokens: 51200,
        prompt_tokens_details: { cached_tokens: 42000 },
        completion_tokens_details: { reasoning_tokens: 400 },
      },
    })).usage
    assert.deepEqual(u1, {
      inputTokens: 8000,
      outputTokens: 1200,
      totalTokens: 51200,
      cacheReadTokens: 42000,
      reasoningTokens: 400,
    })

    // 2. DeepSeek prompt_cache_hit_tokens (inclusive prompt_tokens, no total_tokens)
    const u2 = parseUsageObject({
      prompt_tokens: 10000,
      completion_tokens: 500,
      prompt_cache_hit_tokens: 8000,
    })
    assert.deepEqual(u2, {
      inputTokens: 2000,
      outputTokens: 500,
      totalTokens: 10500,
      cacheReadTokens: 8000,
    })

    // 3. Claude via NewAPI - inclusive prompt_tokens with read + creation
    const u3 = parseUsageObject({
      prompt_tokens: 12000,
      completion_tokens: 300,
      total_tokens: 12300,
      cache_read_input_tokens: 7000,
      cache_creation_input_tokens: 3000,
    })
    assert.deepEqual(u3, {
      inputTokens: 2000,
      outputTokens: 300,
      totalTokens: 12300,
      cacheReadTokens: 7000,
      cacheWriteTokens: 3000,
    })
    assert.equal(u3!.inputTokens + (u3!.cacheReadTokens ?? 0) + (u3!.cacheWriteTokens ?? 0) + u3!.outputTokens, u3!.totalTokens)

    // 4. Claude native / disjoint input_tokens
    const u4 = parseUsageObject({
      input_tokens: 1500,
      output_tokens: 250,
      cache_read_input_tokens: 9000,
      cache_creation_input_tokens: 500,
    })
    assert.deepEqual(u4, {
      inputTokens: 1500,
      outputTokens: 250,
      totalTokens: 11250,
      cacheReadTokens: 9000,
      cacheWriteTokens: 500,
    })

    // 5. Claude relay using prompt_tokens in disjoint mode (total_tokens === prompt + read + write + completion)
    const u5 = parseUsageObject({
      prompt_tokens: 1000,
      completion_tokens: 200,
      total_tokens: 10200,
      cache_read_input_tokens: 8000,
      cache_creation_input_tokens: 1000,
    })
    assert.deepEqual(u5, {
      inputTokens: 1000,
      outputTokens: 200,
      totalTokens: 10200,
      cacheReadTokens: 8000,
      cacheWriteTokens: 1000,
    })

    // 6. Gemini raw cached_content_token_count
    const u6 = parseUsageObject({
      prompt_tokens: 20000,
      completion_tokens: 1000,
      total_tokens: 21000,
      cached_content_token_count: 15000,
    })
    assert.deepEqual(u6, {
      inputTokens: 5000,
      outputTokens: 1000,
      totalTokens: 21000,
      cacheReadTokens: 15000,
    })

    // 7. Drops invalid reasoning_tokens exceeding completion_tokens so token-meter accepts sample
    const u7 = parseUsageObject({
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      completion_tokens_details: { reasoning_tokens: 80 },
    })
    assert.deepEqual(u7, {
      inputTokens: 100,
      outputTokens: 50,
      totalTokens: 150,
    })
  })

  it('applies Claude ephemeral cache_control breakpoints without mutating original messages', () => {
    const longSys = 'S'.repeat(1024)
    const origStrMsgs = [
      { role: 'system', content: longSys },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'latest' },
    ]
    const transformedStr = applyClaudeCacheControl(origStrMsgs)
    assert.equal(typeof origStrMsgs[0]?.content, 'string')
    assert.equal(typeof origStrMsgs[3]?.content, 'string')
    assert.deepEqual(transformedStr[0]?.content, [
      { type: 'text', text: longSys, cache_control: { type: 'ephemeral' } },
    ])
    assert.equal(transformedStr[1]?.content, 'first')
    assert.deepEqual(transformedStr[3]?.content, [
      { type: 'text', text: 'latest', cache_control: { type: 'ephemeral' } },
    ])

    const origArrMsgs = [
      { role: 'system', content: 'short' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'caption' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
        ],
      },
    ]
    const transformedArr = applyClaudeCacheControl(origArrMsgs)
    assert.equal(transformedArr[0]?.content, 'short')
    assert.equal('cache_control' in (origArrMsgs[1]!.content as Array<Record<string, unknown>>)[1]!, false)
    assert.deepEqual((transformedArr[1]?.content as Array<Record<string, unknown>>)[1], {
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,AAAA' },
      cache_control: { type: 'ephemeral' },
    })
  })

  it('sends cache-friendly request params per provider and auto-downgrades on HTTP 400', async () => {
    const origFetch = globalThis.fetch
    const makeCtx = () => ({
      yycodeAuth: {
        apiBaseUrl: 'https://example.invalid',
        buildStatus: () => ({ authenticated: true }),
        getValidAccessToken: async () => ({ accessToken: 'tok', deviceId: 'dev' }),
        notifyBalanceChanged: () => undefined,
      },
      yycodeImage: { setDefaultDrawModel: () => undefined },
      get: () => undefined,
      emit: () => undefined,
    })

    try {
      const adapter = new YycodeLlmAdapter(makeCtx() as never)

      // 1. GPT sends stream_options + prompt_cache_key and auto-downgrades each on HTTP 400
      const gptPayloads: Array<Record<string, unknown>> = []
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        gptPayloads.push(body)
        if (gptPayloads.length === 1) {
          return new Response('{"error":{"message":"unknown parameter: prompt_cache_key"}}', { status: 400 })
        }
        if (gptPayloads.length === 2) {
          return new Response('{"error":{"message":"stream_options is not supported"}}', { status: 400 })
        }
        return new Response(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        )
      }) as typeof fetch

      const gptChunks = []
      for await (const ch of adapter.stream({
        provider: 'yycode-gpt',
        model: 'gpt-6.3-astra',
        sessionId: 'sess-123' as never,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) {
        gptChunks.push(ch)
      }
      assert.equal(gptChunks.at(-1)?.type, 'finish')
      assert.equal(gptPayloads.length, 3)
      assert.deepEqual(gptPayloads[0]?.stream_options, { include_usage: true })
      assert.equal(gptPayloads[0]?.prompt_cache_key, 'yycode:sess-123')
      assert.equal('prompt_cache_key' in gptPayloads[1]!, false)
      assert.deepEqual(gptPayloads[1]?.stream_options, { include_usage: true })
      assert.equal('stream_options' in gptPayloads[2]!, false)

      // 2. Claude injects cache_control and falls back to plain strings on HTTP 400
      const claudePayloads: Array<Record<string, unknown>> = []
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        claudePayloads.push(body)
        if (claudePayloads.length === 1) {
          return new Response('{"error":{"message":"cache_control is unsupported"}}', { status: 400 })
        }
        return new Response(
          'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        )
      }) as typeof fetch

      const claudeChunks = []
      for await (const ch of adapter.stream({
        provider: 'yycode-claude',
        model: 'claude-sonnet-5-5',
        system: 'S'.repeat(1200),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      })) {
        claudeChunks.push(ch)
      }
      assert.equal(claudeChunks.at(-1)?.type, 'finish')
      assert.equal(claudePayloads.length, 2)
      assert.equal('prompt_cache_key' in claudePayloads[0]!, false)
      const firstSys = (claudePayloads[0]?.messages as Array<{ content: unknown }>)[0]?.content
      assert.ok(Array.isArray(firstSys))
      const fallbackSys = (claudePayloads[1]?.messages as Array<{ content: unknown }>)[0]?.content
      assert.equal(typeof fallbackSys, 'string')

      // 3. Gemini sends stream_options only (no prompt_cache_key / cache_control) and emits cached usage
      let geminiPayload: Record<string, unknown> | undefined
      globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        geminiPayload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        return new Response(
          'data: {"choices":[{"delta":{"content":"done"},"finish_reason":"stop"}]}\n\n'
          + 'data: {"choices":[],"usage":{"prompt_tokens":30000,"completion_tokens":500,"total_tokens":30500,"prompt_tokens_details":{"cached_tokens":24000}}}\n\n'
          + 'data: [DONE]\n\n',
          { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
        )
      }) as typeof fetch

      const geminiChunks = []
      for await (const ch of adapter.stream({
        provider: 'yycode-gemini',
        model: 'gemini-4-neon',
        sessionId: 'sess-gem' as never,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) {
        geminiChunks.push(ch)
      }
      assert.deepEqual(geminiPayload?.stream_options, { include_usage: true })
      assert.equal('prompt_cache_key' in (geminiPayload ?? {}), false)
      assert.equal(typeof (geminiPayload?.messages as Array<{ content: unknown }>)[0]?.content, 'string')
      const usageChunk = geminiChunks.find((c) => c.type === 'usage')
      assert.deepEqual(usageChunk, {
        type: 'usage',
        usage: {
          inputTokens: 6000,
          outputTokens: 500,
          totalTokens: 30500,
          cacheReadTokens: 24000,
        },
      })
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
