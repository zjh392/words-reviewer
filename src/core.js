(function (root) {
  'use strict';

  const BACKUP_SCHEMA = 'words-reviewer-backup';
  const CLOUD_SCHEMA = 'words-reviewer-cloud';
  const COVERS = ['none', 'zh', 'en'];
  const TABS = ['active', 'proficient'];
  const FONT_SIZES = ['small', 'standard', 'large'];
  const DEFAULT_PREFS = Object.freeze({ cover: 'none', showWord: false, tab: 'active', fontSize: 'standard' });

  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }

  function wordKey(word) {
    return String(word ?? '').trim().toLowerCase();
  }

  function cleanWord(word) {
    return String(word ?? '').replace(/\s+/g, ' ').trim();
  }

  function cleanCustomField(value) {
    const lines = String(value ?? '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[ \t]+/g, ' ').trim());
    while (lines.length > 0 && lines[0] === '') lines.shift();
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    return lines.join('\n');
  }

  function normalizeForCompare(value) {
    return String(value ?? '').replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
  }

  function pairKey(zh, en) {
    return `${normalizeForCompare(zh)}\u0000${normalizeForCompare(en)}`;
  }

  function defaultPrefs() {
    return { ...DEFAULT_PREFS };
  }

  function defaultState() {
    return {
      version: 1,
      proficient: {},
      customCards: [],
      importEdits: {},
      deletedImported: [],
      prefs: defaultPrefs(),
    };
  }

  function cloneState(state) {
    const base = isPlainObject(state) ? state : {};
    const proficient = {};
    if (isPlainObject(base.proficient)) {
      for (const [key, value] of Object.entries(base.proficient)) {
        if (typeof value === 'string') proficient[key] = value;
      }
    }

    const customCards = Array.isArray(base.customCards)
      ? base.customCards.filter(isPlainObject).map((card) => ({
        id: card.id,
        word: card.word,
        zh: card.zh,
        en: card.en,
        createdAt: card.createdAt,
      }))
      : [];

    const importEdits = {};
    if (isPlainObject(base.importEdits)) {
      for (const [id, edit] of Object.entries(base.importEdits)) {
        if (!isPlainObject(edit)) continue;
        importEdits[id] = {
          word: edit.word,
          zh: edit.zh,
          en: edit.en,
          updatedAt: edit.updatedAt,
        };
      }
    }

    const deletedImported = Array.isArray(base.deletedImported)
      ? [...new Set(base.deletedImported.filter((id) => typeof id === 'string'))]
      : [];

    return {
      version: 1,
      proficient,
      customCards,
      importEdits,
      deletedImported,
      prefs: { ...DEFAULT_PREFS, ...(isPlainObject(base.prefs) ? base.prefs : {}) },
    };
  }

  function normalizeProficient(raw, warnings, label) {
    const result = {};
    if (!isPlainObject(raw)) {
      warnings.push(`${label}中的熟练标记格式不正确，已忽略。`);
      return result;
    }
    for (const [rawKey, rawValue] of Object.entries(raw)) {
      const key = wordKey(rawKey);
      if (!key) {
        warnings.push(`${label}中存在空的单词标记，已忽略。`);
        continue;
      }
      if (typeof rawValue !== 'string' || !rawValue.trim()) {
        warnings.push(`${label}中「${rawKey}」的熟练时间无效，已忽略。`);
        continue;
      }
      if (Object.prototype.hasOwnProperty.call(result, key)) {
        warnings.push(`${label}中存在重复的单词标记「${rawKey}」，已保留第一条。`);
        continue;
      }
      result[key] = rawValue.trim();
    }
    return result;
  }

  function cleanCard(raw) {
    if (!isPlainObject(raw)) return { error: '不是有效对象' };
    const word = cleanWord(raw.word);
    const zh = cleanCustomField(raw.zh);
    const en = cleanCustomField(raw.en);
    if (!word || !zh || !en) return { error: '缺少单词、中文例句或英文例句' };
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) return { error: '缺少有效的卡片编号' };
    const createdAt = typeof raw.createdAt === 'string' && raw.createdAt.trim()
      ? raw.createdAt.trim()
      : new Date().toISOString();
    return { card: { id, word, zh, en, createdAt } };
  }

  function cleanCardList(rawCards, warnings, label) {
    if (!Array.isArray(rawCards)) {
      warnings.push(`${label}中的自制卡片列表格式不正确，已忽略。`);
      return [];
    }
    const result = [];
    const ids = new Set();
    const pairs = new Set();
    for (const raw of rawCards) {
      const cleaned = cleanCard(raw);
      if (cleaned.error) {
        warnings.push(`${label}中有一条自制卡片${cleaned.error}，已忽略。`);
        continue;
      }
      const card = cleaned.card;
      if (ids.has(card.id)) {
        warnings.push(`${label}中存在重复的卡片编号「${card.id}」，已忽略后一条。`);
        continue;
      }
      const key = `${wordKey(card.word)}\u0000${pairKey(card.zh, card.en)}`;
      if (pairs.has(key)) {
        warnings.push(`${label}中存在重复的自制例句「${card.word}」，已忽略后一条。`);
        continue;
      }
      ids.add(card.id);
      pairs.add(key);
      result.push(card);
    }
    return result;
  }

  function normalizeImportEdits(raw, warnings, label) {
    const result = {};
    if (!isPlainObject(raw)) {
      warnings.push(`${label}中的例句修改记录格式不正确，已忽略。`);
      return result;
    }
    for (const [rawId, rawEdit] of Object.entries(raw)) {
      const id = rawId.trim();
      if (!id || !isPlainObject(rawEdit)) {
        warnings.push(`${label}中存在无效的例句修改记录，已忽略。`);
        continue;
      }
      const word = cleanWord(rawEdit.word);
      const zh = cleanCustomField(rawEdit.zh);
      const en = cleanCustomField(rawEdit.en);
      if (!word || !zh || !en) {
        warnings.push(`${label}中「${id}」的例句修改缺少内容，已忽略。`);
        continue;
      }
      const updatedAt = typeof rawEdit.updatedAt === 'string' && rawEdit.updatedAt.trim()
        ? rawEdit.updatedAt.trim()
        : new Date().toISOString();
      result[id] = { word, zh, en, updatedAt };
    }
    return result;
  }

  function normalizeDeletedImported(raw, warnings, label) {
    const result = [];
    if (!Array.isArray(raw)) {
      warnings.push(`${label}中的已删除例句记录格式不正确，已忽略。`);
      return result;
    }
    const seen = new Set();
    for (const item of raw) {
      if (typeof item !== 'string' || !item.trim()) {
        warnings.push(`${label}中存在无效的已删除例句编号，已忽略。`);
        continue;
      }
      const id = item.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      result.push(id);
    }
    return result;
  }

  function normalizePrefs(raw, warnings, label) {
    const prefs = defaultPrefs();
    if (raw === undefined) {
      warnings.push(`${label}缺少阅读偏好，已使用默认值。`);
      return prefs;
    }
    if (!isPlainObject(raw)) {
      warnings.push(`${label}中的阅读偏好格式不正确，已使用默认值。`);
      return prefs;
    }
    if (COVERS.includes(raw.cover)) prefs.cover = raw.cover;
    else if (raw.cover !== undefined) warnings.push(`${label}中的遮罩偏好无效，已使用“不遮”。`);

    if (typeof raw.showWord === 'boolean') prefs.showWord = raw.showWord;
    else if (raw.showWord !== undefined) warnings.push(`${label}中的“显示单词”偏好无效，已使用关闭。`);

    if (TABS.includes(raw.tab)) prefs.tab = raw.tab;
    else if (raw.tab !== undefined) warnings.push(`${label}中的页签偏好无效，已使用“待复习”。`);

    if (FONT_SIZES.includes(raw.fontSize)) prefs.fontSize = raw.fontSize;
    else if (raw.fontSize !== undefined) warnings.push(`${label}中的字号偏好无效，已使用“标准”。`);

    return prefs;
  }

  function normalizeStoredState(raw) {
    const warnings = [];
    if (!isPlainObject(raw)) {
      warnings.push('本机进度格式无效，已使用默认状态。');
      return { state: defaultState(), warnings };
    }
    if (raw.version !== 1) {
      warnings.push('本机进度版本异常，已按当前版本读取。');
    }
    const state = {
      version: 1,
      proficient: normalizeProficient(raw.proficient, warnings, '本机进度'),
      customCards: cleanCardList(raw.customCards, warnings, '本机进度'),
      importEdits: normalizeImportEdits(raw.importEdits, warnings, '本机进度'),
      deletedImported: normalizeDeletedImported(raw.deletedImported, warnings, '本机进度'),
      prefs: normalizePrefs(raw.prefs, warnings, '本机进度'),
    };
    return { state, warnings };
  }

  function embeddedWordMaps(library) {
    const order = new Map();
    const words = new Map();
    const baseWords = Array.isArray(library && library.words) ? library.words : [];
    baseWords.forEach((entry, index) => {
      const key = wordKey(entry && entry.word);
      if (!key) return;
      if (!order.has(key)) order.set(key, index);
      if (!words.has(key)) words.set(key, String(entry.word ?? '').trim());
    });
    return { order, words, baseWords };
  }

  function canonicalWord(library, groups, key, fallback) {
    const target = groups.find((group) => group.key === key);
    if (target) return target.word;
    const { words } = embeddedWordMaps(library);
    if (words.has(key)) return words.get(key);
    return fallback;
  }

  function buildGroups(library, state) {
    const safeState = isPlainObject(state) ? state : {};
    const cards = Array.isArray(safeState.customCards) ? safeState.customCards : [];
    const edits = isPlainObject(safeState.importEdits) ? safeState.importEdits : {};
    const deleted = new Set(Array.isArray(safeState.deletedImported) ? safeState.deletedImported : []);
    const proficientMap = isPlainObject(safeState.proficient) ? safeState.proficient : {};
    const { order: embeddedOrder, words: embeddedWords, baseWords } = embeddedWordMaps(library);

    const groupMap = new Map();

    function getOrCreateGroup(entryWord) {
      const key = wordKey(entryWord);
      if (!key) return null;
      let group = groupMap.get(key);
      if (!group) {
        group = {
          key,
          word: embeddedWords.get(key) ?? cleanWord(entryWord),
          sentences: [],
          seen: new Set(),
        };
        groupMap.set(key, group);
      }
      return group;
    }

    function addToGroup(group, sentence) {
      if (!group || !sentence.zh || !sentence.en) return;
      const key = pairKey(sentence.zh, sentence.en);
      if (group.seen.has(key)) return;
      group.seen.add(key);
      group.sentences.push({
        id: String(sentence.id),
        zh: String(sentence.zh),
        en: String(sentence.en),
        source: sentence.source,
      });
    }

    function resolveEmbedded(sentence, originalWord) {
      const edit = isPlainObject(edits[sentence.id]) ? edits[sentence.id] : null;
      const entryWord = edit && edit.word ? edit.word : originalWord;
      const zh = edit && edit.zh ? edit.zh : sentence.zh;
      const en = edit && edit.en ? edit.en : sentence.en;
      const originalKey = wordKey(originalWord);
      const entryKey = wordKey(entryWord);
      return { id: sentence.id, zh, en, entryWord, entryKey, originalKey };
    }

    // Pass 1: sentences that stay under their original word (order preserved).
    for (const word of baseWords) {
      const sentences = Array.isArray(word.sentences) ? word.sentences : [];
      for (const sentence of sentences) {
        if (deleted.has(sentence.id)) continue;
        const entry = resolveEmbedded(sentence, word.word);
        if (entry.entryKey !== entry.originalKey) continue;
        addToGroup(getOrCreateGroup(word.word), {
          id: entry.id,
          zh: entry.zh,
          en: entry.en,
          source: 'import',
        });
      }
    }

    // Pass 2: sentences moved to another word by an edit, appended after target's own.
    for (const word of baseWords) {
      const sentences = Array.isArray(word.sentences) ? word.sentences : [];
      for (const sentence of sentences) {
        if (deleted.has(sentence.id)) continue;
        const entry = resolveEmbedded(sentence, word.word);
        if (entry.entryKey === entry.originalKey) continue;
        addToGroup(getOrCreateGroup(entry.entryWord), {
          id: entry.id,
          zh: entry.zh,
          en: entry.en,
          source: 'import',
        });
      }
    }

    const sortedCustom = cards
      .map((card, index) => ({ card, index }))
      .filter(({ card }) => isPlainObject(card) && wordKey(card.word) && card.zh && card.en)
      .sort((a, b) => {
        const timeA = String(a.card.createdAt ?? '');
        const timeB = String(b.card.createdAt ?? '');
        return timeA.localeCompare(timeB) || a.index - b.index;
      });

    for (const { card } of sortedCustom) {
      addToGroup(getOrCreateGroup(card.word), {
        id: card.id,
        zh: card.zh,
        en: card.en,
        source: 'custom',
      });
    }

    const ordered = [...groupMap.values()].sort((a, b) => {
      const orderA = embeddedOrder.has(a.key) ? embeddedOrder.get(a.key) : Infinity;
      const orderB = embeddedOrder.has(b.key) ? embeddedOrder.get(b.key) : Infinity;
      if (orderA !== orderB) return orderA - orderB;
      if (orderA === Infinity) {
        return a.key.localeCompare(b.key, 'en') || a.word.localeCompare(b.word, 'en');
      }
      return 0;
    });

    const groups = ordered.map((group) => ({
      key: group.key,
      word: group.word,
      proficient: Boolean(proficientMap[group.key]),
      sentences: group.sentences,
    }));

    const active = groups.filter((group) => !group.proficient);
    const proficient = groups.filter((group) => group.proficient);
    const countSentences = (list) => list.reduce((sum, group) => sum + group.sentences.length, 0);

    return {
      groups,
      active,
      proficient,
      counts: {
        activeWords: active.length,
        activeSentences: countSentences(active),
        proficientWords: proficient.length,
        proficientSentences: countSentences(proficient),
      },
    };
  }

  function searchGroups(groups, query) {
    const list = Array.isArray(groups) ? groups : [];
    const needle = String(query ?? '').trim().toLowerCase();
    if (!needle) return list.slice();
    return list.filter((group) => {
      if (String(group.word ?? '').toLowerCase().includes(needle)) return true;
      return (group.sentences || []).some((sentence) => (
        String(sentence.zh ?? '').toLowerCase().includes(needle)
        || String(sentence.en ?? '').toLowerCase().includes(needle)
      ));
    });
  }

  function suggestWordGroups(groups, query, limit) {
    const list = Array.isArray(groups) ? groups : [];
    const needle = String(query ?? '').trim().toLowerCase();
    if (!needle) return [];
    const max = Number.isInteger(limit) && limit > 0 ? limit : 8;
    const scored = [];
    list.forEach((group, order) => {
      const word = String(group && group.word != null ? group.word : '');
      const lower = word.toLowerCase();
      const index = lower.indexOf(needle);
      if (index === -1) return;
      const rank = lower === needle ? 0 : index === 0 ? 1 : 2;
      scored.push({ group, word, lower, rank, order });
    });
    scored.sort((a, b) => (
      a.rank - b.rank
      || a.word.length - b.word.length
      || (a.lower < b.lower ? -1 : a.lower > b.lower ? 1 : 0)
      || a.order - b.order
    ));
    return scored.slice(0, max).map((entry) => entry.group);
  }

  function fieldError(word, zh, en) {
    const missing = [];
    if (!word) missing.push('单词');
    if (!zh) missing.push('中文例句');
    if (!en) missing.push('英文例句');
    if (missing.length === 0) return null;
    return {
      code: 'EMPTY_FIELD',
      message: `请填写${missing.join('、')}。`,
    };
  }

  function generateCustomId() {
    return `c-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  function createCustomCard(state, library, input, meta) {
    const options = meta || {};
    const word = cleanWord(input && input.word);
    const zh = cleanCustomField(input && input.zh);
    const en = cleanCustomField(input && input.en);
    const missing = fieldError(word, zh, en);
    if (missing) return { ok: false, error: missing };

    const key = wordKey(word);
    const currentGroups = buildGroups(library, state).groups;
    const target = currentGroups.find((group) => group.key === key);
    const wantedPair = pairKey(zh, en);
    if (target && target.sentences.some((sentence) => pairKey(sentence.zh, sentence.en) === wantedPair)) {
      return {
        ok: false,
        error: { code: 'DUPLICATE_CARD', message: '这个单词下已经有完全相同的例句了，不能重复添加。' },
      };
    }

    const next = cloneState(state);
    const card = {
      id: options.id ?? generateCustomId(),
      word: canonicalWord(library, currentGroups, key, word),
      zh,
      en,
      createdAt: options.now ?? new Date().toISOString(),
    };
    next.customCards.push(card);
    return { ok: true, state: next, card: { ...card } };
  }

  function findCard(groups, ref) {
    if (!ref || typeof ref.id !== 'string') return null;
    for (const group of groups) {
      for (const sentence of group.sentences) {
        if (sentence.source === ref.source && sentence.id === ref.id) {
          return { group, sentence };
        }
      }
    }
    return null;
  }

  function updateCard(state, library, ref, input, meta) {
    const options = meta || {};
    const word = cleanWord(input && input.word);
    const zh = cleanCustomField(input && input.zh);
    const en = cleanCustomField(input && input.en);
    const missing = fieldError(word, zh, en);
    if (missing) return { ok: false, error: missing };

    const current = buildGroups(library, state).groups;
    const found = findCard(current, ref);
    if (!found) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: '找不到要修改的卡片，可能已经被删除。' },
      };
    }

    const targetKey = wordKey(word);
    const targetGroup = current.find((group) => group.key === targetKey);
    const wantedPair = pairKey(zh, en);
    if (targetGroup && targetGroup.sentences.some((sentence) => {
      const isSelf = sentence.source === ref.source && sentence.id === ref.id;
      return !isSelf && pairKey(sentence.zh, sentence.en) === wantedPair;
    })) {
      return {
        ok: false,
        error: { code: 'DUPLICATE_CARD', message: '这个单词下已经有完全相同的例句了，不能重复添加。' },
      };
    }

    const finalWord = canonicalWord(library, current, targetKey, word);
    const next = cloneState(state);

    if (ref.source === 'custom') {
      const card = next.customCards.find((entry) => entry.id === ref.id);
      if (!card) {
        return {
          ok: false,
          error: { code: 'NOT_FOUND', message: '找不到要修改的卡片，可能已经被删除。' },
        };
      }
      card.word = finalWord;
      card.zh = zh;
      card.en = en;
      return { ok: true, state: next, card: { ...card, source: 'custom' } };
    }

    const now = options.now ?? new Date().toISOString();
    next.importEdits[ref.id] = { word: finalWord, zh, en, updatedAt: now };
    return {
      ok: true,
      state: next,
      card: { id: ref.id, word: finalWord, zh, en, source: 'import', updatedAt: now },
    };
  }

  function deleteCard(state, library, ref) {
    const next = cloneState(state);
    if (!ref || typeof ref.id !== 'string') return next;
    const before = buildGroups(library, state);

    if (ref.source === 'custom') {
      const index = next.customCards.findIndex((card) => card.id === ref.id);
      if (index === -1) return next;
      next.customCards.splice(index, 1);
    } else if (ref.source === 'import') {
      const exists = before.groups.some((group) => group.sentences.some(
        (sentence) => sentence.source === 'import' && sentence.id === ref.id,
      ));
      if (!exists) return next;
      if (!next.deletedImported.includes(ref.id)) next.deletedImported.push(ref.id);
      delete next.importEdits[ref.id];
    } else {
      return next;
    }

    const after = buildGroups(library, next);
    const remainingKeys = new Set(after.groups.map((group) => group.key));
    for (const group of before.groups) {
      if (!remainingKeys.has(group.key)) {
        delete next.proficient[group.key];
      }
    }
    return next;
  }

  function deleteCustomCard(state, library, cardId) {
    return deleteCard(state, library, { source: 'custom', id: cardId });
  }

  function setProficient(state, key, on, now) {
    const next = cloneState(state);
    const normalized = wordKey(key);
    if (!normalized) return next;
    if (on) next.proficient[normalized] = now ?? new Date().toISOString();
    else delete next.proficient[normalized];
    return next;
  }

  function exportBackup(state, now) {
    const safe = cloneState(state);
    const backup = {
      schema: BACKUP_SCHEMA,
      version: 1,
      exportedAt: now ?? new Date().toISOString(),
      proficient: safe.proficient,
      customCards: safe.customCards,
      importEdits: safe.importEdits,
      deletedImported: safe.deletedImported,
      prefs: safe.prefs,
    };
    return JSON.stringify(backup, null, 2);
  }

  function parseBackupText(text) {
    let data;
    try {
      data = JSON.parse(String(text ?? ''));
    } catch (error) {
      return { ok: false, errors: ['备份文件不是有效的 JSON。'] };
    }
    if (!isPlainObject(data)) {
      return { ok: false, errors: ['备份内容必须是一个 JSON 对象。'] };
    }

    const errors = [];
    if (data.schema !== BACKUP_SCHEMA) errors.push('这不是本工具导出的备份文件（schema 不匹配）。');
    if (data.version !== 1) errors.push('不支持的备份版本，仅支持版本 1。');
    if (!isPlainObject(data.proficient)) errors.push('备份中的熟练进度格式不正确。');
    if (!Array.isArray(data.customCards)) errors.push('备份中的自制卡片列表格式不正确。');
    if (errors.length > 0) return { ok: false, errors };

    const warnings = [];
    const state = {
      version: 1,
      proficient: normalizeProficient(data.proficient, warnings, '备份'),
      customCards: cleanCardList(data.customCards, warnings, '备份'),
      importEdits: normalizeImportEdits(data.importEdits, warnings, '备份'),
      deletedImported: normalizeDeletedImported(data.deletedImported, warnings, '备份'),
      prefs: normalizePrefs(data.prefs, warnings, '备份'),
    };
    return { ok: true, state, warnings };
  }

  function cloudDataFromState(state) {
    const safe = cloneState(state);
    return {
      proficient: safe.proficient,
      customCards: safe.customCards,
      importEdits: safe.importEdits,
      deletedImported: safe.deletedImported,
    };
  }

  function canonicalJson(value) {
    if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
    if (isPlainObject(value)) {
      return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
  }

  function cloudFingerprint(stateOrData) {
    const data = isPlainObject(stateOrData) && ('prefs' in stateOrData || 'version' in stateOrData)
      ? cloudDataFromState(stateOrData)
      : stateOrData;
    return canonicalJson(data);
  }

  function normalizeCloudFields(raw, warnings, label) {
    return {
      proficient: normalizeProficient(raw.proficient, warnings, label),
      customCards: cleanCardList(raw.customCards, warnings, label),
      importEdits: normalizeImportEdits(raw.importEdits, warnings, label),
      deletedImported: normalizeDeletedImported(raw.deletedImported, warnings, label),
    };
  }

  function buildCloudEnvelope(state, now) {
    return {
      schema: CLOUD_SCHEMA,
      version: 1,
      updatedAt: now ?? new Date().toISOString(),
      data: cloudDataFromState(state),
    };
  }

  function parseCloudText(text) {
    let envelope;
    try {
      envelope = JSON.parse(String(text ?? ''));
    } catch (error) {
      return { ok: false, errors: ['云端文件不是有效的 JSON。'] };
    }
    if (!isPlainObject(envelope)) {
      return { ok: false, errors: ['云端文件内容必须是一个 JSON 对象。'] };
    }
    const errors = [];
    if (envelope.schema !== CLOUD_SCHEMA) errors.push('云端文件的 schema 不匹配。');
    if (envelope.version !== 1) errors.push('不支持的云端文件版本，仅支持版本 1。');
    if (!isPlainObject(envelope.data)) {
      errors.push('云端文件缺少 data 对象。');
    } else {
      const data = envelope.data;
      if (!isPlainObject(data.proficient)) errors.push('云端数据 proficient 格式不正确。');
      if (!Array.isArray(data.customCards)) errors.push('云端数据 customCards 格式不正确。');
      if (!isPlainObject(data.importEdits)) errors.push('云端数据 importEdits 格式不正确。');
      if (!Array.isArray(data.deletedImported)) errors.push('云端数据 deletedImported 格式不正确。');
    }
    if (errors.length > 0) return { ok: false, errors };

    const warnings = [];
    const data = normalizeCloudFields(envelope.data, warnings, '云端');
    return {
      ok: true,
      updatedAt: typeof envelope.updatedAt === 'string' ? envelope.updatedAt : '',
      data,
      warnings,
    };
  }

  function applyCloudData(state, data) {
    const next = cloneState(state);
    const normalized = normalizeCloudFields(isPlainObject(data) ? data : {}, [], '云端');
    next.proficient = normalized.proficient;
    next.customCards = normalized.customCards;
    next.importEdits = normalized.importEdits;
    next.deletedImported = normalized.deletedImported;
    return next;
  }

  function mergeCloudData(localState, remoteData) {
    const local = cloneState(localState);
    const remote = normalizeCloudFields(isPlainObject(remoteData) ? remoteData : {}, [], '云端');
    const proficient = { ...remote.proficient, ...local.proficient };
    const customCards = cleanCardList([...local.customCards, ...remote.customCards], [], '合并');
    const importEdits = {};
    const ids = new Set([...Object.keys(remote.importEdits), ...Object.keys(local.importEdits)]);
    for (const id of ids) {
      const localEdit = local.importEdits[id];
      const remoteEdit = remote.importEdits[id];
      if (localEdit && remoteEdit) {
        importEdits[id] = String(localEdit.updatedAt || '') >= String(remoteEdit.updatedAt || '')
          ? localEdit
          : remoteEdit;
      } else {
        importEdits[id] = localEdit || remoteEdit;
      }
    }
    const deletedImported = [...new Set([...remote.deletedImported, ...local.deletedImported])];
    return { ...local, proficient, customCards, importEdits, deletedImported };
  }

  function isCloudDataEmpty(data) {
    const safe = isPlainObject(data) ? data : {};
    return Object.keys(isPlainObject(safe.proficient) ? safe.proficient : {}).length === 0
      && (!Array.isArray(safe.customCards) || safe.customCards.length === 0)
      && Object.keys(isPlainObject(safe.importEdits) ? safe.importEdits : {}).length === 0
      && (!Array.isArray(safe.deletedImported) || safe.deletedImported.length === 0);
  }

  root.WordsReviewerCore = {
    defaultState,
    normalizeStoredState,
    parseBackupText,
    exportBackup,
    cloudDataFromState,
    cloudFingerprint,
    buildCloudEnvelope,
    parseCloudText,
    applyCloudData,
    mergeCloudData,
    isCloudDataEmpty,
    wordKey,
    cleanCustomField,
    normalizeForCompare,
    buildGroups,
    searchGroups,
    suggestWordGroups,
    createCustomCard,
    updateCard,
    deleteCard,
    deleteCustomCard,
    setProficient,
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);
