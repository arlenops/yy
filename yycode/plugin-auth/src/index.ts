import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-host-webserver'

export const DEFAULT_API_BASE_URL = 'https://yycode.dkai.top'
export const DEFAULT_PORTAL_URL = 'https://chat.dkai.top/list/#/home?yycode=1'

export interface PersistedSession {
  readonly deviceId: string
  readonly refreshToken: string
  readonly username: string
}

export interface YycodeAuthStatus {
  readonly authenticated: boolean
  readonly username: string | null
  readonly balancePoints: number
  readonly usedPoints: number
  readonly rechargeUrl: string
  readonly portalUrl: string
  readonly browserAuthPending: boolean
  readonly browserAuthUrl: string | null
  readonly lastError: string | null
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    yycodeAuth: YycodeAuthService
  }
  interface Events {
    'yycode/auth-changed'(): void
    'yycode/balance-updated'(): void
  }
}

export function verifyCallbackState(expected: string | null, received: string | null): boolean {
  if (!expected || !received) return false
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(received, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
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
        resolve(typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {})
      } catch {
        resolve({})
      }
    })
    req.on('error', () => resolve({}))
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

function renderCallbackHtml(ok: boolean, message: string): string {
  const accent = ok ? '#10b981' : '#ef4444'
  const title = ok ? 'YYcode 登录成功' : 'YYcode 登录未完成'
  const autoClose = ok ? '<script>setTimeout(function(){window.close()},1200)</script>' : ''
  const backBtn = ok
    ? `<a class="btn" href="${DEFAULT_PORTAL_URL}">返回 YYcode 算力中心</a>`
    : ''
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;background:#0f1216;color:#f8fafc}.card{width:min(420px,90vw);padding:32px;border-radius:18px;background:#181d24;border:1px solid rgba(255,255,255,.08);text-align:center;box-shadow:0 24px 64px rgba(0,0,0,.45)}.dot{width:48px;height:48px;border-radius:50%;margin:0 auto 16px;background:${accent}22;color:${accent};display:flex;align-items:center;justify-content:center;font-size:24px;font-weight:700}h1{margin:0 0 10px;font-size:20px}p{margin:0;color:#94a3b8;line-height:1.6;font-size:14px}.btn{display:inline-block;margin-top:20px;padding:9px 18px;border-radius:10px;background:#10b981;color:#fff;font-size:13.5px;font-weight:600;text-decoration:none}.btn:hover{background:#059669}</style></head><body><div class="card"><div class="dot">${ok ? '✓' : '!'}</div><h1>${title}</h1><p>${message}</p>${backBtn}</div>${autoClose}</body></html>`
}

const LEGACY_SESSION_MARKER = '.session-migrated'

/**
 * Copy only the YYcode login session from legacy `~/.dsh` into the isolated `~/.yycode` home once.
 * Never migrates conversations, workspaces, or upstream credentials, and respects logout via a marker file.
 */
export function migrateLegacyYycodeSession(targetHome: string, legacyHome?: string): boolean {
  const defaultYycodeHome = resolve(join(homedir(), '.yycode'))
  const resolvedTarget = resolve(targetHome)
  if (legacyHome === undefined && resolvedTarget !== defaultYycodeHome) {
    return false
  }
  const resolvedLegacy = resolve(legacyHome ?? join(homedir(), '.dsh'))
  if (resolvedTarget === resolvedLegacy) {
    return false
  }
  const markerPath = join(resolvedTarget, LEGACY_SESSION_MARKER)
  if (existsSync(markerPath)) {
    return false
  }
  mkdirSync(resolvedTarget, { recursive: true, mode: 0o700 })
  const targetPath = join(resolvedTarget, 'yycode-session.json')
  const legacyPath = join(resolvedLegacy, 'yycode-session.json')
  let migrated = false
  if (!existsSync(targetPath) && existsSync(legacyPath)) {
    try {
      const parsed = JSON.parse(readFileSync(legacyPath, 'utf8')) as Partial<PersistedSession>
      if (
        typeof parsed.deviceId === 'string'
        && parsed.deviceId.length > 0
        && typeof parsed.refreshToken === 'string'
        && parsed.refreshToken.length > 0
      ) {
        const normalized: PersistedSession = {
          deviceId: parsed.deviceId,
          refreshToken: parsed.refreshToken,
          username: typeof parsed.username === 'string' && parsed.username ? parsed.username : '会员',
        }
        writeFileSync(targetPath, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 })
        migrated = true
      }
    } catch {
      // Ignore corrupt or unreadable legacy session files safely.
    }
  }
  writeFileSync(markerPath, `${new Date().toISOString()}\n`, { mode: 0o600 })
  return migrated
}

export class YycodeAuthService extends Service {
  readonly apiBaseUrl: string
  readonly portalUrl: string
  private readonly sessionPath: string
  private session: PersistedSession | null = null
  private accessToken: { token: string; expiresAt: number } | null = null
  private balancePoints = 0
  private usedPoints = 0
  private lastBalanceAt = 0
  private lastError: string | null = null
  private callbackServer: Server | null = null
  private callbackTimer: NodeJS.Timeout | null = null
  private pendingState: string | null = null
  private pendingAuthUrl: string | null = null
  private balanceDebounce: NodeJS.Timeout | null = null
  private refreshPromise: Promise<{ accessToken: string; deviceId: string }> | null = null

  constructor(ctx: Context) {
    super(ctx, 'yycodeAuth')
    this.apiBaseUrl = (process.env.YYCODE_API_BASE_URL ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '')
    this.portalUrl = process.env.YYCODE_PORTAL_URL ?? DEFAULT_PORTAL_URL
    const dshHome = resolveDshHome()
    migrateLegacyYycodeSession(dshHome)
    this.sessionPath = join(dshHome, 'yycode-session.json')
    this.session = this.loadSession()

    ctx.on('dispose', () => {
      this.cleanupBrowserLogin()
      if (this.balanceDebounce) clearTimeout(this.balanceDebounce)
    })
  }

  private loadSession(): PersistedSession | null {
    try {
      const raw = readFileSync(this.sessionPath, 'utf8')
      const parsed = JSON.parse(raw) as Partial<PersistedSession>
      if (typeof parsed.deviceId === 'string' && typeof parsed.refreshToken === 'string' && parsed.refreshToken.length > 0) {
        return {
          deviceId: parsed.deviceId,
          refreshToken: parsed.refreshToken,
          username: typeof parsed.username === 'string' && parsed.username ? parsed.username : '会员',
        }
      }
      return null
    } catch {
      return null
    }
  }

  private saveSession(session: PersistedSession): void {
    mkdirSync(dirname(this.sessionPath), { recursive: true, mode: 0o700 })
    writeFileSync(this.sessionPath, `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 })
    this.session = session
  }

  private clearLocalSession(): void {
    this.session = null
    this.accessToken = null
    this.balancePoints = 0
    this.usedPoints = 0
    this.lastBalanceAt = 0
    try { unlinkSync(this.sessionPath) } catch { /* ignore */ }
  }

  buildStatus(): YycodeAuthStatus {
    return {
      authenticated: this.session !== null,
      username: this.session?.username ?? null,
      balancePoints: this.balancePoints,
      usedPoints: this.usedPoints,
      rechargeUrl: this.portalUrl,
      portalUrl: this.portalUrl,
      browserAuthPending: this.callbackServer !== null,
      browserAuthUrl: this.pendingAuthUrl,
      lastError: this.lastError,
    }
  }

  async getStatus(forceRefreshBalance = false): Promise<YycodeAuthStatus> {
    if (this.session !== null && (forceRefreshBalance || Date.now() - this.lastBalanceAt > 15000)) {
      await this.refreshBalance().catch(() => undefined)
    }
    return this.buildStatus()
  }

  async getValidAccessToken(forceRefresh = false): Promise<{ accessToken: string; deviceId: string }> {
    const sess = this.session
    if (sess === null) {
      throw new Error('请先登录 YYcode 账号')
    }
    if (!forceRefresh && this.accessToken !== null && this.accessToken.expiresAt > Date.now() + 120_000) {
      return { accessToken: this.accessToken.token, deviceId: sess.deviceId }
    }
    if (this.refreshPromise !== null) {
      return this.refreshPromise
    }
    const task = this.performRefresh(sess)
    this.refreshPromise = task
    try {
      return await task
    } finally {
      if (this.refreshPromise === task) this.refreshPromise = null
    }
  }

  private async performRefresh(sess: PersistedSession): Promise<{ accessToken: string; deviceId: string }> {
    const resp = await fetch(`${this.apiBaseUrl}/client/v1/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        refreshToken: sess.refreshToken,
        deviceId: sess.deviceId,
      }),
      signal: AbortSignal.timeout(15_000),
    })
    const body = (await resp.json().catch(() => ({}))) as {
      code?: number
      msg?: string
      data?: { accessToken?: string; refreshToken?: string; expiresInSec?: number }
    }
    if (!resp.ok || body.code !== 200 || !body.data?.accessToken) {
      if (resp.status === 401 || resp.status === 403 || body.code === 401) {
        this.clearLocalSession()
        this.lastError = body.msg || '登录状态已过期，请重新登录'
        this.ctx.emit('yycode/auth-changed')
      }
      throw new Error(body.msg || '登录已失效，请重新登录')
    }
    const ttlSec = typeof body.data.expiresInSec === 'number' && body.data.expiresInSec > 0 ? body.data.expiresInSec : 900
    this.accessToken = {
      token: body.data.accessToken,
      expiresAt: Date.now() + ttlSec * 1000,
    }
    if (body.data.refreshToken) {
      this.saveSession({
        deviceId: sess.deviceId,
        refreshToken: body.data.refreshToken,
        username: sess.username,
      })
    }
    this.lastError = null
    return { accessToken: this.accessToken.token, deviceId: sess.deviceId }
  }

  async pairWithCode(rawCode: string): Promise<YycodeAuthStatus> {
    const code = rawCode.trim().toUpperCase()
    if (!code) throw new Error('请输入配对码')
    const deviceId = this.session?.deviceId ?? randomUUID()
    const deviceName = `${process.platform}-desktop`
    const resp = await fetch(`${this.apiBaseUrl}/client/v1/auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, deviceId, deviceName }),
      signal: AbortSignal.timeout(15_000),
    })
    const body = (await resp.json().catch(() => ({}))) as {
      code?: number
      msg?: string
      data?: { accessToken?: string; refreshToken?: string; expiresInSec?: number; username?: string }
    }
    if (!resp.ok || body.code !== 200 || !body.data?.accessToken || !body.data?.refreshToken) {
      const msg = body.msg || '配对码无效或已过期，请重新生成'
      this.lastError = msg
      throw new Error(msg)
    }
    const ttlSec = typeof body.data.expiresInSec === 'number' && body.data.expiresInSec > 0 ? body.data.expiresInSec : 900
    const username = body.data.username?.trim() || '会员'
    this.saveSession({
      deviceId,
      refreshToken: body.data.refreshToken,
      username,
    })
    this.accessToken = {
      token: body.data.accessToken,
      expiresAt: Date.now() + ttlSec * 1000,
    }
    this.lastError = null
    await this.refreshBalance().catch(() => undefined)
    this.ctx.emit('yycode/auth-changed')
    return this.buildStatus()
  }

  private cleanupBrowserLogin(): void {
    if (this.callbackTimer) {
      clearTimeout(this.callbackTimer)
      this.callbackTimer = null
    }
    if (this.callbackServer) {
      const srv = this.callbackServer
      this.callbackServer = null
      try { srv.close() } catch { /* ignore */ }
    }
    this.pendingState = null
    this.pendingAuthUrl = null
  }

  async startBrowserLogin(): Promise<{ authUrl: string }> {
    this.cleanupBrowserLogin()
    const state = randomBytes(32).toString('hex')
    this.pendingState = state
    this.lastError = null

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname !== '/yycode-auth/callback') {
        res.writeHead(404)
        res.end('Not Found')
        return
      }
      const receivedState = url.searchParams.get('state')
      const code = url.searchParams.get('code') ?? ''
      if (!verifyCallbackState(this.pendingState, receivedState)) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(renderCallbackHtml(false, '授权校验失败（state 不匹配），请回到 YYcode 重新点击登录。'))
        return
      }
      void this.pairWithCode(code).then(() => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(renderCallbackHtml(true, '已成功绑定到 YYcode 桌面端，您可以关闭此页面返回软件开始使用。'))
        this.cleanupBrowserLogin()
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : '配对失败，请重试'
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(renderCallbackHtml(false, `${msg}。请返回 YYcode 客户端重新发起登录。`))
        this.cleanupBrowserLogin()
      })
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    if (addr === null || typeof addr === 'string') {
      server.close()
      throw new Error('启动本地登录回调服务失败')
    }
    this.callbackServer = server
    const sep = this.portalUrl.includes('?') ? '&' : '?'
    const authUrl = `${this.portalUrl}${sep}desktop_auth=${encodeURIComponent(state)}&cb_port=${encodeURIComponent(String(addr.port))}`
    this.pendingAuthUrl = authUrl
    this.callbackTimer = setTimeout(() => {
      if (this.pendingState === state) {
        this.lastError = '等待浏览器授权超时，请重新点击登录'
        this.cleanupBrowserLogin()
      }
    }, 5 * 60 * 1000)

    return { authUrl }
  }

  cancelBrowserLogin(): YycodeAuthStatus {
    this.cleanupBrowserLogin()
    return this.buildStatus()
  }

  async refreshBalance(): Promise<YycodeAuthStatus> {
    if (this.session === null) return this.buildStatus()
    for (let attempt = 0; attempt < 2; attempt++) {
      const { accessToken, deviceId } = await this.getValidAccessToken(attempt === 1)
      const resp = await fetch(`${this.apiBaseUrl}/client/v1/me`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'X-Device-Id': deviceId,
        },
        signal: AbortSignal.timeout(15_000),
      })
      if (resp.status === 401 && attempt === 0) continue
      const body = (await resp.json().catch(() => ({}))) as {
        code?: number
        data?: { username?: string; balancePoints?: number; usedPoints?: number }
      }
      if (!resp.ok || body.code !== 200 || !body.data) {
        break
      }
      if (typeof body.data.balancePoints === 'number') this.balancePoints = body.data.balancePoints
      if (typeof body.data.usedPoints === 'number') this.usedPoints = body.data.usedPoints
      if (body.data.username && this.session && body.data.username !== this.session.username) {
        this.saveSession({ ...this.session, username: body.data.username })
      }
      this.lastBalanceAt = Date.now()
      this.ctx.emit('yycode/balance-updated')
      break
    }
    return this.buildStatus()
  }

  notifyBalanceChanged(): void {
    if (this.session === null) return
    if (this.balanceDebounce) clearTimeout(this.balanceDebounce)
    this.balanceDebounce = setTimeout(() => {
      this.balanceDebounce = null
      void this.refreshBalance().catch(() => undefined)
    }, 800)
  }

  async logout(): Promise<YycodeAuthStatus> {
    if (this.session !== null) {
      try {
        const { accessToken, deviceId } = await this.getValidAccessToken(false)
        await fetch(`${this.apiBaseUrl}/client/v1/auth/logout`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'X-Device-Id': deviceId,
          },
          signal: AbortSignal.timeout(8_000),
        })
      } catch {
        // Ignore network errors on logout
      }
    }
    this.clearLocalSession()
    this.lastError = null
    this.ctx.emit('yycode/auth-changed')
    return this.buildStatus()
  }
}

export const name = 'yycode-auth'

export function apply(ctx: Context): void {
  const service = new YycodeAuthService(ctx)

  ctx.inject(['webServer'], (scope) => {
    const disposers = [
      scope.webServer.register({
        kind: 'exact',
        path: '/api/yycode/auth/status',
        auth: 'required',
        handler: async (req, res) => {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const force = url.searchParams.get('refresh') === '1'
          sendJson(res, 200, await service.getStatus(force))
        },
      }),
      scope.webServer.register({
        kind: 'exact',
        path: '/api/yycode/auth/start-browser',
        auth: 'required',
        handler: async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          try {
            const out = await service.startBrowserLogin()
            sendJson(res, 200, out)
          } catch (err) {
            sendJson(res, 500, { error: err instanceof Error ? err.message : '启动授权失败' })
          }
        },
      }),
      scope.webServer.register({
        kind: 'exact',
        path: '/api/yycode/auth/cancel-browser',
        auth: 'required',
        handler: (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          sendJson(res, 200, service.cancelBrowserLogin())
        },
      }),
      scope.webServer.register({
        kind: 'exact',
        path: '/api/yycode/auth/pair',
        auth: 'required',
        handler: async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          const body = await readJsonBody(req)
          const code = typeof body.code === 'string' ? body.code : ''
          try {
            sendJson(res, 200, await service.pairWithCode(code))
          } catch (err) {
            sendJson(res, 400, { error: err instanceof Error ? err.message : '配对失败' })
          }
        },
      }),
      scope.webServer.register({
        kind: 'exact',
        path: '/api/yycode/auth/refresh-balance',
        auth: 'required',
        handler: async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          try {
            sendJson(res, 200, await service.refreshBalance())
          } catch (err) {
            sendJson(res, 401, { error: err instanceof Error ? err.message : '刷新余额失败' })
          }
        },
      }),
      scope.webServer.register({
        kind: 'exact',
        path: '/api/yycode/auth/logout',
        auth: 'required',
        handler: async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          sendJson(res, 200, await service.logout())
        },
      }),
    ]
    scope.effect(() => () => {
      for (const dispose of disposers) dispose()
    })
  })
}
