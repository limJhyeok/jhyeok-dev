// 서버가 내보내는 HTML (홈 /, 글 주소 /post/<slug>). views/index.html 을 템플릿으로 쓴다.
// 메신저 미리보기 봇은 JS 를 실행하지 않으므로, 글별 title·description·og 태그는 서버가 넣어야 보인다.
// 크롤러가 글 사이를 오갈 수 있도록 홈의 글 목록과 글의 시리즈 목차도 서버가 <a href> 로 그린다.
// 템플릿이 public/ 밖에 있는 이유: Vercel 은 정적 파일을 rewrite 보다 먼저 응답하므로,
// public/index.html 이 있으면 / 가 서버 함수에 닿지 않는다.
import fs from 'fs/promises';
import path from 'path';
import { marked } from 'marked';
import { makeExcerpt } from './posts.js';

const TEMPLATE_PATH = path.join(process.cwd(), 'views', 'index.html');
const SITE_NAME = 'LimJhyeok';

// 템플릿의 사이트 기본값 중 글마다 달라지는 태그. 남겨두면 같은 property 가 두 번 나가고,
// 어느 쪽을 쓰는지는 봇마다 다르다. (prettier 가 여러 줄로 감싸므로 [\s\S]*? 로 맞춘다)
const OVERRIDDEN_META =
  /[ \t]*<meta\s+(?:name|property)="(?:description|og:type|og:title|og:description)"[\s\S]*?\/>\n?/g;

// </head> 앞의 들여쓰기까지 잡아야 새로 넣은 태그의 들여쓰기가 맞는다
const HEAD_END = /\s*<\/head>/;

// URL 의 slug ↔ 파일명 id. 주소에는 .md 를 노출하지 않는다.
export const slugToId = slug => `${slug}.md`;
export const idToSlug = id => id.replace(/\.md$/, '');

export function readTemplate() {
  return fs.readFile(TEMPLATE_PATH, 'utf-8');
}

// 속성값과 텍스트 양쪽에 쓴다. 제목에 " 하나만 있어도 태그가 깨진다.
function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function injectHead(template, title, tags) {
  return template
    // 치환값을 함수로 넘긴다 — 문자열이면 제목·요약 속 $& $' 등이 치환 패턴으로 해석된다
    .replace(/<title>[\s\S]*?<\/title>/, () => `<title>${escapeHtml(title)}</title>`)
    .replace(OVERRIDDEN_META, '')
    .replace(HEAD_END, () => `\n${tags.map(t => `    ${t}`).join('\n')}\n  </head>`);
}

// 검색엔진용 구조화 데이터. script 안에서는 HTML 이스케이프가 풀리지 않으므로 escapeHtml 대신
// < 만 \u003c 로 바꿔 값 속의 </script> 가 태그를 닫지 못하게 한다.
const jsonLd = data =>
  `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', ...data }).replace(/</g, '\\u003c')}</script>`;

// 본문 대체본: JS 를 실행하지 않는(또는 렌더링이 약한) 크롤러를 위한 것이다.
// 클라이언트의 marked 설정(html-demo, ~ 처리, \$ 마스킹)·KaTeX·목차는 옮기지 않는다 — 텍스트와 링크가
// 읽히면 충분하고, JS 가 돌면 클라이언트가 그대로 다시 그려 덮어쓴다. 서버·클라이언트 렌더러가
// 어긋나도 문제되지 않도록 일부러 단순하게 둔다. (marked 버전은 index.html 의 CDN 과 맞춰 고정)
// 시리즈 목차만은 클라이언트(buildSeriesToc)와 같은 마크업으로 그린다 — 같은 시리즈 글로 가는 링크가
// 원본 HTML 에 있어야 크롤러가 따라가고, 마크업이 같아야 JS 가 덮어쓸 때 화면이 튀지 않는다.
function injectBody(template, { meta, content, id, posts }) {
  const date = meta.date ? new Date(meta.date).toLocaleDateString('ko-KR') : '';
  const body = `
          <h1>${escapeHtml(meta.title || '')}</h1>
          <p>${escapeHtml([date, meta.category].filter(Boolean).join(' · '))}</p>
          ${renderSeriesToc(meta, id, posts)}
          <div>${marked.parse(content)}</div>
        `;
  return template
    .replace('class="posts-section"', 'class="posts-section hidden"')
    .replace('class="post-detail-view"', 'class="post-detail-view active"')
    .replace(
      /(<article id="post-content" class="post-content")>[\s\S]*?(<\/article>)/,
      // data-ssr: 클라이언트가 이 본문을 덮어쓸 때 독자의 스크롤 위치를 건드리지 않게 하는 표시
      (_, open, close) => `${open} data-ssr>${body}${close}`,
    );
}

const postUrl = id => `/post/${encodeURIComponent(idToSlug(id))}`;
const formatDate = date => new Date(date).toLocaleDateString('ko-KR');

function renderSeriesToc(meta, currentId, posts) {
  if (!meta.series) return '';
  const parts = posts
    .filter(p => p.series === meta.series)
    .sort((a, b) => (a.seriesOrder ?? 0) - (b.seriesOrder ?? 0));
  if (parts.length === 0) return '';

  const items = parts.map(p => {
    const title = p.id === currentId
      ? `<span class="series-toc-title">${escapeHtml(p.title)}<span class="series-toc-here">현재 글</span></span>`
      : `<a class="series-toc-title" href="${postUrl(p.id)}">${escapeHtml(p.title)}</a>`;
    return `<li class="series-toc-item${p.id === currentId ? ' current' : ''}"><span class="series-toc-num">${escapeHtml(p.seriesOrder ?? '')}</span>${title}</li>`;
  }).join('');

  return `<nav class="series-toc" aria-label="${escapeHtml(meta.series)} 시리즈 목차">
            <div class="series-toc-head">
              <span class="series-toc-name">${escapeHtml(meta.series)} 시리즈</span>
              <span class="series-toc-progress">${escapeHtml(meta.series_order ?? '')} / ${parts.length}</span>
            </div>
            <ol class="series-toc-list">${items}</ol>
          </nav>`;
}

// 홈 목록 순서. 클라이언트 renderPosts() 의 정렬과 같아야 첫 화면 5개가 JS 렌더링 전후로 같다.
function sortByDate(posts) {
  return [...posts].sort((a, b) => {
    const byDate = new Date(b.date) - new Date(a.date);
    if (byDate !== 0) return byDate;
    const bySeries = (a.series || '').localeCompare(b.series || '');
    if (bySeries !== 0) return bySeries;
    return (a.seriesOrder ?? 0) - (b.seriesOrder ?? 0);
  });
}

// 홈의 글 목록. 페이지를 나누지 않고 전부 그린다 — 2쪽부터는 해시 주소(#/2)라 크롤러가 못 가므로,
// 모든 글이 홈에서 한 번에 링크되게 한다. 마크업은 클라이언트와 같아서 첫 5개는 JS 가 덮어써도
// 그대로이고, 나머지는 화면 아래에서 사라지며 페이지 버튼으로 바뀐다.
function renderPostList(posts) {
  const seriesTotals = posts.reduce((acc, p) => {
    if (p.series) acc[p.series] = (acc[p.series] || 0) + 1;
    return acc;
  }, {});

  return sortByDate(posts).map(post => `
          <a class="post-item" href="${postUrl(post.id)}">
            ${post.series ? `<div class="post-item-series"><span class="series-badge-name">${escapeHtml(post.series)} 시리즈</span><span class="series-badge-count">${escapeHtml(post.seriesOrder ?? '')} / ${seriesTotals[post.series]}</span></div>` : ''}
            <div class="post-item-header">
              <div>
                <h2 class="post-item-title">${escapeHtml(post.title || '')}</h2>
                <p class="post-item-date">${post.date ? formatDate(post.date) : ''}</p>
              </div>
              <span class="post-item-category">${escapeHtml(post.category || '')}</span>
            </div>
            <p class="post-item-excerpt">${escapeHtml(post.excerpt || '')}</p>
            ${post.tags.length > 0 ? `<div class="post-item-tags">${post.tags.map(tag => `<span class="post-tag">#${escapeHtml(tag)}</span>`).join('')}</div>` : ''}
          </a>`).join('');
}

export function renderHomePage(template, { posts, siteUrl }) {
  const url = `${siteUrl}/`;
  const tags = [
    `<link rel="canonical" href="${escapeHtml(url)}" />`,
    // 검색 결과에 표시되는 사이트 이름
    jsonLd({ '@type': 'WebSite', name: SITE_NAME, url, inLanguage: 'ko' }),
  ];
  return template
    .replace(HEAD_END, () => `\n${tags.map(t => `    ${t}`).join('\n')}\n  </head>`)
    .replace(
      /(<div id="posts-list" class="posts-list")>[\s\S]*?(<\/div>)/,
      // data-ssr: 클라이언트가 처음 목록을 불러오는 동안 이 목록을 스켈레톤으로 지우지 않게 하는 표시
      (_, open, close) => `${open} data-ssr>${renderPostList(posts)}\n        ${close}`,
    );
}

const metaTag = (attr, key, value) =>
  `<meta ${attr}="${key}" content="${escapeHtml(value)}" />`;

export function renderPostPage(template, { meta, content, slug, siteUrl, posts }) {
  const url = `${siteUrl}/post/${encodeURIComponent(slug)}`;
  // summary 의 \$ 는 본문 렌더링용 이스케이프라 미리보기에는 $ 로 보여야 한다
  const description = (meta.summary || makeExcerpt(content)).replace(/\\\$/g, '$');
  const title = meta.title || SITE_NAME;

  const tags = [
    metaTag('name', 'description', description),
    `<link rel="canonical" href="${escapeHtml(url)}" />`,
    metaTag('property', 'og:type', 'article'),
    metaTag('property', 'og:title', title),
    metaTag('property', 'og:description', description),
    metaTag('property', 'og:url', url),
    ...(meta.date ? [metaTag('property', 'article:published_time', meta.date)] : []),
    ...(meta.updated ? [metaTag('property', 'article:modified_time', meta.updated)] : []),
    ...(meta.tags || []).map(tag => metaTag('property', 'article:tag', tag)),
    jsonLd({
      '@type': 'BlogPosting',
      headline: title,
      description,
      url,
      mainEntityOfPage: url,
      inLanguage: 'ko',
      datePublished: meta.date,
      dateModified: meta.updated || meta.date,
      author: { '@type': 'Person', name: SITE_NAME, url: `${siteUrl}/` },
      keywords: meta.tags,
    }),
  ];

  return injectBody(injectHead(template, `${title} - ${SITE_NAME}`, tags), {
    meta, content, id: slugToId(slug), posts,
  });
}

// 없는 글: 클라이언트가 목록으로 되돌리지만, 봇이 이 주소를 색인하지 않도록 noindex 를 단다.
export function renderNotFoundPage(template) {
  return template.replace(HEAD_END, `\n    <meta name="robots" content="noindex" />\n  </head>`);
}

// 글 고유 주소 목록. 목록 화면들은 해시 주소라 크롤러에게는 / 하나로 보이므로 / 만 넣는다.
export function renderSitemap(posts, siteUrl) {
  const urls = [
    { loc: `${siteUrl}/` },
    ...posts.map(p => ({
      loc: `${siteUrl}/post/${encodeURIComponent(idToSlug(p.id))}`,
      lastmod: p.updated || p.date,
    })),
  ];
  const entries = urls.map(({ loc, lastmod }) =>
    `  <url><loc>${escapeHtml(loc)}</loc>${lastmod ? `<lastmod>${escapeHtml(lastmod)}</lastmod>` : ''}</url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.join('\n')}
</urlset>
`;
}

// Sitemap 은 절대 URL 이어야 해서 정적 파일이 아니라 요청마다 만든다
export function renderRobots(siteUrl) {
  return `User-agent: *
Allow: /

Sitemap: ${siteUrl}/sitemap.xml
`;
}
