---
version: alpha
name: maven-serverless current interface
description: Observed design baseline at commit 746521f; records the current implementation, not a redesign proposal.
colors:
  primary: "#2563eb"
  page: "#f9fbff"
  surface: "#fdfeff"
  surface-muted: "#e0eaf9"
  text: "#121b2d"
  text-muted: "#455771"
  border: "#8595ae"
  accent-hover: "#1d52c6"
  accent-soft: "#e2edff"
  accent-contrast: "#ffffff"
  success: "#067647"
  success-soft: "#e2ede7"
  info: "#2461e8"
  warning: "#b34608"
  warning-soft: "#f6e5de"
  error: "#b42318"
  error-soft: "#f8e5e3"
  dark-page: "#0c1526"
  dark-surface: "#121c2f"
  dark-surface-muted: "#1f2d46"
  dark-text: "#e0e4ec"
  dark-text-muted: "#9daec8"
  dark-border: "#566883"
  dark-accent: "#487ff1"
  dark-accent-hover: "#5d90f4"
  dark-accent-soft: "#1b2c4e"
  dark-accent-contrast: "#000000"
  dark-success: "#75e0a7"
  dark-success-soft: "#1c303d"
  dark-info: "#5f91f4"
  dark-warning: "#fec84b"
  dark-warning-soft: "#2e3239"
  dark-error: "#f97066"
  dark-error-soft: "#2c2737"
typography:
  page-title:
    fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'
    fontSize: 40px
    fontWeight: 700
    lineHeight: 1.2
  page-title-mobile:
    fontFamily: system-ui
    fontSize: 28px
    fontWeight: 700
    lineHeight: 1.2
  heading:
    fontFamily: system-ui
    fontSize: 24px
    fontWeight: 700
    lineHeight: 1.2
  subheading:
    fontFamily: system-ui
    fontSize: 18.72px
    fontWeight: 700
    lineHeight: 1.2
  body:
    fontFamily: system-ui
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.5
  navigation:
    fontFamily: system-ui
    fontSize: 16px
    fontWeight: 650
    lineHeight: 1.5
  lede:
    fontFamily: system-ui
    fontSize: 17.28px
    fontWeight: 400
    lineHeight: 1.5
  description:
    fontFamily: system-ui
    fontSize: 15.2px
    fontWeight: 400
    lineHeight: 1.5
  note:
    fontFamily: system-ui
    fontSize: 14.4px
    fontWeight: 400
    lineHeight: 1.5
  small:
    fontFamily: system-ui
    fontSize: 14px
    fontWeight: 400
    lineHeight: 1.5
  eyebrow:
    fontFamily: system-ui
    fontSize: 13.12px
    fontWeight: 700
    lineHeight: 1.5
    letterSpacing: 0.06em
  badge:
    fontFamily: system-ui
    fontSize: 12.8px
    fontWeight: 600
    lineHeight: 1.5
  code:
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    fontSize: 13.12px
    fontWeight: 400
    lineHeight: 1.5
  digest:
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
    fontSize: 16px
    fontWeight: 400
    lineHeight: 1.5
  site-mark:
    fontFamily: system-ui
    fontSize: 56px
    fontWeight: 750
    lineHeight: 1
  site-mark-mobile:
    fontFamily: system-ui
    fontSize: 44.8px
    fontWeight: 750
    lineHeight: 1
rounded:
  input: 6.4px
  button: 8px
  panel: 12px
  workspace: 16px
  queue-item: 10.4px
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
  main-max: 1120px
  mobile-breakpoint: 768px
  control: 44px
  compact-control: 36px
  icon: 16px
  icon-control: 20px
  table-min: 640px
  manage-table-min: 896px
  sticky-action-min: 144px
components:
  page:
    backgroundColor: "{colors.page}"
    textColor: "{colors.text}"
    typography: "{typography.body}"
  panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.panel}"
    padding: "{spacing.space-6}"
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
    height: 64px
  visibility-badge:
    backgroundColor: "{colors.accent-soft}"
    textColor: "{colors.text}"
    typography: "{typography.badge}"
    rounded: "{rounded.pill}"
  site-icon:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.accent-contrast}"
    typography: "{typography.site-mark}"
    size: 112px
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
---

## Overview

这是当前实现的设计基线，不包含目标方案。记录对应 Git 提交 `746521f`，浏览器采样日期为 2026-12-06，运行地址为本地 Worker `http://127.0.0.1:8787`。原项目没有 DESIGN.md，因此本文件从源码、运行时主题和实际页面重建。

当前界面像带组织标识的轻量 Maven 文件目录：右上角放登录和主题切换；浏览页面先出现大号圆形字母标记、站点名、副标题及组织链接，再出现横向页签。目录和文件详情位于左侧白色圆角面板，右侧是 Maven / Gradle 导入说明。管理员页面使用相同页签、表单和表格，但直接显示页面标题，不重复站点标识。

服务的主要使用者是消费依赖的开发者、发布制品的服务令牌持有者、管理仓库及凭据的管理员。界面呈现仓库、逻辑路径、文件、权限和发布状态，文案以英文为主。

本文件保留现有字号、形状和比例，包括尚未统一的部分。重新设计时，从本文件复制生成 DESIGN-v2.md；目标视觉参照由用户选择后再写入，避免把讨论中的偏好当成已确认的品牌决定。

## Colors

**实际生效的色板来自 `src/theme.ts`，不是仅来自 `web/src/style.css`。** Vite 的 CSS 先加载，Worker 随后提供 `/_site/theme.css`，覆盖颜色变量。上方 tokens 是默认 `SITE_BRAND_COLOR=#2563eb` 的实际派生结果。

浅色背景略带蓝色，表面接近白色，正文为深蓝黑；深色背景和面板使用深蓝色。链接、目录图标、品牌圆形标识和主按钮使用主题色；下载和上传使用信息色及浅填充；删除使用错误色及浅填充。普通容器、表格横线和控件目前共用 `--border`，默认浅色为 `#8595ae`，其视觉重量相近。

`colors.primary` 对应默认 `--brand-color`、浅色 `--accent` 和 `--focus`。`colors.accent-soft` 同时对应浅色 `--accent-soft` 与 `--info-soft`；深色同样合并这两个相等的角色。其余颜色 token 与同名 CSS 变量一一对应，`dark-` 前缀表示深色模式的映射。

颜色在 OKLab 空间混合并修正对比度。正文目标为 7:1，次要文字与动作文字目标为 4.5:1，控件边框和焦点目标为 3:1。实际结果随部署者配置的品牌色变化；本文件的 HEX 值只描述默认配置。成功、警告、错误的语义种子保留各自色相，信息色由主题色生成。

界面支持系统主题和手动浅色 / 深色选择。手动偏好保存在 `maven-serverless-theme-v1`，系统变化仅在没有手动偏好时应用。

## Typography

正文使用系统无衬线字体，代码和摘要使用系统等宽字体，没有第三方字体请求。根字号 16px、行高 1.5；字重使用浏览器及系统字体能提供的相应近似值。

主标题的真实规则是 `clamp(1.75rem, 4vw, 2.5rem)`，即 28–40px；文件详情标题同样使用这一规则。h2 / h3 没有独立字号声明，默认分别为 24px / 18.72px。标题行高 1.2，使用 `text-wrap: balance`。

现有正文体系同时存在 16px、17.28px 引导文、15.2px 描述、14.4px 备注与面包屑、14px 小字、13.12px 代码与 eyebrow、12.8px badge。此处如实记录，没有提前压缩成目标方案的三档字号。字母标记为桌面 56px、手机 44.8px。

代码块保留空白并独立横向滚动；摘要允许任意位置换行。大小、时间采用 tabular-nums。客户端通过 `Intl.DateTimeFormat` 将服务器输出的 ISO 时间变为浏览器本地格式。

## Layout

桌面主区最大宽度 70rem（1120px），宽度为 `min(calc(100% - 2rem), 70rem)`；主区上下 padding 为 `clamp(1.5rem, 4vw, 3.5rem)`。页头至少 56px 高，只有会话操作，背景透明。页脚跟随 flex 布局位于内容之后，短页时被推到窗口底部。

站点标识在桌面使用 `auto minmax(0, 1fr)`，112px 圆形标记居左；间距为 `clamp(1rem, 3vw, 2rem)`，上下 padding 为 `clamp(0.5rem, 2vw, 1.5rem)`。站点名最大 20ch，副标题最大 62ch。页签与标识之间使用 `clamp(1.25rem, 3vw, 2rem)`；页签内容上下 padding 固定 20px。

浏览工作区为 `minmax(0, 1.45fr) minmax(18rem, 0.8fr)`，间距 `clamp(1.5rem, 4vw, 3rem)`。1440px 桌面视口中两列约为 691px 与 381px。首页没有选中仓库时不渲染右侧导入面板，但仍然保留两列网格，仓库列表只占左列。

目录和详情面板 padding 为 `clamp(16px, 3vw, 24px)`。仓库入口行至少 64px 高，使用图标、名称 / slug、可见性 badge、箭头四列；目录表格使用 Name / Type / Last Changed / Size 四列。父级返回入口作为 `..` 表格行。

管理页按标题、创建表单、已有对象设置表格顺序纵向排列。表单占满主区宽度，表格最后一列操作固定在右侧。创建仓库表单在本次桌面采样中高约 682px，设置表格从约 1131px 处开始。登录与初始化表单也使用完整宽度的 form-card。

768px 及以下，主区两侧改为 10px，站点标识变成单列、标记缩小至 88px，工作区改为单列。目录表格最小宽度 640px，管理表格最小宽度 896px，横向滚动限制在各自容器内。面包屑可以折行，文件名和摘要可以换行。

本次 390×844 目录采样中，目录面板从约 y=417px 开始，导入面板从约 y=842px 开始；文档本身没有横向溢出，表格内部仍需横向滚动。截图和测量原值位于 `docs/design/current/`。

## Elevation & Depth

普通面板依靠不透明表面、1px 边框和圆角区分层次，没有通用投影。当前选中仓库入口增加 1px 主题色外圈；代码页签选中态使用小幅投影 `0 1px 2px rgb(15 23 42 / 10%)`。

上传对话框使用原生 dialog，投影为 `0 1.5rem 4rem rgb(15 23 42 / 28%)`；backdrop 为 `rgb(15 23 42 / 58%)`，并模糊 2px。框宽最多 48rem（768px），最大高度为 `min(90vh, 58rem)`。删除对话框同样使用原生 dialog，包含确认动作和准确文件路径。

## Shapes

形状分层目前为：输入框 6.4px，普通按钮和代码块 8px，通用 panel / form-card 12px，仓库入口、目录面板和导入面板 16px，上传队列项 10.4px。登录入口、主题切换和可见性 badge 使用 999px 胶囊；站点标记使用真实的 `border-radius: 50%`，不是面板圆角 token。

页签采用 12px 左上与右上圆角，底部无圆角；选中项与内容区的横线相接。Lucide 图标为 16px，主题图标为 20px，按钮常规最小高度 44px，代码复制与管理表格内控件最小高度 36px。上传对话框关闭图标为圆形按钮。

## Motion

未要求减少动态效果时，背景、边框、文字和 box-shadow 使用 150ms ease 过渡。没有首屏入场、滚动揭示或持续循环动画。系统设置 `prefers-reduced-motion: reduce` 时，关闭过渡和动画，滚动保持普通行为。

复制按钮桌面默认透明，代码块 hover 或按钮 focus-visible 时显示；粗指针及不支持 hover 的设备上始终可见。工作区导航通过同源 HTML fetch、DOMParser、History API 和局部 DOM 替换完成，站点标识与页头保持；它不是框架 SPA。

## Voice & Content Strategy

文案为操作型英文，核心标签是 Repositories、Import dependencies、Sign in、Upload here。站点副标题目前直接提到 D1 和 R2；页脚固定为 “Private by default. Maven compatible by design.”。

登录、初始化、错误及上传对话框目前存在大写 eyebrow。可见性与令牌状态使用 badge。管理页说明包含 revision checks 等实现措辞。危险操作的解释具体说明文件、旁文件、元数据以及归档的实际行为；上传界面区分发送进度、最终发布结果和取消后的结果核实。

本节仅记录既有内容习惯，内容修改属于目标合同需要明确列出的变化。

## Components

| 组件 | 当前实现与使用位置 |
| --- | --- |
| SiteIdentity | 仅首页、目录、文件详情显示大号标记、标题、副标题与组织链接；全部由 SITE_* 变量配置 |
| WorkspaceNavigation | 同一组横向页签；管理员追加管理仓库、Tokens、Audit，客户端根据会话显隐 |
| Repository list | 有名称、slug、可见性；入口使用整行链接，不提供搜索或过滤 |
| Directory browser | 面包屑、目录标题、可见性、四列表格、父级行、游标分页；有上传权限时提供 Upload here |
| File details | 文件名、仓库、大小、SHA-256、SHA-1、下载；有精确 read / delete 权限时显示删除确认 |
| ImportCard | Maven、Gradle Groovy、Gradle Kotlin 页签；标准制品自动推导坐标，私有仓库追加凭据配置示例 |
| CopyBlock | 代码独立滚动，复制按钮及就地结果提示；失败时提示手动复制 |
| Login / Setup | 完整宽度 form-card、明确 label、密码输入和提交结果；初始化结果中的秘密只展示一次 |
| Repository administration | 创建表单在前；已有仓库为行内 select、checkbox 与 Save changes；保存带 revision 条件 |
| Token administration | 发放表单、动态授权组、一次性秘密结果、令牌列表和撤销动作 |
| Audit | 经权限验证的审计表格与游标分页，不显示存储秘密 |
| Upload | 原生 dialog 与独立页面复用表单；多文件队列、路径、进度、逐项结果及取消 |
| Error / Empty states | 浅色面板、明确文字和返回入口；没有装饰插画 |

组件颜色对由前面的 tokens 表达；variant 中的 success / warning 按现有 CSS 的定义记录，并不代表它们在所有截图中出现。页面、token、权限和上传队列不随主题切换改变。

## Do's and Don'ts

重建设计基线时，应使用实际 Worker 页面、完整同源资产和 `/_site/theme.css`；不要把 `web/index.html` 的 “Worker baseline is ready” 当成产品首页，也不要用 CSS 回退色板代替运行时派生结果。

后续重设计继续尊重部署者的标题、副标题、logo、组织链接和品牌色配置，保留深色模式与现有权限可见性、表单标签、焦点提示、原生对话框和复制结果提示。不要把本文件的默认 HEX 值直接固化为所有部署的颜色。

不要在本基线中修正字号、降低品牌区高度或移走创建表单；这些需要在目标合同中明确呈现为变更。不要为了视觉整齐隐藏权限或危险操作的结果语义。

本轮验证是本地视觉采样及合同检查，不代替真实浏览器兼容性、辅助技术或全部业务回归验证。当前合同通过 lint 后仍需与截图共同阅读，lint 通过不代表现有视觉已经理想。
