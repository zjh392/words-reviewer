import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILD = path.join(ROOT, 'scripts', 'build.mjs');

test('build produces a single offline HTML with escaped embedded library and all dialogs', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'words-reviewer-build-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const vault = path.join(tmp, 'vault');
  fs.mkdirSync(vault, { recursive: true });
  fs.writeFileSync(path.join(vault, 'abandon.md'), [
    '---',
    'tags:',
    '  - flashcards/English',
    '---',
    'The baby was abandoned:::这个婴儿被遗弃了',
    'They had to abandon the plan:::他们不得不放弃计划',
    '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(vault, 'inject.md'), [
    '---',
    'tags:',
    '  - flashcards/English',
    '---',
    '</script><img src=x onerror=alert(1)>:::注入测试',
    '',
  ].join('\n'), 'utf8');

  const outHtml = path.join(tmp, 'built.html');
  const output = execFileSync(process.execPath, [
    BUILD,
    '--vault', vault,
    '--out', outHtml,
    '--generated-at', '2026-12-28T00:00:00.000Z',
  ], { cwd: ROOT, encoding: 'utf8' });

  assert.match(output, /导入|词|句/);
  assert.ok(fs.existsSync(outHtml));
  const html = fs.readFileSync(outHtml, 'utf8');

  assert.ok(html.startsWith('<!doctype html>'));
  for (const token of ['/*__STYLES__*/', '/*__LIBRARY__*/', '/*__CORE__*/', '/*__APP__*/']) {
    assert.equal(html.includes(token), false, `placeholder left in output: ${token}`);
  }

  const urls = [...new Set(html.match(/https?:\/\/[^\s"'`<>)]+/g) || [])];
  assert.deepEqual(
    urls.filter((url) => !url.startsWith('https://api.github.com')),
    [],
    'only the GitHub cloud sync API may appear as an external URL',
  );
  assert.equal(/<script\s+src=/i.test(html), false);
  assert.equal(/<link\b/i.test(html), false);
  assert.equal(/XMLHttpRequest/.test(html), false);
  assert.equal(/@import\b/.test(html), false);

  const match = /<script id="embedded-library" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  assert.ok(match, 'embedded library script was not found');
  const rawJson = match[1];
  assert.equal(rawJson.includes('</script'), false, 'embedded JSON must not contain a literal closing script tag');
  const library = JSON.parse(rawJson);
  assert.equal(library.generatedAt, '2026-12-28T00:00:00.000Z');
  assert.deepEqual(library.words.map((w) => w.word), ['abandon', 'inject']);
  assert.equal(library.words[0].sentences.length, 2);
  assert.equal(library.words[1].sentences[0].zh, '注入测试');
  assert.equal(library.words[1].sentences[0].en, '</script><img src=x onerror=alert(1)>');
  assert.equal(library.report.stats.importedWords, 2);
  assert.equal(library.report.stats.importedSentences, 3);

  for (const id of ['notebook', 'card-dialog', 'report-dialog', 'backup-dialog', 'btn-manage', 'card-search', 'toast']) {
    assert.ok(html.includes(`id="${id}"`), `missing element id="${id}"`);
  }
  assert.equal((html.match(/<script\b/g) || []).length, 3, 'expected exactly embedded-library, core, and app scripts');
});

test('build refuses to run without --vault and never falls back to a hard-coded local path', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'words-reviewer-build-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const outHtml = path.join(tmp, 'should-not-exist.html');
  const env = { ...process.env };
  delete env.WORDS_REVIEWER_VAULT;

  const result = spawnSync(process.execPath, [BUILD, '--out', outHtml], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /--vault/);
  assert.equal(fs.existsSync(outHtml), false, 'no output should be written when --vault is missing');

  const source = fs.readFileSync(BUILD, 'utf8');
  const absoluteDrivePath = /['"`][A-Za-z]:\\/;
  assert.equal(absoluteDrivePath.test(source), false, 'build script must not embed an absolute Windows path literal');
});

test('public docs and scripts do not contain personal absolute Windows paths', () => {
  for (const rel of ['README.md', 'scripts/build.mjs']) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/[A-Za-z]:\\[^\s`"']+/.test(text), false, `absolute Windows path leaked in ${rel}`);
  }
  const personalPath = /[A-Za-z]:\\(?:Users|Desktop|Documents|Downloads|OneDrive)[^\s`"']*/i;
  const docs = [
    ...fs.readdirSync(path.join(ROOT, 'docs', 'superpowers', 'specs')).map((name) => path.join('docs', 'superpowers', 'specs', name)),
    ...fs.readdirSync(path.join(ROOT, 'docs', 'superpowers', 'plans')).map((name) => path.join('docs', 'superpowers', 'plans', name)),
  ];
  for (const rel of docs) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(personalPath.test(text), false, `personal absolute path leaked in ${rel}`);
  }
});
