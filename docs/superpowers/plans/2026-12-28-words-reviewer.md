# 横线本单词例句复习工具 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 生成一个可直接双击打开、导入后完全不依赖 Obsidian 的单文件 `words-reviewer.html`：摊开的横线本、左中右英、可遮任一侧、按单词分组、可自制闪卡、整词归档到“熟练”。

**Architecture:** Node 脚本一次性解析 Obsidian 库为内嵌词库快照，嵌入无外部资源的单文件 HTML。运行时由 `src/core.js`（纯状态逻辑）和 `src/app.js`（DOM/事件）共同驱动 localStorage 状态；两者通过浏览器内联脚本和 Node 测试共用同一份文件。解析器、构建脚本、校验脚本彼此独立。

**Tech Stack:** Node 24（仅内置模块：`node:fs`、`node:path`、`node:crypto`、`node:test`、`node:assert`），原生 HTML/CSS/JavaScript，无 npm 运行时依赖；本机 Chrome/Edge 用于 `file://` 实测。

**Spec:** `docs/superpowers/specs/2026-12-28-words-reviewer-design.md`

## Global Constraints

- 交付物必须是单一可用文件 `words-reviewer.html`；CSS、JS、词库全部内嵌；运行时零网络请求、零外部资源、零本地服务、零 Obsidian 依赖。
- 解析只读 Obsidian；绝不改动 `D:\Obisidian date\note` 中文件。
- `:::` 优先于 `::` 切分单行；多行标记为 `???`、`??`、`?`；行数不匹配的块整块跳过并告警，不做猜测配对。
- 熟练状态是单词级；标熟练后该词全部内嵌例句与自制例句一起归档；可移回；操作可撤销。
- 默认 `cover = "none"`、`showWord = false`、`tab = "active"`；偏好持久化；“显示单词”关闭时主视图任何地方（含 `aria-label`、空状态）不得出现单词文字。
- 所有笔记/用户文本以 `textContent` 或转义后输出；内嵌 JSON 把 `<` 转义为 `\u003c`。
- localStorage 键为 `wordsReviewer.v1`；状态含 `version: 1`、`proficient`、`customCards`、`prefs`；备份可在不同词库版本间导入。
- 验收基线：Windows 上 Chrome/Edge 以 `file://` 直接打开；窄屏保持左右两页可读，不承诺手机端存储。
- 所有测试通过 `node --test` 运行；每个任务结束提交一次 git commit。

## Mid-execution amendment（用户追加需求：适当的增删查改）

用户在执行中要求“添加适当的增删查改功能”。以此为准扩展 Task 2/3/4/5，细则见更新后的设计稿第 5、6.4、6.5、8 节：

- State 增加 `importEdits`（对导入例句的单词/中文/英文覆盖）与 `deletedImported`（本机隐藏的导入例句 ID）；内嵌词库保持只读，永不写回 Obsidian。
- `src/core.js` 增加 `updateCard(state, library, ref, input, meta?)`、`deleteCard(state, library, ref)`、`listCards(groups, query?)`；`deleteCustomCard` 保留为 `deleteCard` 的包装；`createCustomCard` 继续负责新增。改单词按目标 `wordKey` 移组，编辑/新增都做空值与重复校验（编辑排除自身），删除清空组时清理孤立熟练标记。
- 管理弹窗覆盖增删查改：新增/编辑共用表单（新增 `收进本子`，编辑 `保存修改` + `取消编辑`），搜索框按单词/中文/英文即时过滤（`Core.listCards`），列表显示来源/状态/中英文/编辑/删除，新增、编辑、删除均带确认或撤销并保存快照。
- 备份增加 `importEdits`、`deletedImported`；旧备份缺少这两个字段时按空值导入并给出 warnings。
- 无头浏览器脚本增加搜索、编辑自制与导入例句、改单词移组、删除与撤销、备份往返覆盖。

## Review Focus

1. **脏笔记错配**：多行块一侧有额外说明行、空行、尾随链接或中英文行数不等时，不能悄悄错位配对或只取前几行；必须只接受清洗后严格等长且逐对语言合法的块，其余整块跳过并进入报告。
2. **遮罩泄露或挡住操作**：遮住一侧时正文/辅助技术都不能读到该侧，遮纸不能拦截组头“标为熟练/移回待复习”按钮；遮罩切换后两页仍横向对齐。
3. **隐藏单词泄露**：`showWord=false` 时主视图、页签、按钮的无障碍名称、空状态、提示中都不能出现单词；打开后每个组头只显示自己的单词。
4. **本机状态异常**：localStorage 读写抛错、内容损坏、备份 JSON 非法、自制卡片重复/空白、孤立熟练标记时，页面不崩溃、不误覆盖现有状态，能提示并继续可用。
5. **单文件离线与注入**：笔记里出现 `</script>`、`<img onerror>`、引号、中文标点、反斜杠时，HTML 仍是合法单文件、无外部 URL/请求、浏览器不执行笔记内容作为脚本/HTML。

---

### Task 1: 导入解析器与测试基线

**Files:**
- Create: `package.json`
- Create: `scripts/parse-notes.mjs`
- Create: `tests/parse-notes.test.mjs`

**Interfaces:**
- Consumes: Node 内置模块。
- Produces（具名 ESM 导出）:
  - `splitFrontmatter(raw: string): { yaml: string, body: string } | null`
  - `hasFlashcardTag(yaml: string): boolean`
  - `cleanLine(raw: string): string`
  - `parseNoteContent(content: string): { pairs: Array<{ zh: string, en: string, line: number }>, warnings: Array<Warning> }`
  - `buildLibrary(vaultDir: string, options?: { generatedAt?: string, sourceLabel?: string }): { library: Library, warnings: Warning[] }`
  - `Warning = { file: string, line?: number, code: string, message: string, excerpt?: string }`
  - `Library = { version: 1, generatedAt: string, sourceLabel: string, words: Array<{ id: string, word: string, sentences: Array<{ id: string, zh: string, en: string, source: "import" }> }>, report: { stats: { scannedFiles: number, matchedNotes: number, emptyNotes: number, nonEmptyNotes: number, importedWords: number, importedSentences: number, warnings: number }, warnings: Warning[] } }`

- [ ] **Step 1: 初始化仓库与 `package.json`**

执行 `git init`（若尚无 `.git`）。`package.json`：

```json
{
  "name": "words-reviewer",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "node scripts/build.mjs",
    "test": "node --test tests/",
    "check": "node scripts/check-build.mjs"
  }
}
```

- [ ] **Step 2: 写解析器失败测试**

在 `tests/parse-notes.test.mjs` 使用 `node:test`、`node:assert/strict`、`node:fs`、`node:os`、`node:path`。至少包含以下断言（夹具可直接写在测试里或临时目录）：

```js
// frontmatter / tag
assert.equal(hasFlashcardTag('tags:\n  - flashcards/English'), true);
assert.equal(hasFlashcardTag('tags: ["#flashcards/English", other]'), true);
assert.equal(hasFlashcardTag('aliases: [flashcards/English]'), false);

// 单行：中文在前、英文在前、::、全角冒号残片、清洗
assert.deepEqual(parseNoteContent('腹部:::abdomen').pairs.map(p => [p.zh, p.en]), [['腹部', 'abdomen']]);
assert.deepEqual(parseNoteContent('(formal)He signed cheques:::他乱开支票').pairs.map(p => [p.zh, p.en]), [['他乱开支票', 'He signed cheques']]);
assert.deepEqual(parseNoteContent('奖杯::：trophy').pairs.map(p => [p.zh, p.en]), [['奖杯', 'trophy']]);
assert.deepEqual(parseNoteContent('a naked body:::裸露的身体 SYN [[bare]]').pairs.map(p => p.en), ['a naked body']);
assert.deepEqual(parseNoteContent('(SYN [[overcome]]She was overwhelmed:::她感到羞愧\nSYN [[dynamic]] 生机勃勃的:::vital').pairs.map(p => [p.zh, p.en]), [['她感到羞愧', 'She was overwhelmed'], ['生机勃勃的', 'vital']]);
assert.deepEqual(parseNoteContent('(formal) impair SYN [[damage]]:::损害').pairs.map(p => p.en), ['impair']);
assert.equal(parseNoteContent('(literary)SYN [[flood]]:::淹没').pairs.length, 0);

// 多行：??? / ?? / ?、清洗标题与尾随链接、行数不匹配跳过
assert.equal(parseNoteContent('#辨析\nShe was able to identify her attacker\nMany refused\n???\n她能够辨认出袭击者\n许多人拒绝').pairs.length, 2);
assert.equal(parseNoteContent('The flowers revived\n???\n花恢复了\n[[revival]]').pairs.length, 1);
assert.equal(parseNoteContent('A one\nA two\nA three\n???\n甲一').pairs.length, 0);
assert.equal(parseNoteContent('A one\nA two\nA three\n???\n甲一').warnings[0].code, 'block-count-mismatch');
assert.equal(parseNoteContent('The work will not be confined\n???\n工作被限制').pairs.length, 1);
assert.equal(parseNoteContent('???\n只有中文').pairs.length, 0);

// 空行隔开的 pulse 型块
assert.equal(parseNoteContent('a strong/weak pulse\nThe doctor took my pulse\npulse waves\n\n???\n强/弱脉搏\n医生把了脉\n脉冲波').pairs.length, 3);

// 告警而非错配
assert.equal(parseNoteContent('货物:::cargo:::一批油货').pairs.length, 0);
assert.equal(parseNoteContent('货物:::cargo:::一批油货').warnings[0].code, 'multiple-separators');
assert.equal(parseNoteContent('no separator here').warnings[0].code, 'no-usable-sentences');
assert.equal(parseNoteContent('A one:::甲一\nA one:::甲一').pairs.length, 1);
assert.equal(parseNoteContent('A one:::甲一\nA one:::甲一').warnings[0].code, 'duplicate-pair');

// 注释删除
assert.deepEqual(parseNoteContent('Hello world:::你好<!--SR:!2026-11-23,61,310!2000-01-01,1,250-->').pairs.map(p => p.zh), ['你好']);
assert.deepEqual(parseNoteContent('A:::甲\n%%note%%\nB:::乙').pairs.length, 2);
```

`buildLibrary` 用临时库目录测试：只选 `tags` 含 `flashcards/English` 的 `.md`；单词名为去 `.md` 的文件名；空正文只增加 `emptyNotes`；跳过 `.obsidian`；排序稳定；`sourceLabel` 不泄露绝对路径。预期字段与统计：
- 2 个有效词 fixture → `stats.importedWords === 2`，`importedSentences` 等于对数，`warnings.length === stats.warnings`。
- `id` 形如 `w:<wordKey>` 和 `s:<wordKey>:<12位hex>`，相同输入重复构建 ID 相同。

- [ ] **Step 3: 运行测试确认失败**

Run: `node --test tests/parse-notes.test.mjs`
Expected: FAIL（`scripts/parse-notes.mjs` 不存在）。

- [ ] **Step 4: 实现 `scripts/parse-notes.mjs`**

关键实现决定：

1. 清洗顺序：删除 `<!--...-->` 与 `%%...%%` → 识别块/标记 → 丢弃 `#` 开头行、纯链接行（`^(?:\s*\[\[[^\]]+\]\])+\s*$`）、`---` → 去 `SYN` 笔记（`SYN [[...]]` 簇、行首 `SYN xxx)`、行尾 `(SYN xxx)`）→ wikilink 转显示文本 → 反复剥离开头“括号内不含 `.?!。？！`”的括注组 → 去首尾空白、合并空白、去开头孤立 `:`/`：`。
2. 语言定向 `orientPair(a, b)`：按 `cjk/(cjk+latin)` 密度，高者为中文；两侧密度相同、任一侧无汉字、或两侧均无汉字/拉丁字母则返回 `null`（`same-language`）。允许中文夹英文（`6000m`、`Jack`）与英文侧夹中文括注残留。
3. 单行：有 `:::` 用 `:::`，否则有 `::` 用 `::`；`parts.length !== 2` 记 `multiple-separators`；空侧记 `empty-side`。
4. 多行：在块内找**整行 trim 后**等于 `???`、`??`、`?` 的标记（优先级按该顺序，但一个块只认第一个）；清洗两侧行。上方为空时，仅当**前一个块**无任何分隔符且借用后整块校验通过才借用（`pulse` 场景）。两侧数量不等、任一对定向失败都整块跳过并记 `block-count-mismatch` / `same-language`。
5. 每词去重：`key = zh + '\u0000' + en`，重复记 `duplicate-pair`。
6. 有正文但无有效例句且还没有任何告警时，记一条 `no-usable-sentences`（摘录首个非空行，最多 120 字符）。
7. `buildLibrary` 递归扫描 `.md`、跳过点目录、读取文件、按 frontmatter `tags` 精确匹配；词按 `localeCompare('en', { numeric: true, sensitivity: 'base' })` 排序；同 `wordKey` 的多个文件合并到同一组并去重；ID 用 `node:crypto` 的 sha1 前 12 位；绝不写原库。
8. 所有警告 `message` 用中文可读文案；`file` 为相对库根路径。

- [ ] **Step 5: 运行解析器测试并修正**

Run: `node --test tests/parse-notes.test.mjs`
Expected: 全部 PASS。

- [ ] **Step 6: 提交**

```bash
git add package.json scripts/parse-notes.mjs tests/parse-notes.test.mjs
git commit -m "feat: add obsidian flashcard parser with cleaning rules"
```

---

### Task 2: 纯状态核心 `src/core.js`

**Files:**
- Create: `src/core.js`
- Create: `tests/core.test.mjs`

**Interfaces:**
- Consumes: 无。不引用 DOM / localStorage；IIFE 挂载 `globalThis.WordsReviewerCore`，可被 `<script>` 内联，也可被测试 `await import('../src/core.js')` 后读取 `globalThis.WordsReviewerCore`。
- Produces（`Core` 对象方法）:
  - `defaultState(): State`
  - `normalizeStoredState(raw: unknown): { state: State, warnings: string[] }`（永不抛错）
  - `parseBackupText(text: string): { ok: true, state: State, warnings: string[] } | { ok: false, errors: string[] }`
  - `exportBackup(state: State, now?: string): string`（返回 JSON 字符串）
  - `wordKey(word: string): string`
  - `cleanCustomField(value: string): string`（保留内部换行、逐行合并水平空白、去首尾空行）
  - `normalizeForCompare(value: string): string`（所有空白折叠为单空格；区分大小写）
  - `buildGroups(library: Library, state: State): { groups: DisplayGroup[], active: DisplayGroup[], proficient: DisplayGroup[], counts: { activeWords, activeSentences, proficientWords, proficientSentences } }`
  - `createCustomCard(state: State, library: Library, input: { word: string, zh: string, en: string }, meta?: { id?: string, now?: string }): { ok: true, state: State, card: CustomCard } | { ok: false, error: { code: "EMPTY_FIELD" | "DUPLICATE_CARD", message: string } }`
  - `setProficient(state: State, key: string, on: boolean, now?: string): State`
  - `deleteCustomCard(state: State, library: Library, cardId: string): State`
  - `State = { version: 1, proficient: Record<string, string>, customCards: CustomCard[], prefs: { cover: "none"|"zh"|"en", showWord: boolean, tab: "active"|"proficient" } }`
  - `CustomCard = { id: string, word: string, zh: string, en: string, createdAt: string }`
  - `DisplayGroup = { key: string, word: string, proficient: boolean, sentences: Array<{ id: string, zh: string, en: string, source: "import"|"custom" }> }`

- [ ] **Step 1: 写核心失败测试 `tests/core.test.mjs`**

覆盖以下用例（固定 `now` 与 `id` 使结果确定）：

```js
// 合并与排序：内嵌组在前，自制新词在后；同词追加；重复对只显示一次
// buildGroups(library, state) -> active/proficient 分词计数正确

// 制作卡片
// - 空单词/空中文/空英文 -> EMPTY_FIELD
// - 已有词（大小写不敏感）-> 沿用已有 word 展示与分组状态
// - 多行中英文保留内部换行；仅空白/换行差异的重复对 -> DUPLICATE_CARD
// - 与内嵌例句相同的对 -> DUPLICATE_CARD
// - 新词 -> active；已熟练词追加后仍在 proficient
// - 相同输入（不同 id/时间）后的状态不共享引用（不可变更新）

// 熟练
// setProficient(state, 'abandon', true, '2026-12-28T00:00:00.000Z') -> 整组进入 proficient
// setProficient(..., false) -> 回 active，proficient 中不再有该 key

// 删除自制例句
// - 删除后同词下一组仍在原分组
// - 删除自制词最后一句且无内嵌例句 -> 组消失并清理孤立熟练标记
// - 删除不存在的 id -> 等价状态、不抛错

// 存储清洗
// normalizeStoredState(null/garbage/错误 prefs/非数组 customCards) -> 默认值/清洗结果 + warnings
// 合法休眠熟练标记（词不在 library 中）保留

// 备份
// exportBackup -> parseBackupText 往返等值（含多行卡片、prefs、休眠标记）
// 错误 schema/version/非对象 proficient/非数组 customCards/非 JSON -> ok:false 且有中文错误
// 非法单卡（空字段）或重复对 -> 丢弃该条、其余导入成功、warnings 非空
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test tests/core.test.mjs`
Expected: FAIL（`src/core.js` 不存在）。

- [ ] **Step 3: 实现 `src/core.js`**

实现约束：

- 全部状态更新返回新对象/新数组，不修改入参；用内部 `cloneState`。
- `normalizeStoredState`：任何非对象输入回默认值并告警；`proficient` 仅保留非空字符串 key 与非空字符串值；`customCards` 清洗见下；`prefs` 按白名单字段校验，非法值回默认值并告警。
- 卡片字段清洗：`cleanCustomField` 统一换行 `\r\n?`→`\n`、逐行合并 `[ \t]+`、去首尾空白行；`word` 额外合并全部空白为单空格。展示时保存清洗后的 `zh/en`（保留换行）。
- 备份格式：`{ schema: "words-reviewer-backup", version: 1, exportedAt, proficient, customCards, prefs }`。`parseBackupText` 严格校验 `schema`/`version`/`proficient` 为普通对象/`customCards` 为数组，否则 `ok:false`；`prefs` 与条目问题按清洗并写入 `warnings`。重复 `id` 或重复 `wordKey + normalizeForCompare(zh) + normalizeForCompare(en)` 的自制卡片保留第一条。
- `exportBackup` 不含内嵌词库，只含本机状态；`JSON.stringify(..., null, 2)`。
- 自定义 id 格式：`c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`（meta 可覆盖，保证测试确定）。
- `buildGroups`：内嵌顺序保留；自制专属新词按 `wordKey` 排序追加；组内去重顺序为内嵌→自制（按 `createdAt`、原数组序号稳定）；`proficient` 仅由 `state.proficient[key]` 决定；计数按组与去重后的句子数计算。
- 删除最后一条自制例句后，若该 `wordKey` 既无内嵌例句也无剩余自制例句，则删除 `proficient[wordKey]`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test tests/core.test.mjs`
Expected: 全部 PASS。

- [ ] **Step 5: 提交**

```bash
git add src/core.js tests/core.test.mjs
git commit -m "feat: add pure state core for cards, proficiency and backups"
```

---

### Task 3: 单文件界面、样式与构建脚本

**Files:**
- Create: `src/template.html`
- Create: `src/styles.css`
- Create: `src/app.js`
- Create: `scripts/build.mjs`
- Test: `tests/build.test.mjs`（用临时输出文件验证构建，不覆盖正式产物）

**Interfaces:**
- Consumes: `buildLibrary`（Task 1）、`WordsReviewerCore`（Task 2）。
- Produces:
  - `node scripts/build.mjs [--vault <dir>] [--out <file>] [--generated-at <iso>]` → 写出单文件 HTML；stdout 打印导入统计与告警数。
  - `src/template.html` 含占位符 `/*__STYLES__*/`、`/*__LIBRARY__*/`、`/*__CORE__*/`、`/*__APP__*/`。
  - 页面关键选择器（供测试与样式使用）：`#notebook`（含 `data-cover="none|zh|en"`、`data-show-word="true|false"`）、`#tab-active`、`#tab-proficient`、`#cover-group` 内三个按钮 `[data-cover-value]`、`#toggle-word`、`#btn-create`、`#btn-report`、`#btn-backup`、`#storage-banner`、`#toast`、`dialog#card-dialog`、`dialog#report-dialog`、`dialog#backup-dialog`。

- [ ] **Step 1: 写构建测试 `tests/build.test.mjs`（先失败）**

```js
// 创建临时 vault：一个含 </script><img src=x onerror=alert(1)>:::注入测试 的笔记
// execFileSync(process.execPath, ['scripts/build.mjs', '--vault', tmpVault, '--out', tmpHtml, '--generated-at', '2026-12-28T00:00:00.000Z'])
// 断言：
// - 输出以 <!doctype html> 开头；不含 '/*__STYLES__*/' 等占位符
// - 不含 'http://' / 'https://' 资源引用；不含 '<script src='、'<link '、'fetch('、'XMLHttpRequest'
// - 提取 <script id="embedded-library" type="application/json"> 内容可 JSON.parse，words[0].word 正确
// - 笔记中的 '</script>' 未破坏文档：内嵌 JSON 文本不出现字面量 '</script'
// - 包含 id="notebook"、"card-dialog"、"report-dialog"、"backup-dialog"
```

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/build.test.mjs`
Expected: FAIL（构建脚本/模板不存在）。

- [ ] **Step 3: 实现模板与样式**

`src/template.html` 的静态结构：

- 顶部 `.topbar`：标题“例句横线本”；遮罩三选一 `#cover-group`（按钮文字 `不遮` / `遮中文` / `遮英文`，带 `data-cover-value="none|zh|en"`，选中态 `aria-pressed="true"`）；`显示单词` 开关（`button#toggle-word`，`role="switch"`，`aria-checked`，视觉文字恒为“显示单词”）；按钮 `#btn-create`（制作闪卡）、`#btn-report`（导入报告）、`#btn-backup`（备份）。
- `#storage-banner`（隐藏，role="status"）。
- `#tabs`：`#tab-active`、`#tab-proficient` 两个按钮，内含计数 span；`aria-selected`。
- `<main id="notebook" data-cover="none" data-show-word="false">` 内含 `#cover-sheet` 与 `#groups`。
- `<footer>` 小字“所有进度只保存在此浏览器 · 记得导出备份”。
- 三个 `<dialog>`：制作闪卡（表单 + 自制列表）、导入报告、备份（导出、导入文件 input、说明、错误/状态区）。
- `<div id="toast" role="status" aria-live="polite">`。
- 所有用户/笔记动态文本由 `app.js` 用 `document.createTextNode` / `textContent` 写入。

`src/styles.css` 视觉与行为要求：

- 系统字体栈：中文 `"Kaiti SC","KaiTi","STKaiti","Songti SC","SimSun",serif`；英文 `Georgia,"Times New Roman",serif`；UI 无衬线回退。不引入网络字体。
- 暖色桌面背景；`.notebook` 为摊开的双页：暖白纸张、外圆角、多层纸边阴影、中央中缝阴影（用多重 `linear-gradient` 背景叠加）、等距横线（`repeating-linear-gradient`，`--rule: 34px`）。所有组头行与例句行的垂直尺寸/内边距使用 `--rule` 的整数倍，左右页共享同一横向网格。
- 每组 `.word-group`：`.group-head`（`min-height: calc(var(--rule)*1.25)` 量级，`position:relative; z-index:10`；左 `.group-word` 仅在显示单词时非空，右 `.group-action` 小按钮） + 每句 `.sentence-row`（`display:grid; grid-template-columns: 1fr 1fr` 或三列含中缝；每侧 `.cell.side-zh` / `.cell.side-en`，`line-height: var(--rule)`，`white-space: pre-wrap`，左右同高对齐）。左右页文字分别向中缝留白，保持各自页内的读书边距。
- 遮罩：`#notebook[data-cover="zh"] .side-zh, #notebook[data-cover="en"] .side-en { visibility: hidden; }`；`#cover-sheet` 绝对定位覆盖被遮一侧整页（`top:0; bottom:0; width:50%; z-index:5; pointer-events:none`），纸色+细纹+边缘阴影，随内容高度延伸。组头 `z-index` 高于遮纸，按钮与（开启时的）单词始终可点可读。`#cover-sheet` 顶部有 `position: sticky; top: 12px` 的小标签“中文已遮住/英文已遮住”。
- 页签、遮罩按钮有清晰选中态；`:focus-visible` 明显；`@media (prefers-reduced-motion: reduce)` 关闭过渡；窄屏（≤ 720px）缩小字号/边距/按钮换行，仍保持左右两页。
- 弹窗为纸卡样式，最大宽度约 600px，可滚动；背景遮罩半透明暖黑；toast 固定在底部居中，含“撤销”按钮（存在时）。
- 无任何 `url(http...)`、`@import` 或外部资源。

- [ ] **Step 4: 实现 `src/app.js`**

启动流程与事件：

1. 读取 `#embedded-library` JSON → `library`；`Core = globalThis.WordsReviewerCore`。
2. 安全读取 localStorage：先测 `setItem/removeItem` 探针；`getItem('wordsReviewer.v1')` 有值则 `JSON.parse` → `Core.normalizeStoredState`（捕获 JSON 错误并提示）；无值用 `defaultState()`。任何读写异常调用 `setStorageAvailable(false)` 显示 `#storage-banner`（含“本机存储不可用，本次更改不会在刷新后保留，请导出备份”），其余功能照常。
3. 每次状态变更：`state = next` → `persist()`（可用时 `setItem(KEY, JSON.stringify(state))`，失败显示 banner）→ `render()`。偏好（cover/showWord/tab）改动也走此流程。
4. `render()`：
   - 调 `Core.buildGroups(library, state)`；更新页签计数（`N 词 · M 句`）与 `aria-selected`；更新遮罩按钮 `aria-pressed`；更新 `#toggle-word` 的 `aria-checked`、文字仍“显示单词”；给 `#notebook` 设 `data-cover`、`data-show-word`；更新 `#cover-sheet` 显隐/位置/标签。
   - 根据 `state.prefs.tab` 渲染 `active` 或 `proficient` 组分到 `#groups`（清空后逐组创建 DOM）：`.group-head` 左侧 `.group-word` 只在 `showWord` 为真时写入 `group.word`（为假时不创建文本/不写 title/aria-label 含单词）；右侧 `.group-action` 按钮文字 `标为熟练`（待复习）或 `移回待复习`（熟练），`aria-label` 为 `将本组标为熟练` / `将本组移回待复习`（不拼单词）；点击调用 `toggleProficient(key)`。
   - 每句创建 `.sentence-row`：`div.cell.side-zh`（textContent=zh）与 `div.cell.side-en`（textContent=en）；不渲染单词切分/高亮。
   - 空状态：按页签与库是否为空显示对应中文提示（不含任何单词）。页签空态与底部提示用 `role="status"`。
5. `toggleProficient(key)`：保存 `prev = clone`；`next = Core.setProficient(state, key, on)`；记录 `undoState = prev`；toast 文案（`showWord` 开时可为 `已将「word」移入熟练` / `已将「word」移回待复习`；关时为 `已移入熟练` / `已移回待复习`），6 秒后失效；`撤销` 恢复 `prev` 并重绘。重绘后焦点移到对应页签按钮。
6. 制作弹窗：`openCardDialog()` 清空表单与错误、`showModal()`、聚焦单词输入；表单 `submit` 阻止默认，调 `Core.createCustomCard(state, library, {word, zh, en})`；失败在表单内显示 `error.message` 且不关弹窗；成功则保存状态、关闭、重绘、toast（说明加入哪个分组，必要时带单词）；重置表单但不关闭时保留单词方便继续添加。弹窗打开/卡片增删时渲染自制列表：每项显示 word、zh、en（`white-space: pre-wrap`）与“删除”按钮；删除前 `window.confirm('删除这条自制例句？可用“撤销”恢复。')`，确定后 `prev = clone`，`state = Core.deleteCustomCard(state, library, id)`，持久化、重绘列表和主界面，toast 带撤销。
7. 导入报告弹窗：按 `library.report.stats` 渲染统计卡与 `warnings` 列表（文件+行号、message、excerpt 等宽字体）；无告警显示“没有跳过的内容”。只读。
8. 备份弹窗：导出用 Blob 下载 `words-reviewer-backup-YYYY-MM-DD.json`；导入用 `<input type="file" accept=".json,application/json">`，读文本 → `Core.parseBackupText`；`ok:false` 在备份弹窗内列错误、不改状态；`ok:true` 用 `window.confirm('导入备份会替换当前全部熟练进度、自制例句和偏好，确定继续吗？')` 确认后 `prev=clone`，设 `state`（保留当前页签若合法）→ 持久化 → 重绘 → 显示成功与 warnings（若有）→ 清空 input。取消不改状态。
9. 弹窗按钮 `data-close-dialog` 关闭对应 dialog；点击 dialog 背景（target === dialog）也关闭；Esc 由原生 `<dialog>` 处理。
10. Toast 模块：单例计时器；`showToast({ message, undoState?, duration=6000 })`；撤销按钮恢复 `undoState`、持久化、重绘、隐藏 toast；新 toast 覆盖旧的并清计时器。

- [ ] **Step 5: 实现 `scripts/build.mjs` 并跑构建测试**

- 默认 `--vault` 为 `process.env.WORDS_REVIEWER_VAULT || 'D:\\Obisidian date\\note'`；默认 `--out` 为仓库根 `words-reviewer.html`。
- 调用 `buildLibrary(vault, { generatedAt: arg || new Date().toISOString(), sourceLabel: path.basename(vault) })`。
- 用函数式 `.replace('/*__STYLES__*/', () => css)` 等注入，避免 `$&` 被当作替换模式；`libraryJson = JSON.stringify(library).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')`。
- 断言模板里的 4 个占位符都存在；写文件后打印统计。

Run: `node --test tests/build.test.mjs`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/template.html src/styles.css src/app.js scripts/build.mjs tests/build.test.mjs
git commit -m "feat: build self-contained notebook html app"
```

---

### Task 4: 真实词库生成、产物校验与 README

**Files:**
- Create: `scripts/check-build.mjs`
- Create: `README.md`
- Generate: `words-reviewer.html`（由构建脚本生成，不手改）

**Interfaces:**
- Consumes: `scripts/build.mjs`、`words-reviewer.html`。
- Produces: `node scripts/check-build.mjs` 退出码 0/1，打印产物统计与样例抽查结果。

- [ ] **Step 1: 实现 `scripts/check-build.mjs`**

检查项（失败即 `process.exit(1)` 并打印中文原因）：

1. `words-reviewer.html` 存在且以 `<!doctype html>` 开头；不含 4 个占位符；不含 `<script src=`、`<link `、`@import`、`url(http`、`src="http`、`href="http`、`fetch(`、`XMLHttpRequest`（断言脚本自身字符串不引入这些外部资源）。
2. 提取内嵌 library JSON 并 `JSON.parse`；`stats.matchedNotes >= 7000`、`stats.importedWords >= 650`、`stats.importedSentences >= 1400`，`warnings.length === stats.warnings`。
3. 样例抽查（`abandon` 有 ≥4 句且 `(formal)` 已去除、`distinct` 5 句、`identify` 8 句且无 `#辨析`/`SYN`、`ascend` 3 句、`pulse` 3 句、`revive` 3 句且无 `[[revival]]`、`tap` 2 句、`trophy` 英文为 `trophy`、`Azerbaijan` 1 句；`nip`、`regime`、`objective`、`confine` 不在有效词条中且告警含对应文件）。
4. 所有例句均满足：`zh` 含 CJK、`en` 至少含一个拉丁字母、`zh/en` 非空且 `zh !== en`；句对在词内不重复。另打印 `en` 仍含汉字（无括号中文用法说明残留，如 `lurgy`）的条数供人工抽查，不直接判失败。
5. 汇总打印：`matchedNotes / nonEmptyNotes / importedWords / importedSentences / warnings` 与告警样例 5 条。

- [ ] **Step 2: 生成并检查正式产物**

Run: `node scripts/build.mjs`
Run: `node scripts/check-build.mjs`
Expected: 退出码 0；输出真实统计；样例通过。

- [ ] **Step 3: 人工抽查真实解析结果**

用内嵌 JSON 打印 `abandon`、`confine`、`distinct`、`identify`、`pulse`、`revive`、`ascend`、`nip`、`regime`、`cargo`、`tap`、`trophy`、`Azerbaijan`、`boast`、`dull`、`specific` 的最终句对，确认：
- 中文在 `zh`、英文在 `en`，没有错位；
- 不含 `<!--SR`、`SYN`、纯 `[[...]]`、孤立 `(formal)`；
- `nip/regime/objective/confine` 的告警原因和行数正确。

- [ ] **Step 4: 写 `README.md`**

内容：双击 `words-reviewer.html` 使用；三种遮罩与显示单词；制作闪卡、熟练流转、撤销、报告、备份/恢复；localStorage 限制与换浏览器/移动文件前导出备份；重新生成命令（`npm run build -- --vault "<你的库路径>"`）及“生成后与原库无关”；重新运行测试/校验；已知跳过规则与局限（不写回 Obsidian、不做间隔重复）。

- [ ] **Step 5: 跑全部非浏览器测试并提交**

Run: `npm test`
Run: `npm run check`
Expected: 全部 PASS。

```bash
git add scripts/check-build.mjs README.md words-reviewer.html
git commit -m "feat: generate offline notebook from vault and add artifact checks"
```

---

### Task 5: 浏览器实测、视觉打磨与最终验证

**Files:**
- Create: `scripts/smoke-browser.mjs`（仅用 Node 内置 `child_process`、`WebSocket`、`fetch` 驱动本机 Chrome/Edge DevTools Protocol；不加入运行时依赖）
- Modify: `src/styles.css` / `src/app.js` / `src/template.html`（仅修复实测发现的问题）
- Modify: `README.md`（补实测说明）

- [ ] **Step 1: 写并运行无头浏览器冒烟脚本**

`scripts/smoke-browser.mjs`：

- 优先 Chrome（`C:\Program Files\Google\Chrome\Application\chrome.exe`），回退 Edge；用临时 `--user-data-dir`、`--headless=new`、`--remote-debugging-port=0`、`--window-size=1440,1000` 打开 `file:///.../words-reviewer.html`，从 DevToolsActivePort 文件或 stderr 读取端口，连接页面 WebSocket。
- 通过 `Runtime.evaluate`（`awaitPromise: true, returnByValue: true`）执行脚本点击 DOM 并断言：
  - 页面加载无 `pageerror`/console error；`#notebook[data-cover="none"]`；页签显示待复习计数；默认渲染行数等于待复习句数。
  - 点击“遮中文”：`data-cover="zh"`，计算样式 `.side-zh` 的 `visibility === 'hidden'`、`.side-en` 可见；`#cover-sheet` 覆盖左半（`left` 接近 0、宽度约为 notebook 一半）；组头“标为熟练”按钮可点击。
  - 点击“遮英文”反之；点击“不遮”恢复全部可见。
  - `#toggle-word` 打开后 `.group-word` 文本等于首组单词；关闭后主视图 `#notebook`、页签、toast 文本中不包含该单词。
  - 点击第一组“标为熟练”：组从待复习消失、熟练计数 +1；toast 出现“撤销”；点击撤销恢复；再次标熟练并切到熟练页签，点击“移回待复习”后回到待复习；刷新（Page.reload）后状态/偏好保留。
  - 制作闪卡：打开弹窗填入新词 `Quokka`、中文 `短尾矮袋鼠很友好`、英文 `The quokka is friendly.` 保存 → 新组出现在待复习末尾；再次用同词加重复句 → 显示重复错误且不新增；添加同词新句 → 追加到同组；删除自制句（脚本自动接受 confirm）→ 消失；删除新词最后一句 → 组消失。
  - 备份：点击导出触发下载（或直接调用导出路径验证 `Core` 生成内容）；通过备份弹窗文件输入 import 一份含自制卡与熟练标记的 JSON（确认 dialog）→ 状态替换；导入非法 JSON → 显示错误且状态不变。
  - 窄屏：设置视口 390×844 重新加载，断言 `scrollWidth` 合理（页面无意外整页横向溢出，或 notebook 内部可横向滚动）且左右两列都可见。
  - localStorage 不可用：用 `Page.addScriptToEvaluateOnNewDocument` 覆盖 `Storage.prototype.setItem` 抛 `QuotaExceededError` 后重载，断言 `#storage-banner` 可见且应用仍可点击/制作卡片（内存中），无未捕获异常。
  - 网络：启用 `Network` 域收集请求，断言除 `file://` 文档与 `data:`/`blob:` 外无 `http(s)` 请求。
- 脚本输出每项 PASS 摘要，失败退出码 1；临时浏览器目录清理。

- [ ] **Step 2: 截图检查视觉**

用同一 Chrome 无头模式截 1440×1100 和 390×844 各一张（`--screenshot` 或 CDP `Page.captureScreenshot`），查看：横线本双页、中缝、横线、遮纸、按钮层级、无文字重叠/截断；根据截图修正 CSS（优先保持两页对齐与遮纸真实遮盖）。

- [ ] **Step 3: 修复实测缺陷并重复运行**

Run: `node scripts/smoke-browser.mjs`
Run: `npm test`
Run: `npm run check`
Expected: 全部 PASS，无控制台错误，无外部请求。

- [ ] **Step 4: 更新 README 与最终提交**

README 增加“已验证环境与行为”（Chrome/Edge 无头实测通过）与备份提醒。

```bash
git add scripts/smoke-browser.mjs src README.md words-reviewer.html
git commit -m "test: verify notebook interactions in headless chrome and polish ui"
```

---

## 验收对照（实现者收尾自查）

- [ ] 7300+ 匹配笔记、真实词库导入统计写入报告；空笔记不告警；问题笔记在报告里可查。
- [ ] 双击 `words-reviewer.html`（断网）可用；DevTools Network 只有 `file://`/`blob:`/`data:`。
- [ ] 三种遮罩、显示单词开关、左右对齐、组头操作在遮罩下可点击。
- [ ] 制作闪卡（多行、同词追加、重复拒绝、删除、撤销）与熟练/移回/撤销/刷新持久化。
- [ ] 备份导出/导入、非法备份拒绝、localStorage 不可用提示。
- [ ] 隐藏单词模式下主界面和 toast 不出现单词；无未转义 HTML；无控制台错误。
