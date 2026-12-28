import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { basename, join } from 'node:path'

const DEFAULT_API_BASE_URL = 'https://yycode.dkai.top'
const FALLBACK_APP_VERSION = '1.1.1'
const INITIAL_CHECK_DELAY_MS = 8_000
const PERIODIC_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'error'

export interface YycodeUpdateStatus {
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

function parseSemver(raw: string): { major: number; minor: number; patch: number; pre: string } | null {
  const cleaned = raw.trim().replace(/^[vV]/, '').split('+')[0] ?? ''
  if (!cleaned) return null
  const dashIdx = cleaned.indexOf('-')
  const core = dashIdx === -1 ? cleaned : cleaned.slice(0, dashIdx)
  const pre = dashIdx === -1 ? '' : cleaned.slice(dashIdx + 1)
  const parts = core.split('.')
  if (parts.length < 1 || parts.length > 3) return null
  const nums: [number, number, number] = [0, 0, 0]
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i] ?? ''
    if (!/^\d+$/.test(p)) return null
    nums[i] = Number(p)
  }
  return { major: nums[0], minor: nums[1], patch: nums[2], pre }
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa && !pb) return 0
  if (pa && !pb) return 1
  if (!pa && pb) return -1
  if (!pa || !pb) return 0
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1
  if (pa.pre === pb.pre) return 0
  if (!pa.pre) return 1
  if (!pb.pre) return -1
  return pa.pre > pb.pre ? 1 : -1
}

export function isAllowedDownloadUrl(urlStr: string, apiBaseUrl: string = DEFAULT_API_BASE_URL): boolean {
  try {
    const u = new URL(urlStr)
    if (u.protocol === 'https:') return true
    const base = new URL(apiBaseUrl)
    return u.protocol === base.protocol && u.origin === base.origin
  } catch {
    return false
  }
}

export function sanitizeInstallerFilename(urlStr: string, platform: string): string | null {
  if (/(^|[/\\])\.\.([/\\]|$)/.test(urlStr) || /%2e%2e/i.test(urlStr) || /%5c/i.test(urlStr)) {
    return null
  }
  let pathname = ''
  try {
    pathname = decodeURIComponent(new URL(urlStr).pathname)
  } catch {
    return null
  }
  const rawName = basename(pathname.replace(/\\/g, '/')).trim()
  if (!rawName || rawName === '.' || rawName === '..') return null
  if (rawName.includes('/') || rawName.includes('\\') || rawName.includes('..')) return null
  if (/[\x00-\x1f\x7f]/.test(rawName)) return null
  const lower = rawName.toLowerCase()
  if (platform === 'win32' && !lower.endsWith('.exe')) return null
  if (platform === 'darwin' && !lower.endsWith('.dmg')) return null
  if (platform !== 'win32' && platform !== 'darwin' && !lower.endsWith('.exe') && !lower.endsWith('.dmg')) {
    return null
  }
  return rawName
}

function readCurrentVersion(): string {
  const fromEnv = process.env.YYCODE_APP_VERSION?.trim()
  if (fromEnv) return fromEnv
  try {
    const pkgRaw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(pkgRaw) as { version?: unknown }
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {
    // ignore
  }
  return FALLBACK_APP_VERSION
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex').toLowerCase()))
    stream.on('error', reject)
  })
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

export class YycodeUpdaterService {
  readonly apiBaseUrl: string
  readonly updatesDir: string
  readonly platform: string
  readonly arch: string
  private status: YycodeUpdateStatus
  private downloadAbort: AbortController | null = null
  private initTimer: NodeJS.Timeout | null = null
  private periodicTimer: NodeJS.Timeout | null = null
  private verifiedMeta: { path: string; size: number; mtimeMs: number; sha256: string } | null = null
  private dismissedVersion: string | null = null

  constructor(ctx: Context) {
    this.apiBaseUrl = (process.env.YYCODE_API_BASE_URL ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '')
    this.updatesDir = join(resolveDshHome(), 'updates')
    this.platform = process.platform
    this.arch = process.arch
    const currentVersion = readCurrentVersion()
    this.status = {
      currentVersion,
      latestVersion: currentVersion,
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
      platform: this.platform,
      arch: this.arch,
      actionHint: null,
    }

    this.initTimer = setTimeout(() => {
      this.initTimer = null
      void this.checkForUpdate(false).catch(() => undefined)
    }, INITIAL_CHECK_DELAY_MS)
    this.initTimer.unref?.()

    this.periodicTimer = setInterval(() => {
      void this.checkForUpdate(false).catch(() => undefined)
    }, PERIODIC_CHECK_INTERVAL_MS)
    this.periodicTimer.unref?.()

    ctx.on('dispose', () => {
      if (this.initTimer) { clearTimeout(this.initTimer); this.initTimer = null }
      if (this.periodicTimer) { clearInterval(this.periodicTimer); this.periodicTimer = null }
      this.abortDownload()
    })
  }

  private abortDownload(): void {
    if (this.downloadAbort) {
      this.downloadAbort.abort()
      this.downloadAbort = null
    }
  }

  getStatus(): YycodeUpdateStatus {
    return { ...this.status }
  }

  dismiss(): YycodeUpdateStatus {
    if (!this.status.force && this.status.hasUpdate) {
      this.dismissedVersion = this.status.latestVersion
      this.status.dismissed = true
    }
    return this.getStatus()
  }

  async checkForUpdate(manual = false): Promise<YycodeUpdateStatus> {
    if (this.status.phase === 'downloading' || this.status.phase === 'verifying' || this.status.phase === 'installing') {
      return this.getStatus()
    }
    const prevPhase = this.status.phase
    if (manual) {
      this.status.phase = 'checking'
      this.status.error = null
    }
    try {
      const qs = new URLSearchParams({
        platform: this.platform,
        arch: this.arch,
        version: this.status.currentVersion,
      })
      const resp = await fetch(`${this.apiBaseUrl}/client/v1/update/latest?${qs.toString()}`, {
        signal: AbortSignal.timeout(12_000),
      })
      const json = (await resp.json().catch(() => null)) as {
        code?: number
        msg?: string
        data?: {
          latestVersion?: string
          minVersion?: string
          hasUpdate?: boolean
          force?: boolean
          releaseNotes?: string
          downloadUrl?: string
          sha256?: string
          size?: number
        }
      } | null
      if (!resp.ok || !json || json.code !== 200 || !json.data) {
        throw new Error(json?.msg || `检查更新失败（HTTP ${resp.status}）`)
      }
      const d = json.data
      const latestVersion = (d.latestVersion ?? '').trim() || this.status.currentVersion
      const minVersion = (d.minVersion ?? '').trim() || '1.0.0'
      const downloadUrl = (d.downloadUrl ?? '').trim()
      const sha256 = (d.sha256 ?? '').trim().toLowerCase()
      const serverHasUpdate = Boolean(d.hasUpdate)
      const semverNewer = compareSemver(latestVersion, this.status.currentVersion) > 0
      const hasUpdate = (serverHasUpdate || semverNewer) && downloadUrl.length > 0 && isAllowedDownloadUrl(downloadUrl, this.apiBaseUrl)
      const force = hasUpdate && (Boolean(d.force) || compareSemver(minVersion, this.status.currentVersion) > 0)

      this.status.latestVersion = latestVersion
      this.status.minVersion = minVersion
      this.status.hasUpdate = hasUpdate
      this.status.force = force
      this.status.releaseNotes = d.releaseNotes ?? ''
      this.status.downloadUrl = downloadUrl
      this.status.sha256 = sha256
      this.status.totalBytes = typeof d.size === 'number' && d.size > 0 ? d.size : 0
      this.status.checkedAt = Date.now()
      this.status.error = null
      this.status.actionHint = null

      if (!manual && !force && this.dismissedVersion === latestVersion) {
        this.status.dismissed = true
      } else if (manual || force) {
        this.status.dismissed = false
      }

      if (!hasUpdate) {
        this.status.phase = 'idle'
        this.status.downloadedPath = null
        this.status.downloadedBytes = 0
        this.status.percent = 0
        return this.getStatus()
      }

      const fileName = sanitizeInstallerFilename(downloadUrl, this.platform)
      if (fileName) {
        const cachedPath = join(this.updatesDir, fileName)
        if (existsSync(cachedPath)) {
          try {
            const st = statSync(cachedPath)
            if (st.size > 0) {
              if (!sha256) {
                this.status.downloadedPath = cachedPath
                this.status.downloadedBytes = st.size
                this.status.totalBytes = st.size
                this.status.percent = 100
                this.status.phase = 'ready'
                return this.getStatus()
              }
              const actual = await computeFileSha256(cachedPath)
              if (actual === sha256) {
                this.verifiedMeta = { path: cachedPath, size: st.size, mtimeMs: st.mtimeMs, sha256: actual }
                this.status.downloadedPath = cachedPath
                this.status.downloadedBytes = st.size
                this.status.totalBytes = st.size
                this.status.percent = 100
                this.status.phase = 'ready'
                return this.getStatus()
              }
              try { unlinkSync(cachedPath) } catch { /* ignore */ }
            }
          } catch {
            // ignore broken cached file
          }
        }
      }

      this.status.downloadedPath = null
      this.status.downloadedBytes = 0
      this.status.percent = 0
      this.status.phase = 'available'
      return this.getStatus()
    } catch (err) {
      this.status.checkedAt = Date.now()
      if (manual) {
        this.status.phase = 'error'
        this.status.error = err instanceof Error ? err.message : '检查更新失败，请稍后重试'
      } else {
        this.status.phase = prevPhase === 'checking' ? 'idle' : prevPhase
      }
      return this.getStatus()
    }
  }

  async startDownload(): Promise<YycodeUpdateStatus> {
    if (this.status.phase === 'downloading' || this.status.phase === 'verifying') {
      return this.getStatus()
    }
    if (!this.status.hasUpdate || !this.status.downloadUrl) {
      await this.checkForUpdate(true)
    }
    if (!this.status.hasUpdate || !this.status.downloadUrl) {
      return this.getStatus()
    }
    if (!isAllowedDownloadUrl(this.status.downloadUrl, this.apiBaseUrl)) {
      this.status.phase = 'error'
      this.status.error = '下载地址协议不受信任，请前往官网手动下载'
      return this.getStatus()
    }
    const fileName = sanitizeInstallerFilename(this.status.downloadUrl, this.platform)
    if (!fileName) {
      this.status.phase = 'error'
      this.status.error = '不支持的安装包文件名，请前往官网手动下载'
      return this.getStatus()
    }

    mkdirSync(this.updatesDir, { recursive: true })
    const targetPath = join(this.updatesDir, fileName)
    const partPath = `${targetPath}.part`

    this.status.phase = 'downloading'
    this.status.error = null
    this.status.actionHint = null
    this.status.downloadedBytes = 0
    this.status.percent = 0
    this.status.downloadedPath = null

    const controller = new AbortController()
    this.downloadAbort = controller

    void this.runDownload(this.status.downloadUrl, partPath, targetPath, this.status.sha256, controller)
    return this.getStatus()
  }

  private async runDownload(
    downloadUrl: string,
    partPath: string,
    targetPath: string,
    expectedSha256: string,
    controller: AbortController,
  ): Promise<void> {
    let writer: ReturnType<typeof createWriteStream> | null = null
    try {
      const resp = await fetch(downloadUrl, { signal: controller.signal })
      if (!resp.ok || !resp.body) {
        throw new Error(`下载安装包失败（HTTP ${resp.status}）`)
      }
      const lenHeader = Number(resp.headers.get('content-length') ?? '0')
      if (Number.isFinite(lenHeader) && lenHeader > 0) {
        this.status.totalBytes = lenHeader
      }
      const hash = createHash('sha256')
      writer = createWriteStream(partPath, { mode: 0o644 })
      const reader = resp.body.getReader()
      let received = 0

      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value || value.byteLength === 0) continue
        hash.update(value)
        if (!writer.write(value)) {
          await new Promise<void>((resolve, reject) => {
            writer?.once('drain', resolve)
            writer?.once('error', reject)
          })
        }
        received += value.byteLength
        this.status.downloadedBytes = received
        if (this.status.totalBytes > 0) {
          this.status.percent = Math.min(99, Math.floor((received / this.status.totalBytes) * 100))
        }
      }

      await new Promise<void>((resolve, reject) => {
        if (!writer) { resolve(); return }
        writer.end(() => resolve())
        writer.once('error', reject)
      })
      writer = null

      this.status.phase = 'verifying'
      this.status.percent = 100
      const actualSha = hash.digest('hex').toLowerCase()
      if (expectedSha256 && actualSha !== expectedSha256) {
        try { unlinkSync(partPath) } catch { /* ignore */ }
        this.status.phase = 'error'
        this.status.error = '安装包校验失败（SHA-256 不匹配），请重试或前往官网下载'
        return
      }

      renameSync(partPath, targetPath)
      const st = statSync(targetPath)
      this.verifiedMeta = { path: targetPath, size: st.size, mtimeMs: st.mtimeMs, sha256: actualSha }
      this.status.downloadedPath = targetPath
      this.status.downloadedBytes = st.size
      this.status.totalBytes = st.size
      this.status.percent = 100
      this.status.phase = 'ready'
    } catch (err) {
      if (writer) {
        try { writer.destroy() } catch { /* ignore */ }
      }
      try { if (existsSync(partPath)) unlinkSync(partPath) } catch { /* ignore */ }
      if (controller.signal.aborted) return
      this.status.phase = 'error'
      this.status.error = err instanceof Error ? err.message : '下载失败，请检查网络后重试'
    } finally {
      if (this.downloadAbort === controller) {
        this.downloadAbort = null
      }
    }
  }

  async installUpdate(): Promise<{ ok: boolean; action?: 'restarting' | 'opened_dmg'; error?: string }> {
    const filePath = this.status.downloadedPath
    if (!filePath || !existsSync(filePath)) {
      this.status.phase = 'error'
      this.status.error = '未找到已下载的安装包，请重新下载'
      return { ok: false, error: this.status.error }
    }
    const lower = filePath.toLowerCase()
    if (this.platform === 'win32' && !lower.endsWith('.exe')) {
      return { ok: false, error: '安装包格式无效' }
    }
    if (this.platform === 'darwin' && !lower.endsWith('.dmg')) {
      return { ok: false, error: '安装包格式无效' }
    }

    if (this.status.sha256) {
      const st = statSync(filePath)
      const cacheHit =
        this.verifiedMeta &&
        this.verifiedMeta.path === filePath &&
        this.verifiedMeta.size === st.size &&
        this.verifiedMeta.mtimeMs === st.mtimeMs &&
        this.verifiedMeta.sha256 === this.status.sha256
      if (!cacheHit) {
        const actual = await computeFileSha256(filePath)
        if (actual !== this.status.sha256) {
          try { unlinkSync(filePath) } catch { /* ignore */ }
          this.status.downloadedPath = null
          this.status.phase = 'error'
          this.status.error = '安装包完整性校验失败，请重新下载'
          return { ok: false, error: this.status.error }
        }
        this.verifiedMeta = { path: filePath, size: st.size, mtimeMs: st.mtimeMs, sha256: actual }
      }
    }

    try {
      if (this.platform === 'win32') {
        this.status.phase = 'installing'
        this.status.actionHint = '正在启动安装程序并重启客户端…'
        const child = spawn(filePath, ['--updated', '--force-run'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        })
        child.unref()
        return { ok: true, action: 'restarting' }
      }
      if (this.platform === 'darwin') {
        this.status.actionHint = '已打开安装镜像，请将 YYcode 拖入 Applications 覆盖替换后重新打开。'
        const child = spawn('open', [filePath], {
          detached: true,
          stdio: 'ignore',
        })
        child.unref()
        return { ok: true, action: 'opened_dmg' }
      }
      return { ok: false, error: '当前系统暂不支持一键安装，请手动下载安装包更新' }
    } catch (err) {
      this.status.phase = 'error'
      this.status.error = err instanceof Error ? err.message : '启动安装程序失败'
      return { ok: false, error: this.status.error }
    }
  }
}

export const name = 'yycode-updater'

export function apply(ctx: Context): void {
  const service = new YycodeUpdaterService(ctx)

  ctx.inject(['webServer'], (scope) => {
    const disposers = [
      scope.webServer.register({
        kind: 'exact',
        path: '/api/yycode/update/status',
        auth: 'required',
        handler: (_req, res) => {
          sendJson(res, 200, service.getStatus())
        },
      }),
      scope.webServer.register({
        kind: 'exact',
        path: '/api/yycode/update/check',
        auth: 'required',
        handler: async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          sendJson(res, 200, await service.checkForUpdate(true))
        },
      }),
      scope.webServer.register({
        kind: 'exact',
        path: '/api/yycode/update/download',
        auth: 'required',
        handler: async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          sendJson(res, 200, await service.startDownload())
        },
      }),
      scope.webServer.register({
        kind: 'exact',
        path: '/api/yycode/update/install',
        auth: 'required',
        handler: async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          const out = await service.installUpdate()
          sendJson(res, out.ok ? 200 : 400, out)
        },
      }),
      scope.webServer.register({
        kind: 'exact',
        path: '/api/yycode/update/dismiss',
        auth: 'required',
        handler: (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          sendJson(res, 200, service.dismiss())
        },
      }),
    ]
    scope.effect(() => () => {
      for (const dispose of disposers) dispose()
    })
  })
}
