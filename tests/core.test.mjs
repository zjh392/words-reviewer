import test from 'node:test';
import assert from 'node:assert/strict';

await import('../src/core.js');
const Core = globalThis.WordsReviewerCore;
const NOW = '2026-12-28T00:00:00.000Z';

const library = {
  version: 1,
  generatedAt: NOW,
  sourceLabel: 'fixture',
  words: [
    {
      id: 'w:abandon',
      word: 'abandon',
      sentences: [
        { id: 's:abandon:1', zh: '他放弃了', en: 'He abandoned it.', source: 'import' },
        { id: 's:abandon:2', zh: '放弃希望', en: 'abandon hope', source: 'import' },
      ],
    },
    {
      id: 'w:zebra',
      word: 'zebra',
      sentences: [{ id: 's:zebra:1', zh: '斑马在跑', en: 'The zebra runs.', source: 'import' }],
    },
  ],
  report: {
    stats: {
      scannedFiles: 2,
      matchedNotes: 2,
      emptyNotes: 0,
      nonEmptyNotes: 2,
      importedWords: 2,
      importedSentences: 3,
      warnings: 0,
    },
    warnings: [],
  },
};

function stateWith(overrides = {}) {
  return {
    version: 1,
    proficient: {},
    customCards: [],
    importEdits: {},
    deletedImported: [],
    prefs: { cover: 'none', showWord: false, tab: 'active', fontSize: 'standard' },
    ...overrides,
  };
}

test('defaultState returns a fresh default state each call', () => {
  const a = Core.defaultState();
  const b = Core.defaultState();
  assert.deepEqual(a, {
    version: 1,
    proficient: {},
    customCards: [],
    importEdits: {},
    deletedImported: [],
    prefs: { cover: 'none', showWord: false, tab: 'active', fontSize: 'standard' },
  });
  assert.notEqual(a, b);
  assert.notEqual(a.prefs, b.prefs);
  a.prefs.cover = 'zh';
  assert.equal(b.prefs.cover, 'none');
});

test('cleanCustomField preserves internal line breaks and normalizes whitespace', () => {
  assert.equal(Core.cleanCustomField('  Hello   world \r\n\r\n  Second\tline  '), 'Hello world\n\nSecond line');
  assert.equal(Core.cleanCustomField('\n\n  第一行  \n 第二行 \n\n'), '第一行\n第二行');
  assert.equal(Core.cleanCustomField('   '), '');
  assert.equal(Core.normalizeForCompare('  A   b\tC\nD  '), 'A b C D');
  assert.equal(Core.wordKey('  Abandon  '), 'abandon');
});

test('buildGroups merges embedded and custom cards, dedupes pairs, and partitions by proficiency', () => {
  const state = stateWith({
    proficient: { zebra: NOW, beta: NOW },
    customCards: [
      { id: 'c1', word: 'abandon', zh: '新句子', en: 'A new sentence.', createdAt: '2026-12-28T01:00:00.000Z' },
      { id: 'c2', word: 'Abandon', zh: ' 他放弃了 ', en: 'He   abandoned it.', createdAt: '2026-12-28T02:00:00.000Z' },
      { id: 'c3', word: 'beta', zh: '贝塔', en: 'beta', createdAt: '2026-12-28T03:00:00.000Z' },
      { id: 'c4', word: 'Alpha', zh: '阿尔法', en: 'alpha', createdAt: '2026-12-28T04:00:00.000Z' },
      { id: 'c5', word: 'Beta', zh: '贝塔二', en: 'beta two', createdAt: '2026-12-28T05:00:00.000Z' },
    ],
  });

  const result = Core.buildGroups(library, state);
  assert.deepEqual(result.groups.map((g) => g.word), ['abandon', 'zebra', 'Alpha', 'beta']);
  assert.deepEqual(result.groups[0].sentences.map((s) => `${s.zh}|${s.en}|${s.source}`), [
    '他放弃了|He abandoned it.|import',
    '放弃希望|abandon hope|import',
    '新句子|A new sentence.|custom',
  ]);
  assert.deepEqual(result.groups[3].sentences.map((s) => s.en), ['beta', 'beta two']);
  assert.equal(result.groups[0].proficient, false);
  assert.equal(result.groups[1].proficient, true);
  assert.equal(result.groups[2].proficient, false);
  assert.equal(result.groups[3].proficient, true);
  assert.deepEqual(result.active.map((g) => g.word), ['abandon', 'Alpha']);
  assert.deepEqual(result.proficient.map((g) => g.word), ['zebra', 'beta']);
  assert.deepEqual(result.counts, {
    activeWords: 2,
    activeSentences: 4,
    proficientWords: 2,
    proficientSentences: 3,
  });
  assert.equal(state.customCards.length, 5);
});

test('buildGroups keeps orphan proficient marks dormant without creating a group', () => {
  const state = stateWith({ proficient: { ghost: NOW } });
  const result = Core.buildGroups(library, state);
  assert.deepEqual(result.groups.map((g) => g.word), ['abandon', 'zebra']);
  assert.equal(state.proficient.ghost, NOW);
});

test('createCustomCard rejects blank fields with EMPTY_FIELD', () => {
  const state = stateWith();
  for (const input of [
    { word: '   ', zh: '中文', en: 'English' },
    { word: 'word', zh: ' \n ', en: 'English' },
    { word: 'word', zh: '中文', en: '\n\t' },
  ]) {
    const result = Core.createCustomCard(state, library, input);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'EMPTY_FIELD');
    assert.match(result.error.message, /[\u3400-\u9FFF]/);
  }
  assert.deepEqual(state, stateWith());
});

test('createCustomCard normalizes fields, preserves multiline content, and does not mutate inputs', () => {
  const state = stateWith();
  const result = Core.createCustomCard(
    state,
    library,
    { word: '  Quokka   joey  ', zh: '  短尾矮袋鼠   很友好 \n\n 喜欢微笑  ', en: '  The quokka   is friendly.\r\n\r\nIt smiles.  ' },
    { id: 'c-quokka', now: NOW },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.card, {
    id: 'c-quokka',
    word: 'Quokka joey',
    zh: '短尾矮袋鼠 很友好\n\n喜欢微笑',
    en: 'The quokka is friendly.\n\nIt smiles.',
    createdAt: NOW,
  });
  assert.equal(result.state.customCards.length, 1);
  assert.equal(state.customCards.length, 0);
  assert.notEqual(result.state, state);
  assert.notEqual(result.state.customCards, state.customCards);
});

test('createCustomCard reuses existing word casing/group and appends after embedded sentences', () => {
  const state = stateWith({ proficient: { abandon: NOW } });
  const result = Core.createCustomCard(
    state,
    library,
    { word: 'ABANDON', zh: '新的例句', en: 'A new example.' },
    { id: 'c1', now: NOW },
  );
  assert.equal(result.ok, true);
  assert.equal(result.card.word, 'abandon');
  assert.equal(result.state.proficient.abandon, NOW);

  const groups = Core.buildGroups(library, result.state);
  const abandon = groups.proficient.find((g) => g.key === 'abandon');
  assert.ok(abandon);
  assert.deepEqual(abandon.sentences.map((s) => s.en), ['He abandoned it.', 'abandon hope', 'A new example.']);
  assert.equal(groups.active.some((g) => g.key === 'abandon'), false);
});

test('createCustomCard rejects duplicates across embedded and custom sentences after whitespace normalization', () => {
  const state = stateWith();
  const embeddedDup = Core.createCustomCard(
    state,
    library,
    { word: 'Abandon', zh: ' 他放弃了 ', en: 'He   abandoned\tit.' },
    { id: 'c1', now: NOW },
  );
  assert.equal(embeddedDup.ok, false);
  assert.equal(embeddedDup.error.code, 'DUPLICATE_CARD');
  assert.match(embeddedDup.error.message, /重复/);

  const first = Core.createCustomCard(
    state,
    library,
    { word: 'Quokka', zh: '短尾矮袋鼠\n很友好', en: 'The quokka is friendly.\nIt smiles.' },
    { id: 'c1', now: NOW },
  );
  assert.equal(first.ok, true);
  const customDup = Core.createCustomCard(
    first.state,
    library,
    { word: 'quokka', zh: '短尾矮袋鼠 很友好', en: 'The quokka is friendly.  It smiles.' },
    { id: 'c2', now: NOW },
  );
  assert.equal(customDup.ok, false);
  assert.equal(customDup.error.code, 'DUPLICATE_CARD');

  const caseDiff = Core.createCustomCard(
    first.state,
    library,
    { word: 'quokka', zh: '短尾矮袋鼠\n很友好', en: 'the quokka is friendly.\nIt smiles.' },
    { id: 'c3', now: NOW },
  );
  assert.equal(caseDiff.ok, true);
});

test('createCustomCard generates a default id and handles custom-only new words', () => {
  const dateNow = Date.now;
  const random = Math.random;
  Date.now = () => 1700000000000;
  Math.random = () => 0.123456789;
  try {
    const result = Core.createCustomCard(stateWith(), library, { word: 'Quokka', zh: '短尾矮袋鼠', en: 'quokka' });
    assert.equal(result.ok, true);
    assert.equal(result.card.id, 'c-loyw3v28-4fzzzx');
    assert.match(result.card.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  } finally {
    Date.now = dateNow;
    Math.random = random;
  }
});

test('setProficient archives and restores the whole word without mutating the previous state', () => {
  const state = stateWith({
    customCards: [{ id: 'c1', word: 'abandon', zh: '新句子', en: 'A new sentence.', createdAt: NOW }],
  });
  const marked = Core.setProficient(state, 'abandon', true, NOW);
  assert.equal(marked.proficient.abandon, NOW);
  assert.equal(state.proficient.abandon, undefined);
  assert.notEqual(marked, state);

  const before = Core.buildGroups(library, marked);
  assert.equal(before.active.some((g) => g.key === 'abandon'), false);
  assert.equal(before.proficient.find((g) => g.key === 'abandon').sentences.length, 3);

  const restored = Core.setProficient(marked, 'abandon', false, '2026-12-29T00:00:00.000Z');
  assert.equal('abandon' in restored.proficient, false);
  assert.equal(marked.proficient.abandon, NOW);
  const after = Core.buildGroups(library, restored);
  assert.equal(after.active.find((g) => g.key === 'abandon').sentences.length, 3);
});

test('updateCard edits a custom card in place, keeps its group, and canonicalizes an existing word', () => {
  const state = stateWith({
    proficient: { abandon: NOW, quokka: NOW },
    customCards: [
      { id: 'q1', word: 'Quokka', zh: '旧中文', en: 'old english', createdAt: NOW },
      { id: 'q2', word: 'Quokka', zh: '第二句', en: 'second', createdAt: NOW },
    ],
  });

  const updated = Core.updateCard(
    state,
    library,
    { source: 'custom', id: 'q1' },
    { word: 'ABANDON', zh: '  新中文\n第二行 ', en: '  new   english\r\nline two ' },
    { now: NOW },
  );
  assert.equal(updated.ok, true);
  assert.equal(updated.state.customCards.find((c) => c.id === 'q1').word, 'abandon');
  assert.equal(updated.state.customCards.find((c) => c.id === 'q1').zh, '新中文\n第二行');
  assert.equal(updated.state.customCards.find((c) => c.id === 'q1').en, 'new english\nline two');
  assert.equal(state.customCards[0].zh, '旧中文');

  const groups = Core.buildGroups(library, updated.state);
  assert.deepEqual(groups.proficient.find((g) => g.key === 'abandon').sentences.map((s) => s.en), [
    'He abandoned it.',
    'abandon hope',
    'new english\nline two',
  ]);
  assert.deepEqual(groups.proficient.find((g) => g.key === 'quokka').sentences.map((s) => s.id), ['q2']);

  const unchangedWord = Core.updateCard(
    state,
    library,
    { source: 'custom', id: 'q2' },
    { word: 'quokka', zh: '新的第二句', en: 'new second' },
    { now: NOW },
  );
  assert.equal(unchangedWord.ok, true);
  assert.equal(unchangedWord.state.customCards.find((c) => c.id === 'q2').word, 'Quokka');
});

test('updateCard rejects empty fields, duplicates of other cards, and missing cards', () => {
  const state = stateWith({
    customCards: [{ id: 'q1', word: 'Quokka', zh: '短尾矮袋鼠', en: 'quokka', createdAt: NOW }],
  });

  const blank = Core.updateCard(state, library, { source: 'custom', id: 'q1' }, { word: ' ', zh: '中文', en: 'English' }, { now: NOW });
  assert.equal(blank.ok, false);
  assert.equal(blank.error.code, 'EMPTY_FIELD');

  const dup = Core.updateCard(
    state,
    library,
    { source: 'custom', id: 'q1' },
    { word: 'Abandon', zh: ' 他放弃了 ', en: 'He  abandoned it.' },
    { now: NOW },
  );
  assert.equal(dup.ok, false);
  assert.equal(dup.error.code, 'DUPLICATE_CARD');

  const missing = Core.updateCard(state, library, { source: 'custom', id: 'nope' }, { word: 'W', zh: '中', en: 'En' }, { now: NOW });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'NOT_FOUND');

  const selfSave = Core.updateCard(
    state,
    library,
    { source: 'custom', id: 'q1' },
    { word: 'Quokka', zh: '  短尾矮袋鼠 ', en: ' quokka ' },
    { now: NOW },
  );
  assert.equal(selfSave.ok, true);
  assert.equal(state.customCards[0].zh, '短尾矮袋鼠');
});

test('updateCard on an imported card stores an edit, supports word moves, and keeps embedded library immutable', () => {
  const state = stateWith({ proficient: { abandon: NOW } });
  const snapshotBefore = JSON.stringify(library);

  const textEdit = Core.updateCard(
    state,
    library,
    { source: 'import', id: 's:abandon:1' },
    { word: 'Abandon', zh: '他放弃了它', en: 'He abandoned it completely.' },
    { now: NOW },
  );
  assert.equal(textEdit.ok, true);
  assert.deepEqual(textEdit.state.importEdits['s:abandon:1'], {
    word: 'abandon',
    zh: '他放弃了它',
    en: 'He abandoned it completely.',
    updatedAt: NOW,
  });
  assert.deepEqual(state.importEdits, {});

  let groups = Core.buildGroups(library, textEdit.state);
  assert.deepEqual(groups.proficient.find((g) => g.key === 'abandon').sentences[0], {
    id: 's:abandon:1',
    zh: '他放弃了它',
    en: 'He abandoned it completely.',
    source: 'import',
  });
  assert.equal(groups.proficient.find((g) => g.key === 'abandon').sentences.length, 2);

  const moved = Core.updateCard(
    textEdit.state,
    library,
    { source: 'import', id: 's:abandon:1' },
    { word: 'Zebra', zh: '它被移到斑马组', en: 'It moved to the zebra group.' },
    { now: NOW },
  );
  assert.equal(moved.ok, true);
  groups = Core.buildGroups(library, moved.state);
  assert.equal(groups.groups.find((g) => g.key === 'abandon').sentences.length, 1);
  assert.deepEqual(groups.groups.find((g) => g.key === 'zebra').sentences.map((s) => s.id), ['s:zebra:1', 's:abandon:1']);
  assert.equal(groups.groups.find((g) => g.key === 'zebra').proficient, false);

  const brandNewWord = Core.updateCard(
    moved.state,
    library,
    { source: 'import', id: 's:zebra:1' },
    { word: '  Mountain   Zebra ', zh: '山地斑马', en: 'Mountain zebra.' },
    { now: NOW },
  );
  groups = Core.buildGroups(library, brandNewWord.state);
  assert.deepEqual(groups.groups.map((g) => g.word), ['abandon', 'zebra', 'Mountain Zebra']);
  assert.deepEqual(groups.groups[2].sentences.map((s) => s.id), ['s:zebra:1']);

  const dup = Core.updateCard(
    state,
    library,
    { source: 'import', id: 's:zebra:1' },
    { word: 'Abandon', zh: '放弃希望', en: 'abandon   hope' },
    { now: NOW },
  );
  assert.equal(dup.ok, false);
  assert.equal(dup.error.code, 'DUPLICATE_CARD');
  assert.equal(JSON.stringify(library), snapshotBefore);
});

test('deleteCard removes imported and custom cards, cleans marks for emptied groups, and ignores missing cards', () => {
  const state = stateWith({
    proficient: { abandon: NOW, zebra: NOW, quokka: NOW, ghost: NOW },
    customCards: [
      { id: 'a1', word: 'abandon', zh: '新句子', en: 'A new sentence.', createdAt: NOW },
      { id: 'q1', word: 'Quokka', zh: '短尾矮袋鼠', en: 'quokka one', createdAt: NOW },
      { id: 'q2', word: 'Quokka', zh: '短尾矮袋鼠二', en: 'quokka two', createdAt: NOW },
    ],
  });

  const afterImportCustom = Core.deleteCard(state, library, { source: 'custom', id: 'a1' });
  assert.equal(afterImportCustom.customCards.some((c) => c.id === 'a1'), false);
  assert.equal(afterImportCustom.proficient.abandon, NOW);
  assert.equal(state.customCards.length, 3);

  const afterZebra = Core.deleteCard(state, library, { source: 'import', id: 's:zebra:1' });
  assert.deepEqual(afterZebra.deletedImported, ['s:zebra:1']);
  assert.equal('zebra' in afterZebra.proficient, false);
  assert.equal(afterZebra.proficient.ghost, NOW);
  assert.equal(Core.buildGroups(library, afterZebra).groups.some((g) => g.key === 'zebra'), false);

  const afterBothAbandon = Core.deleteCard(
    Core.deleteCard(state, library, { source: 'import', id: 's:abandon:1' }),
    library,
    { source: 'import', id: 's:abandon:2' },
  );
  assert.equal('abandon' in afterBothAbandon.proficient, true, 'custom sentence still exists');
  assert.equal(Core.buildGroups(library, afterBothAbandon).groups.find((g) => g.key === 'abandon').sentences.length, 1);

  const afterQ1 = Core.deleteCard(state, library, { source: 'custom', id: 'q1' });
  assert.equal(afterQ1.proficient.quokka, NOW);
  const afterQ2 = Core.deleteCard(afterQ1, library, { source: 'custom', id: 'q2' });
  assert.equal('quokka' in afterQ2.proficient, false);
  assert.equal(Core.buildGroups(library, afterQ2).groups.some((g) => g.key === 'quokka'), false);

  const missing = Core.deleteCard(state, library, { source: 'import', id: 's:missing' });
  assert.deepEqual(missing, state);
  assert.notEqual(missing, state);
  const wrongSource = Core.deleteCard(state, library, { source: 'custom', id: 's:zebra:1' });
  assert.deepEqual(wrongSource, state);
});

test('deleting a moved imported card cleans both empty source and target group marks appropriately', () => {
  let state = stateWith({ proficient: { abandon: NOW, zebra: NOW } });
  const moved = Core.updateCard(
    state,
    library,
    { source: 'import', id: 's:abandon:1' },
    { word: 'Panda', zh: '熊猫', en: 'panda' },
    { now: NOW },
  );
  state = Core.setProficient(moved.state, 'panda', true, NOW);
  const deleted = Core.deleteCard(state, library, { source: 'import', id: 's:abandon:1' });
  assert.equal('panda' in deleted.proficient, false);
  assert.equal(deleted.proficient.abandon, NOW);
  assert.equal(deleted.proficient.zebra, NOW);
  assert.equal(Core.buildGroups(library, deleted).groups.some((g) => g.key === 'panda'), false);
});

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
  assert.deepEqual(byWord[0].sentences.map((s) => s.en), ['He abandoned it.', 'abandon hope']);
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

test('deleteCustomCard wrapper keeps prior behavior', () => {
  const state = stateWith({
    proficient: { quokka: NOW },
    customCards: [{ id: 'q1', word: 'Quokka', zh: '短尾矮袋鼠', en: 'quokka', createdAt: NOW }],
  });
  const next = Core.deleteCustomCard(state, library, 'q1');
  assert.equal(next.customCards.length, 0);
  assert.equal('quokka' in next.proficient, false);
  const missing = Core.deleteCustomCard(state, library, 'missing');
  assert.deepEqual(missing, state);
});

test('normalizeStoredState never throws and sanitizes every field with warnings', () => {
  for (const bad of [null, undefined, 'text', 42, [], true]) {
    const result = Core.normalizeStoredState(bad);
    assert.deepEqual(result.state, Core.defaultState());
    assert.ok(result.warnings.length >= 1);
  }

  const result = Core.normalizeStoredState({
    version: 99,
    proficient: {
      ' Abandon ': NOW,
      dormant: '2026-01-01T00:00:00.000Z',
      empty: '',
      number: 5,
      '': NOW,
    },
    customCards: [
      { id: 'c1', word: ' Quokka ', zh: ' 短尾矮袋鼠 ', en: ' quokka ', createdAt: NOW },
      { id: 'c2', word: '   ', zh: '中文', en: 'English' },
      { id: 'c3', word: 'Quokka', zh: '重复', en: 'duplicate', createdAt: NOW },
      { id: 'c1', word: 'Other', zh: '编号重复', en: 'duplicate id', createdAt: NOW },
      null,
    ],
    importEdits: {
      's:abandon:1': { word: 'Abandon', zh: ' 改过的中文 ', en: ' Edited   English ', updatedAt: NOW },
      's:bad': { word: ' ', zh: '中文', en: 'English' },
      nope: 'garbage',
    },
    deletedImported: ['s:abandon:2', 's:abandon:2', '', 5],
    prefs: { cover: 'zh', showWord: 'yes', tab: 'proficient', fontSize: 'large', extra: 'ignored' },
    unrelated: true,
  });

  assert.equal(result.state.version, 1);
  assert.deepEqual(result.state.proficient, { abandon: NOW, dormant: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(result.state.customCards, [
    { id: 'c1', word: 'Quokka', zh: '短尾矮袋鼠', en: 'quokka', createdAt: NOW },
    { id: 'c3', word: 'Quokka', zh: '重复', en: 'duplicate', createdAt: NOW },
  ]);
  assert.deepEqual(result.state.importEdits, {
    's:abandon:1': { word: 'Abandon', zh: '改过的中文', en: 'Edited English', updatedAt: NOW },
  });
  assert.deepEqual(result.state.deletedImported, ['s:abandon:2']);
  assert.deepEqual(result.state.prefs, { cover: 'zh', showWord: false, tab: 'proficient', fontSize: 'large' });
  assert.ok(result.warnings.length >= 8);
  assert.equal('unrelated' in result.state, false);

  const missingFields = Core.normalizeStoredState({ prefs: null, customCards: 'nope', proficient: null });
  assert.deepEqual(missingFields.state.customCards, []);
  assert.deepEqual(missingFields.state.proficient, {});
  assert.deepEqual(missingFields.state.importEdits, {});
  assert.deepEqual(missingFields.state.deletedImported, []);
  assert.deepEqual(missingFields.state.prefs, { cover: 'none', showWord: false, tab: 'active', fontSize: 'standard' });
  assert.ok(missingFields.warnings.length >= 3);

  const clean = Core.normalizeStoredState(Core.defaultState());
  assert.deepEqual(clean.warnings, []);
  assert.deepEqual(clean.state, Core.defaultState());
});

test('exportBackup and parseBackupText round-trip all state including edits, deletions, and multiline cards', () => {
  const state = stateWith({
    proficient: { abandon: NOW, dormant: '2026-01-01T00:00:00.000Z' },
    customCards: [
      { id: 'c1', word: 'Quokka', zh: '短尾矮袋鼠\n很友好', en: 'The quokka is friendly.\nIt smiles.', createdAt: NOW },
    ],
    importEdits: { 's:abandon:1': { word: 'abandon', zh: '改过', en: 'Edited', updatedAt: NOW } },
    deletedImported: ['s:abandon:2'],
    prefs: { cover: 'en', showWord: true, tab: 'proficient', fontSize: 'large' },
  });

  const text = Core.exportBackup(state, NOW);
  const exported = JSON.parse(text);
  assert.deepEqual(Object.keys(exported).sort(), [
    'customCards',
    'deletedImported',
    'exportedAt',
    'importEdits',
    'prefs',
    'proficient',
    'schema',
    'version',
  ]);
  assert.equal(exported.schema, 'words-reviewer-backup');
  assert.equal(exported.version, 1);
  assert.equal(exported.exportedAt, NOW);
  assert.equal('words' in exported, false);
  assert.equal('library' in exported, false);

  const parsed = Core.parseBackupText(text);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.state, state);
  assert.deepEqual(parsed.warnings, []);
});

test('parseBackupText rejects invalid top-level JSON and shapes without throwing', () => {
  const invalidTexts = [
    'not json',
    '',
    'null',
    '[]',
    '{}',
    JSON.stringify({ schema: 'wrong', version: 1, proficient: {}, customCards: [] }),
    JSON.stringify({ schema: 'words-reviewer-backup', version: 2, proficient: {}, customCards: [] }),
    JSON.stringify({ schema: 'words-reviewer-backup', version: 1, proficient: [], customCards: [] }),
    JSON.stringify({ schema: 'words-reviewer-backup', version: 1, proficient: null, customCards: [] }),
    JSON.stringify({ schema: 'words-reviewer-backup', version: 1, proficient: {}, customCards: {} }),
  ];
  for (const text of invalidTexts) {
    const result = Core.parseBackupText(text);
    assert.equal(result.ok, false, `expected invalid: ${text}`);
    assert.ok(Array.isArray(result.errors) && result.errors.length >= 1);
    assert.ok(result.errors.every((message) => typeof message === 'string' && message.length > 0));
  }
});

test('parseBackupText drops invalid or duplicate cards with warnings while importing the rest', () => {
  const backup = {
    schema: 'words-reviewer-backup',
    version: 1,
    exportedAt: NOW,
    proficient: { abandon: NOW, dormant: NOW, empty: '', bad: 7 },
    customCards: [
      { id: 'c1', word: 'Quokka', zh: '短尾矮袋鼠', en: 'quokka', createdAt: NOW },
      { id: 'c2', word: 'Quokka', zh: ' 短尾矮袋鼠 ', en: 'quokka ', createdAt: NOW },
      { id: 'c3', word: 'Bad', zh: '   ', en: 'empty zh', createdAt: NOW },
      { id: 'c1', word: 'Dup', zh: '编号重复', en: 'duplicate id', createdAt: NOW },
      { id: 'c4', word: 'Multi', zh: '第一行\r\n第二行', en: 'Line one\nLine two', createdAt: NOW },
      'not-an-object',
    ],
    importEdits: {
      's:abandon:1': { word: 'abandon', zh: '备份里的修改', en: 'Backup edit', updatedAt: NOW },
      's:bad': { word: 'Bad', zh: '', en: 'Bad', updatedAt: NOW },
    },
    deletedImported: ['s:abandon:2', 9, ''],
    prefs: { cover: 'sideways', showWord: true, tab: 'nope', fontSize: 'giant' },
  };

  const result = Core.parseBackupText(JSON.stringify(backup));
  assert.equal(result.ok, true);
  assert.deepEqual(result.state.proficient, { abandon: NOW, dormant: NOW });
  assert.deepEqual(result.state.customCards.map((c) => c.id), ['c1', 'c4']);
  assert.deepEqual(result.state.customCards[1].zh, '第一行\n第二行');
  assert.deepEqual(result.state.importEdits, {
    's:abandon:1': { word: 'abandon', zh: '备份里的修改', en: 'Backup edit', updatedAt: NOW },
  });
  assert.deepEqual(result.state.deletedImported, ['s:abandon:2']);
  assert.deepEqual(result.state.prefs, { cover: 'none', showWord: true, tab: 'active', fontSize: 'standard' });
  assert.ok(result.warnings.length >= 8);
});

test('parseBackupText accepts an older backup without prefs, edits, or deletions and defaults them with warnings', () => {
  const backup = {
    schema: 'words-reviewer-backup',
    version: 1,
    exportedAt: NOW,
    proficient: {},
    customCards: [],
  };
  const result = Core.parseBackupText(JSON.stringify(backup));
  assert.equal(result.ok, true);
  assert.deepEqual(result.state.prefs, { cover: 'none', showWord: false, tab: 'active', fontSize: 'standard' });
  assert.deepEqual(result.state.importEdits, {});
  assert.deepEqual(result.state.deletedImported, []);
  assert.ok(result.warnings.length >= 3);
});

test('cloud helpers: envelope round-trip, prefs excluded, and invalid shapes rejected', () => {
  const state = stateWith({
    proficient: { abandon: NOW },
    customCards: [{ id: 'c1', word: 'Quokka', zh: '短尾矮袋鼠', en: 'quokka', createdAt: NOW }],
    importEdits: { 's:abandon:1': { word: 'abandon', zh: '改过', en: 'Edited', updatedAt: NOW } },
    deletedImported: ['s:abandon:2'],
    prefs: { cover: 'en', showWord: true, tab: 'proficient', fontSize: 'large' },
  });
  const data = Core.cloudDataFromState(state);
  assert.deepEqual(Object.keys(data), ['proficient', 'customCards', 'importEdits', 'deletedImported']);
  assert.equal('prefs' in data, false);
  data.customCards[0].zh = 'mutated';
  assert.equal(state.customCards[0].zh, '短尾矮袋鼠');

  const envelope = Core.buildCloudEnvelope(state, NOW);
  assert.equal(envelope.schema, 'words-reviewer-cloud');
  assert.equal(envelope.version, 1);
  assert.equal(envelope.updatedAt, NOW);
  assert.deepEqual(envelope.data, Core.cloudDataFromState(state));

  const parsed = Core.parseCloudText(JSON.stringify(envelope));
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data, Core.cloudDataFromState(state));
  assert.equal(parsed.updatedAt, NOW);
  assert.deepEqual(parsed.warnings, []);

  for (const bad of [
    'not json', 'null', '[]', '{}',
    JSON.stringify({ schema: 'other', version: 1, data: envelope.data }),
    JSON.stringify({ schema: 'words-reviewer-cloud', version: 2, data: envelope.data }),
    JSON.stringify({ schema: 'words-reviewer-cloud', version: 1, data: null }),
    JSON.stringify({ schema: 'words-reviewer-cloud', version: 1, data: { ...envelope.data, proficient: [] } }),
    JSON.stringify({ schema: 'words-reviewer-cloud', version: 1, data: { ...envelope.data, customCards: {} } }),
    JSON.stringify({ schema: 'words-reviewer-cloud', version: 1, data: { ...envelope.data, importEdits: [] } }),
    JSON.stringify({ schema: 'words-reviewer-cloud', version: 1, data: { ...envelope.data, deletedImported: 'x' } }),
  ]) {
    const result = Core.parseCloudText(bad);
    assert.equal(result.ok, false, `expected invalid cloud envelope: ${bad}`);
    assert.ok(result.errors.length >= 1);
  }
});

test('cloud helpers: applyCloudData keeps local prefs; merge unions cards/marks/deletions with newer edits winning', () => {
  const local = stateWith({
    proficient: { abandon: NOW, localOnly: NOW },
    customCards: [
      { id: 'c1', word: 'Quokka', zh: '本机版', en: 'local version', createdAt: NOW },
      { id: 'c2', word: 'Wombat', zh: '袋熊', en: 'wombat', createdAt: NOW },
    ],
    importEdits: {
      's:abandon:1': { word: 'abandon', zh: '本机新改', en: 'local newer', updatedAt: '2026-12-29T02:00:00.000Z' },
      's:abandon:2': { word: 'abandon', zh: '本机旧改', en: 'local older', updatedAt: '2026-12-29T00:30:00.000Z' },
    },
    deletedImported: ['s:abandon:3'],
    prefs: { cover: 'zh', showWord: true, tab: 'proficient', fontSize: 'large' },
  });
  const remoteData = {
    proficient: { zebra: NOW, abandon: '2026-12-28T00:00:00.000Z' },
    customCards: [
      { id: 'c1', word: 'Quokka', zh: '云端版', en: 'remote version', createdAt: NOW },
      { id: 'c3', word: 'Quokka', zh: '短尾矮袋鼠', en: 'remote quokka', createdAt: NOW },
    ],
    importEdits: {
      's:abandon:1': { word: 'abandon', zh: '云端旧改', en: 'remote older', updatedAt: '2026-12-29T01:00:00.000Z' },
      's:abandon:2': { word: 'abandon', zh: '云端新改', en: 'remote newer', updatedAt: '2026-12-29T03:00:00.000Z' },
    },
    deletedImported: ['s:abandon:4'],
  };

  const applied = Core.applyCloudData(local, remoteData);
  assert.deepEqual(applied.prefs, local.prefs);
  assert.deepEqual(applied.customCards.map((c) => c.id), ['c1', 'c3']);
  assert.equal(applied.proficient.abandon, NOW);
  assert.equal(local.proficient.abandon, NOW);

  const merged = Core.mergeCloudData(local, remoteData);
  assert.deepEqual(merged.prefs, local.prefs);
  assert.equal(merged.proficient.abandon, NOW, 'local timestamp wins when both marked');
  assert.equal(merged.proficient.zebra, NOW);
  assert.equal(merged.proficient.localOnly, NOW);
  assert.deepEqual(merged.customCards.map((c) => c.id), ['c1', 'c2', 'c3']);
  assert.equal(merged.customCards.find((c) => c.id === 'c1').zh, '本机版');
  assert.equal(merged.importEdits['s:abandon:1'].en, 'local newer');
  assert.equal(merged.importEdits['s:abandon:2'].en, 'remote newer');
  assert.deepEqual(merged.deletedImported.sort(), ['s:abandon:3', 's:abandon:4']);
  assert.deepEqual(local.customCards.map((c) => c.id), ['c1', 'c2'], 'local state not mutated');

  const mergedDup = Core.mergeCloudData(local, {
    ...remoteData,
    customCards: [
      { id: 'c9', word: 'Wombat', zh: ' 袋熊 ', en: 'wombat ', createdAt: NOW },
      { id: 'c3', word: 'Quokka', zh: '短尾矮袋鼠', en: 'remote quokka', createdAt: NOW },
    ],
  });
  assert.deepEqual(mergedDup.customCards.map((c) => c.id), ['c1', 'c2', 'c3'], 'duplicate pair from remote dropped, local order kept');
});

test('cloud helpers: fingerprint is key-order independent, ignores prefs, and emptiness check', () => {
  const stateA = stateWith({ customCards: [{ id: 'c1', word: 'Quokka', zh: '短尾矮袋鼠', en: 'quokka', createdAt: NOW }] });
  const stateB = stateWith({
    prefs: { cover: 'en', showWord: true, tab: 'proficient', fontSize: 'small' },
    customCards: [{ createdAt: NOW, en: 'quokka', zh: '短尾矮袋鼠', word: 'Quokka', id: 'c1' }],
  });
  assert.equal(
    Core.cloudFingerprint(Core.cloudDataFromState(stateA)),
    Core.cloudFingerprint(Core.cloudDataFromState(stateB)),
  );
  assert.notEqual(
    Core.cloudFingerprint(Core.cloudDataFromState(stateA)),
    Core.cloudFingerprint(Core.cloudDataFromState(stateWith())),
  );
  assert.equal(Core.isCloudDataEmpty(Core.cloudDataFromState(stateWith())), true);
  assert.equal(Core.isCloudDataEmpty(Core.cloudDataFromState(stateWith({ proficient: { a: NOW } }))), false);
  assert.equal(Core.isCloudDataEmpty(Core.cloudDataFromState(stateWith({ deletedImported: ['s:x'] }))), false);
});

test('suggestWordGroups ranks exact, prefix, then substring matches case-insensitively and applies limit', () => {
  const groups = ['cabin', 'tab', 'abandoned', 'abandon', 'ability', 'ABSOLUTE', 'zebra'].map((word) => ({
    word,
    key: word.toLowerCase(),
    sentences: [],
  }));
  assert.deepEqual(Core.suggestWordGroups(groups, ''), []);
  assert.deepEqual(Core.suggestWordGroups(groups, '   '), []);
  assert.deepEqual(Core.suggestWordGroups(groups, 'ab').map((g) => g.word), [
    'abandon',
    'ability',
    'ABSOLUTE',
    'abandoned',
    'tab',
    'cabin',
  ]);
  assert.deepEqual(Core.suggestWordGroups(groups, 'ABAN').map((g) => g.word), ['abandon', 'abandoned']);
  assert.deepEqual(Core.suggestWordGroups(groups, 'ABANDON').map((g) => g.word), ['abandon', 'abandoned']);
  assert.deepEqual(Core.suggestWordGroups(groups, 'ab', 3).map((g) => g.word), ['abandon', 'ability', 'ABSOLUTE']);
  assert.deepEqual(Core.suggestWordGroups(groups, 'zzz'), []);
  assert.deepEqual(Core.suggestWordGroups(null, 'ab'), []);
});

test('buildGroups dedupes a custom card that duplicates an embedded sentence after backup import', () => {
  const backup = {
    schema: 'words-reviewer-backup',
    version: 1,
    exportedAt: NOW,
    proficient: {},
    customCards: [{ id: 'c1', word: 'Abandon', zh: '他放弃了', en: 'He  abandoned it.', createdAt: NOW }],
    prefs: { cover: 'none', showWord: false, tab: 'active' },
  };
  const parsed = Core.parseBackupText(JSON.stringify(backup));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.state.customCards.length, 1);
  const groups = Core.buildGroups(library, parsed.state);
  assert.equal(groups.groups.find((g) => g.key === 'abandon').sentences.length, 2);
  assert.equal(groups.counts.activeSentences, 3);
});
