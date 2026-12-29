import type { ReactNode } from 'react'
import logoUrl from './assets/yycode-logo.png'
import type { HeroFrameOwnerProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SidebarBrandMarkOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import css from './Brand.module.css'

export function YycodeBrandMark({ size }: SidebarBrandMarkOwnerProps) {
  return (
    <img
      src={logoUrl}
      alt="YYcode"
      width={size}
      height={size}
      data-yycode-brand-mark="1"
      className={css.mark}
      style={{ width: size, height: size }}
    />
  )
}

export function YycodeBrandName() {
  return <span data-yycode-sidebar-brand-name="1" className={css.wordmark}>YYcode</span>
}

export function YycodeHeroFrame({ hero, children }: HeroFrameOwnerProps & { children?: ReactNode }) {
  return (
    <div className={css.heroLayer}>
      {hero && <div className={css.heroFrame} aria-hidden="true" />}
      {children}
    </div>
  )
}

export function YycodeHeroHeadline() {
  return <span>你好，今天想做点什么？</span>
}
