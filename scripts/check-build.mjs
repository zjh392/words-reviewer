import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML_PATH = path.join(ROOT, 'words-reviewer.html');

const errors = [];
function check(condition, message) {
  if (!condition) errors.push(message);
}

function findWord(library, word) {
  return library.words.find((entry) => entry.word === word);
}

function hasCjk(text) {
  return /[\u3400-\u9FFF\uF900-\uFAFF]/.test(text);
}

function hasLatin(text) {
  return /[A-Za-z]/.test(text);
}

function main() {
  check(fs.existsSync(HTML_PATH), `找不到产物：${HTML_PATH}`);
  if (!fs.existsSync(HTML_PATH)) return;

  const html = fs.readFileSync(HTML_PATH, 'utf8');
  check(html.startsWith('<!doctype html>'), '产物不是以 <!doctype html> 开头的完整 HTML');
  for (const token of ['/*__STYLES__*/', '/*__LIBRARY__*/', '/*__CORE__*/', '/*__APP__*/']) {
    check(!html.includes(token), `占位符未替换：${token}`);
  }

  const forbidden = [
    ['<script src=', '存在外部脚本引用'],
    ['<link ', '存在外部样式或资源引用'],
    ['@import', '存在 CSS 外部导入'],
    ['url(http', '存在外部 URL 资源'],
    ['src="http', '存在外部 src 引用'],
    ['href="http', '存在外部 href 引用'],
    ['XMLHttpRequest', '存在 XMLHttpRequest 网络请求'],
  ];
  for (const [needle, message] of forbidden) check(!html.includes(needle), message);
  const urls = [...new Set(html.match(/https?:\/\/[^\s"'`<>)]+/g) || [])];
  const unexpectedUrls = urls.filter((url) => !url.startsWith('https://api.github.com'));
  check(unexpectedUrls.length === 0, `产物中出现非 GitHub 云同步 API 的外部地址：${unexpectedUrls.join(', ')}`);
  check((html.match(/<script\b/g) || []).length === 3, '脚本标签数量异常（应为内嵌词库、核心逻辑、界面逻辑共 3 个）');

  const match = /<script id="embedded-library" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  check(Boolean(match), '找不到内嵌词库 script#embedded-library');
  if (!match) return;
  check(!match[1].includes('</script'), '内嵌 JSON 中存在未转义的 </script>');
  let library;
  try {
    library = JSON.parse(match[1]);
  } catch (error) {
    errors.push(`内嵌词库不是有效 JSON：${error.message}`);
    return;
  }

  const { stats, warnings } = library.report;
  check(library.version === 1, `词库版本异常：${library.version}`);
  check(stats.matchedNotes >= 7000, `匹配笔记数偏低：${stats.matchedNotes}`);
  check(stats.importedWords >= 650, `导入单词数偏低：${stats.importedWords}`);
  check(stats.importedSentences >= 1400, `导入例句数偏低：${stats.importedSentences}`);
  check(warnings.length === stats.warnings, 'warnings 数组长度与 stats.warnings 不一致');
  check(Array.isArray(library.words) && library.words.length === stats.importedWords, 'words 数量与 stats.importedWords 不一致');

  const expectations = [
    ['abandon', 5],
    ['distinct', 5],
    ['identify', 8],
    ['ascend', 3],
    ['pulse', 3],
    ['revive', 3],
    ['tap', 5],
    ['trophy', 1],
    ['Azerbaijan', 1],
    ['cargo', 1],
    ['boast', 4],
  ];
  for (const [word, minimum] of expectations) {
    const entry = findWord(library, word);
    check(Boolean(entry), `有效词条缺少样例单词：${word}`);
    if (entry) check(entry.sentences.length >= minimum, `${word} 例句数不足：${entry.sentences.length} < ${minimum}`);
  }

  for (const skipped of ['nip', 'regime', 'objective', 'confine']) {
    check(!findWord(library, skipped), `${skipped} 应被整块跳过，不应出现在有效词条中`);
    check(warnings.some((warning) => warning.file === `${skipped}.md`), `告警列表缺少 ${skipped}.md`);
  }

  const abandon = findWord(library, 'abandon');
  if (abandon) {
    check(abandon.sentences.some((s) => s.en === 'He signed cheques with careless abandon'), 'abandon 的 (formal) 句首标注未被清除');
    check(!abandon.sentences.some((s) => s.en.includes('(formal)')), 'abandon 中仍残留 (formal)');
  }

  const identify = findWord(library, 'identify');
  if (identify) {
    check(identify.sentences.every((s) => !s.en.includes('SYN') && !s.zh.includes('SYN')), 'identify 中仍残留 SYN 笔记');
    check(identify.sentences.every((s) => !s.en.startsWith('#')), 'identify 中仍残留标题行');
  }

  const revive = findWord(library, 'revive');
  if (revive) {
    check(revive.sentences.every((s) => !s.zh.includes('[[revival]]')), 'revive 中仍残留尾随链接 [[revival]]');
  }

  const tap = findWord(library, 'tap');
  if (tap) {
    check(tap.sentences.some((s) => s.zh === '啤酒盖' && s.en === 'beer taps'), 'tap 的 :: 分隔句对未正确导入');
  }

  const trophy = findWord(library, 'trophy');
  if (trophy) check(trophy.sentences[0].en === 'trophy', `trophy 英文未清理为 trophy：${trophy.sentences[0].en}`);

  const pulse = findWord(library, 'pulse');
  if (pulse) {
    check(pulse.sentences.every((s) => !s.zh.includes('???') && !s.en.includes('???')), 'pulse 中残留 ??? 标记');
  }

  let mixedEnglish = 0;
  let totalSentences = 0;
  for (const entry of library.words) {
    const seen = new Set();
    check(Boolean(entry.id && entry.word && Array.isArray(entry.sentences)), `词条结构异常：${entry.word}`);
    for (const sentence of entry.sentences) {
      totalSentences += 1;
      check(typeof sentence.zh === 'string' && sentence.zh.trim().length > 0, `${entry.word} 存在空中文`);
      check(typeof sentence.en === 'string' && sentence.en.trim().length > 0, `${entry.word} 存在空英文`);
      check(hasCjk(sentence.zh), `${entry.word} 的 zh 不含汉字：${sentence.zh}`);
      check(hasLatin(sentence.en), `${entry.word} 的 en 不含拉丁字母：${sentence.en}`);
      check(sentence.zh !== sentence.en, `${entry.word} 的中英文相同：${sentence.zh}`);
      check(!sentence.zh.includes('<!--SR') && !sentence.en.includes('<!--SR'), `${entry.word} 残留 SR 注释`);
      check(!sentence.zh.includes('[[') && !sentence.en.includes('[['), `${entry.word} 残留 wikilink：${sentence.zh} / ${sentence.en}`);
      check(!/(^|\s)SYN(\s|\[|$)/.test(sentence.en) && !/(^|\s)SYN(\s|\[|$)/.test(sentence.zh), `${entry.word} 残留 SYN 笔记`);
      if (hasCjk(sentence.en)) mixedEnglish += 1;
      const key = `${sentence.zh}\u0000${sentence.en}`;
      check(!seen.has(key), `${entry.word} 存在重复句对：${sentence.zh}`);
      seen.add(key);
    }
  }
  check(totalSentences === stats.importedSentences, '实际句数与 stats.importedSentences 不一致');

  const warningCodes = warnings.reduce((map, warning) => {
    map[warning.code] = (map[warning.code] || 0) + 1;
    return map;
  }, {});
  check(warningCodes['block-count-mismatch'] === 4, `行数不匹配跳过数异常：${warningCodes['block-count-mismatch']}`);
  check(warningCodes['multiple-separators'] === 1, `多分隔符告警数异常：${warningCodes['multiple-separators']}`);

  if (errors.length > 0) {
    console.error(`产物校验失败（${errors.length} 项）：`);
    for (const message of errors) console.error(`- ${message}`);
    return;
  }

  console.log('产物校验通过');
  console.log(`匹配笔记 ${stats.matchedNotes} / 正文非空 ${stats.nonEmptyNotes} / 导入单词 ${stats.importedWords} / 导入例句 ${stats.importedSentences} / 告警 ${stats.warnings}`);
  console.log('告警分类：', JSON.stringify(warningCodes));
  console.log(`英文侧仍含汉字注释的例句：${mixedEnglish} 条（如 lurgy；不判失败，供抽查）`);
  console.log('告警样例：');
  for (const warning of warnings.slice(0, 5)) {
    console.log(`- ${warning.file}${warning.line ? `:${warning.line}` : ''} [${warning.code}] ${warning.message}`);
  }
}

try {
  main();
  if (errors.length > 0) process.exit(1);
} catch (error) {
  console.error(`产物校验异常：${error.message}`);
  process.exit(1);
}
