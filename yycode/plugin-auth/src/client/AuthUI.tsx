import { useEffect, useState, useSyncExternalStore } from 'react'
import logoUrl from './assets/yycode-logo.png'
import css from './Auth.module.css'

export interface ClientAuthStatus {
  authenticated: boolean
  username: string | null
  balancePoints: number
  usedPoints: number
  rechargeUrl: string
  portalUrl: string
  browserAuthPending: boolean
  browserAuthUrl: string | null
  lastError: string | null
}

const INITIAL_STATUS: ClientAuthStatus = {
  authenticated: false,
  username: null,
  balancePoints: 0,
  usedPoints: 0,
  rechargeUrl: 'https://chat.dkai.top/list/#/home?yycode=1',
  portalUrl: 'https://chat.dkai.top/list/#/home?yycode=1',
  browserAuthPending: false,
  browserAuthUrl: null,
  lastError: null,
}

let loaded = false
let currentStatus: ClientAuthStatus = INITIAL_STATUS
let sourceStarted = false
let pollTimer: number | null = null
let lastFocusFetch = 0
const listeners = new Set<() => void>()

function emit(): void {
  for (const fn of listeners) fn()
}

function syncPollingTimer(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
  if (currentStatus.browserAuthPending) {
    pollTimer = window.setInterval(() => {
      void fetchStatus(false)
    }, 1500)
  } else if (currentStatus.authenticated) {
    pollTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void fetchStatus(false)
      }
    }, 30_000)
  }
}

function setStatus(next: ClientAuthStatus): void {
  currentStatus = next
  loaded = true
  syncPollingTimer()
  emit()
}

async function fetchStatus(forceRefresh = false): Promise<void> {
  try {
    const resp = await fetch(`/api/yycode/auth/status${forceRefresh ? '?refresh=1' : ''}`, {
      credentials: 'same-origin',
      cache: 'no-store',
    })
    if (!resp.ok) return
    const data = (await resp.json()) as ClientAuthStatus
    setStatus(data)
  } catch {
    loaded = true
    emit()
  }
}

function ensureStoreStarted(): void {
  if (sourceStarted || typeof window === 'undefined') return
  sourceStarted = true
  void fetchStatus(false)
  const onFocus = () => {
    const now = Date.now()
    if (now - lastFocusFetch < 4000) return
    lastFocusFetch = now
    if (currentStatus.browserAuthPending || currentStatus.authenticated) {
      void fetchStatus(currentStatus.authenticated)
    }
  }
  window.addEventListener('focus', onFocus)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') onFocus()
  })
}

function useYycodeAuth(): { loaded: boolean; status: ClientAuthStatus } {
  useEffect(() => {
    ensureStoreStarted()
  }, [])
  const snapshot = useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
    () => currentStatus,
    () => INITIAL_STATUS,
  )
  return { loaded, status: snapshot }
}

function formatPts(val: number): string {
  if (!Number.isFinite(val)) return '0.00'
  if (Math.abs(val) < 0.01 && val !== 0) return val.toFixed(4)
  return val.toFixed(2)
}

export function YycodeLoginGate() {
  const { loaded: isLoaded, status } = useYycodeAuth()
  const [showPair, setShowPair] = useState(false)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  if (!isLoaded || status.authenticated) return null

  const displayError = error || status.lastError

  const handleBrowserLogin = async () => {
    setBusy(true)
    setError(null)
    try {
      const resp = await fetch('/api/yycode/auth/start-browser', {
        method: 'POST',
        credentials: 'same-origin',
      })
      const data = (await resp.json().catch(() => ({}))) as { authUrl?: string; error?: string }
      if (!resp.ok || !data.authUrl) {
        setError(data.error || '启动浏览器授权失败，可使用下方配对码登录')
        return
      }
      window.open(data.authUrl, '_blank', 'noopener,noreferrer')
      void fetchStatus(false)
    } catch {
      setError('网络请求失败，请重试')
    } finally {
      setBusy(false)
    }
  }

  const handleCancelBrowser = async () => {
    await fetch('/api/yycode/auth/cancel-browser', {
      method: 'POST',
      credentials: 'same-origin',
    }).catch(() => undefined)
    void fetchStatus(false)
  }

  const handleCopyAuthUrl = async () => {
    if (!status.browserAuthUrl) return
    try {
      await navigator.clipboard.writeText(status.browserAuthUrl)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      // ignore
    }
  }

  const handlePairSubmit = async (e: { preventDefault(): void }) => {
    e.preventDefault()
    const trimmed = code.trim()
    if (!trimmed) {
      setError('请输入配对码')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const resp = await fetch('/api/yycode/auth/pair', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: trimmed }),
      })
      const data = (await resp.json().catch(() => ({}))) as ClientAuthStatus & { error?: string }
      if (!resp.ok) {
        setError(data.error || '配对码无效或已过期')
        return
      }
      setCode('')
      setStatus(data)
    } catch {
      setError('连接服务失败，请检查网络')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={css.overlayBackdrop} role="dialog" aria-modal="true" aria-label="登录 YYcode">
      <div className={css.loginCard}>
        <div className={css.brandHead}>
          <img src={logoUrl} alt="YYcode" className={css.logo} />
          <h1 className={css.title}>欢迎使用 YYcode</h1>
          <p className={css.subtitle}>
            使用您的语悦 AI 账号一键登录，自动同步可用模型、算力积分与画图服务
          </p>
        </div>

        {displayError && <div className={css.errorBox}>{displayError}</div>}

        {status.browserAuthPending ? (
          <div className={css.waitingBox}>
            <div>已在浏览器中打开授权页面，请点击「确认授权登录」后自动返回…</div>
            <div className={css.waitingActions}>
              <button type="button" className={css.secondaryBtn} onClick={() => void handleCopyAuthUrl()}>
                {copied ? '已复制链接' : '复制授权链接'}
              </button>
              <button type="button" className={css.secondaryBtn} onClick={() => void handleCancelBrowser()}>
                取消等待
              </button>
            </div>
          </div>
        ) : (
          <button
            type="button"
            className={css.primaryBtn}
            disabled={busy}
            onClick={() => void handleBrowserLogin()}
          >
            {busy ? '正在打开浏览器…' : '一键登录 YYcode 账号'}
          </button>
        )}

        <div>
          <button
            type="button"
            className={css.dividerToggle}
            onClick={() => { setShowPair((v) => !v); setError(null) }}
          >
            {showPair ? '收起配对码登录 ▲' : '无法自动跳转？使用配对码登录 ▼'}
          </button>

          {showPair && (
            <form className={css.pairPanel} onSubmit={(e) => void handlePairSubmit(e)}>
              <div className={css.pairHint}>
                <span>在会员中心生成 YY 开头的一次性配对码</span>
                <button
                  type="button"
                  className={css.linkBtn}
                  onClick={() => window.open(status.portalUrl, '_blank', 'noopener,noreferrer')}
                >
                  去获取 →
                </button>
              </div>
              <div className={css.pairRow}>
                <input
                  className={css.pairInput}
                  placeholder="粘贴 YY-XXXX 配对码"
                  value={code}
                  disabled={busy}
                  onChange={(e) => setCode(e.target.value)}
                />
                <button type="submit" className={css.pairSubmit} disabled={busy || !code.trim()}>
                  {busy ? '登录中' : '确认登录'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </div>
  )
}

function RefreshIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={spinning ? css.spin : undefined}
      aria-hidden="true"
    >
      <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.88L13.5 5.5" />
      <path d="M13.5 2.5v3h-3" />
    </svg>
  )
}

function LogoutIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 14H3.33A1.33 1.33 0 0 1 2 12.67V3.33A1.33 1.33 0 0 1 3.33 2H6" />
      <path d="M10.67 11.33 14 8l-3.33-3.33" />
      <path d="M14 8H6" />
    </svg>
  )
}

function SettingsIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  )
}

function UpdateIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12 3v12" />
      <path d="m7 10 5 5 5-5" />
      <path d="M5 20h14" />
    </svg>
  )
}

function useUpdateBadge(): { hasUpdate: boolean; latestVersion: string } {
  const [badge, setBadge] = useState<{ hasUpdate: boolean; latestVersion: string }>(() => {
    if (typeof window === 'undefined') return { hasUpdate: false, latestVersion: '' }
    const s = (window as unknown as { __yycodeUpdateStatus?: { hasUpdate?: boolean; latestVersion?: string } }).__yycodeUpdateStatus
    return {
      hasUpdate: Boolean(s?.hasUpdate),
      latestVersion: typeof s?.latestVersion === 'string' ? s.latestVersion : '',
    }
  })
  useEffect(() => {
    const onStatus = (ev: Event) => {
      const detail = (ev as CustomEvent<{ hasUpdate?: boolean; latestVersion?: string }>).detail
      setBadge({
        hasUpdate: Boolean(detail?.hasUpdate),
        latestVersion: typeof detail?.latestVersion === 'string' ? detail.latestVersion : '',
      })
    }
    window.addEventListener('yycode:update-status', onStatus)
    return () => { window.removeEventListener('yycode:update-status', onStatus) }
  }, [])
  return badge
}

export interface YycodeAccountFooterProps {
  wide: boolean
  openSettings?: (sectionId?: string) => void
}

export function YycodeAccountFooter({ wide, openSettings }: YycodeAccountFooterProps) {
  const { status } = useYycodeAuth()
  const updateBadge = useUpdateBadge()
  const [refreshing, setRefreshing] = useState(false)

  const updateTitle = updateBadge.hasUpdate
    ? `发现新版本 v${updateBadge.latestVersion}（点击更新）`
    : '检查更新'

  const triggerCheckUpdate = () => {
    window.dispatchEvent(new CustomEvent('yycode:check-update'))
  }

  if (!status.authenticated) {
    if (!wide) {
      return (
        <button
          type="button"
          className={css.compactSettingsBtn}
          title="设置"
          aria-label="设置"
          onClick={() => openSettings?.()}
        >
          <SettingsIcon />
        </button>
      )
    }
    return (
      <div className={css.plainFooterRow}>
        <button
          type="button"
          className={css.plainSettingsRow}
          onClick={() => openSettings?.()}
        >
          <SettingsIcon />
          <span>设置</span>
        </button>
        <button
          type="button"
          className={css.toolIconBtn}
          title={updateTitle}
          aria-label={updateTitle}
          onClick={triggerCheckUpdate}
        >
          <UpdateIcon />
          {updateBadge.hasUpdate && <span className={css.updateDot} aria-hidden="true" />}
        </button>
      </div>
    )
  }

  const label = status.username || '会员'
  const initial = label.slice(0, 1).toUpperCase()

  const handleRefresh = async () => {
    setRefreshing(true)
    try {
      const resp = await fetch('/api/yycode/auth/refresh-balance', {
        method: 'POST',
        credentials: 'same-origin',
      })
      if (resp.ok) setStatus((await resp.json()) as ClientAuthStatus)
    } finally {
      setRefreshing(false)
    }
  }

  const handleLogout = async () => {
    const resp = await fetch('/api/yycode/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
    })
    if (resp.ok) setStatus((await resp.json()) as ClientAuthStatus)
  }

  if (!wide) {
    return (
      <button
        type="button"
        className={css.compactAvatarBtn}
        title={`${label} · 积分 ${formatPts(status.balancePoints)}（点击打开设置）`}
        onClick={() => openSettings?.()}
      >
        {initial}
      </button>
    )
  }

  return (
    <div className={css.footerBar}>
      <span className={css.avatar} aria-hidden="true">{initial}</span>
      <div className={css.accountInfo}>
        <div className={css.username} title={label}>{label}</div>
        <div className={css.balanceRow}>
          <span className={css.balanceLabel}>积分</span>
          <span className={css.balanceVal}>{formatPts(status.balancePoints)}</span>
          <button
            type="button"
            className={css.refreshBtn}
            title="刷新余额"
            aria-label="刷新余额"
            disabled={refreshing}
            onClick={() => void handleRefresh()}
          >
            <RefreshIcon spinning={refreshing} />
          </button>
        </div>
      </div>
      <div className={css.accountActions}>
        <button
          type="button"
          className={css.rechargeBtn}
          onClick={() => window.open(status.rechargeUrl, '_blank', 'noopener,noreferrer')}
        >
          充值
        </button>
        <button
          type="button"
          className={css.toolIconBtn}
          title={updateTitle}
          aria-label={updateTitle}
          onClick={triggerCheckUpdate}
        >
          <UpdateIcon />
          {updateBadge.hasUpdate && <span className={css.updateDot} aria-hidden="true" />}
        </button>
        <button
          type="button"
          className={css.toolIconBtn}
          title="设置"
          aria-label="设置"
          onClick={() => openSettings?.()}
        >
          <SettingsIcon />
        </button>
        <button
          type="button"
          className={css.toolIconBtn}
          title="退出登录"
          aria-label="退出登录"
          onClick={() => void handleLogout()}
        >
          <LogoutIcon />
        </button>
      </div>
    </div>
  )
}
