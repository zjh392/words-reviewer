# 手机适配与 GitHub Pages 托管 — 设计说明（短稿）

日期：2026-12-29
状态：待用户确认
基线：`2026-12-28-words-reviewer-design.md`、`2026-12-29-humanize-and-grouped-management-design.md`。

## 1. 意图

1. 让页面在手机上真正好用，而不只是“没有横向滚动条”：文字够大、句对不再挤在 180px 宽的两栏里、按钮好点、弹窗不憋屈。
2. 用 GitHub 托管源码并通过 GitHub Pages 发布可访问的在线地址，手机打开链接即可使用；仍保持单文件离线能力。

## 2. 手机适配（≤ 720px）

### 2.1 布局

- **桌面 / 平板（> 720px）保持现状**：摊开的双页横线本，左中文右英文同一横行，遮纸盖整页。
- **手机（≤ 720px）自动切换为“竖排本”**：
  - 每个句对变成一张横线小卡（`.sentence-row`）：中文在上、英文在下，全宽显示；不再左右并排。
  - 同一单词的全部句对仍连续排在组头下；组与组之间保留细分隔。
  - 小卡保留浅色纸底、横线、圆角与轻微阴影；中文楷体 / 英文衬线体，标准字号分别为 18px 中文 / 16.5px 英文（小/大三档再缩放），行高 30px；长句自然换行，可读性优先。
  - 遮罩在手机上不再使用整页遮纸，而是把被遮语言的每个小格变成“空白遮片”（保留占位高度，文字不可见、不可选中、对读屏隐藏），方向仍由“遮中文 / 遮英文 / 不遮”控制。
  - 桌面遮纸覆盖层在手机隐藏；`aria-hidden` 同步标记被遮一侧格子。
- 顶栏在手机上进一步收紧：
  - 隐藏副标题；品牌行更紧凑；遮罩三按钮、显示单词、字号、四个动作按钮分行排布、不截断、不横向溢出。
  - 触控目标：主要按钮 / 分段按钮 / 页签 / 字号按钮 / 页签下方工具至少 40px 高；组头“标为熟练”至少 36px 高并增加左右内边距；管理列表的展开 / 编辑 / 删除、弹窗关闭按钮同样放大触控区。
  - 输入框与文本域字号至少 16px，避免 iOS 聚焦自动放大。
- 阅读工具行：跳到单词/例句输入框、随机一组、熟练进度在手机上换行成两行内，保持全部可见、无溢出。
- 弹窗在手机上全屏化：宽高使用 `100vw / 100dvh`，圆角归零，头部与底部栏固定，中间内容独立滚动；适配 `env(safe-area-inset-top/bottom)`；按钮高度 42px+，主要操作不挤在一起。
- 浮动“回到顶部”在手机放到右下角、避开底部提示条与安全区（`bottom: calc(76px + env(safe-area-inset-bottom))`）。
- 继续使用系统字体，不引入网络资源、不改变单文件离线属性。

### 2.2 验收

- 360×780 与 390×844 两档：整页无横向溢出（`scrollWidth <= viewport + 1`），顶栏所有按钮/页签/工具/进度均完整落在视口内。
- 展开首个词：句对小卡内中文格在上、英文格在下，两格宽度都接近本子宽度；字号为标准或大档时仍可读。
- 遮中文 / 遮英文：被遮格子文字 `visibility: hidden`（或等价不可见）、`aria-hidden="true"`、显示遮片背景且占位高度不变；未遮语言正常阅读；真实点击/触摸组头按钮仍可用。
- 管理弹窗在 390px 下全屏、搜索/折叠/展开/编辑/删除按钮触控高度达标、无横向溢出；备份 / 报告弹窗同样可用、可关闭。
- 桌面 1440px 回归：仍为双页横线本，整页遮纸与所有既有冒烟断言不变。

## 3. GitHub 托管与 Pages

### 3.1 仓库与发布方式

- 目标账号：本机 `gh` 已登录的 `zjh392`。
- 建议仓库：`zjh392/words-reviewer`，**公开**（GitHub 免费账号的 Pages 需要公开仓库；仓库和页面都会公开包含导入的 748 个单词与 1628 条例句）。
- 分支：把 `feature/words-reviewer` 的快进/合并结果落到 `main` 后推送到 `origin`，避免 GitHub 默认分支只有文档。
- 发布地址：`https://zjh392.github.io/words-reviewer/`（根路径直接打开工具）。

### 3.2 GitHub Actions 工作流

新增 `.github/workflows/pages.yml`：

- 触发：`push` 到 `main`，以及 `workflow_dispatch`。
- 权限：`contents: read`、`pages: write`、`id-token: write`；并发组 `pages`，取消同组进行中的旧发布（`cancel-in-progress: true`，与实施计划及 Pages 默认习惯一致）。
- `build` 任务（ubuntu-latest）：`actions/checkout@v4` → `actions/setup-node@v4`（Node 24）→ `npm test` → `npm run check` → 生成 `_site/index.html`（复制已提交且校验通过的 `words-reviewer.html`，不重新导入本地 Obsidian 库）→ `actions/configure-pages@v5` → `actions/upload-pages-artifact@v3`（`path: _site`）。
- `deploy` 任务：`actions/deploy-pages@v4`，environment `github-pages`，输出页面 URL。
- 不添加任何密钥；不引用本地磁盘路径；不把 Obsidian 库或原始 `.md` 文件上传到仓库。
- 用 `gh api` 将仓库 Pages 的构建类型设为 `workflow`（若已存在则更新），再推送 `main` 触发工作流；轮询 `gh run list`/`gh run view` 直到成功，并用 HTTP 请求验证线上地址返回 200、包含“例句横线本”和完整内嵌词库。
- 把 Pages 链接写入 README 顶部（“在线使用”），同时保留单文件离线用法。

### 3.3 公开前的隐私检查

- 内嵌词库只含文件名（作为单词）、清洗后的中英例句、统计与告警（相对文件名），不含完整库路径；`sourceLabel` 仅 `note`。
- 仓库不提交本机 Obsidian 库原文件、`.obsidian` 配置、浏览器本地进度或个人令牌。
- 页面运行时不发送任何外部请求；GitHub Pages 只负责托管静态 HTML。

## 4. 非目标

- 不做账号系统 / 云同步进度（进度仍存在各自浏览器；换设备用备份 JSON 迁移）。
- 不做 PWA / 离线 Service Worker / 应用商店打包；单文件 HTML 本身可离线保存使用。
- 不改变导入解析、熟练语义、备份主版本；不新增后端或分析脚本。
- 不删除或重命名工作区现有产物 `words-reviewer.html`。
