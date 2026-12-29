import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  accessSync,
  constants as fsConstants,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import type { ServerResponse } from 'node:http'
import { basename, dirname, join, resolve } from 'node:path'
import { gunzipSync } from 'node:zlib'

const DEFAULT_API_BASE_URL = 'https://yycode.dkai.top'
const FALLBACK_APP_VERSION = '1.1.6'
const INITIAL_CHECK_DELAY_MS = 8_000
const PERIODIC_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
const MAX_HOT_BUNDLE_UNCOMPRESSED_BYTES = 32 * 1024 * 1024
const LIFECYCLE_DELAY_MS = 350
const SHA256_HEX_RE = /^[a-f0-9]{64}$/
const HOT_FILE_PATH_RE = /^(bundle-yycode|plugin-(brand|auth|image|llm|updater))\/[A-Za-z0-9._/-]+$/

export const HOT_REQUIRED_FILES: readonly string[] = [
  'bundle-yycode/package.json',
  'bundle-yycode/cordis.patch.yml',
  'plugin-brand/package.json',
  'plugin-brand/lib/index.js',
  'plugin-brand/lib/client.js',
  'plugin-auth/package.json',
  'plugin-auth/lib/index.js',
  'plugin-auth/lib/client.js',
  'plugin-image/package.json',
  'plugin-image/lib/index.js',
  'plugin-image/lib/client.js',
  'plugin-llm/package.json',
  'plugin-llm/lib/index.js',
  'plugin-updater/package.json',
  'plugin-updater/lib/index.js',
  'plugin-updater/lib/client.js',
]

export type UpdateKind = 'none' | 'hot' | 'full'

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'error'

export interface YycodeHotBundleFile {
  sha256: string
  contentBase64: string
}

export interface YycodeHotBundle {
  schemaVersion: 1
  version: string
  minBaseVersion: string
  createdAt?: string
  files: Record<string, YycodeHotBundleFile>
}

export interface YycodeUpdateStatus {
  currentVersion: string
  baseVersion: string
  latestVersion: string
  minVersion: string
  hasUpdate: boolean
  updateKind: UpdateKind
  force: boolean
  releaseNotes: string
  downloadUrl: string
  fullDownloadUrl: string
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
  seamlessInstallSupported: boolean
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
  for (let i = 0; i < parts.length; i += 1) {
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

export function sanitizeUpdateFilename(urlStr: string, platform: string, updateKind: UpdateKind): string | null {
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
  if (updateKind === 'hot') {
    return lower.endsWith('.yyhot.gz') ? rawName : null
  }
  if (platform === 'win32' && !lower.endsWith('.exe')) return null
  if (platform === 'darwin' && !lower.endsWith('.dmg')) return null
  if (platform !== 'win32' && platform !== 'darwin' && !lower.endsWith('.exe') && !lower.endsWith('.dmg')) {
    return null
  }
  return rawName
}

export function sanitizeInstallerFilename(urlStr: string, platform: string): string | null {
  return sanitizeUpdateFilename(urlStr, platform, 'full')
}

function isSafeVersionDirName(version: string): boolean {
  return version.length > 0 && version.length <= 64 && /^[0-9A-Za-z._-]+$/.test(version) && !version.includes('..')
}

export function parseAndValidateHotBundle(gzBytes: Buffer, expectedVersion?: string): YycodeHotBundle {
  let rawJson: Buffer
  try {
    rawJson = gunzipSync(gzBytes, { maxOutputLength: MAX_HOT_BUNDLE_UNCOMPRESSED_BYTES })
  } catch (err) {
    throw new Error(`热更新包解压失败：${err instanceof Error ? err.message : String(err)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson.toString('utf8'))
  } catch {
    throw new Error('热更新包格式无效（无法解析 JSON）')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('热更新包格式无效（根节点必须是对象）')
  }
  const obj = parsed as Record<string, unknown>
  if (obj.schemaVersion !== 1) {
    throw new Error('不支持的热更新包版本格式')
  }
  const version = typeof obj.version === 'string' ? obj.version.trim() : ''
  if (!parseSemver(version) || !isSafeVersionDirName(version)) {
    throw new Error('热更新包版本号无效')
  }
  if (expectedVersion && version !== expectedVersion.trim()) {
    throw new Error(`热更新包版本不匹配（期望 ${expectedVersion}，实际 ${version}）`)
  }
  const minBaseVersion = typeof obj.minBaseVersion === 'string' ? obj.minBaseVersion.trim() : ''
  if (!parseSemver(minBaseVersion)) {
    throw new Error('热更新包 minBaseVersion 无效')
  }
  if (typeof obj.files !== 'object' || obj.files === null || Array.isArray(obj.files)) {
    throw new Error('热更新包缺少 files 清单')
  }
  const rawFiles = obj.files as Record<string, unknown>
  const entries = Object.entries(rawFiles)
  if (entries.length === 0) {
    throw new Error('热更新包内容为空')
  }

  const normalizedFiles: Record<string, YycodeHotBundleFile> = {}
  for (const [relPath, rawEntry] of entries) {
    if (
      !HOT_FILE_PATH_RE.test(relPath) ||
      relPath.includes('..') ||
      relPath.includes('//') ||
      relPath.includes('\\') ||
      relPath.endsWith('/') ||
      /[\x00-\x1f\x7f]/.test(relPath)
    ) {
      throw new Error(`热更新包包含非法路径：${relPath}`)
    }
    if (typeof rawEntry !== 'object' || rawEntry === null || Array.isArray(rawEntry)) {
      throw new Error(`热更新包文件条目无效：${relPath}`)
    }
    const item = rawEntry as Record<string, unknown>
    const fileSha = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : ''
    const contentBase64 = typeof item.contentBase64 === 'string' ? item.contentBase64 : ''
    if (!SHA256_HEX_RE.test(fileSha)) {
      throw new Error(`热更新包文件校验值无效：${relPath}`)
    }
    const content = Buffer.from(contentBase64, 'base64')
    const actualSha = createHash('sha256').update(content).digest('hex').toLowerCase()
    if (actualSha !== fileSha) {
      throw new Error(`热更新包文件 SHA-256 校验失败：${relPath}`)
    }
    normalizedFiles[relPath] = { sha256: fileSha, contentBase64 }
  }

  for (const reqFile of HOT_REQUIRED_FILES) {
    if (!Object.prototype.hasOwnProperty.call(normalizedFiles, reqFile)) {
      throw new Error(`热更新包缺少必需文件：${reqFile}`)
    }
  }

  return {
    schemaVersion: 1,
    version,
    minBaseVersion,
    ...(typeof obj.createdAt === 'string' ? { createdAt: obj.createdAt } : {}),
    files: normalizedFiles,
  }
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolveHash(hash.digest('hex').toLowerCase()))
    stream.on('error', rejectHash)
  })
}

export async function stageHotBundleRelease(
  hotRoot: string,
  gzPath: string,
  expectedSha256: string,
  expectedVersion: string,
  baseVersion: string,
): Promise<{ releaseDir: string; version: string; minBaseVersion: string }> {
  const normalizedSha = expectedSha256.trim().toLowerCase()
  if (!SHA256_HEX_RE.test(normalizedSha)) {
    throw new Error('热更新包缺少有效的 SHA-256 校验值，已拒绝安装')
  }
  const actualSha = await computeFileSha256(gzPath)
  if (actualSha !== normalizedSha) {
    throw new Error('热更新包完整性校验失败（SHA-256 不匹配）')
  }
  const gzBytes = readFileSync(gzPath)
  const bundle = parseAndValidateHotBundle(gzBytes, expectedVersion)
  if (compareSemver(baseVersion, bundle.minBaseVersion) < 0) {
    throw new Error(`当前客户端底座版本（v${baseVersion}）过低，需升级至 v${bundle.minBaseVersion} 或以上`)
  }

  mkdirSync(hotRoot, { recursive: true })
  const releasesRoot = join(hotRoot, 'releases')
  mkdirSync(releasesRoot, { recursive: true })
  const stagingDir = join(hotRoot, `staging-${bundle.version}-${randomBytes(4).toString('hex')}`)
  const targetDir = join(releasesRoot, bundle.version)
  const stagingRootResolved = resolve(stagingDir)

  try {
    mkdirSync(stagingDir, { recursive: true })
    for (const [relPath, entry] of Object.entries(bundle.files)) {
      const dest = resolve(stagingDir, relPath)
      if (!dest.startsWith(`${stagingRootResolved}/`) && !dest.startsWith(`${stagingRootResolved}\\`)) {
        throw new Error(`热更新包路径越界：${relPath}`)
      }
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, Buffer.from(entry.contentBase64, 'base64'))
    }
    writeFileSync(
      join(stagingDir, 'manifest.json'),
      `${JSON.stringify({ schemaVersion: 1, version: bundle.version, minBaseVersion: bundle.minBaseVersion, stagedAt: new Date().toISOString() }, null, 2)}\n`,
      'utf8',
    )
    if (existsSync(targetDir)) {
      rmSync(targetDir, { recursive: true, force: true })
    }
    renameSync(stagingDir, targetDir)
  } finally {
    if (existsSync(stagingDir)) {
      try { rmSync(stagingDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }

  return { releaseDir: targetDir, version: bundle.version, minBaseVersion: bundle.minBaseVersion }
}

interface PersistedHotState {
  schemaVersion: 1
  activeVersion: string | null
  pendingVersion: string | null
  minBaseVersion: string | null
  bootAttempts: number
  failedVersions: string[]
  updatedAt: string
}

export function activatePendingHotRelease(hotRoot: string, version: string, minBaseVersion: string): void {
  const releaseDir = join(hotRoot, 'releases', version)
  for (const reqFile of HOT_REQUIRED_FILES) {
    if (!existsSync(join(releaseDir, reqFile))) {
      throw new Error(`热更新目录不完整，缺少 ${reqFile}`)
    }
  }

  mkdirSync(hotRoot, { recursive: true })
  const statePath = join(hotRoot, 'state.json')
  let state: PersistedHotState = {
    schemaVersion: 1,
    activeVersion: null,
    pendingVersion: null,
    minBaseVersion: null,
    bootAttempts: 0,
    failedVersions: [],
    updatedAt: new Date().toISOString(),
  }
  if (existsSync(statePath)) {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<PersistedHotState>
      if (parsed.schemaVersion === 1) {
        state = {
          schemaVersion: 1,
          activeVersion: typeof parsed.activeVersion === 'string' ? parsed.activeVersion : null,
          pendingVersion: typeof parsed.pendingVersion === 'string' ? parsed.pendingVersion : null,
          minBaseVersion: typeof parsed.minBaseVersion === 'string' ? parsed.minBaseVersion : null,
          bootAttempts: typeof parsed.bootAttempts === 'number' && parsed.bootAttempts >= 0 ? parsed.bootAttempts : 0,
          failedVersions: Array.isArray(parsed.failedVersions)
            ? parsed.failedVersions.filter((item): item is string => typeof item === 'string')
            : [],
          updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
        }
      }
    } catch {
      // Rewrite a clean state file when existing state is malformed.
    }
  }

  state.pendingVersion = version
  state.minBaseVersion = minBaseVersion
  state.bootAttempts = 0
  state.failedVersions = state.failedVersions.filter((item) => item !== version)
  state.updatedAt = new Date().toISOString()

  const tmpPath = `${statePath}.tmp.${String(process.pid)}`
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  renameSync(tmpPath, statePath)
}

export function resolveMacAppBundlePath(
  execPath: string,
  isPackaged: boolean,
): { ok: true; appPath: string } | { ok: false; reason: string } {
  if (!isPackaged) {
    return { ok: false, reason: 'not_packaged' }
  }
  const normalized = execPath.trim().replace(/\\/g, '/')
  const match = normalized.match(/^(\/.*\.app)\/Contents\/MacOS\/[^/]+$/)
  if (!match || !match[1]) {
    return { ok: false, reason: 'invalid_bundle_path' }
  }
  const appPath = match[1]
  if (
    appPath === '/' ||
    appPath.startsWith('/Volumes/') ||
    appPath.includes('/AppTranslocation/') ||
    appPath.startsWith('/System/')
  ) {
    return { ok: false, reason: 'readonly_location' }
  }
  try {
    if (!existsSync(appPath) || !statSync(appPath).isDirectory()) {
      return { ok: false, reason: 'app_missing' }
    }
    accessSync(appPath, fsConstants.W_OK)
    accessSync(dirname(appPath), fsConstants.W_OK)
  } catch {
    return { ok: false, reason: 'not_writable' }
  }
  return { ok: true, appPath }
}

export function buildMacSeamlessUpdateScript(): string {
  return `#!/bin/bash
set -euo pipefail

DMG_PATH="$1"
TARGET_APP="$2"
PARENT_PID="$3"
LOG_FILE="$4"

exec >>"$LOG_FILE" 2>&1
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Starting YYcode seamless macOS update"
echo "DMG=$DMG_PATH TARGET=$TARGET_APP PID=$PARENT_PID"

MOUNT_POINT="$(mktemp -d -t yycode-dmg-XXXXXX)"
PARENT_DIR="$(dirname "$TARGET_APP")"
STAGED_APP="$PARENT_DIR/.YYcode-update-staged-$$.app"
BACKUP_APP="$PARENT_DIR/.YYcode-update-backup-$$.app"
MOUNTED=0
SWAPPED=0

cleanup() {
  if [ "$MOUNTED" -eq 1 ]; then
    /usr/bin/hdiutil detach "$MOUNT_POINT" -quiet || /usr/bin/hdiutil detach "$MOUNT_POINT" -force -quiet || true
  fi
  rmdir "$MOUNT_POINT" 2>/dev/null || true
  if [ -e "$STAGED_APP" ]; then
    rm -rf "$STAGED_APP" || true
  fi
}
trap cleanup EXIT

# Wait up to 30 seconds for the running app process to exit cleanly.
for _ in $(seq 1 60); do
  if ! kill -0 "$PARENT_PID" 2>/dev/null; then
    break
  fi
  sleep 0.5
done
if kill -0 "$PARENT_PID" 2>/dev/null; then
  echo "Parent process $PARENT_PID still alive; sending SIGTERM"
  kill -TERM "$PARENT_PID" 2>/dev/null || true
  for _ in $(seq 1 10); do
    if ! kill -0 "$PARENT_PID" 2>/dev/null; then
      break
    fi
    sleep 0.5
  done
fi

/usr/bin/hdiutil attach "$DMG_PATH" -nobrowse -readonly -mountpoint "$MOUNT_POINT" >/dev/null
MOUNTED=1

SRC_APP=""
if [ -d "$MOUNT_POINT/YYcode.app" ]; then
  SRC_APP="$MOUNT_POINT/YYcode.app"
else
  for candidate in "$MOUNT_POINT"/*.app; do
    if [ -d "$candidate" ]; then
      SRC_APP="$candidate"
      break
    fi
  done
fi

if [ -z "$SRC_APP" ]; then
  echo "ERROR: No .app bundle found inside DMG"
  /usr/bin/open "$DMG_PATH" || true
  exit 1
fi

/usr/bin/ditto "$SRC_APP" "$STAGED_APP"
/usr/bin/xattr -dr com.apple.quarantine "$STAGED_APP" 2>/dev/null || true

if [ -d "$TARGET_APP" ]; then
  mv "$TARGET_APP" "$BACKUP_APP"
fi

if mv "$STAGED_APP" "$TARGET_APP"; then
  SWAPPED=1
  if [ -d "$BACKUP_APP" ]; then
    rm -rf "$BACKUP_APP" || true
  fi
  /usr/bin/touch "$TARGET_APP" || true
else
  echo "ERROR: Atomic swap failed; restoring backup"
  if [ -d "$BACKUP_APP" ] && [ ! -e "$TARGET_APP" ]; then
    mv "$BACKUP_APP" "$TARGET_APP" || true
  fi
  /usr/bin/open "$DMG_PATH" || true
  exit 1
fi

if [ "$MOUNTED" -eq 1 ]; then
  /usr/bin/hdiutil detach "$MOUNT_POINT" -quiet || /usr/bin/hdiutil detach "$MOUNT_POINT" -force -quiet || true
  MOUNTED=0
fi

rm -f "$DMG_PATH" || true
echo "[$(date '+%Y-%m-%d %H:%M:%S')] Swap complete (swapped=$SWAPPED); launching $TARGET_APP"
/usr/bin/open "$TARGET_APP"
`
}

function readCurrentVersion(): string {
  const fromHot = process.env.YYCODE_ACTIVE_HOT_VERSION?.trim()
  if (fromHot) return fromHot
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

function readBaseVersion(): string {
  const fromBase = process.env.YYCODE_BASE_VERSION?.trim()
  if (fromBase) return fromBase
  return readCurrentVersion()
}

function resolveHotPluginsRoot(): string {
  return process.env.YYCODE_HOT_PLUGINS_DIR?.trim() || join(resolveDshHome(), 'hot-plugins')
}

function sendElectronLifecycle(action: 'relaunch' | 'quit-for-installer'): boolean {
  if (process.connected && typeof process.send === 'function') {
    process.send({ type: 'yycode-lifecycle', action }, (err) => {
      if (err !== null) console.error('[yycode-updater] Failed to send lifecycle IPC:', err)
    })
    return true
  }
  return false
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
  readonly hotPluginsDir: string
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
    this.hotPluginsDir = resolveHotPluginsRoot()
    this.platform = process.platform
    this.arch = process.arch
    const currentVersion = readCurrentVersion()
    const baseVersion = readBaseVersion()
    this.status = {
      currentVersion,
      baseVersion,
      latestVersion: currentVersion,
      minVersion: '1.0.0',
      hasUpdate: false,
      updateKind: 'none',
      force: false,
      releaseNotes: '',
      downloadUrl: '',
      fullDownloadUrl: '',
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
      seamlessInstallSupported: this.computeSeamlessSupport('none'),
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

  private computeSeamlessSupport(updateKind: UpdateKind): boolean {
    if (updateKind === 'hot') return true
    if (updateKind !== 'full') return false
    if (this.platform === 'win32') return true
    if (this.platform === 'darwin') {
      const resolved = resolveMacAppBundlePath(
        process.env.YYCODE_APP_EXEC_PATH || process.execPath,
        process.env.YYCODE_APP_PACKAGED === '1',
      )
      return resolved.ok
    }
    return false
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
        baseVersion: this.status.baseVersion,
        hotCapable: '1',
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
          updateKind?: string
          force?: boolean
          releaseNotes?: string
          downloadUrl?: string
          fullDownloadUrl?: string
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
      const fullDownloadUrl = (d.fullDownloadUrl ?? '').trim()
      const sha256 = (d.sha256 ?? '').trim().toLowerCase()
      const rawKind = (d.updateKind ?? '').trim().toLowerCase()
      const serverHasUpdate = Boolean(d.hasUpdate)
      const semverNewer = compareSemver(latestVersion, this.status.currentVersion) > 0
      const urlAllowed = downloadUrl.length > 0 && isAllowedDownloadUrl(downloadUrl, this.apiBaseUrl)

      let updateKind: UpdateKind = 'none'
      if ((serverHasUpdate || semverNewer) && urlAllowed) {
        if (rawKind === 'hot') {
          const hotValid = SHA256_HEX_RE.test(sha256) && sanitizeUpdateFilename(downloadUrl, this.platform, 'hot') !== null
          updateKind = hotValid ? 'hot' : 'none'
        } else {
          updateKind = 'full'
        }
      }

      const hasUpdate = updateKind !== 'none'
      const force = hasUpdate && (Boolean(d.force) || compareSemver(minVersion, this.status.currentVersion) > 0)

      this.status.latestVersion = latestVersion
      this.status.minVersion = minVersion
      this.status.hasUpdate = hasUpdate
      this.status.updateKind = updateKind
      this.status.force = force
      this.status.releaseNotes = d.releaseNotes ?? ''
      this.status.downloadUrl = downloadUrl
      this.status.fullDownloadUrl = fullDownloadUrl || (updateKind === 'full' ? downloadUrl : '')
      this.status.sha256 = sha256
      this.status.totalBytes = typeof d.size === 'number' && d.size > 0 ? d.size : 0
      this.status.checkedAt = Date.now()
      this.status.error = null
      this.status.actionHint = null
      this.status.seamlessInstallSupported = this.computeSeamlessSupport(updateKind)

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

      const fileName = sanitizeUpdateFilename(downloadUrl, this.platform, updateKind)
      if (fileName) {
        const cachedPath = join(this.updatesDir, fileName)
        if (existsSync(cachedPath)) {
          try {
            const st = statSync(cachedPath)
            if (st.size > 0) {
              if (!sha256 && updateKind !== 'hot') {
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
    if (!this.status.hasUpdate || !this.status.downloadUrl || this.status.updateKind === 'none') {
      await this.checkForUpdate(true)
    }
    if (!this.status.hasUpdate || !this.status.downloadUrl || this.status.updateKind === 'none') {
      return this.getStatus()
    }
    if (!isAllowedDownloadUrl(this.status.downloadUrl, this.apiBaseUrl)) {
      this.status.phase = 'error'
      this.status.error = '下载地址协议不受信任，请前往官网手动下载'
      return this.getStatus()
    }
    if (this.status.updateKind === 'hot' && !SHA256_HEX_RE.test(this.status.sha256)) {
      this.status.phase = 'error'
      this.status.error = '热更新包缺少完整性校验值，已拒绝下载'
      return this.getStatus()
    }
    const fileName = sanitizeUpdateFilename(this.status.downloadUrl, this.platform, this.status.updateKind)
    if (!fileName) {
      this.status.phase = 'error'
      this.status.error = '不支持的更新包文件名，请前往官网手动下载'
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
        throw new Error(`下载更新包失败（HTTP ${resp.status}）`)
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
          await new Promise<void>((resolveDrain, rejectDrain) => {
            writer?.once('drain', resolveDrain)
            writer?.once('error', rejectDrain)
          })
        }
        received += value.byteLength
        this.status.downloadedBytes = received
        if (this.status.totalBytes > 0) {
          this.status.percent = Math.min(99, Math.floor((received / this.status.totalBytes) * 100))
        }
      }

      await new Promise<void>((resolveEnd, rejectEnd) => {
        if (!writer) { resolveEnd(); return }
        writer.end(() => resolveEnd())
        writer.once('error', rejectEnd)
      })
      writer = null

      this.status.phase = 'verifying'
      this.status.percent = 100
      const actualSha = hash.digest('hex').toLowerCase()
      if (expectedSha256 && actualSha !== expectedSha256) {
        try { unlinkSync(partPath) } catch { /* ignore */ }
        this.status.phase = 'error'
        this.status.error = '更新包校验失败（SHA-256 不匹配），请重试或前往官网下载'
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

  private scheduleLifecycle(action: 'relaunch' | 'quit-for-installer'): void {
    const timer = setTimeout(() => {
      sendElectronLifecycle(action)
    }, LIFECYCLE_DELAY_MS)
    timer.unref?.()
  }

  async installUpdate(): Promise<{
    ok: boolean
    action?: 'relaunching' | 'restarting' | 'opened_dmg' | 'manual_restart_required'
    error?: string
  }> {
    const filePath = this.status.downloadedPath
    if (!filePath || !existsSync(filePath)) {
      this.status.phase = 'error'
      this.status.error = '未找到已下载的更新包，请重新下载'
      return { ok: false, error: this.status.error }
    }

    if (this.status.updateKind === 'hot') {
      if (!filePath.toLowerCase().endsWith('.yyhot.gz')) {
        return { ok: false, error: '热更新包格式无效' }
      }
      try {
        const staged = await stageHotBundleRelease(
          this.hotPluginsDir,
          filePath,
          this.status.sha256,
          this.status.latestVersion,
          this.status.baseVersion,
        )
        activatePendingHotRelease(this.hotPluginsDir, staged.version, staged.minBaseVersion)
        try { unlinkSync(filePath) } catch { /* ignore */ }
        this.status.phase = 'installing'
        const hasIpc = process.connected && typeof process.send === 'function'
        if (!hasIpc) {
          this.status.actionHint = '更新已准备就绪，请手动重启客户端生效。'
          return { ok: true, action: 'manual_restart_required' }
        }
        this.status.actionHint = '更新已就绪，正在重启 YYcode 应用新版本…'
        this.scheduleLifecycle('relaunch')
        return { ok: true, action: 'relaunching' }
      } catch (err) {
        this.status.phase = 'error'
        this.status.error = err instanceof Error ? err.message : '应用热更新失败，请重试'
        return { ok: false, error: this.status.error }
      }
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
        this.status.actionHint = '正在后台静默升级并自动重启 YYcode…'
        const child = spawn(filePath, ['/S', '--updated', '--force-run'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: false,
        })
        child.unref()
        this.scheduleLifecycle('quit-for-installer')
        return { ok: true, action: 'restarting' }
      }
      if (this.platform === 'darwin') {
        const resolved = resolveMacAppBundlePath(
          process.env.YYCODE_APP_EXEC_PATH || process.execPath,
          process.env.YYCODE_APP_PACKAGED === '1',
        )
        if (resolved.ok) {
          mkdirSync(this.updatesDir, { recursive: true })
          const scriptPath = join(this.updatesDir, 'apply-macos-update.sh')
          const logPath = join(this.updatesDir, 'apply-macos-update.log')
          writeFileSync(scriptPath, buildMacSeamlessUpdateScript(), { mode: 0o700 })
          const parentPid = Number.parseInt(process.env.YYCODE_DESKTOP_PID ?? '', 10)
          const waitPid = Number.isSafeInteger(parentPid) && parentPid > 0 ? parentPid : process.ppid
          this.status.phase = 'installing'
          this.status.actionHint = '正在静默完成升级并自动重新打开 YYcode，请稍候约 5 秒…'
          const child = spawn('/bin/bash', [scriptPath, filePath, resolved.appPath, String(waitPid), logPath], {
            detached: true,
            stdio: 'ignore',
          })
          child.unref()
          this.scheduleLifecycle('quit-for-installer')
          return { ok: true, action: 'restarting' }
        }
        this.status.actionHint = '当前应用目录无法自动写入，已打开安装镜像，请将 YYcode 拖入 Applications 覆盖替换后重新打开。'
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
