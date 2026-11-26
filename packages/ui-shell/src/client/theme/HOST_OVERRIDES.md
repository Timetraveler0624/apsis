# Host Surface Overrides Inventory (`host-overrides.css`)

> 基线版本：`@deepseek-ai/dsh-client-*@0.2.2-rc.3`（对照 `refs/dsh` 源码核验）  
> 规范依据：`collab/23_phase4_batch0_brief_clair.md` §7 C #2 & #3  
> 生命周期：`host-overrides.css` 经 `normalize-client-banner.mjs` 编入 `virtual:apsis-styles`，仅在 `ui-shell` 启用时挂载为 `<style data-apsis-style="@apsis-ai/ui-shell/src/client/theme/host-overrides.css">`，热停用时整块移除，确保零残留。所有规则均严格限定于 `[data-apsis-root-shell]` 作用域且**不依赖任何 CSS Modules 哈希类名**。

## 覆写清单（升级 DSH 宿主时逐条对账）

| # | 覆写内容 | `host-overrides.css` 选择器 | 宿主源码位置（`0.2.2-rc.3`） | 原因与设计要求 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | 4 个 `--dsw-elevation-*` 令牌（`0.5px` → `var(--apsis-line-width)` + Apsis 投影） | `[data-apsis-root-shell]`, `[data-apsis-root-shell] *`, `body:has([data-apsis-root-shell]) > :not(#root)` 及后代 | `@deepseek-ai/dsh-client-ui-theme/src/styles/gradient-shadow-text.css:31-40`（`body, body *`） | 宿主在 `body, body *` 上逐元素重声明导致 `body.style` 内联令牌无法压住子节点；同时覆盖挂载于 `document.body` 的原生 Portal（Menu / Modal / Settings / HoverCard）。 |
| 2a | 原生会话根容器背景置透明 | `[data-apsis-root-shell] [data-slot='main'] > [data-phase]`, `[data-apsis-root-shell] [data-apsis-slot='main'] > [data-phase]` | `@deepseek-ai/dsh-client-ui-conversation/src/client/skeleton/ConversationRoot.module.css:1-8`（`.root { background: var(--dsw-alias-bg-base) }`）& `ConversationMainPanel.tsx:38`（`<div data-phase={phase}>`） | 透出 Apsis `.far` 远景层；用直系子选择器避开嵌套在输入框内的 `DraftEditor.tsx:43`（同名 `data-phase`）。 |
| 2b | 原生侧栏根容器背景置透明 + 隐藏底部 `.scrollFade` 渐变条 | `[data-apsis-root-shell] [data-slot='sidebar'] > div:has(> [data-window-drag])` 等；`[data-apsis-root-shell] [data-apsis-slot='sidebar'] [data-sidebar-scrollport] + span[aria-hidden='true']` | `@deepseek-ai/dsh-client-ui-sidebar/src/client/SidebarRoot.module.css:9-26, 609-616`（`.root`, `.scrollFade`）& `SidebarRoot.tsx:308, 330, 414, 460` | 避免与 Apsis `.side.glass` 玻璃材质双重叠暗，并消除底端不透明渐变条。 |
| 2c | 原生 `ui-dockkit` 停靠窗格与空面板背景置透明 + 隐藏左 0.5px 边线 | `[data-apsis-root-shell] [data-dockkit-host='dock'] > [data-dockkit-content]`, `[data-apsis-root-shell] [data-dockkit-pane]:not([data-dockkit-float])`, `[data-apsis-root-shell] [data-dockkit-empty]`；`[data-apsis-root-shell] [data-apsis-slot='rightbar'] [data-dockkit-host='dock'][data-dockkit-column='0'] > [data-dockkit-content]` | `@deepseek-ai/dsh-client-ui-dockkit`（打包于 `@deepseek-ai/dsh-web-frontend@0.2.2-rc.3/dist/assets/index-CSAdOBx6.css`，源码 `refs/dsh/packages/client/ui-dockkit/src/components/dockkit.module.css:170-177` & `TabLayout.tsx:83-92, 152`） | 透出 Apsis `.panel.glass` 玻璃底并去掉 0.5px 左侧接缝；浮窗 `[data-dockkit-float]` 刻意排除，保持实色 `--dsw-alias-bg-layer-2`（`--apsis-surface-2`）。 |
| 3 | 原生右侧栏全屏宽度约束 | `[data-apsis-root-shell] [data-sidebar-right-panel='fullscreen']`（`inset: 0 !important; width: 100% !important; max-width: 100% !important`） | `@deepseek-ai/dsh-client-ui-sidebar-right/src/client/shell/SidebarRight.tsx:342-345`（内联 `style={{ width: fullscreen ? '100vw' : width }}`） | 原生内联 `100vw` 会盖住展开的左侧栏，需用 `!important` 约束在 Apsis 全屏右栏容器框内（§2.3：保留侧栏，四周留 `--apsis-frame-gap`）。 |
| 4 | 关闭原生右侧栏 `translateX` 滑动过渡 | `[data-apsis-root-shell] [data-sidebar-right-panel]` 下 `[data-dockkit-host='dock']` / `[data-dockkit-empty]` / `[data-dockkit-divider]`（含 `[data-sidebar-right-open]` 态）`transition: none` | `@deepseek-ai/dsh-client-ui-sidebar-right/src/client/shell/SidebarRight.module.css:52-80` | 防止宿主 `translateX(var(--dsh-sidebar-width))` 过渡与 Apsis §2.3 停靠宽度过渡 / 浮出 16px 滑入动画互相打架；仍保留关闭态 `visibility: hidden` 以支持脱离停靠的独立浮窗。 |
| 5 | 浮出/全屏态右栏 `--dsh-dockkit-dock-layer` 层级修正 | `[data-apsis-root-shell] [data-apsis-rightbar-surface='float'] [data-sidebar-right-panel]`, `[data-apsis-root-shell] [data-apsis-rightbar-surface='fullscreen'] [data-sidebar-right-panel]` | `@deepseek-ai/dsh-client-ui-sidebar-right/src/client/shell/SidebarRight.module.css:31-32, 82-84`（`.panel { --dsh-dockkit-dock-layer: 10 }`） | 宿主在 `[data-sidebar-right-panel]` 上直接声明 `--dsh-dockkit-dock-layer: 10`，会遮蔽父容器继承的 `calc(var(--apsis-z-panel-float) + 1)`，导致 `.panelBackdrop`（`z-index: 20` 含玻璃模糊）盖住右栏内容；直接覆写到 `[data-sidebar-right-panel]` 上保证内容层（21）高于玻璃底（20）且低于浮窗（60）与抽屉（80）。 |

## 升级对账检查项

升级 `@deepseek-ai/dsh-client-*` 时，只需检查上述 5 个宿主文件是否变更以下稳定锚点：
- `gradient-shadow-text.css` 中 `--dsw-elevation-*` 声明名及选择器
- `ConversationMainPanel.tsx` 的 `data-phase` 属性位置
- `SidebarRoot.tsx` 的 `[data-window-drag]`、`[data-sidebar-scrollport]` 与紧邻 `<span aria-hidden="true">` 结构
- `ui-dockkit` 的 `[data-dockkit-host='dock']`、`[data-dockkit-column='0']`、`[data-dockkit-content]`、`[data-dockkit-pane]`、`[data-dockkit-float]`、`[data-dockkit-empty]`
- `SidebarRight.tsx` / `SidebarRight.module.css` 的 `[data-sidebar-right-panel='fullscreen']`、`[data-sidebar-right-open]`、`--dsh-dockkit-dock-layer` 及内联 `width`
