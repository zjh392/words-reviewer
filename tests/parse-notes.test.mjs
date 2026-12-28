import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  splitFrontmatter,
  hasFlashcardTag,
  cleanLine,
  parseNoteContent,
  buildLibrary,
} from '../scripts/parse-notes.mjs';

test('frontmatter split handles BOM and CRLF', () => {
  const raw = '\uFEFF---\r\ntags:\r\n  - flashcards/English\r\n---\r\nBody line\r\n';
  const split = splitFrontmatter(raw);
  assert.ok(split);
  assert.match(split.yaml, /flashcards\/English/);
  assert.equal(split.body, 'Body line\n');
  assert.equal(splitFrontmatter('no frontmatter'), null);
});

test('flashcard tag matches tags property only, case-insensitive, list or inline or scalar', () => {
  assert.equal(hasFlashcardTag('tags:\n  - flashcards/English'), true);
  assert.equal(hasFlashcardTag('tags:\n  - other\n  - flashcards/english'), true);
  assert.equal(hasFlashcardTag('tags: ["#flashcards/English", other]'), true);
  assert.equal(hasFlashcardTag('tags: "#flashcards/English"'), true);
  assert.equal(hasFlashcardTag('aliases: [flashcards/English]'), false);
  assert.equal(hasFlashcardTag('tags:\n  - flashcards/Other'), false);
  assert.equal(hasFlashcardTag('tag: flashcards/English'), false);
});

test('cleanLine strips annotations, SYN notes, wikilinks, and edge colons', () => {
  assert.equal(cleanLine('(formal)He signed cheques'), 'He signed cheques');
  assert.equal(cleanLine('(Formal )The organization dispenses help'), 'The organization dispenses help');
  assert.equal(cleanLine('(only before noun) I waited all day'), 'I waited all day');
  assert.equal(cleanLine('(用于值得自豪的）（不用于进行时）The hotel also boasts two pools'), 'The hotel also boasts two pools');
  assert.equal(cleanLine('(formal)广为流传'), '广为流传');
  assert.equal(cleanLine('a naked body SYN [[bare]]'), 'a naked body');
  assert.equal(cleanLine('(SYN [[overcome]]She was overwhelmed'), 'She was overwhelmed');
  assert.equal(cleanLine('SYN [[dynamic]] 生机勃勃的'), '生机勃勃的');
  assert.equal(cleanLine('SYN placate)The baby could not be pacified'), 'The baby could not be pacified');
  assert.equal(cleanLine('一连串的谩骂(SYN delug)'), '一连串的谩骂');
  assert.equal(cleanLine('(formal) impair SYN [[damage]]'), 'impair');
  assert.equal(cleanLine('(literary)SYN [[flood]]'), '');
  assert.equal(cleanLine('：trophy'), 'trophy');
  assert.equal(cleanLine('[[New York|纽约]] is big'), '纽约 is big');
  assert.equal(cleanLine('(I think) this stays'), 'this stays');
  assert.equal(cleanLine('(Really?) This is a question'), '(Really?) This is a question');
  assert.equal(cleanLine('  multiple   spaces\tand tabs  '), 'multiple spaces and tabs');
});

test('single-line separators and language orientation', () => {
  const pairsOf = (content) => parseNoteContent(content).pairs.map((p) => [p.zh, p.en]);

  assert.deepEqual(pairsOf('腹部:::abdomen'), [['腹部', 'abdomen']]);
  assert.deepEqual(pairsOf('(formal)He signed cheques:::他乱开支票'), [['他乱开支票', 'He signed cheques']]);
  assert.deepEqual(pairsOf('abandoned:::这个婴儿被母亲遗弃了'), [['这个婴儿被母亲遗弃了', 'abandoned']]);
  assert.deepEqual(pairsOf('奖品::prize'), [['奖品', 'prize']]);
  assert.deepEqual(pairsOf('奖杯::：trophy'), [['奖杯', 'trophy']]);
  assert.deepEqual(pairsOf('We are flying at 6000m:::我们飞行高度是6000m'), [['我们飞行高度是6000m', 'We are flying at 6000m']]);
  assert.deepEqual(pairsOf('Mark是一个聪明的年轻人:::Mark is a smart young man'), [['Mark是一个聪明的年轻人', 'Mark is a smart young man']]);
  assert.deepEqual(pairsOf('a naked body:::裸露的身体 SYN [[bare]]'), [['裸露的身体', 'a naked body']]);
  assert.deepEqual(
    pairsOf('(SYN [[overcome]]She was overwhelmed:::她感到羞愧\nSYN [[dynamic]] 生机勃勃的:::vital'),
    [['她感到羞愧', 'She was overwhelmed'], ['生机勃勃的', 'vital']],
  );
  assert.deepEqual(pairsOf('(formal) impair SYN [[damage]]:::损害'), [['损害', 'impair']]);
  assert.deepEqual(pairsOf('奖杯::trophy'), [['奖杯', 'trophy']]);
  assert.equal(parseNoteContent('(literary)SYN [[flood]]:::淹没').pairs.length, 0);
});

test('single-line bad shapes warn instead of pairing', () => {
  const multi = parseNoteContent('货物:::cargo:::一批油货');
  assert.equal(multi.pairs.length, 0);
  assert.equal(multi.warnings[0].code, 'multiple-separators');

  const sameBothZh = parseNoteContent('货物:::商品');
  assert.equal(sameBothZh.pairs.length, 0);
  assert.equal(sameBothZh.warnings[0].code, 'same-language');

  const sameBothEn = parseNoteContent('hello:::world');
  assert.equal(sameBothEn.pairs.length, 0);
  assert.equal(sameBothEn.warnings[0].code, 'same-language');

  const emptySide = parseNoteContent('winding country lane:::');
  assert.equal(emptySide.pairs.length, 0);
  assert.equal(emptySide.warnings[0].code, 'empty-side');

  const symbolOnlyLeft = parseNoteContent('123:::你好，world');
  assert.equal(symbolOnlyLeft.pairs.length, 0);
  assert.equal(symbolOnlyLeft.warnings[0].code, 'same-language');

  const symbolOnlyRight = parseNoteContent('===:::你好 world');
  assert.equal(symbolOnlyRight.pairs.length, 0);
  assert.equal(symbolOnlyRight.warnings[0].code, 'same-language');

  const symbolInBlock = parseNoteContent('A one\n123\n???\n你好 world\n甲二 world');
  assert.equal(symbolInBlock.pairs.length, 0);
  assert.equal(symbolInBlock.warnings[0].code, 'same-language');

  const noSep = parseNoteContent('no separator here');
  assert.equal(noSep.pairs.length, 0);
  assert.equal(noSep.warnings[0].code, 'no-usable-sentences');

  const dup = parseNoteContent('A one:::甲一\nA one:::甲一');
  assert.equal(dup.pairs.length, 1);
  assert.equal(dup.warnings[0].code, 'duplicate-pair');
});

test('multiline blocks pair by index, clean structure, and skip mismatches', () => {
  const identifyLike = parseNoteContent(
    '#辨析\nShe was able to identify her attacker\nMany refused to identify themselves\n???\n她能够辨认出袭击者\n许多人拒绝透露身份',
  );
  assert.deepEqual(
    identifyLike.pairs.map((p) => [p.zh, p.en]),
    [
      ['她能够辨认出袭击者', 'She was able to identify her attacker'],
      ['许多人拒绝透露身份', 'Many refused to identify themselves'],
    ],
  );

  const withTrailingLink = parseNoteContent('The flowers revived\n???\n花恢复了\n[[revival]]');
  assert.deepEqual(withTrailingLink.pairs.map((p) => [p.zh, p.en]), [['花恢复了', 'The flowers revived']]);

  const withStandaloneLabel = parseNoteContent('(formal)\nThe path started to ascend\nMist ascended\n??\n小径开始陡峭\n雾升了起来');
  assert.equal(withStandaloneLabel.pairs.length, 2);

  const basic = parseNoteContent('天上的\n天体\n?\n(formal)(literary)celestial\ncelestial bodies');
  assert.deepEqual(basic.pairs.map((p) => [p.zh, p.en]), [['天上的', 'celestial'], ['天体', 'celestial bodies']]);

  const tripleQ = parseNoteContent('A one\nA two\n???\n甲一\n甲二');
  assert.equal(tripleQ.pairs.length, 2);

  const mismatch = parseNoteContent('A one\nA two\nA three\n???\n甲一');
  assert.equal(mismatch.pairs.length, 0);
  assert.equal(mismatch.warnings[0].code, 'block-count-mismatch');

  const sameLanguagePair = parseNoteContent('A one\n甲一\n???\n甲二\n甲三');
  assert.equal(sameLanguagePair.pairs.length, 0);
  assert.equal(sameLanguagePair.warnings[0].code, 'same-language');

  const emptyBefore = parseNoteContent('???\n只有中文');
  assert.equal(emptyBefore.pairs.length, 0);
  assert.equal(emptyBefore.warnings[0].code, 'block-count-mismatch');

  const duplicateInBlock = parseNoteContent('A one\nA one\n???\n甲一\n甲一');
  assert.equal(duplicateInBlock.pairs.length, 1);
  assert.equal(duplicateInBlock.warnings[0].code, 'duplicate-pair');
});

test('pulse-style block borrows the previous block across a blank line only when valid', () => {
  const content = 'a strong/weak pulse\nThe doctor took my pulse\npulse waves\n\n???\n强/弱脉搏\n医生把了脉\n脉冲波';
  const result = parseNoteContent(content);
  assert.deepEqual(result.pairs.map((p) => [p.zh, p.en]), [
    ['强/弱脉搏', 'a strong/weak pulse'],
    ['医生把了脉', 'The doctor took my pulse'],
    ['脉冲波', 'pulse waves'],
  ]);
  assert.equal(result.warnings.length, 0);

  const invalid = parseNoteContent('Some unrelated note\n\n???\n只有中文\n第二行');
  assert.equal(invalid.pairs.length, 0);
  assert.ok(invalid.warnings.length >= 1);
});

test('comments and inline HTML comments are removed before parsing', () => {
  const sr = parseNoteContent('Hello world:::你好<!--SR:!2026-11-23,61,310!2000-01-01,1,250-->');
  assert.deepEqual(sr.pairs.map((p) => [p.zh, p.en]), [['你好', 'Hello world']]);

  const standalone = parseNoteContent('We went aboard:::我们上船了\n<!--SR:!2026-11-23,61,310!2000-01-01,1,250-->\nHe was already aboard:::他已经登机了');
  assert.equal(standalone.pairs.length, 2);

  const obsidianComment = parseNoteContent('A:::甲\n%%note%%\nB:::乙');
  assert.equal(obsidianComment.pairs.length, 2);

  const htmlComment = parseNoteContent('A:::甲\n<!-- hidden note -->\nB:::乙');
  assert.equal(htmlComment.pairs.length, 2);
});

test('buildLibrary selects tagged notes, recursively scans, sorts, hashes stable ids, and reports', (t) => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'words-reviewer-vault-'));
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));

  const write = (rel, raw) => {
    const full = path.join(vault, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, raw, 'utf8');
  };

  write('zebra.md', '---\ntags: [flashcards/English]\n---\nThe zebra runs:::斑马在跑\nZebras are fast:::斑马很快\n');
  write('Apple.md', '---\ntags:\n  - flashcards/English\n  - other\n---\nAn apple:::一个苹果\n');
  write('empty.md', '---\ntags:\n  - flashcards/English\n---\n\n');
  write('other.md', '---\ntags:\n  - flashcards/Other\n---\nNot imported:::不该导入\n');
  write('broken.md', '---\ntags:\n  - flashcards/English\n---\nA one\nA two\n???\n甲一\n');
  write('sub/cat.md', '---\ntags: ["#flashcards/English"]\n---\nA cat sleeps:::猫在睡觉\n');
  write('.obsidian/hidden.md', '---\ntags:\n  - flashcards/English\n---\nHidden word:::隐藏\n');

  const { library, warnings } = buildLibrary(vault, {
    generatedAt: '2026-12-28T00:00:00.000Z',
    sourceLabel: '测试库',
  });

  assert.equal(library.version, 1);
  assert.equal(library.generatedAt, '2026-12-28T00:00:00.000Z');
  assert.equal(library.sourceLabel, '测试库');
  assert.deepEqual(library.words.map((w) => w.word), ['Apple', 'cat', 'zebra']);
  assert.equal(library.words[0].id, 'w:apple');
  assert.match(library.words[0].sentences[0].id, /^s:apple:[0-9a-f]{12}$/);
  assert.match(library.words[2].sentences[0].id, /^s:zebra:[0-9a-f]{12}$/);
  assert.equal(library.words[2].sentences.length, 2);

  assert.equal(library.report.stats.scannedFiles, 6);
  assert.equal(library.report.stats.matchedNotes, 5);
  assert.equal(library.report.stats.emptyNotes, 1);
  assert.equal(library.report.stats.nonEmptyNotes, 4);
  assert.equal(library.report.stats.importedWords, 3);
  assert.equal(library.report.stats.importedSentences, 4);
  assert.equal(library.report.stats.warnings, 1);
  assert.equal(library.report.warnings.length, 1);
  assert.equal(library.report.warnings[0].code, 'block-count-mismatch');
  assert.equal(library.report.warnings[0].file, 'broken.md');
  assert.equal(warnings.length, 1);
  assert.ok(!JSON.stringify(library).includes(vault));

  const again = buildLibrary(vault, { generatedAt: '2027-01-01T00:00:00.000Z', sourceLabel: '测试库' });
  assert.deepEqual(
    again.library.words.map((w) => w.sentences.map((s) => s.id)),
    library.words.map((w) => w.sentences.map((s) => s.id)),
  );
});

test('buildLibrary merges duplicate words from separate files and dedupes pairs', (t) => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'words-reviewer-vault-'));
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }));
  const body = (lines) => `---\ntags:\n  - flashcards/English\n---\n${lines.join('\n')}\n`;
  fs.writeFileSync(path.join(vault, 'tap.md'), body(['水龙头:::tap', '水龙头:::tap']), 'utf8');
  fs.mkdirSync(path.join(vault, 'more'));
  fs.writeFileSync(path.join(vault, 'more', 'tap.md'), body(['轻拍:::tap gently']), 'utf8');

  const { library } = buildLibrary(vault, { generatedAt: '2026-12-28T00:00:00.000Z', sourceLabel: '测试库' });
  assert.equal(library.words.length, 1);
  // files are scanned in relative-path order, so more/tap.md contributes first
  assert.deepEqual(library.words[0].sentences.map((s) => [s.zh, s.en]), [
    ['轻拍', 'tap gently'],
    ['水龙头', 'tap'],
  ]);
  assert.equal(library.report.warnings.filter((w) => w.code === 'duplicate-pair').length, 1);
});
