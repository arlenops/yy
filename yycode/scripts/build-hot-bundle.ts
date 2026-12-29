/** Pack @yycode/bundle-yycode and @yycode/plugin-* into a verified .yyhot.gz bundle. */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { gzipSync } from 'node:zlib'
import {
  parseAndValidateHotBundle,
  type YycodeHotBundle,
  type YycodeHotBundleFile,
} from '../plugin-updater/src/index.ts'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const YYCODE_ROOT = join(REPO_ROOT, 'yycode')
const PLUGIN_DIRS = ['plugin-brand', 'plugin-auth', 'plugin-image', 'plugin-llm', 'plugin-updater'] as const

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').toLowerCase()
}

function readJsonVersion(pkgPath: string): string {
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
  if (typeof pkg.version !== 'string' || !pkg.version.trim()) {
    throw new Error(`Missing version in ${pkgPath}`)
  }
  return pkg.version.trim()
}

function collectPluginLibFiles(pluginDirName: string, outFiles: Record<string, YycodeHotBundleFile>): void {
  const libRoot = join(YYCODE_ROOT, pluginDirName, 'lib')
  if (!existsSync(libRoot)) {
    throw new Error(`Missing built lib directory: ${libRoot}`)
  }
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'types' && dir === libRoot) continue
        walk(fullPath)
        continue
      }
      if (!entry.isFile()) continue
      if (entry.name.endsWith('.map') || entry.name.endsWith('.tsbuildinfo') || entry.name.endsWith('.d.ts')) {
        continue
      }
      const relInsideLib = relative(libRoot, fullPath).replace(/\\/g, '/')
      const archivePath = `${pluginDirName}/lib/${relInsideLib}`
      const content = readFileSync(fullPath)
      outFiles[archivePath] = {
        sha256: sha256Hex(content),
        contentBase64: content.toString('base64'),
      }
    }
  }
  walk(libRoot)
}

function addManifestFile(
  archivePath: string,
  diskPath: string,
  versionOverride: string,
  outFiles: Record<string, YycodeHotBundleFile>,
): void {
  const parsed = JSON.parse(readFileSync(diskPath, 'utf8')) as Record<string, unknown>
  const rewritten =
    archivePath === 'bundle-yycode/package.json' || archivePath === 'plugin-updater/package.json'
      ? { ...parsed, version: versionOverride }
      : parsed
  const content = Buffer.from(`${JSON.stringify(rewritten, null, 2)}\n`, 'utf8')
  outFiles[archivePath] = {
    sha256: sha256Hex(content),
    contentBase64: content.toString('base64'),
  }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      version: { type: 'string' },
      'min-base': { type: 'string', default: '1.1.3' },
      out: { type: 'string', default: join(YYCODE_ROOT, 'dist-hot') },
      'skip-bundle': { type: 'boolean', default: false },
      'base-url': { type: 'string', default: 'https://yycode.dkai.top/downloads' },
      notes: { type: 'string', default: '' },
    },
  })

  const version = (values.version?.trim() || readJsonVersion(join(YYCODE_ROOT, 'bundle-yycode', 'package.json')))
  const minBaseVersion = values['min-base'].trim()
  const outDir = resolve(values.out)
  const baseUrl = values['base-url'].replace(/\/+$/, '')

  if (!values['skip-bundle']) {
    for (const dirName of PLUGIN_DIRS) {
      console.log(`[yycode-hot] bundling @yycode/${dirName}...`)
      execFileSync('pnpm', ['--dir', join(YYCODE_ROOT, dirName), 'run', 'bundle'], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
        env: process.env,
      })
    }
  }

  const files: Record<string, YycodeHotBundleFile> = {}

  addManifestFile('bundle-yycode/package.json', join(YYCODE_ROOT, 'bundle-yycode', 'package.json'), version, files)
  const patchBytes = readFileSync(join(YYCODE_ROOT, 'bundle-yycode', 'cordis.patch.yml'))
  files['bundle-yycode/cordis.patch.yml'] = {
    sha256: sha256Hex(patchBytes),
    contentBase64: patchBytes.toString('base64'),
  }

  for (const dirName of PLUGIN_DIRS) {
    addManifestFile(`${dirName}/package.json`, join(YYCODE_ROOT, dirName, 'package.json'), version, files)
    collectPluginLibFiles(dirName, files)
  }

  const bundle: YycodeHotBundle = {
    schemaVersion: 1,
    version,
    minBaseVersion,
    createdAt: new Date().toISOString(),
    files,
  }

  const jsonBytes = Buffer.from(JSON.stringify(bundle), 'utf8')
  const gzBytes = gzipSync(jsonBytes, { level: 9 })

  // Self-check generated artifact through the exact runtime validator.
  parseAndValidateHotBundle(gzBytes, version)

  mkdirSync(outDir, { recursive: true })
  const fileName = `yycode-hot-${version}.yyhot.gz`
  const gzPath = join(outDir, fileName)
  const shaPath = `${gzPath}.sha256`
  const digest = sha256Hex(gzBytes)

  writeFileSync(gzPath, gzBytes)
  writeFileSync(shaPath, `${digest}  ${fileName}\n`, 'utf8')

  const st = statSync(gzPath)
  const manifestSnippet = {
    version,
    minBaseVersion,
    url: `${baseUrl}/${fileName}`,
    sha256: digest,
    size: st.size,
    releaseNotes: values.notes,
  }

  console.log(`[yycode-hot] built ${gzPath}`)
  console.log(`[yycode-hot] files=${String(Object.keys(files).length)} raw=${String(jsonBytes.byteLength)}B gz=${String(st.size)}B (${(st.size / 1024).toFixed(1)} KB)`)
  console.log(`[yycode-hot] sha256=${digest}`)
  console.log('[yycode-hot] client_hot_manifest JSON:')
  console.log(JSON.stringify(manifestSnippet, null, 2))
}

main()
