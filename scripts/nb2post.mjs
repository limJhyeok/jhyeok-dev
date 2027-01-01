#!/usr/bin/env node
// Jupyter notebook → blog post markdown.
//
//   node scripts/nb2post.mjs <notebook.ipynb> <content/posts/xxx.md>
//
// The notebook is the source of truth for the body; the post's frontmatter is
// kept as-is (the post file must already exist with frontmatter). Images the
// notebook pulls from the repo's raw.githubusercontent URL are copied from the
// notebook's local `images/` dir, and image outputs are extracted, both into
// public/images/<post-slug-tail>/.
import fs from 'node:fs';
import path from 'node:path';

const MAX_OUTPUT_LINES = 60;
const COLLAPSE_CODE_LINES = 40;

const [nbPath, postPath] = process.argv.slice(2);
if (!nbPath || !postPath) {
  console.error('usage: node scripts/nb2post.mjs <notebook.ipynb> <post.md>');
  process.exit(1);
}

const nb = JSON.parse(fs.readFileSync(nbPath, 'utf8'));
const nbDir = path.dirname(path.resolve(nbPath));
const nbFile = path.basename(nbPath);

const post = fs.readFileSync(postPath, 'utf8');
const fm = post.match(/^---\n[\s\S]*?\n---\n/);
if (!fm) throw new Error(`${postPath}: no frontmatter`);
const repo = (fm[0].match(/^series_repo:\s*(\S+)/m) || [])[1];
if (!repo) throw new Error(`${postPath}: series_repo missing from frontmatter`);
const repoPath = new URL(repo).pathname.replace(/^\/|\/$/g, ''); // owner/name

// 2026-12-18-dl-basics-4.md → dl-basics-4
const imgKey = path.basename(postPath, '.md').replace(/^\d{4}-\d{2}-\d{2}-/, '');
const imgDir = path.join('public/images', imgKey);
fs.mkdirSync(imgDir, { recursive: true });

const src = (c) => (Array.isArray(c.source) ? c.source.join('') : c.source);
const text = (t) => (Array.isArray(t) ? t.join('') : t || '');

function fence(body, lang = '') {
  let ticks = '```';
  while (body.includes(ticks)) ticks += '`';
  return `${ticks}${lang}\n${body.replace(/\n+$/, '')}\n${ticks}`;
}

const rawPrefix = new RegExp(
  `https://raw\\.githubusercontent\\.com/${repoPath}/[^/]+/images/([^"')\\s]+)`,
  'g'
);
const copied = new Set();
function localizeImages(md) {
  return md
    .replace(rawPrefix, (_, file) => {
      if (!copied.has(file)) {
        fs.copyFileSync(path.join(nbDir, 'images', file), path.join(imgDir, file));
        copied.add(file);
      }
      return `/images/${imgKey}/${file}`;
    })
    // main.css sets `height: auto` on post images, which overrides a height
    // attribute; turn it into a max-height so tall figures stay small.
    .replace(/<img([^>]*?)\sheight="(\d+)"/g, '<img$1 style="max-height:$2px;width:auto"');
}

function cleanStream(t) {
  // tqdm/progress redraws: keep only the last state of each \r-overwritten line
  return t
    .split('\n')
    .map((l) => l.split('\r').filter(Boolean).pop() ?? '')
    .join('\n');
}

function truncate(t) {
  const lines = t.replace(/\n+$/, '').split('\n');
  if (lines.length <= MAX_OUTPUT_LINES) return lines.join('\n');
  const keep = lines.slice(0, MAX_OUTPUT_LINES);
  return `${keep.join('\n')}\n... (${lines.length - MAX_OUTPUT_LINES}줄 생략)`;
}

let imgCount = 0;
function renderOutputs(cell, idx) {
  const parts = [];
  let stdout = '';
  const flush = () => {
    if (stdout.trim()) parts.push(fence(truncate(cleanStream(stdout)), 'text'));
    stdout = '';
  };
  for (const o of cell.outputs || []) {
    if (o.output_type === 'stream') {
      if (o.name === 'stdout') stdout += text(o.text);
      continue; // stderr is warnings/progress noise
    }
    if (o.output_type === 'error') {
      flush();
      parts.push(fence(`${o.ename}: ${o.evalue}`, 'text'));
      continue;
    }
    const d = o.data || {};
    if (d['image/png']) {
      flush();
      const file = `out-${String(idx).padStart(2, '0')}-${++imgCount}.png`;
      fs.writeFileSync(path.join(imgDir, file), Buffer.from(text(d['image/png']), 'base64'));
      parts.push(`![실행 결과](/images/${imgKey}/${file})`);
    } else if (d['text/markdown']) {
      flush();
      parts.push(text(d['text/markdown']));
    } else if (d['text/plain']) {
      stdout += text(d['text/plain']) + '\n';
    }
  }
  flush();
  return parts;
}

const notebookUrl = `${repo.replace(/\/$/, '')}/blob/main/${nbFile}`;
const colabUrl = `https://colab.research.google.com/github/${repoPath}/blob/main/${nbFile}`;
const blocks = [
  `<!-- 자동 생성: ${nbFile} → scripts/nb2post.mjs. 본문은 노트북을 고친 뒤 다시 생성하세요. -->`,
  `<div style="border:1px solid var(--light-border); border-radius:10px; padding:16px; margin-bottom:2rem;">
  이 글은 실습 노트북을 그대로 옮긴 것입니다. 코드를 직접 실행해 보려면 Colab에서 여세요.<br/>
  <a href="${notebookUrl}" target="_blank" rel="noopener noreferrer">GitHub에서 보기</a> · <a href="${colabUrl}" target="_blank" rel="noopener noreferrer">Colab에서 열기</a>
</div>`,
];

nb.cells.forEach((cell, i) => {
  let s = src(cell);
  if (cell.cell_type === 'markdown') {
    if (i === 0) {
      // Colab badge, H1 title and series line duplicate the frontmatter title + box above
      s = s
        .replace(/^<a href="https:\/\/colab[^\n]*\n*/m, '')
        .replace(/^# [^\n]*\n*/m, '')
        .replace(/^> \*\*[^\n]*시리즈[^\n]*\n*/m, '');
    }
    s = localizeImages(s).trim();
    if (s) blocks.push(s);
    return;
  }
  if (cell.cell_type !== 'code' || !s.trim()) return;
  const code = fence(s, 'python');
  const lines = s.split('\n').length;
  blocks.push(
    lines > COLLAPSE_CODE_LINES
      ? `<details>\n<summary>코드 보기 (${lines}줄)</summary>\n\n${code}\n\n</details>`
      : code
  );
  const outputs = renderOutputs(cell, i);
  // blank lines around the inner markdown so marked parses it inside the raw HTML block
  if (outputs.length) blocks.push(`<div class="nb-output">\n\n${outputs.join('\n\n')}\n\n</div>`);
});

const body = blocks.join('\n\n') + '\n';
fs.writeFileSync(postPath, fm[0] + '\n' + body);
console.log(
  `${postPath}: ${nb.cells.length} cells, ${copied.size} figures copied, ${imgCount} outputs extracted → ${imgDir}`
);
