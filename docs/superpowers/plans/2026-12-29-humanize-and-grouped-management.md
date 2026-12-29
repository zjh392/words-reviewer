# 人性化增补与按词分组管理 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在现有单文件横线本上交付“管理闪卡按单词分组、默认折叠、搜索整组展开、增删改均可撤销”，并补齐滚动吸顶、进度条、跳转/随机/回到顶部、三档字号、快捷键与无障碍细节。

**Architecture:** `src/core.js` 增加 `searchGroups` 与 `prefs.fontSize`（纯函数、向后兼容旧状态/备份）；`src/app.js` 把管理列表改为基于 `Core.buildGroups/searchGroups` 的折叠词组分渲染，并加入阅读工具与快捷键；`src/template.html` / `src/styles.css` 调整结构、吸顶顶栏、进度/字号/跳转控件与高亮样式；`scripts/smoke-browser.mjs` 同步扩展为完整交互回归；最后重建 `words-reviewer.html` 并更新 README。

**Tech Stack:** Node 24 内置测试运行器与脚本；原生 HTML/CSS/JS；Chrome/Edge DevTools Protocol 无头冒烟；无第三方依赖。

**Spec:** `docs/superpowers/specs/2026-12-29-humanize-and-grouped-management-design.md`（基线：`docs/superpowers/specs/2026-12-28-words-reviewer-design.md`）

## Global Constraints

- 运行时仍是单一离线 `words-reviewer.html`：零网络、零外部资源、零服务、零 Obsidian 依赖；所有动态文本只用 `textContent` / DOM 节点。
- 不改变导入解析规则、熟练归档语义与备份主版本（`schema: words-reviewer-backup`, `version: 1`）；`prefs` 仅新增可选 `fontSize: "small" | "standard" | "large"`，默认 `"standard"`，旧备份/旧本机状态缺失该字段时静默默认，非法值回默认并告警。
- 管理列表：每个单词一个 `.card-group[data-group-key]`，默认折叠（折叠时不渲染 `.pair-row`）；组头单词只出现一次；搜索命中单词或任一例句时显示该词全部 `.pair-row`；只有混合来源组才在句对行显示 `.pair-source`。
- 计数文案固定：未搜索 `共 X 词 · Y 句`；搜索 `共 X 词 · Y 句 · 找到 M 词 / K 句`。
- 撤销互斥：表单提示（新增/编辑，`#card-form-undo`）与列表提示（删除，`#card-list-undo`）同一时间只保留最近一次；关闭弹窗清除。
- 快捷键仅在无 `<dialog open>`、焦点不在 `input/textarea/select/contenteditable`、无 Ctrl/Alt/Meta、非长按时生效：`1` 不遮、`2` 遮中文、`3` 遮英文、`W` 切换显示单词、`R` 随机一组、`/` 聚焦跳转框。
- 宽屏吸顶仅 `min-width: 1160px`；`scroll-margin-top` 在宽屏为约 `96px`，窄屏约 `12px`；390px 宽度下无整页横向溢出（大字号也不溢出）。
- 沿用现有 `package.json` 脚本：`npm test`（`node --test "tests/*.test.mjs"`）、`npm run check`、`npm run smoke`。每个任务结束提交一次 git commit；不手改 `words-reviewer.html`，仅由 `node scripts/build.mjs` 生成。

## Review Focus

1. **分组与冗余**：默认折叠时同一单词只出现一个组头且不生成句对 DOM；展开后该词全部中英句对聚在一起；搜索中文/英文/单词命中时返回整组全部句对并自动展开，清空搜索后保留用户手动展开/收起状态；混合来源才有行级来源标记。
2. **撤销状态一致性**：新增、编辑、删除的撤销分别恢复操作前完整快照；旧撤销随新操作/关闭弹窗失效；撤销后主界面计数、当前页签、搜索结果、表单/编辑态与列表同时刷新，不产生重复或孤立条目。
3. **快捷键/跳转/随机边界**：在输入框、弹窗打开、Ctrl/Alt/Meta、长按时不触发；`/` 只聚焦输入框；跳转支持跨页签、循环匹配、无结果与 Esc 清理；随机只取当前页签且请求为空时不报错；回到顶部按钮随滚动显隐。
4. **旧偏好兼容与字号布局**：旧备份/旧 localStorage 缺 `fontSize` 静默按标准；三档字号改变例句字号但不破坏左右横行对齐，390px 大字号无横向溢出；遮罩、隐藏单词、熟练流转、备份/坏备份、localStorage 不可用等既有行为不回归。
5. **ARIA 与焦点**：页签 `aria-controls="groups"` 指向唯一 `role="tabpanel"`；`#notebook` 可被跳转链接聚焦；live region 播报遮罩/显示单词/页签变化；折叠按钮 `aria-expanded`、进度条 `aria-valuenow` 正确；新增按钮不引入未转义 HTML 或单词泄漏到主视图。

---

### Task 1: 核心层 — `searchGroups` 与 `prefs.fontSize`

**Files:**
- Modify: `src/core.js`
- Modify: `tests/core.test.mjs`
- Modify: `docs/superpowers/specs/2026-12-28-words-reviewer-design.md`（仅：数据模型/偏好与备份字段说明、页面操作按钮清单中同步新增项，保持与实现一致；不重写历史设计）

**Interfaces:**
- Consumes: 现有 `Core.buildGroups(library, state)` 返回 `DisplayGroup = { key, word, proficient, sentences: [{ id, zh, en, source }] }`。
- Produces（`WordsReviewerCore` 导出）:
  - `searchGroups(groups: DisplayGroup[], query: string): DisplayGroup[]` — 移除 `listCards` 导出；查询去首尾空白并转小写，空查询返回全部组；否则返回“单词、或任一句 `zh`/`en` 包含查询”的组，且每组保留全部 `sentences`。
  - `defaultState().prefs` 变为 `{ cover: "none", showWord: false, tab: "active", fontSize: "standard" }`。
  - `normalizeStoredState` / `parseBackupText` 的 `prefs` 新增合法值校验：`small|standard|large`；字段缺失静默默认 `"standard"`（不产生 warning）；存在但非法回 `"standard"` 并追加一条中文 warning。
  - `exportBackup` 的 `prefs` 输出包含 `fontSize`。

- [ ] **Step 1: 写核心失败测试**

在 `tests/core.test.mjs`：
1. 把既有 `stateWith()` 默认 prefs 与所有 `deepEqual(..., { cover, showWord, tab })` 断言补上 `fontSize: 'standard'`；`defaultState` 断言与新字段一致；备份导出键检查保持 `prefs` 内含四项。
2. 删除 `listCards` 用例，替换为：

```js
test('searchGroups matches word, Chinese, or English and returns whole groups', () => {
  const state = stateWith({
    proficient: { zebra: NOW },
    customCards: [{ id: 'q1', word: 'Quokka', zh: '短尾矮袋鼠很友好', en: 'The quokka is friendly.', createdAt: NOW }],
  });
  const { groups } = Core.buildGroups(library, state);
  assert.deepEqual(Core.searchGroups(groups, '').map((g) => g.word), ['abandon', 'zebra', 'Quokka']);
  assert.deepEqual(Core.searchGroups(groups, '  ').map((g) => g.word), ['abandon', 'zebra', 'Quokka']);
  const byWord = Core.searchGroups(groups, 'ABANDON');
  assert.deepEqual(byWord.map((g) => g.word), ['abandon']);
  assert.deepEqual(byWord[0].sentences.map((s) => s.en), ['He abandoned it.', 'abandon hope']); // 整组全部句对
  const byZh = Core.searchGroups(groups, '放弃');
  assert.deepEqual(byZh.map((g) => g.word), ['abandon']);
  assert.equal(byZh[0].sentences.length, 2);
  const byEn = Core.searchGroups(groups, 'friendly.');
  assert.deepEqual(byEn.map((g) => g.word), ['Quokka']);
  assert.equal(byEn[0].proficient, false);
  assert.equal(Core.searchGroups(groups, 'zebra')[0].proficient, true);
  assert.deepEqual(Core.searchGroups(groups, '  nothing  '), []);
});

test('fontSize defaults, migrates silently, warns on invalid values, and round-trips in backups', () => {
  // 缺失（旧状态/旧备份）→ standard 且不因缺失产生 warning
  const legacy = stateWith({ customCards: [{ id: 'c1', word: 'Quokka', zh: '短尾矮袋鼠', en: 'quokka', createdAt: NOW }] });
  delete legacy.prefs.fontSize;
  const normalized = Core.normalizeStoredState(legacy);
  assert.equal(normalized.state.prefs.fontSize, 'standard');
  assert.deepEqual(normalized.warnings, []);

  const legacyBackup = {
    schema: 'words-reviewer-backup', version: 1, exportedAt: NOW, proficient: {}, customCards: [],
    importEdits: {}, deletedImported: [], prefs: { cover: 'none', showWord: false, tab: 'active' },
  };
  const parsed = Core.parseBackupText(JSON.stringify(legacyBackup));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.state.prefs.fontSize, 'standard');
  assert.deepEqual(parsed.warnings, []);

  const invalid = Core.normalizeStoredState({ ...Core.defaultState(), prefs: { ...Core.defaultState().prefs, fontSize: 'huge' } });
  assert.equal(invalid.state.prefs.fontSize, 'standard');
  assert.ok(invalid.warnings.some((w) => w.includes('字号')));

  for (const fontSize of ['small', 'standard', 'large']) {
    const state = stateWith({ prefs: { cover: 'zh', showWord: true, tab: 'active', fontSize } });
    const round = Core.parseBackupText(Core.exportBackup(state, NOW));
    assert.equal(round.ok, true);
    assert.deepEqual(round.state, state);
    assert.deepEqual(round.warnings, []);
  }
});
```

3. 旧备份缺少 `importEdits`/`deletedImported`/prefs 的既有用例同步检查 `fontSize` 默认且 warning 数不变；非法 prefs 用例加入 `fontSize` 合法/非法组合（如 `{ font, showWord, tab }` 中 `fontSize` 非法 → 默认 + warning）。

- [ ] **Step 2: 运行确认失败**

Run: `node --test tests/core.test.mjs`
Expected: FAIL（`searchGroups` 未定义 / prefs 形状不符）。

- [ ] **Step 3: 实现 `src/core.js` 修改**

- `DEFAULT_PREFS` 加 `fontSize: 'standard'`；新增 `FONT_SIZES = ['small', 'standard', 'large']`。
- `normalizePrefs`：`if (FONT_SIZES.includes(raw.fontSize)) prefs.fontSize = raw.fontSize; else if (raw.fontSize !== undefined) warnings.push(...中文告警...)`；字段缺失不告警。
- 实现 `searchGroups(groups, query)` 并替换导出中的 `listCards`；确保返回的组对象保留全部句对、顺序与 `groups` 一致（仅过滤不复制/裁剪句对）。
- 不改 `createCustomCard` / `updateCard` / `deleteCard` / `setProficient` 等其他逻辑。

- [ ] **Step 4: 跑核心与全量测试**

Run: `node --test tests/core.test.mjs`
Run: `npm test`
Expected: 全部 PASS（构建测试只生成临时 HTML，不依赖新运行时 DOM）。

- [ ] **Step 5: 同步基线设计说明并提交**

更新 `docs/superpowers/specs/2026-12-28-words-reviewer-design.md` 中：`state.prefs` 示例含 `fontSize`、备份字段说明、顶栏动作与阅读工具清单（指向新设计稿），不删除历史内容。然后：

```bash
git add src/core.js tests/core.test.mjs docs/superpowers/specs/2026-12-28-words-reviewer-design.md
git commit -m "feat: add grouped search and font-size preference to core"
```

---

### Task 2: 管理闪卡按词分组 + 新增/编辑撤销

**Files:**
- Modify: `src/template.html`
- Modify: `src/styles.css`
- Modify: `src/app.js`
- Modify: `scripts/smoke-browser.mjs`
- Modify: `src/core.js` 仅当需要导出已定义的 `searchGroups`（Task 1 已导出则不动）

**Interfaces:**
- Consumes: `Core.searchGroups(groups, query)`, `Core.buildGroups(library, state)`（Task 1）。
- Produces（DOM/行为约定，供 Task 3/5 与冒烟使用）:
  - 新 ID：`#card-form-feedback-text`、`#card-form-undo`（在 `#card-form-feedback` 内）、`#card-toggle-all`（“已有闪卡”标题行右侧）。
  - 列表 DOM：`article.card-group[data-group-key]`（展开加 `.is-expanded`）→ `.card-group-head` → `button.group-toggle[aria-expanded]`（内含 `.group-chevron`、`.card-word`、`.group-count`）+ `.group-pills`（`.pill` 来源与状态）+ `button.group-add`（“加一句”）；展开时其下为 `.pair-list` → `.pair-row`（正在编辑加 `.is-editing`）→ `.pair-zh`、`.pair-en`、`.pair-actions`（混合来源时先有 `.pair-source`，然后是 `button.pair-edit` 与 `button.pair-delete.btn-danger`）。
  - JS 内部状态：`expandedWordKeys: Set<string>`、`formUndoState: State | null`；函数 `searchGroupsForQuery` 直接调用 Core；`renderCardList()`、`toggleGroup(key)`、`toggleAllVisibleGroups()`、`startAddingToWord(word)`、`undoFormAction()`、`showCardNotice(message, prevState)`、`hideCardNotice()` 保持职责单一。
  - `setFormFeedback(message, undoState = null, neutral = false)`：控制文字、`#card-form-undo` 显隐、`is-neutral` 样式与 `formUndoState`；`clearFormMessages()` 同时清空 `formUndoState`。

- [ ] **Step 1: 先改冒烟脚本为分组的失败验收**

在 `scripts/smoke-browser.mjs` 中改写/新增以下检查（失败即说明实现未完成）：
1. 初始打开管理弹窗：`#card-count` 为 `共 748 词 · 1628 句`；`.card-group` 共 748 个、`.pair-row` 共 0 个；首组 `.card-word === 'abandon'`、`.group-count === '5 句'`、组头 `.pill` 为 `['导入','待复习']`；`#card-form-undo` 隐藏；`#card-toggle-all` 文本 `全部展开`。
2. 摊开/收起：点击首组 `.group-toggle` → 该组 `.is-expanded` 且有 5 个 `.pair-row`，按钮 `aria-expanded="true"`；再点收起回到 0 个 `.pair-row`。`全部展开` 后可见 `.pair-row` 共 1628 个，文本变 `全部收起`；点击后回到 0 个。
3. 加一句/新增/撤销：`加一句` 预填单词 `abandon`、聚焦 `#card-zh`、表单反馈中性提示；清空表单后新增 `Quokka / 短尾矮袋鼠很友好 / The quokka is friendly.` → 计数 `共 749 词 · 1629 句`，`.card-group[data-group-key="quokka"]` 展开且 1 个 `.pair-row`，组头 pills `['自制','待复习']`，反馈 `已加入「Quokka」· 位于待复习` 且 `#card-form-undo` 可见；点击 `#card-form-undo` → 回到 `共 748 词 · 1628 句`、无 Quokka 组、反馈 `已撤销上一步操作。`、撤销按钮隐藏；再新增一次 Quokka 继续后续流程。
4. 重复与加句：重复保存仍报错且不新增；加第二句同词多行例句 → 计数 `共 749 词 · 1630 句`，Quokka 组 2 个 `.pair-row`、组头 `['自制','待复习']`、`.group-count === '2 句'`，`.pair-en` 的 `white-space === 'pre-wrap'`。
5. 搜索：输入 `矮袋鼠` → `#card-count` 为 `共 749 词 · 1630 句 · 找到 1 词 / 2 句`、1 个 `.card-group`、2 个 `.pair-row` 全在同一组；清空搜索 → 计数无过滤、749 组，Quokka 组仍展开。搜索不区分大小写。
6. 编辑自制 + 撤销：点 Quokka `friendly` 行的 `.pair-edit` → 表单回填、`正在编辑：Quokka · 自制`；改中文保存 → 反馈 `已保存修改：「Quokka」` 且 `#card-form-undo` 可见，行内容更新；点 `#card-form-undo` → 中文恢复为 `短尾矮袋鼠很友好`，反馈 `已撤销上一步操作。`；再次改成 `短尾矮袋鼠很友好（已改）` 保存，继续。
7. 编辑导入并移组：搜索 `She abandoned hope` → 计数 `共 749 词 · 1630 句 · 找到 1 词 / 5 句`，`abandon` 组展开 5 行且组头 `['导入','待复习']`；编辑该行改为 `Aboard / 登机带来的希望 / Aboard hope` 保存 → 搜索被清空、计数 `共 749 词 · 1630 句`、`aboard` 组展开 3 行（新行在末尾）、`abandon` 组 `.group-count === '4 句'` 且无 `She abandoned hope` 行（此前搜索已把 abandon 加入展开集合，允许仍展开 4 行）；再搜 `Aboard hope` → `共 749 词 · 1630 句 · 找到 1 词 / 3 句`，aboard 组 3 行全部可见。
8. 删除导入 + 撤销：在 aboard 组删 `Aboard hope` 行并确认 → 计数 `共 749 词 · 1629 句 · 找到 0 词 / 0 句`，列表空提示；`#card-list-notice` 可见、`#card-list-undo` 可见；点撤销 → 查询仍为 `Aboard hope`，计数回到 `共 749 词 · 1630 句 · 找到 1 词 / 3 句`。
9. 删除自制两行与整组：搜索 `Quokka` → `共 749 词 · 1630 句 · 找到 1 词 / 2 句`；删除 `It looks happy.` 行 → `... 1 词 / 1 句`、列表提示撤销；撤销恢复 2 行；再删两行 → 最终 `共 748 词 · 1628 句 · 找到 0 词 / 0 句`；清空搜索 → `共 748 词 · 1628 句`、无 Quokka 组；关闭弹窗后主界面组数/aboard 3 行/abandon 4 行/Quokka 不存在等原断言保留。
10. 刷新持久化：`showWord=true`、`cover='none'`、活动计数 748/1628，aboard 仍 3 行；localStorage 中 `customCards` 为空、`deletedImported` 为空、`importEdits` 含移至 aboard 的条目。
11. 备份导出 prefs 断言更新为 `{ cover: 'none', showWord: true, tab: 'active', fontSize: 'standard' }`；导入备份 prefs 改为 `{ cover: 'zh', showWord: true, tab: 'active', fontSize: 'large' }` 并断言 `savedAfterBackup.prefs`、`#notebook[data-font-size="large"]`；localStorage 不可用重载后 `cover='zh'`、`showWord=true`、`data-font-size='large'`、active 748/1626、proficient 1/3。
12. 报告、隐藏单词、遮罩、窄屏既有测试保持通过（窄屏测试末尾当前会关闭遮罩并把 showWord 置 false；字号大时后续 Task 3 再补大字号窄屏溢出断言）。

- [ ] **Step 2: 运行冒烟确认新断言失败**

Run: `node scripts/smoke-browser.mjs`
Expected: 分组相关断言 FAIL（仍为平铺 `.card-item`、旧计数文案），且脚本无语法错误。

- [ ] **Step 3: 更新模板与样式**

`src/template.html`：
- 表单反馈改为：

```html
<div id="card-form-feedback" class="form-feedback" role="status" hidden>
  <span id="card-form-feedback-text"></span>
  <button type="button" id="card-form-undo" class="inline-undo" hidden>撤销</button>
</div>
```

- “已有闪卡”标题行增加 `<button type="button" id="card-toggle-all" class="btn btn-small btn-quiet">全部展开</button>`（与 `#card-count` 同处）。
- `#card-list` 保留，新的分组 DOM 由 `app.js` 创建。

`src/styles.css`：
- 移除/替换旧 `.card-item`、`.card-item-top`、`.card-actions` 平铺样式为词组分样式：`.card-group`、`.card-group-head`、`.group-toggle`（去边框、纸面按钮、flex、`aria-expanded` 旋转箭头或字符 `.group-chevron`）、`.group-count`、`.group-pills`、`.group-add`、`.pair-list`、`.pair-row`（grid：中文列 / 英文列 / 操作列；行内边距 9px 10px；纸色底；`border-top` 细分隔）、`.pair-zh`（楷体 16px）、`.pair-en`（Georgia 15px）、`.pair-actions`、`.pair-source`、`.pair-row.is-editing`（强调左边框或背景）、`.card-group.is-expanded`。
- `.form-feedback` 为 flex 容器（文字可换行、`.inline-undo` 右对齐小号下划线/描边按钮）；窄屏 `.pair-row` 可改为两列或保持三列但减小间距，保证 390px 无横向溢出。
- 保留 `btn-small`、`pill`、`pill-import`、`pill-custom`、`pill-status`、`pill-proficient` 等既有视觉。

- [ ] **Step 4: 实现 `src/app.js` 分组列表与撤销**

- 新增内部状态：`const expandedWordKeys = new Set(); let formUndoState = null;`。
- `openCardDialog` 与 `cardDialog close` 事件：清空 `expandedWordKeys`（重新打开默认全折叠）并清除 `formUndoState`、删除提示条；`resetCardForm` 本身不清展开集合（供取消编辑/清空表单复用）。
- `renderCardList()`：
  - `groups = Core.buildGroups(library, state).groups`；`query = dom.cardSearch.value`；`matched = Core.searchGroups(groups, query)`；总词数/句数与匹配词数/句数按固定文案输出到 `#card-count`。
  - `#card-search-clear.hidden = query.trim().length === 0`；`#card-toggle-all` 文案/禁用按“当前显示组是否全部已展开”计算（可见组为空时禁用）。
  - 空列表显示既有 `.empty-list` 文案（有查询用“没有找到匹配的单词或例句。换个关键词试试。”）。
  - 逐组创建 DOM：`data-group-key`；`expanded = expandedWordKeys.has(group.key)`；组头 pills 按 `hasImport/hasCustom` + `group.proficient` 生成；`group-toggle` 点击调用 `toggleGroup(group.key)` 并保持不变；`group-add` 点击调用 `startAddingToWord(group.word)`；展开时逐句创建 `.pair-row`（编辑中高亮；`mixed = hasImport && hasCustom` 才加 `.pair-source`），编辑按钮调用 `startEditing(card)`（card 含 `{source,id,word,groupKey,zh,en}`），删除按钮调用 `handleDeleteCard(card)`。
- `cardSearch` 的 `input` 监听：隐藏删除提示条；若 `value.trim()` 非空，先把 `Core.searchGroups(currentGroups, value)` 的所有 key 加入 `expandedWordKeys`，再 `renderCardList()`；清空搜索不主动折叠。
- `toggleGroup(key)`：翻转 Set → `renderCardList()` → 按 `data-group-key` 找新 `.group-toggle` 并 `focus()`（键盘/读屏焦点不丢）。
- `toggleAllVisibleGroups()`：按当前查询得到 visible groups；若全部展开则从 Set 删除全部 visible keys，否则全部加入；`renderCardList()`。
- `startAddingToWord(word)`：清消息与删除提示、重置编辑态与字段，`cardWord.value = word`，`setFormFeedback(\`已为「${word}」预填单词，请填写中英文例句。\`, null, true)`，`renderCardList()`，聚焦 `#card-zh`。
- `startEditing(card)`：`expandedWordKeys.add(card.groupKey)` 后再 `renderCardList()`；其余回填与 `cardEditBadge` 逻辑保持，改用 `setFormFeedback` 新签名。
- `setFormFeedback(message, undoState = null, neutral = false)`：写入 `#card-form-feedback-text`、`formUndoState = undoState`、`#card-form-undo.hidden = !undoState`、按 `neutral` 切换 `.is-neutral`；错误/反馈的显隐互斥保持。`clearFormMessages()` 清空两者及 `formUndoState`。
- `handleCardSubmit`：
  - 开头 `clearFormMessages(); hideCardNotice();`；失败逻辑不变（焦点定位、错误提示）。
  - 成功前 `previous = cloneState(state)`；成功后保存状态、重置编辑/字段、`dom.cardSearch.value = ''`、`expandedWordKeys.add(Core.wordKey(result.card.word))`、`renderApp()`、`renderCardList()`，按新增/编辑生成成功文案并 `setFormFeedback(message, previous)`，聚焦 `#card-word`。
- `undoFormAction()`：若 `formUndoState`：`state = formUndoState; persist(); resetEditingUI(); clearCardFields(); dom.cardSearch.value=''; expandedWordKeys.clear()? 不强制清空（撤销新增时旧 key 已无组，留着无害）；renderApp(); renderCardList(); clearFormMessages(); setFormFeedback('已撤销上一步操作。', null, true); dom.cardWord.focus();`
- `handleDeleteCard(card)`：开头 `clearFormMessages()` 同时清旧撤销；确认后 snapshot `previous`，删除、刷新；若删的是当前编辑卡片则退出编辑态；`showCardNotice('已删除这条例句。', previous)`；聚焦 `#card-search`。`undoCardDelete()` 恢复后**保留当前搜索词**（若删除使结果变空，恢复后仍按原查询重新命中）并刷新，必要时把恢复的组加入 `expandedWordKeys`（删除前组必展开，保留 key 即可），`setFormFeedback('已撤销删除。', null, true)`，聚焦 `#card-search`。
- 脚本中所有 `setFormFeedback` 调用点按新签名调整，不保留旧的无撤销行为。

- [ ] **Step 5: 运行冒烟与单测并修正**

Run: `node scripts/build.mjs`
Run: `node scripts/smoke-browser.mjs`
Run: `npm test`
Expected: 全部 PASS；重点检查分组折叠、搜索整组展开、加一句、新增/编辑/删除撤销、混合来源标记。

- [ ] **Step 6: 提交**

```bash
git add src/template.html src/styles.css src/app.js scripts/smoke-browser.mjs
git commit -m "feat: group flashcard management by word with grouped search and undo"
```

---

### Task 3: 人性化阅读工具 — 吸顶、进度、跳转/随机/回到顶部、字号、快捷键、无障碍

**Files:**
- Modify: `src/template.html`
- Modify: `src/styles.css`
- Modify: `src/app.js`
- Modify: `scripts/smoke-browser.mjs`

**Interfaces:**
- Consumes: Task 1 `prefs.fontSize`、`Core.searchGroups`；Task 2 的页签切换/管理弹窗/提示条行为。
- Produces（DOM/行为约定）:
  - 结构：`nav#tabs` 内 `.tab-list[role="tablist"]`（两个 `role="tab"` 按钮，`aria-controls="groups"`）+ `.review-tools`；`#groups` 为唯一 `role="tabpanel"`；`#notebook` 加 `tabindex="-1"`。
  - 新 ID：`#jump-word`、`#jump-status`、`#btn-random`、`#progress-bar`（`role="progressbar"`）、`#progress-label`、`#progress-fill`、`#font-dec`、`#font-inc`、`#font-level`、`#btn-top`、`#sr-status`（`.sr-only`, `role="status"`, `aria-live="polite"`）、`#shortcut-hint`（页脚提示）。
  - 移除 `#tabs-note`；`#notebook` 加 `data-font-size="small|standard|large"`。
  - `#jump-word` Enter 行为、`#btn-random`、`#btn-top`、字号按钮、快捷键行为按设计稿 2.2。
  - JS 内部：`renderedGroupNodes: Map<string, HTMLElement>`、`lastRandomKey`、高亮定时器、跳转状态（query/index/matches）、`announce(text)`、`setFontSize(level)`、`jumpToGroup(group)`、`handleJumpEnter()`、`randomGroup()`、`scrollToTop()`、`updateScrollUi()`、`onGlobalKeydown(event)`。

- [ ] **Step 1: 在冒烟脚本加入新失败测试**

在 `scripts/smoke-browser.mjs` 里新增/调整以下 record 用例（建议放在“localStorage 不可用”之后、“窄屏”之前；此时状态为备份导入后的 `cover='zh', showWord=true, fontSize='large', active=748/1626, proficient aboard 1/3`，如中间测试改变了状态需在用例开头通过 UI 明确设定）：
1. **进度与 ARIA**：`#progress-label` 文本 `已熟练 1 / 749 词 · 0%`（或按实际四舍五入断言百分比）；`#progress-bar` 的 `aria-valuenow` 等于实际百分比；`#tab-active`/`#tab-proficient` 的 `aria-controls === 'groups'`；`#groups` 存在 `role=tabpanel` 且 `aria-labelledby` 随页签切换；`#notebook` 具有 `tabindex="-1"`；跳转链接点击后 `document.activeElement.id === 'notebook'`（可用 `.focus()` 或键盘；至少断言 tabindex 与 focus() 后 activeElement 为 notebook）。
2. **字号三档**：打开状态为 `fontSize='large'`、`data-font-size='large'`、`#font-level` 文本 `大`、`#font-inc.disabled === true`；`.side-zh` 计算字号 `22px`、`.side-en` `21px`。点 `#font-dec` → `standard`、`标准`、19px/18.5px、两按钮均可用；再点 `#font-dec` → `small`、`小`、17px/16.5px、`#font-dec.disabled === true`；点 `#font-inc` 回 `standard`；刷新后仍为 `standard`；再切回 `large` 供后续备份/移动断言（或按用例自行设定并恢复）。`#toggle-word`/其他偏好不受影响。
3. **遮罩/页签 live 播报**：点击 `不遮`、`遮中文`、`遮英文`，`#sr-status` 分别出现包含“取消遮罩”“遮住中文”“遮住英文”的文本；点 `#toggle-word` 出现“显示单词/隐藏单词”确认；切换 `熟练`/`待复习` 出现对应页签播报；`aria-live` 属性存在。
4. **快捷键**：焦点在 body 时按 `2` → `data-cover="zh"`；`3` → `en`；`1` → `none`；`w` 切换 `data-show-word` 并可再切回；`r` 会滚动并出现 `.word-group.is-target`；`/` 使 `document.activeElement.id === 'jump-word'`；此时在跳转框里输入 `1` 不会切换遮罩；打开管理弹窗后在 `#card-word` 输入 `w` 不切换 `data-show-word`，在弹窗内按 `2` 也不切遮罩；关闭弹窗后恢复。用 CDP `Input.dispatchKeyEvent`（keyDown/keyUp，带 `key`/`code`/`text`）触发真实键盘事件。
5. **跳转**：在 `#jump-word` 输入 `abandon` 回车 → 自动切到 `待复习`、状态栏 `第 1 / n 个匹配：abandon`（或实际匹配数）、目标组滚动进视口且带 `is-target`（约 2 秒后消失）；再次回车循环到下一个匹配（文本索引 +1，必要时循环回 1）；输入 `He wass already aboard` 回车 → 自动切到 `熟练` 并命中 `aboard` 组；输入不存在串 `zzzz-not-found` 回车 → 状态栏“没有找到匹配的单词或例句”且页签/滚动不变；按 Escape 清空输入与状态栏。每次跳转后可先滚回顶部再测下一个，避免元素不在视口。
6. **随机与回到顶部**：切到 `待复习`，点击 `#btn-random` → 某个组获得 `is-target` 且页签仍为待复习；连点两次不与上次同一组（组数>1）；切到 `熟练` 点 `随机一组` → 唯一组 `aboard` 获高亮；`待复习` 清空场景不易构造可跳过（单测覆盖空组返回）。滚到 900px 后 `#btn-top.hidden === false`；点击 → 轮询 `scrollY < 5` 且 `#btn-top.hidden === true`。宽屏 1440 下滚到 400px：`.topbar.is-stuck` 存在、`#cover-group` 可见且可点（真实 click 切遮罩）；滚回顶部类移除。
7. **隐藏单词不泄露回归**：新控件文本（跳转状态为空、进度、页签、按钮 label）在 `showWord=false` 时不含单词；随机/跳转是用户主动操作，其高亮/状态允许显示匹配单词（状态栏仅输入后出现）。
8. **窄屏 390×844（含大字号）**：用例开始把 `fontSize` 设为 `large`、`cover='none'`、`showWord=false`，设置视口并重载；断言 `scrollWidth <= 391`、顶部工具（含字号、页签、跳转框、随机按钮、进度）和 `.action-group .btn` 都落在视口内；`.side-zh/.side-en` 字号为大档窄屏值且左右并排；点击 `遮英文` 后遮纸仍为半页并在遮纸上层可点 `标为熟练`；`#btn-top` 在窄屏滚动后可见且不遮挡操作；截 `mobile-*.png`。完成后恢复 `cover='none'`（字号可保留大档，不必重置给后续测试）。

- [ ] **Step 2: 运行确认新用例失败**

Run: `node scripts/build.mjs`
Run: `node scripts/smoke-browser.mjs`
Expected: 新控件/行为断言 FAIL；旧 24 项（已按 Task 2 更新）应仍通过。

- [ ] **Step 3: 更新模板结构**

按 Interfaces 改写 `src/template.html`：
- 顶栏：`#cover-group` 按钮 title 加 `(1)/(2)/(3)`；`#toggle-word` 后包 `.reading-controls`，内含字号控件（`A−` / `#font-level` / `A+`）；动作按钮组不变；`#btn-create` 等保持 ID。`#toggle-word` 加 `aria-keyshortcuts="W"`、title；页签按钮加 `aria-keyshortcuts` 不必，遮罩按钮加 `aria-keyshortcuts="1|2|3"`。
- 页签/工具行：

```html
<nav class="tabs" id="tabs" aria-label="分组与阅读工具">
  <div class="tab-list" role="tablist" aria-label="分组">
    <button ... id="tab-active" role="tab" aria-selected="true" aria-controls="groups" ...>...</button>
    <button ... id="tab-proficient" role="tab" aria-selected="false" aria-controls="groups" ...>...</button>
  </div>
  <div class="review-tools">
    <div class="jump-box">
      <label class="sr-only" for="jump-word">跳到单词或例句</label>
      <input id="jump-word" type="search" placeholder="跳到单词或例句…  /" autocomplete="off" spellcheck="false" aria-controls="jump-status" aria-keyshortcuts="/">
      <span id="jump-status" class="jump-status" role="status" aria-live="polite" hidden></span>
    </div>
    <button type="button" id="btn-random" class="tool-btn" title="随机翻到当前页签的一组 (R)" aria-keyshortcuts="R">随机一组</button>
    <div class="progress" id="progress-box">
      <span class="progress-label" id="progress-label">已熟练 0 / 0 词 · 0%</span>
      <div class="progress-track" id="progress-bar" role="progressbar" aria-label="熟练进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><span class="progress-fill" id="progress-fill"></span></div>
    </div>
  </div>
</nav>
```

- 去掉 `#tabs-note`；`<div id="groups" class="groups" role="tabpanel" aria-labelledby="tab-active">`；`#notebook` 加 `tabindex="-1"`。
- 在 `.desk` 内（footer 前后均可）加 `#sr-status`（sr-only）与 `#btn-top`（`button`，hidden，`aria-label="回到顶部"`，文本 `↑` 或 `↑ 顶部`）；页脚增加 `<span id="shortcut-hint" class="shortcut-hint">快捷键 1/2/3 遮罩 · W 单词 · R 随机 · / 跳转</span>`（窄屏隐藏）。

- [ ] **Step 4: 更新样式**

`src/styles.css` 按设计稿实现：
- `.topbar` 默认不变；`@media (min-width: 1160px)` 下 sticky 顶部（`position: sticky; top: 0; z-index: 60; padding: 10px 16px; margin: 0 -16px; border-bottom: 1px solid transparent; transition...`），`.topbar.is-stuck` 深色半透明玻璃底 + 阴影；该断点下 `.word-group { scroll-margin-top: 96px; }`，否则 `scroll-margin-top: 12px`。
- `.tabs` 改为可换行容器；`.tab-list` 保留旧 `align-items:flex-end` 行为；`.review-tools` 右对齐并垂直居中；`.jump-box` 相对定位、输入深色半透明胶囊（或圆角矩形）与浅色文字、`.jump-status` 绝对定位在输入框下方、纸张底色小浮层、`z-index` 高于 notebook、不占布局；`.tool-btn` 沿用顶栏按钮风格；`.progress` 宽约 200px，细轨道 + 金色渐变填充 `#progress-fill`，宽度过渡；移动端 `.tab-list` 占满一行，`.review-tools` 换行，`.jump-box` 自适应，`.progress` 单独一行。
- 字号变量：`.notebook { --zh-size: 19px; --en-size: 18.5px; }`，`[data-font-size="small"] { --zh-size: 17px; --en-size: 16.5px; }`，`large { 22px/21px }`；`.cell.side-zh/en { font-size: var(--zh-size/--en-size); }`；≤720px 标准 `16px/15px`、小 `14.5px/13.5px`、大 `18.5px/17.5px`。移除 `.cell` 上写死的字号覆盖。
- `.font-control` 胶囊组（`A−`、当前档位、`A+` 小按钮，禁用态低对比）；`.reading-controls` 让开关和字号控件在工具栏内可换行。
- `.word-group.is-target`：纸面暖色高亮/左缘强调 + 细描边或动画（2 秒左右）；`@media (prefers-reduced-motion: reduce)` 下不做动画。
- `#btn-top`：`position: fixed; right: 26px; bottom: 26px; z-index: 80;` 圆形或胶囊纸色按钮、阴影；≤720px `right: 12px; bottom: 84px;` 避开 toast。
- `#notebook:focus-visible` 可见轮廓；`.shortcut-hint` 居中淡色，`@media (max-width: 1040px) { .shortcut-hint { display: none; } }`；旧 `.tabs-note` 样式可删除。
- 窄屏 `.tabs` 原 `flex:1` 规则迁移到 `.tab-list .tab`，避免影响 `.review-tools`。

- [ ] **Step 5: 实现 `src/app.js` 新行为**

- DOM 引用：更新/新增 `tabList`（如需）、`jumpWord`, `jumpStatus`, `btnRandom`, `progressBar`, `progressLabel`, `progressFill`, `fontDec`, `fontInc`, `fontLevel`, `btnTop`, `srStatus`；删除 `tabsNote` 引用。
- `renderApp()`：
  - 进度：`totalWords = grouped.groups.length`，`profWords = grouped.counts.proficientWords`，`percent = totalWords ? Math.round(profWords / totalWords * 100) : 0`；更新 label、fill.style.width、`aria-valuenow`。
  - 字号：`dom.notebook.dataset.fontSize = state.prefs.fontSize`；`fontLevel.textContent = FONT_LABELS[size]`；`fontDec.disabled = size === 'small'`；`fontInc.disabled = size === 'large'`。
  - 渲染组时清空并填充 `renderedGroupNodes`（`renderedGroupNodes.clear()`；每组 append 前 `renderedGroupNodes.set(group.key, groupEl)`）；空状态后 Map 为空。
  - 清空/重置跳转高亮定时器的目标引用如渲染销毁旧节点：`highlightedKey` 若节点被重建，必要时重加 class？简化：渲染后 `highlightedKey=null`（跳转总是先切页签/渲染再高亮）。
- `updatePref(key, value, { silent = false } = {})`：现有逻辑 + 对 `cover/showWord/tab/fontSize` 做对应 `announce`（silent 用于跳转内部切页签）；`fontSize` 也可播报“字号已切换为标准/大/小”。`announce(text)` 通过 `#sr-status` 清空后延时/微任务写入，确保重复文本也能被读屏识别。
- 字号按钮：`setFontSizeBy(delta)` 按 `['small','standard','large']` 移动并 `updatePref('fontSize', next)`；`#font-level` 文本映射 `{small:'小', standard:'标准', large:'大'}`；`#font-inc/#font-dec` title/aria-label 清晰（如“放大字号”“缩小字号”）。
- 跳转：
  - `handleJumpEnter()`：读取 trim 值；空则清理；计算 `matches = Core.searchGroups(Core.buildGroups(library, state).groups, query)`；若 query 与上次 `jumpQuery` 相同则 `jumpIndex = (jumpIndex + 1) % matches.length`（若 matches 长度变化仍用取模），否则 `jumpQuery = query; jumpIndex = 0;`；无匹配：`setJumpStatus('没有找到匹配的单词或例句')`、保留输入；有匹配：`setJumpStatus(\`第 ${jumpIndex + 1} / ${matches.length} 个匹配：${group.word}\`)` 并 `jumpToGroup(group)`。
  - `jumpToGroup(group)`：确保 `state.prefs.tab` 与 `group.proficient` 匹配（不同则 clone state 改 tab、`persist()`、`renderApp()`，但不要调用会额外播报的 `updatePref`；保留 `jumpStatus` DOM 不被 renderApp 影响，因为它在 tabs 工具栏不在 groups 内——重绘 `renderApp` 只更新 groups/文本，不删除 jumpStatus 元素）；取 `node = renderedGroupNodes.get(group.key)`；给 node 加 `.is-target`（先移除旧高亮）；`node.scrollIntoView({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'start' })`；定时 2200ms 移除 `.is-target`；更新 `updateScrollUi()`。
  - `jumpWord` 事件：`input` → 重置 `jumpQuery=''`, `jumpIndex=0`，隐藏/清空 status；`keydown` Enter → preventDefault + `handleJumpEnter()`；Escape → preventDefault，清空 value、`jumpQuery=''`、隐藏 status；若已经为空则 `blur()`；`blur` 延时 120ms 后若焦点不在输入框则隐藏 status（保留 value 以便再次聚焦/点击，可不保留 matches；再聚焦按 Enter 会重新计算）。`#jump-status` 隐藏时用 `hidden` 属性，避免空浮层。
  - `setJumpStatus(text)`：`textContent = text; hidden = !text`。
  - `clearJumpUi({ clearInput = true } = {})`：清空状态、索引与输入（随机/跳转外部调用时用）。
- 随机：`randomGroup()`：`const grouped = Core.buildGroups(library, state); const list = state.prefs.tab === 'active' ? grouped.active : grouped.proficient;` 为空 → `showToast('这个页签还没有单词，先切换页签或制作一张闪卡吧。', null)`；否则随机取索引，若 `list.length > 1 && candidate.key === lastRandomKey` 则取下一个；记录 `lastRandomKey`；清空跳转输入/状态；`jumpToGroup(candidate)`（不切换页签）。
- 回到顶部/滚动：`updateScrollUi()`：`const y = window.scrollY || document.documentElement.scrollTop || 0; dom.btnTop.hidden = y < 600; dom.topbar.classList.toggle('is-stuck', y > 16);`（topbar 元素需加入 dom 引用）。`window.addEventListener('scroll', onScrollPassive, { passive: true })` 用 rAF 或直接调用；init、renderApp 后调用一次。`#btn-top` click → `window.scrollTo({ top: 0, behavior: reducedMotion ? 'auto' : 'smooth' })`；平滑滚动后由 scroll 事件隐藏按钮。
- 全局快捷键 `onGlobalKeydown(event)`：过滤 `event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey`；`document.querySelector('dialog[open]')` → return；`isEditableTarget(event.target)` → return；按 `event.key.toLowerCase()`：`'1'/'2'/'3'` → `updatePref('cover', ...)`；`'w'` → `updatePref('showWord', !state.prefs.showWord)`；`'r'` → `event.preventDefault(); randomGroup()`；`'/'` → `event.preventDefault(); dom.jumpWord.focus(); dom.jumpWord.select();`。`document.addEventListener('keydown', onGlobalKeydown)`。
- `wireEvents()` 增加字号、随机、回到顶部、跳转输入、滚动监听、document 快捷键；确保表单/搜索输入等现有监听不变。
- 初始/切换页签时跳转高亮清理：`updatePref('tab', ...)` 后 `clearJumpUi` 不必清空输入但需清空 status/索引（避免旧匹配索引跨页签状态）；简单在 updatePref('tab') 后重置 `jumpQuery=''`、`jumpIndex=0`、`setJumpStatus('')`（不清输入值，或清空均可；设计稿要求 Esc 清理，用户主动切页签时隐藏旧状态即可）。

- [ ] **Step 6: 构建并运行全部验证**

Run: `node scripts/build.mjs`
Run: `npm test`
Run: `npm run check`
Run: `node scripts/smoke-browser.mjs --screenshots shots`
Expected: 全部 PASS，无控制台错误/外部请求；人工查看截图确认吸顶、工具行、进度、跳转浮层、字号、弹窗分组与窄屏布局无重叠。

- [ ] **Step 7: 提交**

```bash
git add src/template.html src/styles.css src/app.js scripts/smoke-browser.mjs
git commit -m "feat: add sticky review bar, progress, word jump, font sizes and shortcuts"
```

---

### Task 4: 文档、产物同步与最终验证

**Files:**
- Modify: `README.md`
- Regenerate: `words-reviewer.html`（仅 `node scripts/build.mjs`）
- Modify: `scripts/check-build.mjs`（如需要对新产物做最小断言，如包含 `jump-word`/`card-group` 相关脚本存在性不必断言源码文本，保持行为测试在 smoke）
- Modify: `package.json`（仅当新增脚本命令，如无需改动则不动）

- [ ] **Step 1: 更新 README**

- “制作、管理闪卡（增删查改）”：改为按词分组、默认折叠、全部展开/收起、`加一句`、搜索整组展开、混合来源才标行级来源、新增/编辑/删除均可撤销与撤销互斥；计数文案更新。
- 新增“阅读辅助”小节：吸顶顶栏（≥1160px）、熟练进度、跳转回车循环/Esc、随机一组、回到顶部、字号三档、快捷键表（`1/2/3/W/R//` 与输入/弹窗禁用条件）、输入校验与持久化说明。
- 更新“已验证环境与行为”：测试数量、冒烟项数、Chrome/Edge 结果、截图检查结果；备份字段说明包含 `fontSize`，旧备份自动按“标准”读取。
- 更新已知边界/遗留说明：仍不做虚拟滚动/拖拽排序；如本轮未处理任何遗留（可保留与原 README 一致的边界说明，不重复内部 Minor 列表）。

- [ ] **Step 2: 重建正式产物并全量校验**

Run: `node scripts/build.mjs`
Run: `npm test`
Run: `npm run check`
Run: `npm run smoke`
Run（Edge）: `$env:CHROME_PATH='C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'; node scripts/smoke-browser.mjs --screenshots shots-edge`
Expected: 全部 PASS；`words-reviewer.html` 的生成时间更新为本次日期；Chrome 与 Edge 冒烟均通过；截图核查桌面初始/滚动吸顶/跳转浮层/管理分组展开/三档字号/390px 窄屏大字号。

- [ ] **Step 3: 提交**

```bash
git add README.md words-reviewer.html docs/superpowers/specs docs/superpowers/plans
git commit -m "docs: update readme and rebuild notebook for humane UX release"
```

---

## Addendum（用户追加：手机适配与 GitHub Pages 托管）

设计依据：`docs/superpowers/specs/2026-12-29-mobile-and-github-pages-design.md`。以下 Task 5/6 接在 Task 1–4 之后执行；Task 2/3 的日志/进度等桌面行为不变。

### Task 5: 手机“竖排本”、触控与全屏弹窗

**Files:** `src/template.html`、`src/styles.css`、`src/app.js`、`scripts/smoke-browser.mjs`

- [ ] 模板/渲染：`renderGroup` 的每个 `.cell` 内包 `<span class="cell-text">`；按当前遮罩给被遮一侧的 `.cell` 设置 `aria-hidden="true"`（桌面 `visibility: hidden` 与手机遮片都生效）；桌面 `visibility` 规则不变。
- [ ] 样式（`@media (max-width: 720px)` 重写为竖排本）：
  - `#cover-sheet { display: none !important; }`；`.notebook` 去掉双页中缝/整页横线，改为单页暖纸底；`.word-group` 组头触控高度约 42px、`.group-action` 最小高度 36px。
  - `.sentence-row` 为全宽横线小卡（`flex-direction: column`、纸底、横线、圆角、轻阴影、左右 10px 外边距）；`.cell` 全宽、`min-height: 0`、`line-height: 30px`、水平 padding 后左右不再分栏；中文标准 `18px` / 英文标准 `16.5px` 基准，小档 `16px/14.5px`、大档 `20.5px/19px`，沿用 `--zh-size/--en-size` 或移动断点内覆盖。
  - 遮罩：手机不再隐藏整个 cell（保持遮片高度可绘），改为 `.notebook[data-cover="zh"] .side-zh, .notebook[data-cover="en"] .side-en { visibility: visible; background-color: var(--cover); background-image: <斜纹>; box-shadow: inset ...; border-radius: 7px; }` 且对应 `.cell-text { visibility: hidden; }`；未被遮一侧正常显示。
  - 触控：顶栏/页签/字号/工具/随机按钮/弹窗主要按钮 `/` 管理列表按钮在手机上最小高度 40–44px；输入框/textarea/搜索框 `font-size: 16px`；图标按钮 42px。
  - 弹窗：≤720px 时 `dialog.sheet-dialog/report/backup` 宽高 `100vw / 100dvh`、margin 0、圆角 0；`.dialog-card` 高度 `100dvh`、`max-height: 100dvh`；`.dialog-head` / `.dialog-foot` 固定不滚，`.dialog-body` 独立滚动；头部/底部加 `env(safe-area-inset-*)`；操作按钮不挤出屏幕。
  - 阅读工具行/顶栏在手机换行后全部位于视口内；`#btn-top` 在手机上 `bottom: calc(76px + env(safe-area-inset-bottom)); right: 12px;`。
- [ ] 冒烟测试调整（先改测试，确认失败，再实现）：
  - 用 390×844 与 360×780 两档检查：无横向溢出；顶栏所有按钮、页签、字号、跳转框、随机、进度均在视口内；首个 `.sentence-row` 的 `.side-zh` 顶部在上、`.side-en` 顶部在下（竖排），两者宽度均 ≥ 300px（360 档 ≥ 280px）；标准/大档字号分别生效。
  - 遮罩（手机）：点击“遮英文”→ `.side-en .cell-text` computed `visibility === 'hidden'`、`.side-en` 的 `aria-hidden === 'true'`、背景不是透明且高度不变（保留占位）；`.side-zh .cell-text` 可见；`#cover-sheet` computed display `none`；组头按钮真实点击/`elementFromPoint` 仍可操作。切“不遮”后 `.cell-text` 恢复可见、`aria-hidden` 移除。
  - 手机弹窗：打开管理弹窗，dialog 宽度/高度覆盖视口（±2px）；关闭按钮、搜索框、主要按钮高度 ≥ 40px；搜索 → 命中组展开 → 编辑/删除按钮可点；无横向溢出；备份弹窗同样全屏且“导出备份/导入备份/关闭”可点；关闭后回到主界面。
  - 手机截图：`mobile-uncovered.png`、`mobile-covered-en.png`、`mobile-dialog.png` 人工查看竖排小卡、遮片、顶栏换行与全屏弹窗。
  - 桌面 1440px 原双页/整页遮纸/既有测试全部保持通过（只在手机断点覆盖样式；模板加 `cell-text` 不改变桌面文本可见性）。
- [ ] 构建、Chrome/Edge 冒烟通过后提交：`git add ... && git commit -m "feat: add stacked mobile notebook layout and full-screen dialogs"`。

### Task 6: GitHub 仓库与 GitHub Pages 发布（需用户确认公开仓库后执行）

**Files:** 新增 `.github/workflows/pages.yml`，更新 `README.md` 顶部“在线使用”，不提交任何本地库或密钥。

- [ ] 写 `.github/workflows/pages.yml`：`on: push (branches: [main]) + workflow_dispatch`；`permissions: contents: read, pages: write, id-token: write`；`concurrency: { group: pages, cancel-in-progress: true }`；`build`：checkout@v4 → setup-node@v4（node-version 24）→ `npm test` → `npm run check` → `mkdir -p _site && cp words-reviewer.html _site/index.html` → configure-pages@v5 → upload-pages-artifact@v3（path `_site`）；`deploy`：deploy-pages@v4，environment `github-pages`，输出 URL。
- [ ] 本地最终测试（先 Chrome，再 `CHROME_PATH` 指向 Edge）通过；README 顶部加 `在线使用：https://zjh392.github.io/words-reviewer/` 与离线单文件说明，更新功能/手机适配/快捷键/测试数量；提交所有改动与重建后的 `words-reviewer.html`。
- [ ] 合并并发布：确认工作区干净 → `git switch main` → `git merge --ff-only feature/words-reviewer` → `npm test && npm run check` → `gh repo create zjh392/words-reviewer --public --description "..." --source=. --remote=origin --push`（或先 `gh repo create` 再 `git push -u origin main`）。
- [ ] 启用 Pages：`gh api -X POST repos/zjh392/words-reviewer/pages -f build_type=workflow`（已存在则 `PUT` 更新）；若 API 不支持 workflow 类型，回退为把 `_site/index.html` 推到 `gh-pages` 分支并用 API 设 Pages 源为 `gh-pages:/`。
- [ ] 等待并验证：`gh run list --repo zjh392/words-reviewer --limit 5` / `gh run watch` 直到 Pages workflow 成功；请求 `https://zjh392.github.io/words-reviewer/` 返回 200，HTML 含“例句横线本”和内嵌词库统计；把实际 URL、仓库 URL、workflow 结果写入最终汇报。
- [ ] 不强制推送、不提交凭据、不把 `D:\Obisidian date\note` 原文件加入仓库；隐私检查：仓库中不含绝对库路径、`.obsidian` 配置、浏览器进度数据。

## 验收对照

- [ ] 管理弹窗默认折叠，每个单词只有一组头；展开后该词全部句对集中；混合来源才标行级来源；`加一句` 预填单词。
- [ ] 搜索中文/英文/单词命中整组展开，计数 `找到 M 词 / K 句` 正确；清空搜索保留展开；全部展开/收起有效。
- [ ] 新增/编辑/删除都能撤销且互斥；撤销后主界面、计数、搜索、表单/编辑态同步。
- [ ] 顶栏宽屏吸顶、进度条更新、跳转循环与跨页签、随机当前页签、回到顶部、三档字号持久化、快捷键及输入/弹窗屏蔽。
- [ ] ARIA 页签/面板/notebook 焦点/live region/折叠/进度条属性正确；隐藏单词不泄露；旧备份无 `fontSize` 静默兼容。
- [ ] `npm test`、`npm run check`、Chrome/Edge `npm run smoke` 全绿；390px 大字号无横向溢出；产物已重建并提交。
- [ ] 手机 360/390 竖排小卡、遮片不可见/占位/aria-hidden、全屏弹窗、触控尺寸达标；桌面 1440 双页不变。
- [ ] GitHub 公开仓库 `zjh392/words-reviewer` 已推送，Pages workflow 构建成功，`https://zjh392.github.io/words-reviewer/` 返回 200 且含完整内嵌词库；README 顶部有在线链接。
