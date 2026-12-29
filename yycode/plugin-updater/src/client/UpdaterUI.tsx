import { useEffect, useState, useSyncExternalStore } from 'react'
import css from './Updater.module.css'
import { type ClientUpdateStatus, updaterStore } from './updateStore.ts'

export type { ClientUpdateStatus, UpdateKind, UpdatePhase } from './updateStore.ts'

let sourceStarted = false
let pollTimer: number | null = null

function emitStatusEvent(status: ClientUpdateStatus): void {
  if (typeof window !== 'undefined') {
    ;(window as unknown as { __yycodeUpdateStatus?: ClientUpdateStatus }).__yycodeUpdateStatus = status
    window.dispatchEvent(new CustomEvent('yycode:update-status', { detail: status }))
  }
}

function syncPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
  const phase = updaterStore.getSnapshot().status.phase
  const fast =
    phase === 'checking' ||
    phase === 'downloading' ||
    phase === 'verifying' ||
    phase === 'installing'
  const intervalMs = fast ? 500 : 120_000
  pollTimer = window.setInterval(() => {
    if (fast || document.visibilityState === 'visible') {
      void fetchStatus()
    }
  }, intervalMs)
}

function applyStatus(next: ClientUpdateStatus, manualModalOpen?: boolean): void {
  const snap = updaterStore.setStatus(next, manualModalOpen)
  syncPolling()
  emitStatusEvent(snap.status)
}

async function fetchStatus(): Promise<void> {
  try {
    const resp = await fetch('/api/yycode/update/status', {
      credentials: 'same-origin',
      cache: 'no-store',
    })
    if (!resp.ok) return
    const data = (await resp.json()) as ClientUpdateStatus
    applyStatus(data)
  } catch {
    // ignore transient poll error
  }
}

async function triggerCheck(openDialog: boolean): Promise<void> {
  const prev = updaterStore.getSnapshot().status
  const busyPhase =
    prev.phase === 'downloading' || prev.phase === 'verifying' || prev.phase === 'installing'
  if (busyPhase) {
    if (openDialog) {
      updaterStore.openManualModal()
    }
    void fetchStatus()
    return
  }
  if (openDialog) {
    applyStatus({ ...prev, phase: 'checking', error: null }, true)
  }
  try {
    const resp = await fetch('/api/yycode/update/check', {
      method: 'POST',
      credentials: 'same-origin',
    })
    if (!resp.ok) {
      if (openDialog) {
        applyStatus({
          ...updaterStore.getSnapshot().status,
          phase: 'error',
          error: `检查更新失败（HTTP ${resp.status}）`,
        })
      }
      return
    }
    const data = (await resp.json()) as ClientUpdateStatus
    applyStatus(data)
  } catch {
    if (openDialog) {
      applyStatus({
        ...updaterStore.getSnapshot().status,
        phase: 'error',
        error: '检查更新失败，请检查网络连接',
      })
    }
  }
}

function ensureStarted(): void {
  if (sourceStarted || typeof window === 'undefined') return
  sourceStarted = true
  void fetchStatus()
  window.setTimeout(() => {
    void fetchStatus()
  }, 9_500)
  window.addEventListener('yycode:check-update', () => {
    void triggerCheck(true)
  })
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ''
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function YycodeUpdateOverlay() {
  useEffect(() => {
    ensureStarted()
  }, [])

  const storeSnapshot = useSyncExternalStore(
    updaterStore.subscribe,
    updaterStore.getSnapshot,
    updaterStore.getInitialSnapshot,
  )
  const snapshot = storeSnapshot.status
  const manualModalOpen = storeSnapshot.manualModalOpen

  const [busy, setBusy] = useState(false)
  const [hint, setHint] = useState<string | null>(null)

  const isForce = snapshot.hasUpdate && snapshot.force
  const showToastCard = !manualModalOpen && snapshot.hasUpdate && !snapshot.dismissed && !isForce
  const showModal = manualModalOpen || isForce

  useEffect(() => {
    if (!showModal || isForce) return
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        setHint(null)
        updaterStore.closeManualModal()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [showModal, isForce])

  if (!showModal && !showToastCard) return null

  const closeManual = () => {
    setHint(null)
    updaterStore.closeManualModal()
  }

  const handleDownload = async () => {
    setBusy(true)
    setHint(null)
    try {
      const resp = await fetch('/api/yycode/update/download', {
        method: 'POST',
        credentials: 'same-origin',
      })
      if (!resp.ok) {
        applyStatus({
          ...updaterStore.getSnapshot().status,
          phase: 'error',
          error: `启动下载失败（HTTP ${resp.status}），请重试或使用浏览器手动下载`,
        })
        return
      }
      applyStatus((await resp.json()) as ClientUpdateStatus)
    } catch {
      applyStatus({
        ...updaterStore.getSnapshot().status,
        phase: 'error',
        error: '启动下载失败，请检查网络连接后重试',
      })
    } finally {
      setBusy(false)
    }
  }

  const handleInstall = async () => {
    setBusy(true)
    setHint(null)
    try {
      const resp = await fetch('/api/yycode/update/install', {
        method: 'POST',
        credentials: 'same-origin',
      })
      const out = (await resp.json().catch(() => ({}))) as { ok?: boolean; action?: string; error?: string }
      if (!resp.ok || !out.ok) {
        applyStatus({ ...updaterStore.getSnapshot().status, phase: 'error', error: out.error || '启动安装失败，请手动下载更新' })
        return
      }
      if (out.action === 'relaunching') {
        setHint('极速更新已就绪，正在自动重启 YYcode…')
      } else if (out.action === 'restarting') {
        setHint('正在后台静默升级并自动重新打开 YYcode，请稍候…')
      } else if (out.action === 'manual_restart_required') {
        setHint('更新已准备就绪，请手动重启客户端生效。')
      } else if (out.action === 'opened_dmg') {
        setHint('当前目录无法自动写入，已打开安装镜像，请将 YYcode 拖入 Applications（应用程序）覆盖替换后重新打开。')
      }
    } finally {
      setBusy(false)
    }
  }

  const handleDismiss = async () => {
    setHint(null)
    applyStatus({ ...updaterStore.getSnapshot().status, dismissed: true }, false)
    try {
      const resp = await fetch('/api/yycode/update/dismiss', {
        method: 'POST',
        credentials: 'same-origin',
      })
      if (resp.ok) {
        applyStatus((await resp.json()) as ClientUpdateStatus, false)
      }
    } catch {
      // ignore network error; local optimistic dismiss already applied
    }
  }

  const handleOpenUpdateDialog = () => {
    updaterStore.openManualModal()
  }

  const isHot = snapshot.updateKind === 'hot'
  const hotBadgeText = snapshot.totalBytes > 0 ? `极速更新 · ${formatBytes(snapshot.totalBytes)}` : '极速热更'
  const fallbackDownloadUrl = snapshot.fullDownloadUrl || (snapshot.updateKind === 'full' ? snapshot.downloadUrl : '')

  if (showToastCard) {
    return (
      <div className={css.toastCard} role="dialog" aria-label="发现新版本">
        <div className={css.toastTop}>
          <span className={css.badge}>{isHot ? '极速热更' : '新版本'}</span>
          <strong className={css.toastTitle}>YYcode v{snapshot.latestVersion}</strong>
        </div>
        <p className={css.toastDesc}>
          {snapshot.releaseNotes
            ? snapshot.releaseNotes.split('\n')[0]
            : isHot
              ? `仅需下载约 ${formatBytes(snapshot.totalBytes) || '200 KB'}，几秒自动重启生效。`
              : `当前版本 v${snapshot.currentVersion}，点击即可在线下载更新。`}
        </p>
        <div className={css.toastActions}>
          <button type="button" className={css.primaryBtn} onClick={handleOpenUpdateDialog}>
            {isHot ? '立即极速更新' : '立即在线更新'}
          </button>
          <button type="button" className={css.ghostBtn} onClick={() => void handleDismiss()}>
            稍后提醒
          </button>
        </div>
      </div>
    )
  }

  const progressText =
    snapshot.totalBytes > 0
      ? `${formatBytes(snapshot.downloadedBytes)} / ${formatBytes(snapshot.totalBytes)} (${snapshot.percent}%)`
      : snapshot.downloadedBytes > 0
        ? `已下载 ${formatBytes(snapshot.downloadedBytes)}`
        : '准备下载…'

  const installLabel = isHot
    ? '立即重启生效'
    : snapshot.seamlessInstallSupported
      ? '立即重启并更新'
      : '打开安装镜像'

  return (
    <div
      className={css.backdrop}
      role="dialog"
      aria-modal="true"
      aria-label="YYcode 在线更新"
      onClick={(e) => {
        if (e.target === e.currentTarget && !isForce) closeManual()
      }}
    >
      <div className={css.modal}>
        <div className={css.header}>
          <div className={css.titleRow}>
            <span className={css.dot} aria-hidden="true" />
            <h3 className={css.title}>
              {snapshot.phase === 'checking'
                ? '正在检查更新'
                : snapshot.hasUpdate
                  ? isForce
                    ? '发现重要版本更新'
                    : '发现新版本'
                  : snapshot.phase === 'error'
                    ? '检查更新遇到问题'
                    : '已是最新版本'}
            </h3>
          </div>
          {!isForce && (
            <button type="button" className={css.closeBtn} aria-label="关闭" onClick={closeManual}>
              ×
            </button>
          )}
        </div>

        <div className={css.body}>
          {snapshot.phase === 'checking' && (
            <div className={css.centerState}>
              <span className={css.spinner} aria-hidden="true" />
              <p className={css.muted}>正在连接服务器检查 YYcode 最新版本…</p>
            </div>
          )}

          {snapshot.phase !== 'checking' && !snapshot.hasUpdate && snapshot.phase !== 'error' && (
            <div className={css.centerState}>
              <div className={css.okIcon}>✓</div>
              <p className={css.okTitle}>当前已是最新版本</p>
              <p className={css.muted}>YYcode v{snapshot.currentVersion}</p>
            </div>
          )}

          {snapshot.phase !== 'checking' && snapshot.hasUpdate && (
            <>
              <div className={css.versionPillRow}>
                <span className={css.verOld}>v{snapshot.currentVersion}</span>
                <span className={css.verArrow}>→</span>
                <span className={css.verNew}>v{snapshot.latestVersion}</span>
                {isHot && <span className={css.hotTag}>{hotBadgeText}</span>}
                {isForce && <span className={css.forceTag}>必须更新</span>}
              </div>

              {snapshot.releaseNotes && (
                <div className={css.notesBox}>{snapshot.releaseNotes}</div>
              )}

              {(snapshot.phase === 'downloading' || snapshot.phase === 'verifying') && (
                <div className={css.progressWrap}>
                  <div className={css.progressTrack}>
                    <div
                      className={css.progressFill}
                      style={{ width: `${Math.max(4, snapshot.percent)}%` }}
                    />
                  </div>
                  <div className={css.progressMeta}>
                    <span>{snapshot.phase === 'verifying' ? '正在校验安装包完整性 (SHA-256)…' : progressText}</span>
                    {snapshot.phase === 'downloading' && <span>{snapshot.percent}%</span>}
                  </div>
                </div>
              )}

              {snapshot.phase === 'ready' && (
                <div className={css.readyBox}>
                  {snapshot.sha256 ? '✓ 更新包已下载并通过 SHA-256 完整性校验。' : '✓ 安装包已下载完成。'}
                  {isHot
                    ? ' 点击下方按钮将立即重启并生效（仅需 2~3 秒）。'
                    : snapshot.seamlessInstallSupported
                      ? ' 点击下方按钮将自动退出、静默覆盖并重新打开 YYcode。'
                      : ' 点击下方按钮打开安装镜像，拖入 Applications 覆盖即可。'}
                </div>
              )}

              {(hint || snapshot.actionHint) && (
                <div className={css.hintBox}>{hint || snapshot.actionHint}</div>
              )}
            </>
          )}

          {snapshot.phase === 'error' && snapshot.error && (
            <div className={css.errorBox}>{snapshot.error}</div>
          )}
        </div>

        <div className={css.footer}>
          {snapshot.hasUpdate ? (
            <>
              {fallbackDownloadUrl && (
                <a
                  href={fallbackDownloadUrl}
                  target="_blank"
                  rel="noreferrer"
                  className={css.linkFallback}
                >
                  浏览器手动下载
                </a>
              )}
              <div className={css.footerBtns}>
                {!isForce && snapshot.phase !== 'downloading' && snapshot.phase !== 'installing' && (
                  <button type="button" className={css.ghostBtn} onClick={() => void handleDismiss()}>
                    稍后提醒
                  </button>
                )}
                {(snapshot.phase === 'available' || snapshot.phase === 'error' || snapshot.phase === 'idle') && (
                  <button
                    type="button"
                    className={css.primaryBtn}
                    disabled={busy}
                    onClick={() => void handleDownload()}
                  >
                    {busy ? '正在开始…' : snapshot.phase === 'error' ? '重试下载' : isHot ? '立即极速更新' : '立即在线更新'}
                  </button>
                )}
                {snapshot.phase === 'ready' && (
                  <button
                    type="button"
                    className={css.primaryBtn}
                    disabled={busy}
                    onClick={() => void handleInstall()}
                  >
                    {busy ? '正在启动…' : installLabel}
                  </button>
                )}
              </div>
            </>
          ) : (
            <div className={css.footerBtns} style={{ marginLeft: 'auto' }}>
              {snapshot.phase === 'error' && (
                <button type="button" className={css.primaryBtn} onClick={() => void triggerCheck(true)}>
                  重试
                </button>
              )}
              <button type="button" className={css.ghostBtn} onClick={closeManual}>
                知道了
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
