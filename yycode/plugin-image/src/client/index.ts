import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-chat/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { YycodeImageFence, YycodeImageSizeDock, type ModelDirectoryStoreLike } from './ImageUI.tsx'

export const inject = ['slots']

export function apply(ctx: ClientContext): void {
  ctx.slots.inject('conversation.chat.markdown.fence', () =>
    ctx.slots.register(
      { name: 'conversation.chat.markdown.fence', key: 'yycode-image', id: '@yycode/plugin-image/fence' },
      YycodeImageFence,
    ),
  )
  ctx.inject(['slots', 'modelDirectories'], (scope) => {
    const models = scope.get('modelDirectories') as {
      directoryFor(sessionId: SessionId): { store: ModelDirectoryStoreLike }
    } | undefined
    if (!models) return
    scope.slots.inject('conversation.input.right', () =>
      scope.slots.register(
        {
          name: 'conversation.input.right',
          id: 'yycode-image-size-bar',
          inject: (sessionId: SessionId) => ({
            modelDirectory: models.directoryFor(sessionId).store,
          }),
        },
        YycodeImageSizeDock,
      ),
    )
  })
}
