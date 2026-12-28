(function () {
  'use strict';

  const Core = window.WordsReviewerCore;
  const STORAGE_KEY = 'wordsReviewer.v1';
  const MAX_UNDO_MS = 6000;
  const CARD_UNDO_MS = 10000;

  const library = JSON.parse(document.getElementById('embedded-library').textContent);

  const dom = {
    notebook: document.getElementById('notebook'),
    groups: document.getElementById('groups'),
    coverSheet: document.getElementById('cover-sheet'),
    coverLabel: document.getElementById('cover-label'),
    coverButtons: Array.from(document.querySelectorAll('#cover-group [data-cover-value]')),
    toggleWord: document.getElementById('toggle-word'),
    tabActive: document.getElementById('tab-active'),
    tabProficient: document.getElementById('tab-proficient'),
    tabActiveCount: document.getElementById('tab-active-count'),
    tabProficientCount: document.getElementById('tab-proficient-count'),
    tabsNote: document.getElementById('tabs-note'),
    banner: document.getElementById('storage-banner'),
    libraryStamp: document.getElementById('library-stamp'),
    btnCreate: document.getElementById('btn-create'),
    btnManage: document.getElementById('btn-manage'),
    btnReport: document.getElementById('btn-report'),
    btnBackup: document.getElementById('btn-backup'),

    cardDialog: document.getElementById('card-dialog'),
    cardForm: document.getElementById('card-form'),
    cardFormTitle: document.getElementById('card-form-title'),
    cardEditBadge: document.getElementById('card-edit-badge'),
    cardWord: document.getElementById('card-word'),
    cardZh: document.getElementById('card-zh'),
    cardEn: document.getElementById('card-en'),
    cardSubmit: document.getElementById('card-submit'),
    cardCancelEdit: document.getElementById('card-cancel-edit'),
    cardClear: document.getElementById('card-clear'),
    cardFormError: document.getElementById('card-form-error'),
    cardFormFeedback: document.getElementById('card-form-feedback'),
    cardSearch: document.getElementById('card-search'),
    cardSearchClear: document.getElementById('card-search-clear'),
    cardCount: document.getElementById('card-count'),
    cardList: document.getElementById('card-list'),
    cardNotice: document.getElementById('card-list-notice'),
    cardNoticeText: document.getElementById('card-list-notice-text'),
    cardUndo: document.getElementById('card-list-undo'),

    reportDialog: document.getElementById('report-dialog'),
    reportSource: document.getElementById('report-source'),
    reportStats: document.getElementById('report-stats'),
    reportWarningCount: document.getElementById('report-warning-count'),
    reportWarnings: document.getElementById('report-warnings'),

    backupDialog: document.getElementById('backup-dialog'),
    backupExport: document.getElementById('backup-export'),
    backupFile: document.getElementById('backup-file'),
    backupMessage: document.getElementById('backup-message'),
    backupWarnings: document.getElementById('backup-warnings'),

    toast: document.getElementById('toast'),
    toastMessage: document.getElementById('toast-message'),
    toastUndo: document.getElementById('toast-undo'),
  };

  let state = Core.defaultState();
  let storageAvailable = true;
  let editingRef = null;
  let toastTimer = null;
  let toastUndoState = null;
  let cardUndoState = null;
  let cardNoticeTimer = null;

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value === null || value === undefined || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'hidden') node.hidden = Boolean(value);
        else if (key.startsWith('on') && typeof value === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else if (value === true) node.setAttribute(key, '');
        else node.setAttribute(key, String(value));
      }
    }
    const append = (child) => {
      if (child === null || child === undefined || child === false) return;
      if (Array.isArray(child)) {
        child.forEach(append);
        return;
      }
      node.append(child instanceof Node ? child : document.createTextNode(String(child)));
    };
    children.forEach(append);
    return node;
  }

  function cloneState(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function dateStamp(date) {
    const value = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(value.getTime())) return '';
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function formatDateTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value || '');
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return `${dateStamp(date)} ${hours}:${minutes}`;
  }

  /* ---------- Storage ---------- */

  function showBanner(message) {
    dom.banner.textContent = message;
    dom.banner.hidden = false;
  }

  function markStorageUnavailable(message) {
    storageAvailable = false;
    showBanner(message);
  }

  function loadInitialState() {
    try {
      const probeKey = 'wordsReviewer.probe';
      window.localStorage.setItem(probeKey, '1');
      window.localStorage.removeItem(probeKey);
    } catch (error) {
      markStorageUnavailable('本机存储不可用，本次更改不会在刷新后保留，请及时导出备份。');
      return Core.defaultState();
    }

    let raw = null;
    try {
      raw = window.localStorage.getItem(STORAGE_KEY);
    } catch (error) {
      markStorageUnavailable('本机存储读取失败，本次更改不会在刷新后保留，请及时导出备份。');
      return Core.defaultState();
    }
    if (!raw) return Core.defaultState();

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      showBanner('本机进度读取失败，已从默认状态开始；继续操作会覆盖旧数据，请留意。');
      return Core.defaultState();
    }
    return Core.normalizeStoredState(parsed).state;
  }

  function persist() {
    if (!storageAvailable) return false;
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      return true;
    } catch (error) {
      markStorageUnavailable('本机存储写入失败，本次更改不会在刷新后保留，请立即导出备份。');
      return false;
    }
  }

  /* ---------- Toast ---------- */

  function hideToast() {
    if (toastTimer) {
      window.clearTimeout(toastTimer);
      toastTimer = null;
    }
    dom.toast.hidden = true;
    dom.toastUndo.hidden = true;
    toastUndoState = null;
  }

  function showToast(message, undoState) {
    hideToast();
    dom.toastMessage.textContent = message;
    if (undoState) {
      toastUndoState = undoState;
      dom.toastUndo.hidden = false;
    }
    dom.toast.hidden = false;
    toastTimer = window.setTimeout(() => {
      if (toastTimer) {
        toastTimer = null;
        hideToast();
      }
    }, MAX_UNDO_MS);
  }

  /* ---------- Main rendering ---------- */

  function renderEmptyState(empty) {
    dom.groups.append(
      el('div', { class: 'empty-state', role: 'status' },
        el('span', { class: 'empty-mark', 'aria-hidden': 'true', text: empty.mark }),
        el('p', { class: 'empty-title', text: empty.title }),
        el('p', { class: 'empty-copy', text: empty.copy }),
      ),
    );
  }

  function emptyFor(tab, grouped) {
    if (tab === 'proficient') {
      return {
        mark: '✓',
        title: '还没有熟练的单词',
        copy: '把某个单词标为熟练后，它和它的全部例句会一起收进来。',
      };
    }
    if (grouped.groups.length === 0) {
      return {
        mark: '✎',
        title: '本子里还没有例句',
        copy: '点击右上角的「制作闪卡」，写下第一张卡片；或者到「备份」里导入以前的进度。',
      };
    }
    return {
      mark: '✓',
      title: '待复习的单词都熟练了',
      copy: '可以去「熟练」页签翻翻，或者再制作一张新闪卡。',
    };
  }

  function renderGroup(group, showWord, tab) {
    const groupEl = el('section', { class: 'word-group' });

    const wordEl = el('span', { class: 'group-word' });
    if (showWord) wordEl.textContent = group.word;

    const isProficient = group.proficient;
    const actionText = isProficient ? '移回待复习' : '标为熟练';
    const actionLabel = isProficient ? '将本组移回待复习' : '将本组标为熟练';
    const actionBtn = el('button', {
      type: 'button',
      class: 'group-action',
      'aria-label': actionLabel,
      text: actionText,
      onclick: () => toggleProficient(group.key, !isProficient, group.word),
    });

    const head = el('div', { class: 'group-head' }, wordEl, actionBtn);
    groupEl.append(head);

    for (const sentence of group.sentences) {
      const row = el('div', { class: 'sentence-row' },
        el('div', { class: 'cell side-zh', lang: 'zh-CN', text: sentence.zh }),
        el('div', { class: 'cell side-en', lang: 'en', text: sentence.en }),
      );
      groupEl.append(row);
    }
    return groupEl;
  }

  function renderApp() {
    const grouped = Core.buildGroups(library, state);
    const tab = state.prefs.tab;
    const cover = state.prefs.cover;
    const showWord = state.prefs.showWord;

    dom.tabActive.setAttribute('aria-selected', String(tab === 'active'));
    dom.tabProficient.setAttribute('aria-selected', String(tab === 'proficient'));
    dom.tabActiveCount.textContent = `${grouped.counts.activeWords} 词 · ${grouped.counts.activeSentences} 句`;
    dom.tabProficientCount.textContent = `${grouped.counts.proficientWords} 词 · ${grouped.counts.proficientSentences} 句`;

    dom.coverButtons.forEach((button) => {
      const active = button.dataset.coverValue === cover;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });

    dom.toggleWord.setAttribute('aria-checked', String(showWord));
    dom.notebook.dataset.cover = cover;
    dom.notebook.dataset.showWord = String(showWord);
    dom.groups.setAttribute('aria-labelledby', tab === 'active' ? 'tab-active' : 'tab-proficient');

    if (cover === 'none') {
      dom.coverSheet.hidden = true;
      dom.coverLabel.textContent = '';
      dom.tabsNote.textContent = '遮住一侧，试着回忆另一侧';
    } else {
      dom.coverSheet.hidden = false;
      dom.coverLabel.textContent = cover === 'zh' ? '中文已遮住' : '英文已遮住';
      dom.tabsNote.textContent = cover === 'zh' ? '中文面已遮住 · 看英文回想中文' : '英文面已遮住 · 看中文回想英文';
    }

    dom.groups.textContent = '';
    const list = tab === 'active' ? grouped.active : grouped.proficient;
    if (list.length === 0) {
      renderEmptyState(emptyFor(tab, grouped));
    } else {
      for (const group of list) {
        dom.groups.append(renderGroup(group, showWord, tab));
      }
    }
  }

  function updatePref(key, value) {
    if (state.prefs[key] === value) return;
    const next = cloneState(state);
    next.prefs[key] = value;
    state = next;
    persist();
    renderApp();
  }

  function toggleProficient(key, makeProficient, word) {
    const previous = cloneState(state);
    state = Core.setProficient(state, key, makeProficient);
    persist();
    hideToast();
    renderApp();

    let message;
    if (state.prefs.showWord) {
      message = makeProficient ? `已将「${word}」移入熟练` : `已将「${word}」移回待复习`;
    } else {
      message = makeProficient ? '已移入熟练' : '已移回待复习';
    }
    showToast(message, previous);
    const tabButton = state.prefs.tab === 'active' ? dom.tabActive : dom.tabProficient;
    tabButton.focus();
  }

  function undoToastAction() {
    if (!toastUndoState) return;
    const previous = toastUndoState;
    hideToast();
    state = previous;
    persist();
    renderApp();
  }

  /* ---------- Card management ---------- */

  function clearFormMessages() {
    dom.cardFormError.hidden = true;
    dom.cardFormError.textContent = '';
    dom.cardFormFeedback.hidden = true;
    dom.cardFormFeedback.textContent = '';
    dom.cardFormFeedback.classList.remove('is-neutral');
  }

  function setFormError(message) {
    dom.cardFormFeedback.hidden = true;
    dom.cardFormFeedback.textContent = '';
    dom.cardFormError.textContent = message;
    dom.cardFormError.hidden = false;
  }

  function setFormFeedback(message) {
    dom.cardFormError.hidden = true;
    dom.cardFormError.textContent = '';
    dom.cardFormFeedback.classList.remove('is-neutral');
    dom.cardFormFeedback.textContent = message;
    dom.cardFormFeedback.hidden = false;
  }

  function resetEditingUI() {
    editingRef = null;
    dom.cardFormTitle.textContent = '新增闪卡';
    dom.cardEditBadge.hidden = true;
    dom.cardEditBadge.textContent = '';
    dom.cardSubmit.textContent = '收进本子';
    dom.cardCancelEdit.hidden = true;
  }

  function clearCardFields() {
    dom.cardWord.value = '';
    dom.cardZh.value = '';
    dom.cardEn.value = '';
  }

  function hideCardNotice() {
    if (cardNoticeTimer) {
      window.clearTimeout(cardNoticeTimer);
      cardNoticeTimer = null;
    }
    cardUndoState = null;
    dom.cardNotice.hidden = true;
    dom.cardNoticeText.textContent = '';
  }

  function showCardNotice(message, previousState) {
    hideCardNotice();
    cardUndoState = previousState;
    dom.cardNoticeText.textContent = message;
    dom.cardNotice.hidden = false;
    cardNoticeTimer = window.setTimeout(() => {
      cardNoticeTimer = null;
      hideCardNotice();
    }, CARD_UNDO_MS);
  }

  function resetCardForm(options) {
    const opts = options || {};
    resetEditingUI();
    clearCardFields();
    if (opts.clearMessages !== false) clearFormMessages();
    if (opts.clearSearch) dom.cardSearch.value = '';
  }

  function startEditing(card) {
    editingRef = { source: card.source, id: card.id };
    dom.cardFormTitle.textContent = '编辑闪卡';
    dom.cardEditBadge.textContent = `正在编辑：${card.word} · ${card.source === 'import' ? '导入' : '自制'}`;
    dom.cardEditBadge.hidden = false;
    dom.cardSubmit.textContent = '保存修改';
    dom.cardCancelEdit.hidden = false;
    dom.cardWord.value = card.word;
    dom.cardZh.value = card.zh;
    dom.cardEn.value = card.en;
    clearFormMessages();
    hideCardNotice();
    renderCardList();
    dom.cardWord.focus();
  }

  function cardItem(card) {
    const isEditing = Boolean(editingRef && editingRef.source === card.source && editingRef.id === card.id);
    const item = el('article', { class: `card-item${isEditing ? ' is-editing' : ''}` });

    const editBtn = el('button', {
      type: 'button',
      class: 'btn btn-small',
      'aria-label': `编辑闪卡：${card.word}`,
      text: '编辑',
      onclick: () => startEditing(card),
    });
    const deleteBtn = el('button', {
      type: 'button',
      class: 'btn btn-small btn-danger',
      'aria-label': `删除闪卡：${card.word}`,
      text: '删除',
      onclick: () => handleDeleteCard(card),
    });

    const top = el('div', { class: 'card-item-top' },
      el('span', { class: 'card-word', text: card.word }),
      el('span', { class: `pill ${card.source === 'import' ? 'pill-import' : 'pill-custom'}`, text: card.source === 'import' ? '导入' : '自制' }),
      el('span', { class: `pill pill-status${card.proficient ? ' pill-proficient' : ''}`, text: card.proficient ? '熟练' : '待复习' }),
      el('span', { class: 'card-actions' }, editBtn, deleteBtn),
    );

    const pair = el('div', { class: 'card-pair' },
      el('p', { class: 'pair-zh', lang: 'zh-CN', text: card.zh }),
      el('p', { class: 'pair-en', lang: 'en', text: card.en }),
    );

    item.append(top, pair);
    return item;
  }

  function renderCardList() {
    const groups = Core.buildGroups(library, state).groups;
    const query = dom.cardSearch.value;
    const allCards = Core.listCards(groups, '');
    const cards = Core.listCards(groups, query);
    dom.cardCount.textContent = query.trim()
      ? `共 ${allCards.length} 条 · 显示 ${cards.length} 条`
      : `共 ${allCards.length} 条`;
    dom.cardSearchClear.hidden = query.trim().length === 0;
    dom.cardList.textContent = '';

    if (cards.length === 0) {
      dom.cardList.append(el('div', {
        class: 'empty-list',
        text: query.trim() ? '没有找到匹配的闪卡。换个关键词试试。' : '还没有闪卡，先在上面写一张吧。',
      }));
      return;
    }
    for (const card of cards) dom.cardList.append(cardItem(card));
  }

  function openCardDialog(mode) {
    if (dom.cardDialog.open) {
      if (mode === 'manage') dom.cardSearch.focus();
      else dom.cardWord.focus();
      return;
    }
    resetCardForm({ clearMessages: true, clearSearch: true });
    hideCardNotice();
    dom.cardDialog.showModal();
    renderCardList();
    if (mode === 'manage') dom.cardSearch.focus();
    else dom.cardWord.focus();
  }

  function focusInvalidField(input) {
    if (!String(input.word || '').trim()) dom.cardWord.focus();
    else if (!String(input.zh || '').trim()) dom.cardZh.focus();
    else if (!String(input.en || '').trim()) dom.cardEn.focus();
    else dom.cardWord.focus();
  }

  function handleCardSubmit(event) {
    event.preventDefault();
    clearFormMessages();
    hideCardNotice();
    const ref = editingRef ? { ...editingRef } : null;
    const input = { word: dom.cardWord.value, zh: dom.cardZh.value, en: dom.cardEn.value };
    const result = ref
      ? Core.updateCard(state, library, ref, input)
      : Core.createCustomCard(state, library, input);

    if (!result.ok) {
      setFormError(result.error.message);
      focusInvalidField(input);
      return;
    }

    state = result.state;
    persist();
    resetEditingUI();
    clearCardFields();
    renderApp();
    renderCardList();

    const grouped = Core.buildGroups(library, state);
    const target = grouped.groups.find((group) => group.key === Core.wordKey(result.card.word));
    let message;
    if (ref) message = `已保存修改：「${result.card.word}」`;
    else if (target && target.proficient) message = `已加入「${result.card.word}」· 位于熟练`;
    else message = `已加入「${result.card.word}」· 位于待复习`;
    setFormFeedback(message);
    dom.cardWord.focus();
  }

  function handleDeleteCard(card) {
    clearFormMessages();
    hideCardNotice();
    const confirmed = window.confirm('删除这条例句？导入例句只在本工具隐藏，不会改动 Obsidian；可用“撤销”恢复。');
    if (!confirmed) return;

    const previous = cloneState(state);
    const wasEditing = Boolean(editingRef && editingRef.source === card.source && editingRef.id === card.id);
    state = Core.deleteCard(state, library, { source: card.source, id: card.id });
    persist();
    if (wasEditing) {
      resetEditingUI();
      clearCardFields();
    }
    renderApp();
    renderCardList();
    showCardNotice('已删除这条例句。', previous);
    dom.cardSearch.focus();
  }

  function undoCardDelete() {
    if (!cardUndoState) return;
    const previous = cardUndoState;
    hideCardNotice();
    state = previous;
    persist();
    renderApp();
    renderCardList();
    setFormFeedback('已撤销删除。');
    dom.cardSearch.focus();
  }

  /* ---------- Report ---------- */

  function openReportDialog() {
    const { stats, warnings } = library.report;
    dom.reportSource.textContent = `来源：${library.sourceLabel || 'Obsidian 词库'} · 生成时间：${formatDateTime(library.generatedAt)}`;
    dom.reportStats.textContent = '';
    const items = [
      ['扫描笔记', stats.scannedFiles, false],
      ['匹配 flashcards/English', stats.matchedNotes, false],
      ['正文为空', stats.emptyNotes, false],
      ['有内容', stats.nonEmptyNotes, false],
      ['导入单词', stats.importedWords, false],
      ['导入例句', stats.importedSentences, false],
      ['跳过 / 提醒', stats.warnings, stats.warnings > 0],
    ];
    for (const [label, value, isWarning] of items) {
      dom.reportStats.append(el('div', { class: `stat-card${isWarning ? ' is-warning' : ''}` },
        el('span', { class: 'stat-value', text: Number(value).toLocaleString('zh-CN') }),
        el('span', { class: 'stat-label', text: label }),
      ));
    }

    dom.reportWarnings.textContent = '';
    dom.reportWarningCount.textContent = warnings.length > 0 ? `${warnings.length} 条` : '';
    if (warnings.length === 0) {
      dom.reportWarnings.append(el('div', { class: 'report-good', text: '没有跳过的内容，所有有正文的笔记都已收进来。' }));
    } else {
      for (const warning of warnings) {
        const item = el('article', { class: 'warning-item' });
        const location = warning.line ? `${warning.file} · 第 ${warning.line} 行` : warning.file;
        item.append(el('span', { class: 'warning-loc', text: location }));
        item.append(el('p', { class: 'warning-msg', text: warning.message }));
        if (warning.excerpt) item.append(el('p', { class: 'warning-excerpt', text: warning.excerpt }));
        dom.reportWarnings.append(item);
      }
    }
    dom.reportDialog.showModal();
  }

  /* ---------- Backup ---------- */

  function resetBackupMessages() {
    dom.backupMessage.hidden = true;
    dom.backupMessage.textContent = '';
    dom.backupMessage.classList.remove('form-feedback', 'form-error');
    dom.backupMessage.classList.add('form-error');
    dom.backupWarnings.hidden = true;
    dom.backupWarnings.textContent = '';
  }

  function showBackupError(message) {
    resetBackupMessages();
    dom.backupMessage.classList.add('form-error');
    dom.backupMessage.textContent = message;
    dom.backupMessage.hidden = false;
  }

  function showBackupSuccess(warnings, message) {
    resetBackupMessages();
    dom.backupMessage.classList.remove('form-error');
    dom.backupMessage.classList.add('form-feedback');
    dom.backupMessage.textContent = warnings.length > 0
      ? `备份已导入，但有 ${warnings.length} 条内容被清理或补全：`
      : message;
    dom.backupMessage.hidden = false;
    if (warnings.length > 0) {
      const list = el('ul');
      for (const warning of warnings) list.append(el('li', { text: warning }));
      dom.backupWarnings.append(list);
      dom.backupWarnings.hidden = false;
    }
  }

  function openBackupDialog() {
    resetBackupMessages();
    dom.backupFile.value = '';
    dom.backupDialog.showModal();
  }

  function handleExportBackup() {
    try {
      const text = Core.exportBackup(state);
      const blob = new Blob([text], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `words-reviewer-backup-${dateStamp(new Date())}.json`;
      document.body.append(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1500);
      showBackupSuccess([], '备份已导出，请查看浏览器的下载文件夹。');
    } catch (error) {
      showBackupError('导出备份失败：浏览器没有允许下载文件。');
    }
  }

  async function handleImportBackupFile() {
    const file = dom.backupFile.files && dom.backupFile.files[0];
    if (!file) return;
    resetBackupMessages();

    let text = '';
    try {
      text = await file.text();
    } catch (error) {
      dom.backupFile.value = '';
      showBackupError('读取备份文件失败，请重试。');
      return;
    }

    const parsed = Core.parseBackupText(text);
    if (!parsed.ok) {
      dom.backupFile.value = '';
      showBackupError(parsed.errors.join(' '));
      return;
    }

    const confirmed = window.confirm('导入备份会替换当前全部熟练进度、自制例句、例句修改与删除记录和偏好，确定继续吗？');
    if (!confirmed) {
      dom.backupFile.value = '';
      return;
    }

    hideToast();
    hideCardNotice();
    state = parsed.state;
    persist();
    renderApp();
    if (dom.cardDialog.open) {
      resetCardForm({ clearMessages: true, clearSearch: false });
      renderCardList();
    }
    dom.backupFile.value = '';
    showBackupSuccess(parsed.warnings, '备份已导入，进度已恢复。');
  }

  /* ---------- Events ---------- */

  function wireEvents() {
    dom.coverButtons.forEach((button) => {
      button.addEventListener('click', () => updatePref('cover', button.dataset.coverValue));
    });
    dom.toggleWord.addEventListener('click', () => updatePref('showWord', !state.prefs.showWord));
    dom.tabActive.addEventListener('click', () => updatePref('tab', 'active'));
    dom.tabProficient.addEventListener('click', () => updatePref('tab', 'proficient'));

    dom.btnCreate.addEventListener('click', () => openCardDialog('create'));
    dom.btnManage.addEventListener('click', () => openCardDialog('manage'));
    dom.btnReport.addEventListener('click', openReportDialog);
    dom.btnBackup.addEventListener('click', openBackupDialog);

    dom.cardForm.addEventListener('submit', handleCardSubmit);
    dom.cardCancelEdit.addEventListener('click', () => {
      resetEditingUI();
      clearCardFields();
      clearFormMessages();
      renderCardList();
      dom.cardWord.focus();
    });
    dom.cardClear.addEventListener('click', () => {
      resetCardForm({ clearMessages: true, clearSearch: false });
      renderCardList();
      dom.cardWord.focus();
    });
    dom.cardSearch.addEventListener('input', () => {
      hideCardNotice();
      renderCardList();
    });
    dom.cardSearchClear.addEventListener('click', () => {
      dom.cardSearch.value = '';
      renderCardList();
      dom.cardSearch.focus();
    });
    dom.cardUndo.addEventListener('click', undoCardDelete);

    dom.backupExport.addEventListener('click', handleExportBackup);
    dom.backupFile.addEventListener('change', handleImportBackupFile);

    dom.toastUndo.addEventListener('click', undoToastAction);

    document.querySelectorAll('[data-close-dialog]').forEach((button) => {
      button.addEventListener('click', () => {
        const dialog = button.closest('dialog');
        if (dialog && dialog.open) dialog.close();
      });
    });
    document.querySelectorAll('dialog.sheet-dialog').forEach((dialog) => {
      dialog.addEventListener('click', (event) => {
        if (event.target === dialog) dialog.close();
      });
    });
    dom.cardDialog.addEventListener('close', () => {
      hideCardNotice();
      resetCardForm({ clearMessages: true, clearSearch: false });
    });
    dom.backupDialog.addEventListener('close', () => {
      resetBackupMessages();
    });
  }

  function init() {
    state = loadInitialState();
    dom.libraryStamp.textContent = `词库快照 ${dateStamp(new Date(library.generatedAt)) || '未知日期'} · 收自 ${library.sourceLabel || 'Obsidian'}`;
    wireEvents();
    renderApp();
  }

  init();
})();
