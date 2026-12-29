import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import logoUrl from './assets/yycode-logo.png'
import css from './Auth.module.css'
import { computePopoverPosition, type PopoverPosition } from './popoverPosition.ts'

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

function ChevronsIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m5 6 3-3 3 3" />
      <path d="m5 10 3 3 3-3" />
    </svg>
  )
}

function WalletIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1" />
      <path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4" />
    </svg>
  )
}

interface UpdateBadgeInfo {
  hasUpdate: boolean
  latestVersion: string
  currentVersion: string
}

function readUpdateBadge(raw: unknown): UpdateBadgeInfo {
  const s = (raw ?? {}) as { hasUpdate?: unknown; latestVersion?: unknown; currentVersion?: unknown }
  return {
    hasUpdate: Boolean(s.hasUpdate),
    latestVersion: typeof s.latestVersion === 'string' ? s.latestVersion.trim() : '',
    currentVersion: typeof s.currentVersion === 'string' ? s.currentVersion.trim() : '',
  }
}

function useUpdateBadge(): UpdateBadgeInfo {
  const [badge, setBadge] = useState<UpdateBadgeInfo>(() => {
    if (typeof window === 'undefined') return { hasUpdate: false, latestVersion: '', currentVersion: '' }
    return readUpdateBadge((window as unknown as { __yycodeUpdateStatus?: unknown }).__yycodeUpdateStatus)
  })
  useEffect(() => {
    const onStatus = (ev: Event) => {
      const detail = (ev as CustomEvent<unknown>).detail
      setBadge(readUpdateBadge(detail))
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
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuPos, setMenuPos] = useState<PopoverPosition | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const lastMenuRefreshRef = useRef(0)

  const updateTitle = updateBadge.hasUpdate
    ? `发现新版本 v${updateBadge.latestVersion}（点击更新）`
    : '检查更新'

  const triggerCheckUpdate = () => {
    setMenuOpen(false)
    window.dispatchEvent(new CustomEvent('yycode:check-update'))
  }

  const syncMenuPosition = useCallback(() => {
    const el = triggerRef.current
    if (!el || typeof window === 'undefined') return
    const rect = el.getBoundingClientRect()
    setMenuPos(computePopoverPosition(rect, { width: window.innerWidth, height: window.innerHeight }, wide))
  }, [wide])

  useEffect(() => {
    if (!menuOpen) return
    syncMenuPosition()

    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null
      if (!target) return
      if (triggerRef.current?.contains(target)) return
      if (popoverRef.current?.contains(target)) return
      setMenuOpen(false)
    }
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') setMenuOpen(false)
    }
    const onResize = () => {
      syncMenuPosition()
    }

    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onResize)
    }
  }, [menuOpen, syncMenuPosition])

  useEffect(() => {
    if (!status.authenticated && menuOpen) {
      setMenuOpen(false)
    }
  }, [status.authenticated, menuOpen])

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

  const handleToggleMenu = () => {
    if (menuOpen) {
      setMenuOpen(false)
      return
    }
    syncMenuPosition()
    setMenuOpen(true)
    const now = Date.now()
    if (now - lastMenuRefreshRef.current > 5000) {
      lastMenuRefreshRef.current = now
      void fetchStatus(true)
    }
  }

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
    setMenuOpen(false)
    const resp = await fetch('/api/yycode/auth/logout', {
      method: 'POST',
      credentials: 'same-origin',
    })
    if (resp.ok) setStatus((await resp.json()) as ClientAuthStatus)
  }

  const handleOpenRecharge = () => {
    setMenuOpen(false)
    window.open(status.rechargeUrl, '_blank', 'noopener,noreferrer')
  }

  const handleOpenSettings = () => {
    setMenuOpen(false)
    openSettings?.()
  }

  const popover = menuOpen && menuPos && typeof document !== 'undefined'
    ? createPortal(
      <div
        ref={popoverRef}
        className={css.accountPopover}
        role="menu"
        aria-label="账号与功能菜单"
        style={{
          left: `${String(menuPos.left)}px`,
          bottom: `${String(menuPos.bottom)}px`,
          width: `${String(menuPos.width)}px`,
        }}
      >
        <div className={css.menuHeader}>
          <div className={css.menuUserRow}>
            <span className={css.menuAvatar} aria-hidden="true">{initial}</span>
            <span className={css.menuUsername} title={label}>{label}</span>
            {updateBadge.currentVersion && (
              <span className={css.menuVersionPill}>v{updateBadge.currentVersion}</span>
            )}
          </div>

          <div className={css.menuBalanceCard}>
            <div className={css.menuBalanceText}>
              <span className={css.menuBalanceLabel}>可用积分</span>
              <span className={css.menuBalanceValue}>{formatPts(status.balancePoints)}</span>
            </div>
            <button
              type="button"
              className={css.menuRefreshBtn}
              title="刷新余额"
              aria-label="刷新余额"
              disabled={refreshing}
              onClick={() => void handleRefresh()}
            >
              <RefreshIcon spinning={refreshing} />
            </button>
          </div>

          <button
            type="button"
            className={css.menuRechargeBtn}
            role="menuitem"
            onClick={handleOpenRecharge}
          >
            <WalletIcon />
            <span>充值 / 兑换积分</span>
          </button>
        </div>

        <div className={css.menuDivider} role="separator" />

        <div className={css.menuList}>
          <button
            type="button"
            className={css.menuItem}
            role="menuitem"
            onClick={triggerCheckUpdate}
          >
            <span className={css.menuItemIcon}><UpdateIcon /></span>
            <span className={css.menuItemLabel}>检查更新</span>
            {updateBadge.hasUpdate && (
              <span className={css.menuBadge}>
                {updateBadge.latestVersion ? `v${updateBadge.latestVersion}` : '新版本'}
              </span>
            )}
          </button>

          <button
            type="button"
            className={css.menuItem}
            role="menuitem"
            onClick={handleOpenSettings}
          >
            <span className={css.menuItemIcon}><SettingsIcon /></span>
            <span className={css.menuItemLabel}>系统设置</span>
          </button>
        </div>

        <div className={css.menuDivider} role="separator" />

        <div className={css.menuList}>
          <button
            type="button"
            className={`${css.menuItem} ${css.menuItemDanger}`}
            role="menuitem"
            onClick={() => void handleLogout()}
          >
            <span className={css.menuItemIcon}><LogoutIcon /></span>
            <span className={css.menuItemLabel}>退出登录</span>
          </button>
        </div>
      </div>,
      document.body,
    )
    : null

  if (!wide) {
    return (
      <>
        <button
          ref={triggerRef}
          type="button"
          className={`${css.compactAvatarBtn} ${menuOpen ? css.compactAvatarBtnOpen : ''}`}
          title={`${label} · 积分 ${formatPts(status.balancePoints)}`}
          aria-label="打开账号菜单"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={handleToggleMenu}
        >
          <span>{initial}</span>
          {updateBadge.hasUpdate && <span className={css.avatarUpdateDot} aria-hidden="true" />}
        </button>
        {popover}
      </>
    )
  }

  return (
    <div className={css.footerWrap}>
      <button
        ref={triggerRef}
        type="button"
        className={`${css.accountTrigger} ${menuOpen ? css.accountTriggerOpen : ''}`}
        aria-label="打开账号菜单"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={handleToggleMenu}
      >
        <span className={css.avatarWrap} aria-hidden="true">
          <span className={css.avatar}>{initial}</span>
          {updateBadge.hasUpdate && <span className={css.avatarUpdateDot} />}
        </span>
        <span className={css.accountInfo}>
          <span className={css.username} title={label}>{label}</span>
          <span className={css.balanceMeta}>积分 {formatPts(status.balancePoints)}</span>
        </span>
        <span className={css.chevronIcon} aria-hidden="true">
          <ChevronsIcon />
        </span>
      </button>
      {popover}
    </div>
  )
}
