(function () {
  'use strict';

  const Core = window.WordsReviewerCore;
  const STORAGE_KEY = 'wordsReviewer.v1';
  const MAX_UNDO_MS = 6000;
  const CARD_UNDO_MS = 10000;
  const HIGHLIGHT_MS = 2200;
  const FONT_LEVELS = ['small', 'standard', 'large'];
  const FONT_LABELS = { small: '小', standard: '标准', large: '大' };

  const library = JSON.parse(document.getElementById('embedded-library').textContent);

  const dom = {
    topbar: document.querySelector('.topbar'),
    notebook: document.getElementById('notebook'),
    groups: document.getElementById('groups'),
    coverSheet: document.getElementById('cover-sheet'),
    coverLabel: document.getElementById('cover-label'),
    coverButtons: Array.from(document.querySelectorAll('#cover-group [data-cover-value]')),
    toggleWord: document.getElementById('toggle-word'),
    fontDec: document.getElementById('font-dec'),
    fontInc: document.getElementById('font-inc'),
    fontLevel: document.getElementById('font-level'),
    tabActive: document.getElementById('tab-active'),
    tabProficient: document.getElementById('tab-proficient'),
    tabActiveCount: document.getElementById('tab-active-count'),
    tabProficientCount: document.getElementById('tab-proficient-count'),
    jumpWord: document.getElementById('jump-word'),
    jumpStatus: document.getElementById('jump-status'),
    btnRandom: document.getElementById('btn-random'),
    progressLabel: document.getElementById('progress-label'),
    progressBar: document.getElementById('progress-bar'),
    progressFill: document.getElementById('progress-fill'),
    banner: document.getElementById('storage-banner'),
    libraryStamp: document.getElementById('library-stamp'),
    srStatus: document.getElementById('sr-status'),
    btnTop: document.getElementById('btn-top'),
    btnCreate: document.getElementById('btn-create'),
    btnManage: document.getElementById('btn-manage'),
    fabAdd: document.getElementById('fab-add'),
    fabManage: document.getElementById('fab-manage'),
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
    cardFormFeedbackText: document.getElementById('card-form-feedback-text'),
    cardFormUndo: document.getElementById('card-form-undo'),
    cardSearch: document.getElementById('card-search'),
    cardSearchClear: document.getElementById('card-search-clear'),
    cardCount: document.getElementById('card-count'),
    cardToggleAll: document.getElementById('card-toggle-all'),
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
  let formUndoState = null;
  let highlightTimer = null;
  let highlightedNode = null;
  let lastRandomKey = null;
  let jumpQuery = '';
  let jumpIndex = 0;
  let jumpBlurTimer = null;
  let scrollFrame = 0;

  const expandedWordKeys = new Set();
  const renderedGroupNodes = new Map();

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

  function prefersReducedMotion() {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function announce(text) {
    if (!dom.srStatus) return;
    dom.srStatus.textContent = '';
    window.setTimeout(() => {
      dom.srStatus.textContent = text;
    }, 30);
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
      toastTimer = null;
      hideToast();
    }, MAX_UNDO_MS);
  }

  /* ---------- Highlight / scroll ---------- */

  function clearHighlight() {
    if (highlightTimer) {
      window.clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    if (highlightedNode) {
      highlightedNode.classList.remove('is-target');
      highlightedNode = null;
    }
  }

  function highlightGroupNode(node) {
    clearHighlight();
    if (!node) return;
    highlightedNode = node;
    node.classList.add('is-target');
    highlightTimer = window.setTimeout(() => {
      highlightTimer = null;
      if (highlightedNode === node) {
        node.classList.remove('is-target');
        highlightedNode = null;
      }
    }, HIGHLIGHT_MS);
  }

  function updateScrollUi() {
    const y = window.scrollY || document.documentElement.scrollTop || 0;
    dom.btnTop.hidden = y < 600;
    dom.topbar.classList.toggle('is-stuck', y > 16);
  }

  function onScroll() {
    if (scrollFrame) return;
    scrollFrame = window.requestAnimationFrame(() => {
      scrollFrame = 0;
      updateScrollUi();
    });
  }

  function scrollToTop() {
    window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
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

  function renderGroup(group, showWord, cover) {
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

    groupEl.append(el('div', { class: 'group-head' }, wordEl, actionBtn));

    for (const sentence of group.sentences) {
      const zhCell = el('div', {
        class: 'cell side-zh',
        lang: 'zh-CN',
        'aria-hidden': cover === 'zh' ? 'true' : null,
      }, el('span', { class: 'cell-text', text: sentence.zh }));
      const enCell = el('div', {
        class: 'cell side-en',
        lang: 'en',
        'aria-hidden': cover === 'en' ? 'true' : null,
      }, el('span', { class: 'cell-text', text: sentence.en }));
      groupEl.append(el('div', { class: 'sentence-row' }, zhCell, enCell));
    }
    return groupEl;
  }

  function renderFontUi() {
    const size = FONT_LEVELS.includes(state.prefs.fontSize) ? state.prefs.fontSize : 'standard';
    dom.notebook.dataset.fontSize = size;
    dom.fontLevel.textContent = FONT_LABELS[size];
    dom.fontDec.disabled = size === 'small';
    dom.fontInc.disabled = size === 'large';
  }

  function updateProgress(grouped) {
    const total = grouped.groups.length;
    const mastered = grouped.counts.proficientWords;
    const percent = total > 0 ? Math.round((mastered / total) * 100) : 0;
    dom.progressLabel.textContent = `已熟练 ${mastered} / ${total} 词 · ${percent}%`;
    dom.progressFill.style.width = `${percent}%`;
    dom.progressBar.setAttribute('aria-valuenow', String(percent));
  }

  function renderApp() {
    clearHighlight();
    const grouped = Core.buildGroups(library, state);
    const tab = state.prefs.tab;
    const cover = state.prefs.cover;
    const showWord = state.prefs.showWord;

    dom.tabActive.setAttribute('aria-selected', String(tab === 'active'));
    dom.tabProficient.setAttribute('aria-selected', String(tab === 'proficient'));
    dom.tabActiveCount.textContent = `${grouped.counts.activeWords} 词 · ${grouped.counts.activeSentences} 句`;
    dom.tabProficientCount.textContent = `${grouped.counts.proficientWords} 词 · ${grouped.counts.proficientSentences} 句`;
    updateProgress(grouped);
    renderFontUi();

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
    } else {
      dom.coverSheet.hidden = false;
      dom.coverLabel.textContent = cover === 'zh' ? '中文已遮住' : '英文已遮住';
    }

    dom.groups.textContent = '';
    renderedGroupNodes.clear();
    const list = tab === 'active' ? grouped.active : grouped.proficient;
    if (list.length === 0) {
      renderEmptyState(emptyFor(tab, grouped));
    } else {
      for (const group of list) {
        const groupEl = renderGroup(group, showWord, cover);
        renderedGroupNodes.set(group.key, groupEl);
        dom.groups.append(groupEl);
      }
    }
    updateScrollUi();
  }

  function announcePrefChange(key, value) {
    if (key === 'cover') {
      if (value === 'none') announce('已取消遮罩，中英文两侧都显示。');
      else if (value === 'zh') announce('已遮住中文，现在只显示英文。');
      else announce('已遮住英文，现在只显示中文。');
    } else if (key === 'showWord') {
      announce(value ? '已显示单词。' : '已隐藏单词。');
    } else if (key === 'tab') {
      announce(value === 'active' ? '已切换到待复习。' : '已切换到熟练。');
    } else if (key === 'fontSize') {
      announce(`字号已切换为${FONT_LABELS[value] || '标准'}。`);
    }
  }

  function resetJumpSequence(options) {
    const opts = options || {};
    jumpQuery = '';
    jumpIndex = 0;
    setJumpStatus('');
    if (opts.clearInput) dom.jumpWord.value = '';
  }

  function updatePref(key, value, options) {
    const opts = options || {};
    if (state.prefs[key] === value) return;
    const next = cloneState(state);
    next.prefs[key] = value;
    state = next;
    persist();
    if (key === 'tab') resetJumpSequence({ clearInput: false });
    renderApp();
    if (opts.announce !== false) announcePrefChange(key, value);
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

  /* ---------- Jump / random ---------- */

  function setJumpStatus(text) {
    dom.jumpStatus.textContent = text;
    dom.jumpStatus.hidden = !text;
  }

  function clearJumpUi(options) {
    const opts = options || {};
    if (jumpBlurTimer) {
      window.clearTimeout(jumpBlurTimer);
      jumpBlurTimer = null;
    }
    jumpQuery = '';
    jumpIndex = 0;
    setJumpStatus('');
    if (opts.clearInput) dom.jumpWord.value = '';
  }

  function jumpToGroup(group) {
    const targetTab = group.proficient ? 'proficient' : 'active';
    if (state.prefs.tab !== targetTab) {
      const next = cloneState(state);
      next.prefs.tab = targetTab;
      state = next;
      persist();
      renderApp();
    }
    const node = renderedGroupNodes.get(group.key);
    if (!node) return;
    highlightGroupNode(node);
    node.scrollIntoView({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      block: 'start',
    });
    window.setTimeout(updateScrollUi, 0);
  }

  function handleJumpEnter() {
    const query = dom.jumpWord.value.trim();
    if (!query) {
      clearJumpUi({ clearInput: false });
      return;
    }
    const groups = Core.buildGroups(library, state).groups;
    const matches = Core.searchGroups(groups, query);
    if (matches.length === 0) {
      jumpQuery = query;
      jumpIndex = 0;
      setJumpStatus('没有找到匹配的单词或例句');
      return;
    }
    if (query === jumpQuery) jumpIndex = (jumpIndex + 1) % matches.length;
    else {
      jumpQuery = query;
      jumpIndex = 0;
    }
    const group = matches[jumpIndex];
    setJumpStatus(`第 ${jumpIndex + 1} / ${matches.length} 个匹配：${group.word}`);
    jumpToGroup(group);
  }

  function randomGroup() {
    const grouped = Core.buildGroups(library, state);
    const list = state.prefs.tab === 'active' ? grouped.active : grouped.proficient;
    if (list.length === 0) {
      showToast(state.prefs.tab === 'active'
        ? '待复习页签还没有单词，先切换页签或制作一张闪卡吧。'
        : '熟练页签还没有单词，先把某个单词标为熟练吧。');
      return;
    }
    let index = Math.floor(Math.random() * list.length);
    if (list.length > 1 && list[index].key === lastRandomKey) index = (index + 1) % list.length;
    const group = list[index];
    lastRandomKey = group.key;
    hideToast();
    clearJumpUi({ clearInput: true });
    jumpToGroup(group);
  }

  /* ---------- Card management ---------- */

  function clearFormMessages() {
    dom.cardFormError.hidden = true;
    dom.cardFormError.textContent = '';
    dom.cardFormFeedback.hidden = true;
    dom.cardFormFeedbackText.textContent = '';
    dom.cardFormFeedback.classList.remove('is-neutral');
    dom.cardFormUndo.hidden = true;
    formUndoState = null;
  }

  function setFormError(message) {
    dom.cardFormFeedback.hidden = true;
    dom.cardFormFeedbackText.textContent = '';
    dom.cardFormUndo.hidden = true;
    dom.cardFormFeedback.classList.remove('is-neutral');
    formUndoState = null;
    dom.cardFormError.textContent = message;
    dom.cardFormError.hidden = false;
  }

  function setFormFeedback(message, undoState, neutral) {
    dom.cardFormError.hidden = true;
    dom.cardFormError.textContent = '';
    formUndoState = undoState || null;
    dom.cardFormFeedbackText.textContent = message;
    dom.cardFormUndo.hidden = !undoState;
    dom.cardFormFeedback.classList.toggle('is-neutral', Boolean(neutral));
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

  function showCardNotice(message, previousState, expandKey) {
    hideCardNotice();
    cardUndoState = { state: previousState, expandKey: expandKey || null };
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

  function resetCardDialogState() {
    expandedWordKeys.clear();
    hideCardNotice();
    resetCardForm({ clearMessages: true, clearSearch: true });
  }

  function focusVisibleGroupControl(key, selector) {
    const groupEl = [...dom.cardList.querySelectorAll('.card-group')].find((node) => node.dataset.groupKey === key);
    const target = groupEl ? groupEl.querySelector(selector) : null;
    if (target) target.focus();
    else dom.cardSearch.focus();
  }

  function startAddingToWord(word) {
    clearFormMessages();
    hideCardNotice();
    resetEditingUI();
    clearCardFields();
    dom.cardWord.value = word;
    setFormFeedback(`已为「${word}」预填单词，请填写中英文例句。`, null, true);
    renderCardList();
    dom.cardZh.focus();
  }

  function startEditing(card) {
    editingRef = { source: card.source, id: card.id };
    expandedWordKeys.add(card.groupKey);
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

  function toggleGroup(key) {
    if (expandedWordKeys.has(key)) expandedWordKeys.delete(key);
    else expandedWordKeys.add(key);
    renderCardList();
    focusVisibleGroupControl(key, '.group-toggle');
  }

  function toggleAllVisibleGroups() {
    const groups = Core.buildGroups(library, state).groups;
    const visible = Core.searchGroups(groups, dom.cardSearch.value);
    const allExpanded = visible.length > 0 && visible.every((group) => expandedWordKeys.has(group.key));
    if (allExpanded) {
      visible.forEach((group) => expandedWordKeys.delete(group.key));
    } else {
      visible.forEach((group) => expandedWordKeys.add(group.key));
    }
    renderCardList();
  }

  function cardGroup(group) {
    const isExpanded = expandedWordKeys.has(group.key);
    const sources = new Set(group.sentences.map((sentence) => sentence.source));
    const mixedSources = sources.size > 1;

    const groupEl = el('article', {
      class: `card-group${isExpanded ? ' is-expanded' : ''}`,
      'data-group-key': group.key,
    });

    const toggleBtn = el('button', {
      type: 'button',
      class: 'group-toggle',
      'aria-expanded': String(isExpanded),
      'aria-label': `${isExpanded ? '收起' : '展开'} ${group.word} 的例句（${group.sentences.length} 句）`,
      onclick: () => toggleGroup(group.key),
    },
    el('span', { class: 'group-chevron', 'aria-hidden': 'true', text: isExpanded ? '▾' : '▸' }),
    el('span', { class: 'card-word', text: group.word }),
    el('span', { class: 'group-count', text: `${group.sentences.length} 句` }),
    );

    const pills = el('span', { class: 'group-pills' });
    if (sources.has('import')) pills.append(el('span', { class: 'pill pill-import', text: '导入' }));
    if (sources.has('custom')) pills.append(el('span', { class: 'pill pill-custom', text: '自制' }));
    pills.append(el('span', {
      class: `pill pill-status${group.proficient ? ' pill-proficient' : ''}`,
      text: group.proficient ? '熟练' : '待复习',
    }));

    const addBtn = el('button', {
      type: 'button',
      class: 'group-add',
      'aria-label': `为 ${group.word} 加一句`,
      title: '把该单词填进上方表单，添加一句新例句',
      text: '加一句',
      onclick: () => startAddingToWord(group.word),
    });

    groupEl.append(el('div', { class: 'card-group-head' }, toggleBtn, pills, addBtn));

    if (isExpanded) {
      const pairList = el('div', { class: 'pair-list' });
      group.sentences.forEach((sentence, index) => {
        const isEditing = Boolean(editingRef
          && editingRef.source === sentence.source
          && editingRef.id === sentence.id);
        const card = {
          id: sentence.id,
          source: sentence.source,
          word: group.word,
          groupKey: group.key,
          zh: sentence.zh,
          en: sentence.en,
        };
        const actions = el('div', { class: 'pair-actions' });
        if (mixedSources) {
          actions.append(el('span', {
            class: `pair-source pill ${sentence.source === 'import' ? 'pill-import' : 'pill-custom'}`,
            text: sentence.source === 'import' ? '导入' : '自制',
          }));
        }
        actions.append(
          el('button', {
            type: 'button',
            class: 'btn btn-small pair-edit',
            'aria-label': `编辑例句：${group.word} 第 ${index + 1} 句`,
            text: '编辑',
            onclick: () => startEditing(card),
          }),
          el('button', {
            type: 'button',
            class: 'btn btn-small btn-danger pair-delete',
            'aria-label': `删除例句：${group.word} 第 ${index + 1} 句`,
            text: '删除',
            onclick: () => handleDeleteCard(card),
          }),
        );
        pairList.append(el('div', { class: `pair-row${isEditing ? ' is-editing' : ''}` },
          el('p', { class: 'pair-zh', lang: 'zh-CN', text: sentence.zh }),
          el('p', { class: 'pair-en', lang: 'en', text: sentence.en }),
          actions,
        ));
      });
      groupEl.append(pairList);
    }

    return groupEl;
  }

  function renderCardList() {
    const groups = Core.buildGroups(library, state).groups;
    const totalSentences = groups.reduce((sum, group) => sum + group.sentences.length, 0);
    const query = dom.cardSearch.value;
    const searching = query.trim().length > 0;
    const matched = Core.searchGroups(groups, query);
    const matchedSentences = matched.reduce((sum, group) => sum + group.sentences.length, 0);

    dom.cardCount.textContent = searching
      ? `共 ${groups.length} 词 · ${totalSentences} 句 · 找到 ${matched.length} 词 / ${matchedSentences} 句`
      : `共 ${groups.length} 词 · ${totalSentences} 句`;
    dom.cardSearchClear.hidden = !searching;
    const allExpanded = matched.length > 0 && matched.every((group) => expandedWordKeys.has(group.key));
    dom.cardToggleAll.textContent = allExpanded ? '全部收起' : '全部展开';
    dom.cardToggleAll.disabled = matched.length === 0;
    dom.cardList.textContent = '';

    if (matched.length === 0) {
      dom.cardList.append(el('div', {
        class: 'empty-list',
        text: searching ? '没有找到匹配的单词或例句。换个关键词试试。' : '还没有闪卡，先在上面写一张吧。',
      }));
      return;
    }
    matched.forEach((group) => dom.cardList.append(cardGroup(group)));
  }

  function openCardDialog(mode) {
    if (dom.cardDialog.open) {
      if (mode === 'manage') dom.cardSearch.focus();
      else dom.cardWord.focus();
      return;
    }
    resetCardDialogState();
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
    const previous = cloneState(state);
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
    const key = Core.wordKey(result.card.word);
    resetEditingUI();
    clearCardFields();
    dom.cardSearch.value = '';
    expandedWordKeys.add(key);
    renderApp();
    renderCardList();

    const grouped = Core.buildGroups(library, state);
    const target = grouped.groups.find((group) => group.key === key);
    let message;
    if (ref) message = `已保存修改：「${result.card.word}」`;
    else if (target && target.proficient) message = `已加入「${result.card.word}」· 位于熟练`;
    else message = `已加入「${result.card.word}」· 位于待复习`;
    setFormFeedback(message, previous);
    dom.cardWord.focus();
  }

  function undoFormAction() {
    if (!formUndoState) return;
    const previous = formUndoState;
    formUndoState = null;
    state = previous;
    persist();
    resetEditingUI();
    clearCardFields();
    dom.cardSearch.value = '';
    renderApp();
    renderCardList();
    clearFormMessages();
    setFormFeedback('已撤销上一步操作。', null, true);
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
    expandedWordKeys.add(card.groupKey);
    renderApp();
    renderCardList();
    showCardNotice('已删除这条例句。', previous, card.groupKey);
    focusVisibleGroupControl(card.groupKey, '.group-toggle');
  }

  function undoCardDelete() {
    if (!cardUndoState) return;
    const { state: previous, expandKey } = cardUndoState;
    hideCardNotice();
    state = previous;
    persist();
    if (expandKey) expandedWordKeys.add(expandKey);
    renderApp();
    renderCardList();
    setFormFeedback('已撤销删除。', null, true);
    if (expandKey) focusVisibleGroupControl(expandKey, '.group-toggle');
    else dom.cardSearch.focus();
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
    clearHighlight();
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

  function isEditableTarget(target) {
    if (!(target instanceof Element)) return false;
    const tag = target.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
  }

  function onGlobalKeydown(event) {
    if (event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
    if (document.querySelector('dialog[open]')) return;
    if (isEditableTarget(event.target)) return;
    const key = event.key.toLowerCase();
    if (key === '1') {
      event.preventDefault();
      updatePref('cover', 'none');
    } else if (key === '2') {
      event.preventDefault();
      updatePref('cover', 'zh');
    } else if (key === '3') {
      event.preventDefault();
      updatePref('cover', 'en');
    } else if (key === 'w') {
      event.preventDefault();
      updatePref('showWord', !state.prefs.showWord);
    } else if (key === 'r') {
      event.preventDefault();
      randomGroup();
    } else if (event.key === '/') {
      event.preventDefault();
      if (jumpBlurTimer) {
        window.clearTimeout(jumpBlurTimer);
        jumpBlurTimer = null;
      }
      dom.jumpWord.focus();
      dom.jumpWord.select();
    }
  }

  function wireEvents() {
    dom.coverButtons.forEach((button) => {
      button.addEventListener('click', () => updatePref('cover', button.dataset.coverValue));
    });
    dom.toggleWord.addEventListener('click', () => updatePref('showWord', !state.prefs.showWord));
    dom.fontDec.addEventListener('click', () => {
      const index = FONT_LEVELS.indexOf(state.prefs.fontSize);
      if (index > 0) updatePref('fontSize', FONT_LEVELS[index - 1]);
    });
    dom.fontInc.addEventListener('click', () => {
      const index = FONT_LEVELS.indexOf(state.prefs.fontSize);
      if (index < FONT_LEVELS.length - 1) updatePref('fontSize', FONT_LEVELS[index + 1]);
    });
    dom.tabActive.addEventListener('click', () => updatePref('tab', 'active'));
    dom.tabProficient.addEventListener('click', () => updatePref('tab', 'proficient'));

    dom.btnCreate.addEventListener('click', () => openCardDialog('create'));
    dom.btnManage.addEventListener('click', () => openCardDialog('manage'));
    dom.fabAdd.addEventListener('click', () => openCardDialog('create'));
    dom.fabManage.addEventListener('click', () => openCardDialog('manage'));
    dom.btnReport.addEventListener('click', openReportDialog);
    dom.btnBackup.addEventListener('click', openBackupDialog);

    dom.jumpWord.addEventListener('input', () => {
      jumpQuery = '';
      jumpIndex = 0;
      setJumpStatus('');
    });
    dom.jumpWord.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        handleJumpEnter();
      } else if (event.key === 'Escape') {
        event.preventDefault();
        const hadValue = dom.jumpWord.value.length > 0;
        clearJumpUi({ clearInput: true });
        if (!hadValue) dom.jumpWord.blur();
      }
    });
    dom.jumpWord.addEventListener('focus', () => {
      if (jumpBlurTimer) {
        window.clearTimeout(jumpBlurTimer);
        jumpBlurTimer = null;
      }
    });
    dom.jumpWord.addEventListener('blur', () => {
      jumpBlurTimer = window.setTimeout(() => {
        jumpBlurTimer = null;
        if (document.activeElement !== dom.jumpWord) {
          jumpQuery = '';
          jumpIndex = 0;
          setJumpStatus('');
        }
      }, 150);
    });
    dom.btnRandom.addEventListener('click', randomGroup);

    dom.cardForm.addEventListener('submit', handleCardSubmit);
    dom.cardFormUndo.addEventListener('click', undoFormAction);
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
      const query = dom.cardSearch.value;
      if (query.trim()) {
        const groups = Core.buildGroups(library, state).groups;
        Core.searchGroups(groups, query).forEach((group) => expandedWordKeys.add(group.key));
      }
      renderCardList();
    });
    dom.cardSearchClear.addEventListener('click', () => {
      dom.cardSearch.value = '';
      renderCardList();
      dom.cardSearch.focus();
    });
    dom.cardToggleAll.addEventListener('click', toggleAllVisibleGroups);
    dom.cardUndo.addEventListener('click', undoCardDelete);

    dom.backupExport.addEventListener('click', handleExportBackup);
    dom.backupFile.addEventListener('change', handleImportBackupFile);
    dom.toastUndo.addEventListener('click', undoToastAction);
    dom.btnTop.addEventListener('click', scrollToTop);

    window.addEventListener('scroll', onScroll, { passive: true });
    document.addEventListener('keydown', onGlobalKeydown);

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
      resetCardDialogState();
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
    updateScrollUi();
  }

  init();
})();
