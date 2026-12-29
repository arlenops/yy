/** Filesystem ownership for the Electron-managed desktop installation. */

import { homedir } from 'node:os'
import { join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

/** Stable desktop installation paths under the shared Harness home. */
export interface DesktopPaths {
  readonly home?: string
  readonly profile: string
  readonly lock: string
}

/**
 * Resolve every Electron-owned path without changing the shared data roots.
 * @param dshHome - Harness home isolated for YYcode by default.
 * @returns immutable desktop path set.
 */
export function resolveDesktopPaths(
  dshHome: string = process.env.DSH_HOME?.trim() ? resolveDshHome() : join(homedir(), '.yycode'),
): DesktopPaths {
  return {
    home: dshHome,
    profile: join(dshHome, 'profiles', 'desktop'),
    lock: join(dshHome, 'profiles', 'desktop', 'lock'),
  }
}
