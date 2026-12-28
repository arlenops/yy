import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'

interface WorkspaceRegistryLike {
  initializeDefault(resolveDirectory: () => Promise<string>): Promise<unknown>
}

export const name = 'yycode-brand'

export function apply(ctx: Context): void {
  ctx.inject(['webServer'], (scope) => {
    scope.effect(() =>
      scope.webServer.tapIndex((html) =>
        html.replace(/<title>[^<]*<\/title>/i, '<title>YYcode</title>'),
      ),
    )
  })
  ctx.inject(['workspaceRegistry'], (scope) => {
    const registry = scope.get('workspaceRegistry') as WorkspaceRegistryLike | undefined
    if (registry && typeof registry.initializeDefault === 'function') {
      void registry
        .initializeDefault(async () => join(homedir(), 'Documents', 'YYcode', 'default-workspace'))
        .catch(() => undefined)
    }
  })
}
