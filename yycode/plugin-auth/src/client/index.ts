import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { YycodeAccountFooter, YycodeLoginGate } from './AuthUI.tsx'

export const inject = ['slots']

export function apply(ctx: ClientContext): void {
  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register({ name: 'shell.overlay', id: 'yycode-login-gate' }, YycodeLoginGate),
  )
  ctx.slots.inject('settings.launcher' as never, () =>
    ctx.slots.register(
      { name: 'settings.launcher' as never, id: 'yycode-account-launcher' },
      YycodeAccountFooter as never,
    ),
  )
}
