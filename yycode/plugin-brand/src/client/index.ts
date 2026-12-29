import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import thinkingLogoUrl from './assets/thinking-logo.png'
import thinkingChevronUrl from './assets/thinking-chevron.png'
import { YycodeBrandMark, YycodeBrandName, YycodeHeroFrame, YycodeHeroHeadline } from './Brand.tsx'

export const inject = ['slots']

const THINKING_STYLE_ID = 'yycode-thinking-style'
const THINKING_ANIM_CLASS = 'yycode-thinking-anim'

const CHAT_LOCALE_OVERRIDES: Record<string, Record<string, string>> = {
  zh: {
    'chat.deepDiving': '努力思考中',
    'chat.deepDivingFor': '努力思考中，用时 {duration} ···',
    'message.failure.accountSignedOut': '任务已因退出 YYcode 登录而停止。',
    'message.failure.interrupted': 'YYcode 服务在本轮完成前退出，重新启动后本轮已中止。未完成的工具调用结果未知。',
    'message.failure.accountSignInRequired': '请先登录 YYcode 账号后再试。',
  },
  en: {
    'chat.deepDiving': 'Thinking hard',
    'chat.deepDivingFor': 'Thinking hard for {duration} ···',
    'message.failure.accountSignedOut': 'Stopped because you signed out of YYcode.',
    'message.failure.interrupted': 'The YYcode host exited before this turn finished, so the turn was closed on restart.',
    'message.failure.accountSignInRequired': 'Please sign in to YYcode first.',
  },
}

interface LocaleLike {
  getLocale(): { active: string }
  translate?: (ns: string, key: string, params?: Record<string, unknown>) => string
}

const THINKING_CSS = `
[data-chat-running] [class*="runningIcon"] {
  display: none !important;
}
.${THINKING_ANIM_CLASS} {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: none;
  height: 18px;
  margin-right: 2px;
  user-select: none;
}
.yycode-thinking-logo {
  height: 16px;
  width: auto;
  display: block;
  animation: yycode-logo-breathe 1.6s ease-in-out infinite;
}
.yycode-thinking-arrows {
  display: inline-flex;
  align-items: center;
  margin-left: 1px;
}
.yycode-thinking-chevron {
  height: 10px;
  width: auto;
  display: block;
  margin-left: -1px;
  opacity: 0.25;
  filter: drop-shadow(0 0 0.7px rgba(13, 148, 136, 0.42));
  animation: yycode-chevron-wave 1.15s ease-in-out infinite;
}
.yycode-thinking-chevron:first-child {
  margin-left: 0;
}
.yycode-thinking-chevron:nth-child(2) {
  animation-delay: 0.16s;
}
.yycode-thinking-chevron:nth-child(3) {
  animation-delay: 0.32s;
}
@keyframes yycode-logo-breathe {
  0%, 100% {
    transform: scale(1);
    filter: drop-shadow(0 0 0 rgba(20, 184, 166, 0));
  }
  50% {
    transform: scale(1.07);
    filter: drop-shadow(0 0 4px rgba(20, 184, 166, 0.45));
  }
}
@keyframes yycode-chevron-wave {
  0%, 100% {
    opacity: 0.22;
    transform: translateX(-1.5px) scale(0.92);
  }
  38% {
    opacity: 1;
    transform: translateX(1.5px) scale(1.08);
  }
  68% {
    opacity: 0.45;
    transform: translateX(0.5px) scale(0.98);
  }
}
@media (prefers-reduced-motion: reduce) {
  .yycode-thinking-logo {
    animation: none;
  }
  .yycode-thinking-chevron {
    animation: none;
    opacity: 0.85;
  }
}
[class*="brandIdentity"]:has([data-yycode-sidebar-brand-name]) {
  height: 40px !important;
  gap: 8px !important;
}
[class*="brandIdentity"]:has([data-yycode-sidebar-brand-name]) [data-yycode-brand-mark] {
  width: 40px !important;
  height: 40px !important;
  margin-left: -2px;
}
[class*="brandName"]:has([data-yycode-sidebar-brand-name]) {
  height: auto !important;
  line-height: 1 !important;
  letter-spacing: -0.025em !important;
}
[data-windows-titlebar] [class*="brandIdentity"]:has([data-yycode-sidebar-brand-name]) {
  height: 34px !important;
  gap: 7px !important;
}
[data-windows-titlebar] [class*="brandIdentity"]:has([data-yycode-sidebar-brand-name]) [data-yycode-brand-mark] {
  width: 34px !important;
  height: 34px !important;
}
[data-windows-titlebar] [data-yycode-sidebar-brand-name] {
  font-size: 19px !important;
}
[class*="railMark"] [data-yycode-brand-mark] {
  width: 28px !important;
  height: 28px !important;
}
`

function interpolate(template: string, params?: Record<string, unknown>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in params ? String(params[name]) : match,
  )
}

function createThinkingAnimNode(): HTMLSpanElement {
  const wrap = document.createElement('span')
  wrap.className = THINKING_ANIM_CLASS
  wrap.setAttribute('aria-hidden', 'true')

  const logo = document.createElement('img')
  logo.src = thinkingLogoUrl
  logo.alt = ''
  logo.className = 'yycode-thinking-logo'
  wrap.appendChild(logo)

  const arrows = document.createElement('span')
  arrows.className = 'yycode-thinking-arrows'
  for (let i = 0; i < 3; i++) {
    const chev = document.createElement('img')
    chev.src = thinkingChevronUrl
    chev.alt = ''
    chev.className = 'yycode-thinking-chevron'
    arrows.appendChild(chev)
  }
  wrap.appendChild(arrows)
  return wrap
}

function syncRunningIndicators(): void {
  const rows = document.querySelectorAll('[data-chat-running]')
  if (rows.length === 0) return
  for (const row of rows) {
    const content = row.querySelector('[class*="runningContent"]')
    if (content && !content.querySelector(`.${THINKING_ANIM_CLASS}`)) {
      content.insertBefore(createThinkingAnimNode(), content.firstChild)
    }

    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node !== null) {
      const val = node.nodeValue
      if (val && (val.includes('深度求索中') || val.includes('Deep diving'))) {
        const next = val.replaceAll('深度求索中', '努力思考中').replaceAll('Deep diving', 'Thinking hard')
        if (next !== val) node.nodeValue = next
      }
      node = walker.nextNode()
    }

    const shimmerNodes = row.querySelectorAll('[data-shimmer-text]')
    for (const el of shimmerNodes) {
      const attr = el.getAttribute('data-shimmer-text')
      if (attr && (attr.includes('深度求索中') || attr.includes('Deep diving'))) {
        const next = attr.replaceAll('深度求索中', '努力思考中').replaceAll('Deep diving', 'Thinking hard')
        if (next !== attr) el.setAttribute('data-shimmer-text', next)
      }
    }
  }
}

export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    if (typeof document === 'undefined') return
    const normalizeTitle = () => {
      const current = document.title
      const next = current
        ? current.replace(/DSH\s*(?:本地构建|Local Build)|DeepSeek Harness/g, 'YYcode')
        : 'YYcode'
      if (next !== current) document.title = next
    }
    normalizeTitle()
    const observer = new MutationObserver(normalizeTitle)
    observer.observe(document.head, { childList: true, subtree: true, characterData: true })
    return () => { observer.disconnect() }
  })

  ctx.inject(['locale'], (scope) => {
    const locale = scope.get('locale') as LocaleLike | undefined
    if (!locale || typeof locale.translate !== 'function') return
    const origTranslate = locale.translate.bind(locale)
    const wrapped = (ns: string, key: string, params?: Record<string, unknown>): string => {
      if (ns === 'chat') {
        const active = locale.getLocale().active.toLowerCase()
        const bucket = active.startsWith('zh') ? CHAT_LOCALE_OVERRIDES.zh : CHAT_LOCALE_OVERRIDES.en
        const tpl = bucket?.[key]
        if (tpl !== undefined) return interpolate(tpl, params)
      }
      return origTranslate(ns, key, params)
    }
    scope.effect(() => {
      locale.translate = wrapped
      return () => {
        if (locale.translate === wrapped) {
          locale.translate = origTranslate
        }
      }
    })
  })

  ctx.effect(() => {
    if (typeof document === 'undefined') return
    let style = document.getElementById(THINKING_STYLE_ID) as HTMLStyleElement | null
    if (!style) {
      style = document.createElement('style')
      style.id = THINKING_STYLE_ID
      style.textContent = THINKING_CSS
      document.head.appendChild(style)
    }
    return () => {
      document.getElementById(THINKING_STYLE_ID)?.remove()
    }
  })

  ctx.effect(() => {
    if (typeof document === 'undefined' || !document.body) return
    syncRunningIndicators()
    const observer = new MutationObserver(() => {
      syncRunningIndicators()
    })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-shimmer-text'],
    })
    return () => { observer.disconnect() }
  })

  ctx.slots.inject('conversation.hero.frame', () =>
    ctx.slots.register({ name: 'conversation.hero.frame', id: 'yycode-hero-frame' }, YycodeHeroFrame),
  )
  ctx.slots.inject('conversation.hero.brand.mark', () =>
    ctx.slots.register({ name: 'conversation.hero.brand.mark' }, YycodeBrandMark),
  )
  ctx.slots.inject('conversation.hero.headline', () =>
    ctx.slots.register({ name: 'conversation.hero.headline', id: 'yycode-hero-headline' }, YycodeHeroHeadline),
  )
  ctx.slots.inject('sidebar.brand.mark', () =>
    ctx.slots.inject('sidebar.brand.name', function* () {
      yield ctx.slots.register({ name: 'sidebar.brand.mark' }, YycodeBrandMark)
      yield ctx.slots.register({ name: 'sidebar.brand.name' }, YycodeBrandName)
    }),
  )
}
