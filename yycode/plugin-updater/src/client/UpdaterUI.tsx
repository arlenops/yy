import { useEffect, useState, useSyncExternalStore } from 'react'
import css from './Updater.module.css'

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'error'

export interface ClientUpdateStatus {
  currentVersion: string
  latestVersion: string
  minVersion: string
  hasUpdate: boolean
  force: boolean
  releaseNotes: string
  downloadUrl: string
  sha256: string
  totalBytes: number
  downloadedBytes: number
  percent: number
  phase: UpdatePhase
  dismissed: boolean
  downloadedPath: string | null
  error: string | null
  checkedAt: number | null
  platform: string
  arch: string
  actionHint: string | null
}

const INITIAL_STATUS: ClientUpdateStatus = {
  currentVersion: '1.1.0',
  latestVersion: '1.1.0',
  minVersion: '1.0.0',
  hasUpdate: false,
  force: false,
  releaseNotes: '',
  downloadUrl: '',
  sha256: '',
  totalBytes: 0,
  downloadedBytes: 0,
  percent: 0,
  phase: 'idle',
  dismissed: false,
  downloadedPath: null,
  error: null,
  checkedAt: null,
  platform: '',
  arch: '',
  actionHint: null,
}

let currentStatus: ClientUpdateStatus = INITIAL_STATUS
let manualModalOpen = false
let sourceStarted = false
let pollTimer: number | null = null
const listeners = new Set<() => void>()

function emit(): void {
  if (typeof window !== 'undefined') {
    ;(window as unknown as { __yycodeUpdateStatus?: ClientUpdateStatus }).__yycodeUpdateStatus = currentStatus
    window.dispatchEvent(new CustomEvent('yycode:update-status', { detail: currentStatus }))
  }
  for (const fn of listeners) fn()
}

function syncPolling(): void {
  if (pollTimer !== null) {
    window.clearInterval(pollTimer)
    pollTimer = null
  }
  const fast =
    currentStatus.phase === 'checking' ||
    currentStatus.phase === 'downloading' ||
    currentStatus.phase === 'verifying' ||
    currentStatus.phase === 'installing'
  const intervalMs = fast ? 500 : 120_000
  pollTimer = window.setInterval(() => {
    if (fast || document.visibilityState === 'visible') {
      void fetchStatus()
    }
  }, intervalMs)
}

function applyStatus(next: ClientUpdateStatus): void {
  currentStatus = next
  syncPolling()
  emit()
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
  if (openDialog) {
    manualModalOpen = true
    applyStatus({ ...currentStatus, phase: currentStatus.phase === 'downloading' ? 'downloading' : 'checking', error: null })
  }
  try {
    const resp = await fetch('/api/yycode/update/check', {
      method: 'POST',
      credentials: 'same-origin',
    })
    if (!resp.ok) return
    const data = (await resp.json()) as ClientUpdateStatus
    applyStatus(data)
  } catch {
    if (openDialog) {
      applyStatus({ ...currentStatus, phase: 'error', error: '检查更新失败，请检查网络连接' })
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

  const snapshot = useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
    () => currentStatus,
    () => INITIAL_STATUS,
  )

  const [busy, setBusy] = useState(false)
  const [hint, setHint] = useState<string | null>(null)

  const isForce = snapshot.hasUpdate && snapshot.force
  const showToastCard = !manualModalOpen && snapshot.hasUpdate && !snapshot.dismissed && !isForce
  const showModal = manualModalOpen || isForce

  if (!showModal && !showToastCard) return null

  const closeManual = () => {
    manualModalOpen = false
    setHint(null)
    emit()
  }

  const handleDownload = async () => {
    setBusy(true)
    setHint(null)
    try {
      const resp = await fetch('/api/yycode/update/download', {
        method: 'POST',
        credentials: 'same-origin',
      })
      if (resp.ok) applyStatus((await resp.json()) as ClientUpdateStatus)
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
        applyStatus({ ...currentStatus, phase: 'error', error: out.error || '启动安装失败，请手动下载更新' })
        return
      }
      if (out.action === 'restarting') {
        setHint('正在启动安装程序并自动重启 YYcode…')
        window.setTimeout(() => {
          window.close()
        }, 400)
      } else if (out.action === 'opened_dmg') {
        setHint('已打开安装镜像，请将 YYcode 拖入 Applications（应用程序）覆盖替换后重新打开。')
      }
    } finally {
      setBusy(false)
    }
  }

  const handleDismiss = async () => {
    manualModalOpen = false
    setHint(null)
    try {
      const resp = await fetch('/api/yycode/update/dismiss', {
        method: 'POST',
        credentials: 'same-origin',
      })
      if (resp.ok) {
        applyStatus((await resp.json()) as ClientUpdateStatus)
        return
      }
    } catch {
      // ignore
    }
    applyStatus({ ...currentStatus, dismissed: true })
  }

  const handleOpenUpdateDialog = () => {
    manualModalOpen = true
    emit()
  }

  if (showToastCard) {
    return (
      <div className={css.toastCard} role="dialog" aria-label="发现新版本">
        <div className={css.toastTop}>
          <span className={css.badge}>新版本</span>
          <strong className={css.toastTitle}>YYcode v{snapshot.latestVersion}</strong>
        </div>
        <p className={css.toastDesc}>
          {snapshot.releaseNotes
            ? snapshot.releaseNotes.split('\n')[0]
            : `当前版本 v${snapshot.currentVersion}，点击即可在线下载更新。`}
        </p>
        <div className={css.toastActions}>
          <button type="button" className={css.primaryBtn} onClick={handleOpenUpdateDialog}>
            立即在线更新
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

  const installLabel = snapshot.platform === 'darwin' ? '打开安装镜像' : '重启并安装'

  return (
    <div className={css.backdrop} role="dialog" aria-modal="true" aria-label="YYcode 在线更新">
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
                  {snapshot.sha256 ? '✓ 安装包已下载并通过 SHA-256 完整性校验。' : '✓ 安装包已下载完成。'}
                  {snapshot.platform === 'darwin'
                    ? ' 点击下方按钮打开安装镜像，拖入 Applications 覆盖即可。'
                    : ' 点击下方按钮将自动退出并启动覆盖安装。'}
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
              {snapshot.downloadUrl && (
                <a
                  href={snapshot.downloadUrl}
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
                    {busy ? '正在开始…' : snapshot.phase === 'error' ? '重试下载' : '立即在线更新'}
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
