/** Runtime hot-plugin overlay loader with boot-attempt guard and automatic rollback. */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadOverlayPatches, type Profile } from '@deepseek-ai/dsh-app-boot'

/** Environment variable naming the shared hot-plugins root directory. */
export const YYCODE_HOT_PLUGINS_DIR_ENV = 'YYCODE_HOT_PLUGINS_DIR'
/** Environment variable carrying the packaged base YYcode version. */
export const YYCODE_BASE_VERSION_ENV = 'YYCODE_BASE_VERSION'
/** Environment variable carrying the currently activated hot-plugin version. */
export const YYCODE_ACTIVE_HOT_VERSION_ENV = 'YYCODE_ACTIVE_HOT_VERSION'
/** Environment variable carrying the effective app version visible to plugins. */
export const YYCODE_APP_VERSION_ENV = 'YYCODE_APP_VERSION'
/** Set to `'1'` to bypass all hot-plugin overlays for recovery or debugging. */
export const YYCODE_DISABLE_HOT_PLUGINS_ENV = 'YYCODE_DISABLE_HOT_PLUGINS'

const STATE_FILENAME = 'state.json'
const RELEASES_DIRNAME = 'releases'
const MANIFEST_FILENAME = 'manifest.json'
const MAX_BOOT_ATTEMPTS = 2
const YYCODE_BUNDLE_PACKAGE = '@yycode/bundle-yycode'

interface ManagedPackageSpec {
  readonly dir: string
  readonly requiredFiles: readonly string[]
}

const MANAGED_PACKAGES: Readonly<Record<string, ManagedPackageSpec>> = {
  '@yycode/bundle-yycode': {
    dir: 'bundle-yycode',
    requiredFiles: ['package.json', 'cordis.patch.yml'],
  },
  '@yycode/plugin-brand': {
    dir: 'plugin-brand',
    requiredFiles: ['package.json', 'lib/index.js', 'lib/client.js'],
  },
  '@yycode/plugin-auth': {
    dir: 'plugin-auth',
    requiredFiles: ['package.json', 'lib/index.js', 'lib/client.js'],
  },
  '@yycode/plugin-image': {
    dir: 'plugin-image',
    requiredFiles: ['package.json', 'lib/index.js', 'lib/client.js'],
  },
  '@yycode/plugin-llm': {
    dir: 'plugin-llm',
    requiredFiles: ['package.json', 'lib/index.js'],
  },
  '@yycode/plugin-updater': {
    dir: 'plugin-updater',
    requiredFiles: ['package.json', 'lib/index.js', 'lib/client.js'],
  },
}

const HOT_PLUGIN_NAMES: readonly string[] = Object.keys(MANAGED_PACKAGES).filter(
  pkgName => pkgName !== YYCODE_BUNDLE_PACKAGE,
)

/** Persistent hot-plugin boot state stored at `<hotRoot>/state.json`. */
export interface HotPluginState {
  schemaVersion: 1
  activeVersion: string | null
  pendingVersion: string | null
  minBaseVersion: string | null
  bootAttempts: number
  failedVersions: string[]
  updatedAt: string
}

/** Selected hot-plugin release for the current Host launch. */
export interface HotPluginSelection {
  readonly version: string
  readonly releaseDir: string
  readonly isPending: boolean
}

interface ParsedSemver {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly pre: string
}

interface HotReleaseManifest {
  readonly version?: unknown
  readonly minBaseVersion?: unknown
}

function defaultState(): HotPluginState {
  return {
    schemaVersion: 1,
    activeVersion: null,
    pendingVersion: null,
    minBaseVersion: null,
    bootAttempts: 0,
    failedVersions: [],
    updatedAt: new Date().toISOString(),
  }
}

function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^[vV]/, '').split('+')[0] ?? ''
  if (!cleaned) return null
  const dashIdx = cleaned.indexOf('-')
  const core = dashIdx === -1 ? cleaned : cleaned.slice(0, dashIdx)
  const pre = dashIdx === -1 ? '' : cleaned.slice(dashIdx + 1)
  const parts = core.split('.')
  if (parts.length < 1 || parts.length > 3) return null
  const nums: [number, number, number] = [0, 0, 0]
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? ''
    if (!/^\d+$/.test(part)) return null
    nums[i] = Number(part)
  }
  return { major: nums[0], minor: nums[1], patch: nums[2], pre }
}

/**
 * Compare two semantic version strings.
 * @param a - Left version string.
 * @param b - Right version string.
 * @returns `1` when `a > b`, `-1` when `a < b`, or `0` when equal.
 */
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

function isSafeVersionDirName(version: string): boolean {
  return version.length > 0 && version.length <= 64 && /^[0-9A-Za-z._-]+$/.test(version) && !version.includes('..')
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function readReleaseManifest(releaseDir: string): HotReleaseManifest | null {
  const manifestPath = join(releaseDir, MANIFEST_FILENAME)
  if (!existsSync(manifestPath)) return {}
  if (!isRegularFile(manifestPath)) return null
  return readJsonObject(manifestPath)
}

function pruneOldReleases(hotRoot: string, keepVersion: string | null): void {
  const releasesRoot = join(hotRoot, RELEASES_DIRNAME)
  if (!existsSync(releasesRoot)) return
  try {
    for (const entry of readdirSync(releasesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      if (keepVersion !== null && entry.name === keepVersion) continue
      try {
        rmSync(join(releasesRoot, entry.name), { recursive: true, force: true })
      } catch {
        // Best-effort cleanup of stale releases.
      }
    }
  } catch {
    // Best-effort cleanup only.
  }
}

function addFailedVersion(list: readonly string[], version: string): string[] {
  return list.includes(version) ? [...list] : [...list, version]
}

/**
 * Read the base YYcode version bundled inside the desktop runtime.
 * @param runtimeDir - Bundled runtime root directory.
 * @returns Semantic version string, or `'0.0.0'` if unreadable.
 */
export function readBaseAppVersion(runtimeDir: string): string {
  const pkgPath = join(runtimeDir, 'node_modules', '@yycode', 'bundle-yycode', 'package.json')
  const pkg = readJsonObject(pkgPath)
  const version = typeof pkg?.version === 'string' ? pkg.version.trim() : ''
  return parseSemver(version) ? version : '0.0.0'
}

/**
 * Verify that a staged or active hot-plugin release directory contains every required file and valid manifests.
 * @param releaseDir - Absolute path to `<hotRoot>/releases/<version>`.
 * @returns `true` when the release directory is complete and internally consistent.
 */
export function validateHotReleaseDir(releaseDir: string): boolean {
  if (!existsSync(releaseDir)) return false
  try {
    if (!statSync(releaseDir).isDirectory()) return false
  } catch {
    return false
  }
  const manifest = readReleaseManifest(releaseDir)
  if (manifest === null) return false
  if (manifest.minBaseVersion !== undefined && manifest.minBaseVersion !== null) {
    if (typeof manifest.minBaseVersion !== 'string' || !parseSemver(manifest.minBaseVersion)) return false
  }
  for (const [packageName, spec] of Object.entries(MANAGED_PACKAGES)) {
    const pkgDir = join(releaseDir, spec.dir)
    for (const relFile of spec.requiredFiles) {
      if (!isRegularFile(join(pkgDir, relFile))) return false
    }
    const pkg = readJsonObject(join(pkgDir, 'package.json'))
    if (pkg?.name !== packageName) return false
  }
  return true
}

/**
 * Read `<hotRoot>/state.json`, returning a safe default when missing or malformed.
 * @param hotRoot - Hot-plugins root directory.
 * @returns Normalized hot-plugin state object.
 */
export function readHotPluginState(hotRoot: string): HotPluginState {
  const statePath = join(hotRoot, STATE_FILENAME)
  const raw = readJsonObject(statePath)
  if (raw === null || raw.schemaVersion !== 1) return defaultState()
  const activeVersion = typeof raw.activeVersion === 'string' && raw.activeVersion.trim() ? raw.activeVersion.trim() : null
  const pendingVersion = typeof raw.pendingVersion === 'string' && raw.pendingVersion.trim() ? raw.pendingVersion.trim() : null
  const minBaseVersion = typeof raw.minBaseVersion === 'string' && raw.minBaseVersion.trim() ? raw.minBaseVersion.trim() : null
  const bootAttempts = typeof raw.bootAttempts === 'number' && Number.isFinite(raw.bootAttempts) && raw.bootAttempts >= 0
    ? Math.floor(raw.bootAttempts)
    : 0
  const failedVersions = Array.isArray(raw.failedVersions)
    ? raw.failedVersions.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt : new Date().toISOString()
  return {
    schemaVersion: 1,
    activeVersion,
    pendingVersion,
    minBaseVersion,
    bootAttempts,
    failedVersions,
    updatedAt,
  }
}

/**
 * Atomically persist `<hotRoot>/state.json`.
 * @param hotRoot - Hot-plugins root directory.
 * @param state - State snapshot to persist.
 */
export function writeHotPluginState(hotRoot: string, state: HotPluginState): void {
  mkdirSync(hotRoot, { recursive: true })
  const statePath = join(hotRoot, STATE_FILENAME)
  const tmpPath = `${statePath}.tmp.${String(process.pid)}`
  const payload: HotPluginState = {
    schemaVersion: 1,
    activeVersion: state.activeVersion,
    pendingVersion: state.pendingVersion,
    minBaseVersion: state.minBaseVersion,
    bootAttempts: state.bootAttempts,
    failedVersions: state.failedVersions,
    updatedAt: new Date().toISOString(),
  }
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  renameSync(tmpPath, statePath)
}

function isReleaseCompatibleWithBase(releaseDir: string, baseVersion: string): boolean {
  const manifest = readReleaseManifest(releaseDir)
  if (manifest === null) return false
  if (typeof manifest.minBaseVersion === 'string' && manifest.minBaseVersion.trim()) {
    if (compareSemver(baseVersion, manifest.minBaseVersion) < 0) return false
  }
  return true
}

/**
 * Select the hot-plugin release (if any) to activate for this Host launch,
 * enforcing version precedence, compatibility guards, and boot-loop rollback.
 * @param hotRoot - Hot-plugins root directory.
 * @param baseVersion - Version of the packaged base runtime.
 * @returns Selected release metadata, or `null` to run built-in plugins.
 */
export function selectHotPluginRelease(hotRoot: string, baseVersion: string): HotPluginSelection | null {
  if (process.env[YYCODE_DISABLE_HOT_PLUGINS_ENV] === '1') return null
  if (!existsSync(join(hotRoot, STATE_FILENAME))) return null

  const state = readHotPluginState(hotRoot)
  let dirty = false

  // Try pending first, then fall back to active if pending is unusable or exceeded boot attempts.
  for (let pass = 0; pass < 2; pass += 1) {
    const isPending = state.pendingVersion !== null
    const candidate = isPending ? state.pendingVersion : state.activeVersion
    if (candidate === null) {
      if (dirty) writeHotPluginState(hotRoot, state)
      return null
    }

    // A newer full installer supersedes any older or equal hot release.
    if (!parseSemver(candidate) || compareSemver(candidate, baseVersion) <= 0) {
      state.activeVersion = null
      state.pendingVersion = null
      state.minBaseVersion = null
      state.bootAttempts = 0
      writeHotPluginState(hotRoot, state)
      pruneOldReleases(hotRoot, null)
      return null
    }

    // Guard against crash loops when a release repeatedly fails before reaching ready.
    if (state.bootAttempts >= MAX_BOOT_ATTEMPTS) {
      process.stderr.write(
        `[yycode-hot] Rolling back version ${candidate} after ${String(state.bootAttempts)} unsuccessful boot attempts.\n`,
      )
      state.failedVersions = addFailedVersion(state.failedVersions, candidate)
      if (isPending) {
        state.pendingVersion = null
      } else {
        state.activeVersion = null
        state.minBaseVersion = null
      }
      state.bootAttempts = 0
      dirty = true
      continue
    }

    const releaseDir = isSafeVersionDirName(candidate) ? join(hotRoot, RELEASES_DIRNAME, candidate) : ''
    const valid =
      !state.failedVersions.includes(candidate) &&
      releaseDir.length > 0 &&
      validateHotReleaseDir(releaseDir) &&
      isReleaseCompatibleWithBase(releaseDir, baseVersion)

    if (!valid) {
      if (isPending) {
        state.pendingVersion = null
        state.bootAttempts = 0
      } else {
        state.activeVersion = null
        state.minBaseVersion = null
        state.bootAttempts = 0
      }
      dirty = true
      continue
    }

    state.bootAttempts += 1
    writeHotPluginState(hotRoot, state)
    return { version: candidate, releaseDir, isPending }
  }

  if (dirty) writeHotPluginState(hotRoot, state)
  return null
}

function isSafeRelativeAssetPath(relPath: string): boolean {
  if (!relPath || relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('..')) return false
  if (/[\x00-\x1f\x7f]/.test(relPath)) return false
  return true
}

function resolveManagedTarget(releaseDir: string, specifier: string): string | null {
  for (const pkgName of HOT_PLUGIN_NAMES) {
    const spec = MANAGED_PACKAGES[pkgName]
    if (!spec) continue
    const pkgDir = join(releaseDir, spec.dir)
    if (specifier === pkgName) {
      const target = join(pkgDir, 'lib', 'index.js')
      return isRegularFile(target) ? target : null
    }
    if (specifier === `${pkgName}/client`) {
      const target = join(pkgDir, 'lib', 'client.js')
      return isRegularFile(target) ? target : null
    }
    if (specifier === `${pkgName}/package.json`) {
      const target = join(pkgDir, 'package.json')
      return isRegularFile(target) ? target : null
    }
    const assetsPrefix = `${pkgName}/assets/`
    if (specifier.startsWith(assetsPrefix)) {
      const relAsset = specifier.slice(assetsPrefix.length)
      if (!isSafeRelativeAssetPath(relAsset)) return null
      const target = join(pkgDir, 'lib', 'assets', relAsset)
      return isRegularFile(target) ? target : null
    }
  }
  return null
}

function isBareSpecifier(specifier: string): boolean {
  return (
    specifier.length > 0 &&
    !specifier.startsWith('.') &&
    !specifier.startsWith('/') &&
    !specifier.startsWith('file:') &&
    !specifier.startsWith('node:') &&
    !specifier.startsWith('data:') &&
    !specifier.startsWith('cordis:')
  )
}

/**
 * Install synchronous Node ESM resolve hooks that redirect `@yycode/plugin-*`
 * to the activated hot release while resolving their external runtime deps
 * from `runtimeDir` to preserve singleton service/framework instances.
 * @param releaseDir - Activated hot-plugin release directory.
 * @param runtimeDir - Packaged runtime root containing shared dependencies.
 */
export function installHotPluginHook(releaseDir: string, runtimeDir: string): void {
  const releaseRootUrl = pathToFileURL(releaseDir).href.replace(/\/?$/, '/')
  const runtimeAnchorUrl = pathToFileURL(join(runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')).href

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const managedTarget = resolveManagedTarget(releaseDir, specifier)
      if (managedTarget !== null) {
        return { url: pathToFileURL(managedTarget).href, shortCircuit: true }
      }
      if (context.parentURL?.startsWith(releaseRootUrl) && isBareSpecifier(specifier)) {
        return nextResolve(specifier, { ...context, parentURL: runtimeAnchorUrl })
      }
      return nextResolve(specifier, context)
    },
  })
}

/**
 * Replace the `@yycode/bundle-yycode` overlay layer with the hot release's `cordis.patch.yml`.
 * @param profile - Loaded profile descriptor.
 * @param releaseDir - Activated hot-plugin release directory.
 * @returns New profile descriptor with the hot bundle layer applied.
 */
export function applyHotBundleOverlay(profile: Profile, releaseDir: string): Profile {
  const hotBundleDir = join(releaseDir, 'bundle-yycode')
  const hotPatchPath = join(hotBundleDir, 'cordis.patch.yml')
  const patches = loadOverlayPatches('dsh', hotPatchPath)
  const layers = profile.layers.map((layer) => {
    if (layer.packageName !== YYCODE_BUNDLE_PACKAGE) return layer
    return {
      ...layer,
      packageDir: hotBundleDir,
      patchPaths: [hotPatchPath],
      patches,
    }
  })
  return { ...profile, layers }
}

/**
 * Mark the selected hot release as healthy after the Host reaches `ready`,
 * promoting `pendingVersion` to `activeVersion` and cleaning old releases.
 * @param hotRoot - Hot-plugins root directory.
 * @param version - Version that booted cleanly.
 */
export function confirmHotPluginBoot(hotRoot: string, version: string): void {
  const state = readHotPluginState(hotRoot)
  state.activeVersion = version
  state.pendingVersion = null
  state.bootAttempts = 0
  writeHotPluginState(hotRoot, state)
  pruneOldReleases(hotRoot, version)
}

/**
 * Immediately mark a hot release as failed and clear it from active/pending pointers
 * so the next launch rolls back cleanly without waiting for retry exhaustion.
 * @param hotRoot - Hot-plugins root directory.
 * @param version - Version that failed during startup.
 */
export function failHotPluginBoot(hotRoot: string, version: string): void {
  const state = readHotPluginState(hotRoot)
  state.failedVersions = addFailedVersion(state.failedVersions, version)
  if (state.pendingVersion === version) {
    state.pendingVersion = null
  }
  if (state.activeVersion === version) {
    state.activeVersion = null
    state.minBaseVersion = null
  }
  state.bootAttempts = 0
  writeHotPluginState(hotRoot, state)
}
