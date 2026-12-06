---
version: alpha
name: maven-serverless Finder workspace target
description: A-based macOS Finder reference; A2 soft-material target and application adaptation notes.
colors:
  primary: "#2563eb"
  page: "#eceef1"
  surface: "#ffffff"
  surface-muted: "#f7f7f9"
  text: "#27272b"
  text-muted: "#606066"
  border: "#898990"
  accent-hover: "#1d52c6"
  accent-soft: "#edf3ff"
  accent-contrast: "#ffffff"
  success: "#067647"
  success-soft: "#e2ede7"
  info: "#2563eb"
  warning: "#b34608"
  warning-soft: "#f6e5de"
  error: "#a72620"
  error-soft: "#f8e5e3"
  dark-page: "#17171a"
  dark-surface: "#202023"
  dark-surface-muted: "#27272c"
  dark-text: "#f2f2f5"
  dark-text-muted: "#b2b2bc"
  dark-border: "#898993"
  dark-accent: "#82adff"
  dark-accent-hover: "#9bbdff"
  dark-accent-soft: "#2b3b58"
  dark-accent-contrast: "#121c30"
  dark-success: "#75e0a7"
  dark-success-soft: "#1c303d"
  dark-info: "#82adff"
  dark-warning: "#fec84b"
  dark-warning-soft: "#2e3239"
  dark-error: "#ffaaa3"
  dark-error-soft: "#3c292b"
  toolbar: "#f5f5f6"
  sidebar: "#f0f0f2"
  stripe: "#f6f6f8"
  divider: "#d7d7dc"
  sidebar-selection: "#dedee4"
  dark-toolbar: "#2b2b2f"
  dark-sidebar: "#29292d"
  dark-stripe: "#262629"
  dark-divider: "#444449"
  dark-sidebar-selection: "#414148"
  dark-selection: "#2f68ce"
  dark-selection-text: "#ffffff"
typography:
  page-title:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 18px
    fontWeight: 700
    lineHeight: 1.4
  page-title-mobile:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 18px
    fontWeight: 700
    lineHeight: 1.4
  heading:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 16px
    fontWeight: 700
    lineHeight: 1.4
  subheading:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 16px
    fontWeight: 700
    lineHeight: 1.4
  body:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.4
  navigation:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 13px
    fontWeight: 650
    lineHeight: 1.4
  lede:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.4
  description:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.4
  note:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.4
  small:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.4
  eyebrow:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 13px
    fontWeight: 700
    lineHeight: 1.4
    letterSpacing: 0em
  badge:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 13px
    fontWeight: 600
    lineHeight: 1.4
  code:
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.4
  digest:
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.4
  site-mark:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 16px
    fontWeight: 750
    lineHeight: 1.4
  site-mark-mobile:
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif'
    fontSize: 16px
    fontWeight: 750
    lineHeight: 1.4
rounded:
  input: 6px
  button: 6px
  panel: 10px
  workspace: 14px
  workspace-finder: 10px
  workspace-compact: 8px
  queue-item: 8px
  pill: 999px
spacing:
  space-1: 4px
  space-2: 8px
  space-3: 12px
  space-4: 16px
  space-5: 20px
  space-6: 24px
  space-8: 32px
  space-12: 48px
  main-max: 1440px
  mobile-breakpoint: 680px
  control: 30px
  compact-control: 28px
  icon: 16px
  icon-control: 20px
  table-min: 640px
  manage-table-min: 720px
  sticky-action-min: 144px
  sidebar: 208px
  inspector: 384px
  sidebar-finder: 200px
  sidebar-compact: 188px
  inspector-compact: 384px
  row-padding: 5px
  row-padding-finder: 3px
  row-padding-compact: 2px
  toolbar-padding: 12px
  toolbar-padding-finder: 10px
  toolbar-padding-compact: 8px
components:
  page:
    backgroundColor: "{colors.page}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
  panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.panel}"
    padding: "{spacing.space-4}"
  secondary-text:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text-muted}"
    typography: "{typography.small}"
  table-heading:
    backgroundColor: "{colors.surface-muted}"
    textColor: "{colors.text}"
    typography: "{typography.navigation}"
  repository-row:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.workspace}"
    height: 30px
  visibility-badge:
    backgroundColor: "{colors.accent-soft}"
    textColor: "{colors.text}"
    typography: "{typography.badge}"
    rounded: "{rounded.pill}"
  site-icon:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.accent-contrast}"
    typography: "{typography.site-mark}"
    size: 22px
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.input}"
    height: "{spacing.control}"
  input-border:
    borderColor: "{colors.border}"
  primary-button:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.accent-contrast}"
    rounded: "{rounded.button}"
    height: "{spacing.control}"
  primary-button-hover:
    backgroundColor: "{colors.accent-hover}"
    textColor: "{colors.accent-contrast}"
  success-button:
    backgroundColor: "{colors.success-soft}"
    textColor: "{colors.success}"
  info-button:
    backgroundColor: "{colors.accent-soft}"
    textColor: "{colors.info}"
  warning-button:
    backgroundColor: "{colors.warning-soft}"
    textColor: "{colors.warning}"
  error-button:
    backgroundColor: "{colors.error-soft}"
    textColor: "{colors.error}"
  code-block:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    typography: "{typography.code}"
    rounded: "{rounded.button}"
    padding: "{spacing.space-4}"
  dark-page:
    backgroundColor: "{colors.dark-page}"
    textColor: "{colors.dark-text}"
    typography: "{typography.body}"
  dark-panel:
    backgroundColor: "{colors.dark-surface}"
    textColor: "{colors.dark-text}"
    rounded: "{rounded.panel}"
  dark-secondary-text:
    backgroundColor: "{colors.dark-surface}"
    textColor: "{colors.dark-text-muted}"
  dark-table-heading:
    backgroundColor: "{colors.dark-surface-muted}"
    textColor: "{colors.dark-text}"
  dark-input-border:
    borderColor: "{colors.dark-border}"
  dark-primary-button:
    backgroundColor: "{colors.dark-accent}"
    textColor: "{colors.dark-accent-contrast}"
  dark-primary-button-hover:
    backgroundColor: "{colors.dark-accent-hover}"
    textColor: "{colors.dark-accent-contrast}"
  dark-success-button:
    backgroundColor: "{colors.dark-success-soft}"
    textColor: "{colors.dark-success}"
  dark-info-button:
    backgroundColor: "{colors.dark-accent-soft}"
    textColor: "{colors.dark-info}"
  dark-warning-button:
    backgroundColor: "{colors.dark-warning-soft}"
    textColor: "{colors.dark-warning}"
  dark-error-button:
    backgroundColor: "{colors.dark-error-soft}"
    textColor: "{colors.dark-error}"
  window-toolbar:
    backgroundColor: "{colors.toolbar}"
    textColor: "{colors.text}"
    typography: "{typography.navigation}"
  sidebar:
    backgroundColor: "{colors.sidebar}"
    textColor: "{colors.text}"
  selected-sidebar-item:
    backgroundColor: "{colors.sidebar-selection}"
    textColor: "{colors.text}"
  alternating-table-row:
    backgroundColor: "{colors.stripe}"
    textColor: "{colors.text}"
  decorative-divider:
    backgroundColor: "{colors.divider}"
  dark-window-toolbar:
    backgroundColor: "{colors.dark-toolbar}"
    textColor: "{colors.dark-text}"
  dark-sidebar:
    backgroundColor: "{colors.dark-sidebar}"
    textColor: "{colors.dark-text}"
  dark-selected-sidebar-item:
    backgroundColor: "{colors.dark-sidebar-selection}"
    textColor: "{colors.dark-text}"
  dark-alternating-table-row:
    backgroundColor: "{colors.dark-stripe}"
    textColor: "{colors.dark-text}"
  dark-decorative-divider:
    backgroundColor: "{colors.dark-divider}"
  dark-selected-table-row:
    backgroundColor: "{colors.dark-selection}"
    textColor: "{colors.dark-selection-text}"
---

## Overview

具体参照是 **macOS 访达的列表视图：统一工具栏、仓库侧栏、按列排列的文件，以及可收起的检查器**。这是用户选定 A「代码工作区」及 A2「柔和材质」后的目标合同；本轮再根据跨页面反馈更新首页、登录、页脚和令牌管理。

目标是让人打开页面就能确认仓库、路径、文件与可执行动作。品牌以小标记和稳定名称出现，布局不再重复大型介绍区。窗口的层次来自中性表面、对齐和操作状态；默认使用 A2「柔和材质」。A1「访达列表」与 A3「专业紧凑」作为同一结构的密度变体。

macOS 体验由实际工作区结构和交互产生。字体由设备系统提供，网页保留浏览器的窗口控制和普通键盘习惯，不增加 macOS 红黄绿控制、Apple 标志、模拟桌面或装饰性窗口菜单。新草稿位于 docs/design/finder.html。A2 应用适配已经开始：共享工具栏、品牌位置、侧栏收起、目录标题与上传入口、密集列表和响应式边界已进入实现与回归检查。

## Colors

默认品牌源色继续为 #2563eb。主内容使用白色，工具栏与侧栏使用不同的中性浅灰；深色对应中性炭灰。品牌色主要进入选中状态、目录图标、焦点、链接和主动作。布局表面保持中性，以适应部署者替换品牌色。

tokens 中的 page 是工作区周围的底色，surface 是数据区；toolbar、sidebar、stripe 分别对应工具栏、侧栏和交替行。divider 是装饰分隔线，border 用于必须清楚辨认的控件边界，二者不共用对比度要求。浅色选中行使用 primary / accent-contrast；深色使用 dark-selection / dark-selection-text，避免整块高亮表面过亮。

每一组文字 / 背景至少达到 WCAG AA 4.5:1，输入边界与焦点达到 3:1。成功、警告、错误角色沿用当前语义与色板生成约束。目标颜色由 src/theme.ts 的部署品牌逻辑实现，并保留自动对比度修正。验证覆盖 216 个 RGB 采样色和 9 个代表色；浏览器另以 6 个品牌色检查浅色、深色与系统主题下的真实页面变量、正文背景和主按钮。采样验证不替代部署环境对自有品牌色的人工验收。

## Typography

界面字体首先使用 -apple-system / BlinkMacSystemFont，macOS 上获得系统字体；其他系统使用本地无衬线回退。代码、路径和摘要使用系统等宽字体。禁止下载或重新分发 Apple 的字体与 SF Symbols 文件；继续使用项目已有的 Lucide 图标风格。

正文仅保留 **13px、14px、16px 三档**：列表、侧栏、标签和辅助信息使用 13px，表单说明与选中对象标题使用 14px，窗口标题及小节标题使用 16px。字号以 rem 实现，行高约 1.4；粗细和颜色承担更细的层级，代码不小于 13px。页面主标题可以使用 18px，但不在文件列表上方放置大型展示标题。

frontmatter 保留原合同中的字号角色名称以便检查迁移，它们收敛到上述三档，page-title 为主标题例外；eyebrow 和 badge 只作为旧 token 的迁移别名，不用于新页面装饰。计数、日期、文件大小使用 tabular-nums，正文不使用全大写标签。

## Layout

桌面工作区为一个连续容器：上方统一工具栏，左侧按仓库分组的浏览与管理导航，中间数据，右侧可收起的检查器。默认 A2 侧栏 208px、检查器 384px、列表行 34px；A1 保持 200px 侧栏与 30px 行高；A3 使用 188px 侧栏与 28px 行高，并保持检查器宽度 384px。界面容器最大 1440px，截图外边距是展示草稿的画布，不要求产品固定模拟一个浮动桌面窗口。

首页的 All repositories 区域用响应式卡片呈现当前页所有可见仓库，并沿用仓库分页入口。目录和文件页不显示底部 workspace status bar。公共仓库的导入说明不显示无需凭据提示；私有仓库保留凭据提示。

列表直接接在紧凑工具栏与上下文行之后，去掉目录外层卡片和大段顶端留白。文件名、修改时间、类型、大小按列稳定对齐，日期和大小保持列内一致；长文件名与路径可以换行，不通过截断主标题隐藏信息。

仓库管理页面的侧栏只列出 active 仓库；设置表仍显示 disabled 和 archived 项。1200px 以下检查器默认收起，用户通过工具栏展开；展开后放在数据区之后。768px 以下侧栏成为可水平滚动的仓库与管理导航，侧栏按钮仍可收起它。窄目录保留语义表格，并在独立、可键盘滚动的区域横向浏览；文档自身不得横向溢出。容器查询栈式列表仍是可选后续探索，不假设生成内容可替代表格语义。

桌面常规控件约 30px，最小命中区域 24px。粗指针设备上的按钮、选择项和文件入口恢复至少 44px；表单输入在触屏上至少 16px。紧凑指减少空白和重复层级，不通过缩小触控目标或小字换取密度。

## Elevation & Depth

日常层次由实色表面、1px 装饰分隔线和选择状态实现，不为每段内容包一层有边框的卡片。桌面整个容器使用轻微外阴影，内部检查器与表格没有独立浮起的投影。对话框才获得明确的浮层投影和遮罩。

默认 A2 为工具栏和侧栏增加低强度的透明材质与轻微窗口阴影，文件列表、代码和表单仍使用不透明背景。缺少 backdrop-filter 时保留实色；请求减少透明效果时关闭该效果。A1 与 A3 完全采用实色。材质辅助窗口表面分层，蓝色选中态继续承担内容聚焦。

## Shapes

小控件约 6px 圆角、A2 窗口约 14px；A1 窗口约 10px，A3 窗口约 8px。代码区 5px，侧栏选择区 6px。表格行不做胶囊形状，选中填充横跨数据行。A3 控件更接近 5px。图标大多为 16px，文件信息头使用 30–40px 文件类型图标；logo 为约 22px，不与文件标题竞争。

## Motion

选择、打开详情和切换检查器立即生效，不为文件列表做延迟入场或滚动揭示。按钮 hover 可采用约 150ms 的短过渡。尊重 prefers-reduced-motion，减少动态效果时关闭过渡。所有隐藏面板同时退出键盘顺序与辅助技术视图。

## Voice & Content Strategy

使用直接的操作型英文：Name、Date modified、Kind、Size、Use dependency、Information、Token ID、Tag、Expires、Status。路径与权限提供真实上下文，不添加存储空间、活动指标或虚构运行状态。页脚文案通过 `SITE_FOOTER` 配置；空字符串隐藏页脚。

保留访问策略和危险操作语义：Private / Public、状态、版本策略、上传最终结果和删除精确范围。组织描述可以出现在侧栏的次要位置，运行时 D1、R2、revision 等细节不占据主要操作区域。核心复制动作、保存结果、失败提示需要可见且可被宣布。

## Components

应用已按此合同落地共享工具栏、仓库侧栏、目录表格、文件检查器，以及仓库和令牌表单对话框。仓库行保留 revision 版本检查与原有保存状态反馈。

| 组件 | 目标行为与层级 |
| --- | --- |
| 工具栏 | 品牌、会话与主题控件保持紧凑；登录打开原生浮窗，不导航到独立页面；上传紧邻目录上下文 |
| 侧栏 | 展示当前身份可见的仓库与管理入口，保持两层以内；选择状态有形状和可访问状态，支持收起 |
| 文件列表 | 语义 table，名称链接打开对象详情，独立信息控制选择文件；稳定列宽和轻微交替行 |
| 检查器 | 按需显示选中文件信息与依赖配置；原生 radio 选择构建工具，避免重造键盘焦点管理 |
| 代码块 | 13px 等宽，保留缩进；长行在可聚焦代码区横向滚动，复制保持原文；短依赖配置先出现，仓库配置可以通过 details 折叠 |
| 文件信息 | 路径、类型、大小和可用摘要在正文列显示；危险动作使用明确确认 |
| 管理表单 | 仓库侧栏仅显示 active 项，管理表显示所有状态；签发表单支持自定义 token ID、Tag、Read / Write checkbox，以及分开的数值与 hour / day / week / month / year 单位。month 为 30 天、year 为 365 天；留空或填 0 表示永久 |
| Token table | Token ID、Tag、Role、Expires、Status、Grants、Action 各占独立列；状态为普通表格文本，过期时间按浏览者本机时区显示 |
| Site footer | `SITE_FOOTER` 提供自定义字符串，空值时不渲染 footer |
| 弹窗 | 原生 dialog.showModal、明确 label、Esc 与安全初始焦点；关闭按钮使用 method=dialog，上传弹窗支持 closedby 轻点关闭并为旧浏览器保留指针回退；无手写 focus trap |
| 复制 | Async Clipboard API；原生 command --copy，缺少 CommandEvent 时共用函数回退，拒绝时显示手动复制提示 |
| 手机 | 水平滚动的仓库导航、可键盘横向滚动的数据表、至少 44px 触控目标；检查器默认收起并按需在正文后展开 |

视觉草稿会模拟选择和导航；真实实现还需保留服务端权限判断、游标分页、上传队列生命周期、会话、工作区替换边界和精确删除 guard，不能把草稿的本地数组作为业务设计依据。

## Do's and Don'ts

优先检查文件列表是否清楚、是否能快速确认位置和操作对象；以对齐和重复节奏获得密度。保留用户的站点自定义配置、浅深色、系统字体回退和焦点提示。把装饰边界与交互边界分开，并验证两种模式下的实际对比度。

不将大圆形品牌区、营销标题、嵌套卡片、装饰 badge、全大写小标签带入工作区。不使用假 macOS 窗口控制，不全站玻璃化，不依赖 hover 暴露关键动作。不要把 28px 桌面行高照搬到触屏。

本合同与当前 DESIGN.md 分开，用户已选择 A2；A1 / A3 保留为密度变体。A2 已覆盖公开目录、文件详情、上传、登录、仓库管理、令牌管理和审计页面；局部导航、会话、权限、分页、上传队列、复制与精确删除行为均保留。目标合同的 contract diff 未发现对比度回归；探索与应用验证分别记录在 docs/design/finder/。
