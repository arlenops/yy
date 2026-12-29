/** Fast local dev launcher for YYcode (DSH-based) — skips optional macOS Swift CUA helper & DMG packaging. */

import { execFileSync, spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { DESKTOP_HOST_PROTOCOL_VERSION } from '../../apps/desktop/src/host-protocol.ts'
import type { DesktopRelease } from '../../apps/desktop/src/release.ts'
import { developmentRuntimeDirectory, resolveDesktopBuildTarget } from '../../apps/desktop/scripts/desktop-build-paths.mjs'
import { prepareDevelopmentApp } from '../../apps/desktop/scripts/development-app.ts'
import { prepareDevelopmentProject } from '../../apps/desktop/scripts/development-project.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const APP_ROOT = join(REPO_ROOT, 'apps', 'desktop')
const DEV_ROOT = join(APP_ROOT, '.desktop-build', 'development')
const YYCODE_PLUGINS = ['plugin-brand', 'plugin-auth', 'plugin-image', 'plugin-llm', 'plugin-updater'] as const

function runSync(cmd: string, args: readonly string[], cwd: string): void {
  execFileSync(cmd, [...args], { cwd, stdio: 'inherit', env: process.env })
}

function readPkgVersion(dir: string): string {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { version?: string }
  if (typeof pkg.version !== 'string') throw new Error(`Missing version in ${dir}/package.json`)
  return pkg.version
}

function buildYycodePlugins(): void {
  for (const dirName of YYCODE_PLUGINS) {
    const pkgDir = join(REPO_ROOT, 'yycode', dirName)
    console.log(`[yycode-dev] building @yycode/${dirName}...`)
    runSync('pnpm', ['--dir', pkgDir, 'run', 'bundle'], REPO_ROOT)
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'build-only': { type: 'boolean', default: false },
      'skip-build': { type: 'boolean', default: false },
      'skip-desktop-build': { type: 'boolean', default: false },
      web: { type: 'boolean', default: false },
    },
  })

  if (!values['skip-build']) {
    buildYycodePlugins()
    if (!values['skip-desktop-build']) {
      console.log('[yycode-dev] building @deepseek-ai/dsh-desktop...')
      runSync('pnpm', ['--filter', '@deepseek-ai/dsh-desktop', 'run', 'build'], REPO_ROOT)
    }
  }

  for (const reqPath of [
    join(APP_ROOT, 'lib', 'main.js'),
    join(REPO_ROOT, 'apps', 'desktop-host', 'lib', 'index.js'),
    join(REPO_ROOT, 'yycode', 'plugin-brand', 'lib', 'client.js'),
    join(REPO_ROOT, 'yycode', 'plugin-auth', 'lib', 'client.js'),
    join(REPO_ROOT, 'yycode', 'plugin-image', 'lib', 'client.js'),
    join(REPO_ROOT, 'yycode', 'plugin-llm', 'lib', 'index.js'),
    join(REPO_ROOT, 'yycode', 'plugin-updater', 'lib', 'client.js'),
  ]) {
    if (!existsSync(reqPath)) {
      throw new Error(`[yycode-dev] missing built artifact: ${reqPath}`)
    }
  }

  if (values['build-only']) {
    console.log('[yycode-dev] build-only completed cleanly.')
    return
  }

  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.yycode-dev')
  const userData = process.env.DSH_DESKTOP_USER_DATA_DIR?.trim() || join(DEV_ROOT, 'electron-user-data')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(userData, { recursive: true, mode: 0o700 })

  if (values.web) {
    console.log(`[yycode-dev] starting web mode (DSH_HOME=${home})...`)
    const child = spawn(
      'node',
      [
        '--import', 'tsx/esm',
        join(REPO_ROOT, 'apps', 'cli', 'src', 'bin.ts'),
        'web',
      ],
      {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        env: { ...process.env, DSH_HOME: home },
      },
    )
    await new Promise<void>((res, rej) => {
      child.once('error', rej)
      child.once('exit', (code) => {
        if (code === 0 || code === null) res()
        else rej(new Error(`web exited with ${String(code)}`))
      })
    })
    return
  }

  const require = createRequire(import.meta.url)
  const electron = require('electron') as string
  const desktopVersion = readPkgVersion(APP_ROOT)
  const pnpmVersion = readPkgVersion(join(APP_ROOT, 'node_modules', 'pnpm'))
  const release: DesktopRelease = {
    schemaVersion: 1,
    version: desktopVersion,
    hostProtocolVersion: DESKTOP_HOST_PROTOCOL_VERSION,
    nodeVersion: execFileSync(electron, ['-p', 'process.versions.node'], {
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    }).trim(),
    pnpmVersion,
  }

  prepareDevelopmentProject({
    projectDir: join(DEV_ROOT, 'project'),
    cliDir: join(REPO_ROOT, 'apps', 'cli'),
    hostDir: join(REPO_ROOT, 'apps', 'desktop-host'),
    dependencyDir: join(REPO_ROOT, 'node_modules', '.pnpm', 'node_modules'),
    release,
    target: resolveDesktopBuildTarget(),
  })

  const mainPort = Number(process.env.DSH_DESKTOP_MAIN_INSPECT_PORT || 9229)
  const rendererPort = Number(process.env.DSH_DESKTOP_RENDERER_DEBUG_PORT || 9222)
  const hostPort = Number(process.env.DSH_DESKTOP_HOST_INSPECT_PORT || 9230)
  const openDevtools = process.env.DSH_DESKTOP_OPEN_DEVTOOLS ?? '0'

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DSH_HOME: home,
    DSH_DESKTOP_PRIMARY_RUNTIME_DIR: process.env.DSH_DESKTOP_PRIMARY_RUNTIME_DIR ?? developmentRuntimeDirectory(),
    DSH_DESKTOP_HOST_INSPECT_PORT: String(hostPort),
    DSH_DESKTOP_OPEN_DEVTOOLS: openDevtools,
    ELECTRON_ENABLE_LOGGING: process.env.ELECTRON_ENABLE_LOGGING ?? '1',
  }

  console.log(`[yycode-dev] DSH_HOME=${home}`)
  console.log(`[yycode-dev] userData=${userData}`)

  let cmd = electron
  let args = [
    `--inspect=127.0.0.1:${String(mainPort)}`,
    `--remote-debugging-port=${String(rendererPort)}`,
    `--user-data-dir=${userData}`,
    APP_ROOT,
  ]

  if (process.platform === 'darwin') {
    const executable = prepareDevelopmentApp({
      electron,
      appRoot: APP_ROOT,
      directory: DEV_ROOT,
      home,
      userData,
      mainPort,
      rendererPort,
      hostPort,
      openDevtools,
    })
    const bundleDir = join(DEV_ROOT, 'YYcode Dev.app')
    const icnsSrc = join(REPO_ROOT, 'yycode', 'assets', 'icon.icns')
    const icnsDst = join(bundleDir, 'Contents', 'Resources', 'electron.icns')
    if (existsSync(icnsSrc) && existsSync(join(bundleDir, 'Contents', 'Resources'))) {
      copyFileSync(icnsSrc, icnsDst)
      execFileSync('/usr/bin/touch', [bundleDir])
      execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', bundleDir], { stdio: 'pipe' })
      execFileSync('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', bundleDir])
    }
    cmd = executable
    args = []
  }

  const child = spawn(cmd, args, { cwd: APP_ROOT, env, stdio: 'inherit' })
  await new Promise<void>((res, rej) => {
    child.once('error', rej)
    child.once('exit', (code, signal) => {
      if (code === 0 || signal === 'SIGINT' || signal === 'SIGTERM') res()
      else rej(new Error(`[yycode-dev] electron exited with ${String(code ?? signal)}`))
    })
  })
}

await main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err)
  process.exitCode = 1
})
