import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const MULTILINE_MARKERS = ['???', '??', '?'];
const CJK_GLOBAL = /[\u3400-\u9FFF\uF900-\uFAFF]/g;
const LATIN_GLOBAL = /[A-Za-z]/g;

function stripBom(text) {
  return String(text ?? '').replace(/^\uFEFF/, '');
}

function normalizeNewlines(text) {
  return stripBom(text).replace(/\r\n?/g, '\n');
}

function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

function excerptOf(text, max = 120) {
  const oneLine = String(text ?? '').replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

function countMatches(text, regex) {
  const matches = text.match(regex);
  return matches ? matches.length : 0;
}

function normalizeTagValue(value) {
  return String(value ?? '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/^#/, '')
    .trim()
    .toLowerCase();
}

export function splitFrontmatter(raw) {
  const text = normalizeNewlines(raw);
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
  if (!match) return null;
  return { yaml: match[1], body: text.slice(match[0].length) };
}

export function hasFlashcardTag(yaml) {
  const lines = String(yaml ?? '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^tags\s*:\s*(.*)$/.exec(lines[i]);
    if (!match) continue;

    const values = [];
    const rest = match[1].trim();
    if (rest) {
      if (rest.startsWith('[')) {
        const inner = rest.replace(/^\[/, '').replace(/\]\s*$/, '');
        values.push(...inner.split(','));
      } else {
        values.push(rest);
      }
    }

    for (let j = i + 1; j < lines.length; j += 1) {
      const line = lines[j];
      if (/^\s+-\s+/.test(line)) {
        values.push(line.replace(/^\s+-\s+/, ''));
        continue;
      }
      if (/^\s+-\s*$/.test(line) || /^\s*$/.test(line) || /^\s/.test(line)) continue;
      break;
    }

    if (values.some((value) => normalizeTagValue(value) === 'flashcards/english')) {
      return true;
    }
  }
  return false;
}

function isStructuralLine(raw) {
  const text = raw.trim();
  if (!text) return true;
  if (text.startsWith('#')) return true;
  if (/^(?:\[\[[^\]]+\]\])+$/.test(text)) return true;
  if (/^-{3,}$/.test(text)) return true;
  return false;
}

function stripSynNotes(text) {
  let result = text;
  result = result.replace(/\s*\(?SYN\s*:?\s*(?:\[\[[^\]]+\]\]\s*)+\)?/g, ' ');
  result = result.replace(/^\s*\(?SYN\s+[A-Za-z][^()]*\)\s*/, '');
  result = result.replace(/\s*\(?SYN\s+[A-Za-z][^()]*\)?\s*$/, '');
  return result;
}

function stripLeadingAnnotations(text) {
  let result = text.trim();
  while (true) {
    const match = /^[（(]([^()（）]*)[）)]\s*/.exec(result);
    if (!match) break;
    if (/[.?!。？！]/.test(match[1])) break;
    result = result.slice(match[0].length).trimStart();
  }
  return result;
}

export function cleanLine(raw) {
  if (typeof raw !== 'string') return '';
  if (isStructuralLine(raw)) return '';

  let result = raw.trim();
  result = stripSynNotes(result);
  result = result
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1');
  result = stripLeadingAnnotations(result);
  result = stripSynNotes(result);
  result = result.replace(/^[:：]+\s*/, '');
  result = result.replace(/\s+/g, ' ').trim();
  return result;
}

function orientPair(a, b) {
  if (!a || !b) return null;
  const cjkA = countMatches(a, CJK_GLOBAL);
  const latinA = countMatches(a, LATIN_GLOBAL);
  const cjkB = countMatches(b, CJK_GLOBAL);
  const latinB = countMatches(b, LATIN_GLOBAL);

  if (cjkA === 0 && cjkB === 0) return null;
  if (latinA === 0 && latinB === 0) return null;
  if ((cjkA === 0 && latinA === 0) || (cjkB === 0 && latinB === 0)) return null;

  const densityA = cjkA / (cjkA + latinA);
  const densityB = cjkB / (cjkB + latinB);
  if (densityA === densityB) return null;

  return densityA > densityB ? { zh: a, en: b } : { zh: b, en: a };
}

function pairKey(zh, en) {
  return `${zh}\u0000${en}`;
}

function makeWarning(code, message, line, excerpt) {
  const warning = { code, message };
  if (Number.isInteger(line)) warning.line = line;
  if (excerpt) warning.excerpt = excerptOf(excerpt);
  return warning;
}

export function parseNoteContent(content) {
  const cleaned = normalizeNewlines(content)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/%%[\s\S]*?%%/g, '');
  const lines = cleaned.split('\n');

  const blocks = [];
  let current = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() === '') {
      current = null;
      continue;
    }
    if (!current) {
      current = { lines: [] };
      blocks.push(current);
    }
    current.lines.push({ text: lines[i], line: i + 1 });
  }

  const pairs = [];
  const warnings = [];
  const seen = new Set();
  const borrowedBlocks = new Set();

  function addPair(oriented, line, excerpt) {
    const key = pairKey(oriented.zh, oriented.en);
    if (seen.has(key)) {
      warnings.push(makeWarning('duplicate-pair', '同一单词下出现重复例句，已忽略后一条', line, excerpt));
      return;
    }
    seen.add(key);
    pairs.push({ zh: oriented.zh, en: oriented.en, line });
  }

  function parseInlineLine(line) {
    const text = line.text.trim();
    if (isStructuralLine(text)) return;
    let separator = null;
    if (text.includes(':::')) separator = ':::';
    else if (text.includes('::')) separator = '::';
    if (!separator) return;

    const parts = text.split(separator);
    if (parts.length !== 2) {
      warnings.push(makeWarning(
        'multiple-separators',
        '同一行出现多个分隔符，已跳过',
        line.line,
        text,
      ));
      return;
    }

    const left = cleanLine(parts[0]);
    const right = cleanLine(parts[1]);
    if (!left || !right) {
      warnings.push(makeWarning('empty-side', '分隔符一侧为空，已跳过', line.line, text));
      return;
    }

    const oriented = orientPair(left, right);
    if (!oriented) {
      warnings.push(makeWarning('same-language', '两侧无法判定为中文与英文的翻译，已跳过', line.line, text));
      return;
    }

    addPair(oriented, line.line, text);
  }

  function cleanSide(rawLines) {
    return rawLines
      .map((entry) => ({ ...entry, text: cleanLine(entry.text) }))
      .filter((entry) => entry.text.length > 0);
  }

  for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
    const block = blocks[blockIndex];
    const markerIndex = block.lines.findIndex((line) => MULTILINE_MARKERS.includes(line.text.trim()));

    if (markerIndex === -1) {
      for (const line of block.lines) parseInlineLine(line);
      continue;
    }

    const markerLine = block.lines[markerIndex];
    const marker = markerLine.text.trim();
    let before = cleanSide(block.lines.slice(0, markerIndex));
    const after = cleanSide(block.lines.slice(markerIndex + 1));
    const blockExcerpt = block.lines.map((line) => line.text.trim()).join(' / ');

    if (before.length === 0 && blockIndex > 0 && !borrowedBlocks.has(blockIndex - 1)) {
      const previous = blocks[blockIndex - 1];
      const special = previous.lines.some((line) => {
        const trimmed = line.text.trim();
        return MULTILINE_MARKERS.includes(trimmed)
          || (!isStructuralLine(trimmed) && trimmed.includes('::'));
      });
      if (!special) {
        const candidate = cleanSide(previous.lines);
        const validBorrow = candidate.length > 0
          && candidate.length === after.length
          && candidate.every((entry, index) => orientPair(entry.text, after[index].text));
        if (validBorrow) {
          before = candidate;
          borrowedBlocks.add(blockIndex - 1);
        }
      }
    }

    if (before.length !== after.length || before.length === 0) {
      warnings.push(makeWarning(
        'block-count-mismatch',
        `多行卡片（${marker}）两侧句数不一致（上 ${before.length} 句 / 下 ${after.length} 句），整块已跳过`,
        markerLine.line,
        blockExcerpt,
      ));
      continue;
    }

    const orientedPairs = [];
    let valid = true;
    for (let i = 0; i < before.length; i += 1) {
      const oriented = orientPair(before[i].text, after[i].text);
      if (!oriented) {
        warnings.push(makeWarning(
          'same-language',
          '多行卡片中有一对无法判定为中文与英文的翻译，整块已跳过',
          before[i].line,
          `${before[i].text} / ${after[i].text}`,
        ));
        valid = false;
        break;
      }
      orientedPairs.push(oriented);
    }
    if (!valid) continue;

    for (const oriented of orientedPairs) {
      addPair(oriented, markerLine.line, `${oriented.zh} / ${oriented.en}`);
    }
  }

  if (pairs.length === 0 && warnings.length === 0) {
    const firstLine = lines.find((line) => line.trim() !== '');
    warnings.push(makeWarning(
      'no-usable-sentences',
      '正文没有可导入的中英文例句',
      undefined,
      firstLine ?? '',
    ));
  }

  return { pairs, warnings };
}

function walkMarkdownFiles(root) {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        files.push(fullPath);
      }
    }
  }
  walk(root);
  return files;
}

function stableSentenceId(wordKey, zh, en) {
  const digest = createHash('sha1').update(`${wordKey}\n${zh}\n${en}`).digest('hex');
  return `s:${wordKey}:${digest.slice(0, 12)}`;
}

export function buildLibrary(vaultDir, options = {}) {
  const root = path.resolve(vaultDir);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`找不到 Obsidian 库目录：${vaultDir}`);
  }

  const files = walkMarkdownFiles(root);
  files.sort((a, b) => {
    const relA = toPosix(path.relative(root, a));
    const relB = toPosix(path.relative(root, b));
    return relA.localeCompare(relB, 'en');
  });

  const stats = {
    scannedFiles: 0,
    matchedNotes: 0,
    emptyNotes: 0,
    nonEmptyNotes: 0,
    importedWords: 0,
    importedSentences: 0,
    warnings: 0,
  };
  const warnings = [];
  const groups = new Map();

  for (const fullPath of files) {
    stats.scannedFiles += 1;
    const raw = fs.readFileSync(fullPath, 'utf8');
    const split = splitFrontmatter(raw);
    if (!split || !hasFlashcardTag(split.yaml)) continue;

    stats.matchedNotes += 1;
    if (split.body.trim() === '') {
      stats.emptyNotes += 1;
      continue;
    }
    stats.nonEmptyNotes += 1;

    const rel = toPosix(path.relative(root, fullPath));
    const word = path.basename(fullPath).replace(/\.md$/i, '').trim();
    const wordKey = word.toLowerCase();
    if (!wordKey) continue;

    const parsed = parseNoteContent(split.body);
    for (const warning of parsed.warnings) {
      warnings.push({ file: rel, ...warning });
    }
    if (parsed.pairs.length === 0) continue;

    let group = groups.get(wordKey);
    if (!group) {
      group = { id: `w:${wordKey}`, word, sentences: [], seen: new Set() };
      groups.set(wordKey, group);
    }

    for (const pair of parsed.pairs) {
      const key = pairKey(pair.zh, pair.en);
      if (group.seen.has(key)) {
        warnings.push({
          file: rel,
          line: pair.line,
          code: 'duplicate-pair',
          message: '同一单词下出现重复例句，已忽略后一条',
          excerpt: excerptOf(`${pair.zh} / ${pair.en}`),
        });
        continue;
      }
      group.seen.add(key);
      group.sentences.push({
        id: stableSentenceId(wordKey, pair.zh, pair.en),
        zh: pair.zh,
        en: pair.en,
        source: 'import',
      });
    }
  }

  const words = [...groups.values()]
    .filter((group) => group.sentences.length > 0)
    .sort((a, b) => a.word.localeCompare(b.word, 'en', { numeric: true, sensitivity: 'base' }) || a.word.localeCompare(b.word, 'en'))
    .map((group) => ({
      id: group.id,
      word: group.word,
      sentences: group.sentences,
    }));

  stats.importedWords = words.length;
  stats.importedSentences = words.reduce((sum, word) => sum + word.sentences.length, 0);
  stats.warnings = warnings.length;

  const library = {
    version: 1,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    sourceLabel: options.sourceLabel ?? path.basename(root),
    words,
    report: { stats, warnings },
  };

  return { library, warnings };
}
