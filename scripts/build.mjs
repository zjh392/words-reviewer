import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLibrary } from './parse-notes.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const options = {
    vault: process.env.WORDS_REVIEWER_VAULT || '',
    out: path.join(ROOT, 'words-reviewer.html'),
    generatedAt: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--vault' || arg === '--out' || arg === '--generated-at') {
      const value = argv[i + 1];
      if (!value) throw new Error(`参数 ${arg} 缺少值`);
      if (arg === '--vault') options.vault = value;
      else if (arg === '--out') options.out = path.resolve(value);
      else options.generatedAt = value;
      i += 1;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

function inject(html, token, value) {
  if (!html.includes(token)) throw new Error(`模板缺少占位符 ${token}`);
  return html.replace(token, () => value);
}

function readSource(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), 'utf8');
}

export function runBuild(options) {
  if (!options.vault || !String(options.vault).trim()) {
    throw new Error('缺少 --vault：请指定 Obsidian 库路径，例如 npm run build -- --vault "<你的 Obsidian 库路径>"（也可设置环境变量 WORDS_REVIEWER_VAULT）。');
  }
  const { library, warnings } = buildLibrary(options.vault, {
    generatedAt: options.generatedAt,
    sourceLabel: path.basename(path.resolve(options.vault)),
  });

  let html = readSource('src/template.html');
  html = inject(html, '/*__STYLES__*/', readSource('src/styles.css'));
  const libraryJson = JSON.stringify(library)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  html = inject(html, '/*__LIBRARY__*/', libraryJson);
  html = inject(html, '/*__CORE__*/', readSource('src/core.js'));
  html = inject(html, '/*__APP__*/', readSource('src/app.js'));

  for (const token of ['/*__STYLES__*/', '/*__LIBRARY__*/', '/*__CORE__*/', '/*__APP__*/']) {
    if (html.includes(token)) throw new Error(`占位符 ${token} 未被替换`);
  }

  fs.mkdirSync(path.dirname(options.out), { recursive: true });
  fs.writeFileSync(options.out, html, 'utf8');

  const { stats } = library.report;
  console.log(`已生成：${options.out}`);
  console.log(`来源：${library.sourceLabel}（${stats.scannedFiles} 篇笔记，匹配 ${stats.matchedNotes} 篇，正文非空 ${stats.nonEmptyNotes} 篇）`);
  console.log(`导入：${stats.importedWords} 个单词 / ${stats.importedSentences} 条例句；提示与跳过 ${warnings.length} 条`);
  console.log(`体积：${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KB`);
  return { out: options.out, library };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  try {
    runBuild(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(`构建失败：${error.message}`);
    process.exit(1);
  }
}
