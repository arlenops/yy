import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { verifyCallbackState } from '../plugin-auth/src/index.ts'
import { detectImageMime, isDedicatedImagesApiModel, mimeToExt } from '../plugin-image/src/index.ts'
import { extractApiErrorMessage, groupToProvider, isAuxiliaryPrompt, parseSseData, sanitizeSystemPrompt, ThinkTagSplitter, YycodeLlmAdapter } from '../plugin-llm/src/index.ts'
import { createUpdaterStore, INITIAL_STATUS } from '../plugin-updater/src/client/updateStore.ts'
import { compareSemver, isAllowedDownloadUrl, sanitizeInstallerFilename } from '../plugin-updater/src/index.ts'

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
})
