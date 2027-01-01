// 글 데이터 저장소
let posts = [];
let currentFilter = 'all';
let currentSeries = null; // 시리즈 글 목록을 보는 중이면 시리즈 이름
let currentPage = 1;
const PAGE_SIZE = 5;
const API_BASE = '/api';

// 마크다운 설정
marked.setOptions({
  breaks: true,
  gfm: true,
});

const renderer = new marked.Renderer();

let demoCounter = 0;

const originalCode = renderer.code.bind(renderer);
renderer.code = function ({ text, lang }) {
  if (lang === 'html-demo') {
    const id = `demo-${demoCounter++}`;
    const escaped = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const srcDoc = text.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    return `
      <div class="demo-block" data-demo-id="${id}">
        <div class="demo-tabs">
          <button class="demo-tab active" data-target="code">Code</button>
          <button class="demo-tab" data-target="result">Result</button>
        </div>
        <div class="demo-panel demo-panel-code active">
          <pre><code class="language-html">${escaped}</code></pre>
        </div>
        <div class="demo-panel demo-panel-result">
          <iframe sandbox="allow-scripts" data-srcdoc="${srcDoc}"></iframe>
        </div>
      </div>`;
  }
  return originalCode({ text, lang });
};

// bind 를 쓰면 marked 가 주입하는 this.parser 를 잃어버려서 link 렌더링이 깨진다.
const originalLink = renderer.link;
renderer.link = function (token) {
  const html = originalLink.call(this, token);
  // 외부 링크는 새 탭으로. 각주/목차용 #앵커는 현재 탭에서 이동해야 하므로 제외
  return /^https?:\/\//i.test(token.href || '')
    ? html.replace('<a ', '<a target="_blank" rel="noopener noreferrer" ')
    : html;
};

// GFM 은 `~text~` (물결표 하나) 도 취소선으로 만들어서 `5초~7초 … 7.5초~9.5초` 처럼
// 범위 표기가 한 문단에 두 번 나오면 그 사이가 지워진다. `~~text~~` 만 취소선으로 인정하고
// 단독 `~` 는 글자 그대로 둔다. false 를 반환하면 marked 기본 del 토크나이저로 넘어간다.
marked.use({
  renderer,
  tokenizer: {
    del(src) {
      if (src.startsWith('~') && !src.startsWith('~~')) {
        return { type: 'text', raw: '~', text: '~' };
      }
      return false;
    },
  },
});

// marked 는 수식 안의 `_` 두 개를 강조(<em>)로 해석해버려서
// `\text{Intra}_{p05} - \text{Inter}_{p95}` 같은 식이 깨진다.
// 파싱 전에 수식 구간을 플레이스홀더로 빼두고, 파싱 후 원문 그대로 복원한다.
// 코드블록/인라인 코드 안의 `$` 는 수식이 아니므로 건드리지 않는다.
// `\$` 는 수식이 아닌 달러 기호(금액 등). marked 는 `\` 를 지우고 KaTeX 는 `\$` 를
// 이스케이프로 보지 않으므로, 따로 빼두었다가 KaTeX 가 무시하는 span 으로 복원한다.
const CODE_OR_MATH = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)|(\\\$)|(\$\$[\s\S]+?\$\$|\$(?![\s$])(?:[^$\n]*[^\s$])?\$)/g;

function escapeMathHtml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function parseMarkdownWithMath(markdown) {
  const math = [];
  const masked = markdown.replace(CODE_OR_MATH, (matched, code, dollar, expr) =>
    code ? matched : dollar ? '@@DOLLAR@@' : `@@MATH${math.push(expr) - 1}@@`
  );
  return marked
    .parse(masked)
    .replace(/@@MATH(\d+)@@/g, (_, i) => escapeMathHtml(math[i]))
    .replace(/@@DOLLAR@@/g, '<span class="literal-dollar">$</span>');
}

const POSTS_CACHE_KEY = 'posts_cache_v2';

function getCachedPosts() {
  try {
    const raw = localStorage.getItem(POSTS_CACHE_KEY);
    if (!raw) return null;
    return JSON.parse(raw).data;
  } catch {
    return null;
  }
}

function setCachedPosts(data) {
  try {
    localStorage.setItem(POSTS_CACHE_KEY, JSON.stringify({ data, ts: Date.now() }));
  } catch {
    // localStorage unavailable (e.g. private browsing) — silently skip caching
  }
}

function showSkeleton() {
  const card = `
    <div class="skeleton-card">
      <div class="skeleton-line" style="width:60%;height:1.25rem;margin-bottom:0.5rem;"></div>
      <div class="skeleton-line" style="width:25%;height:0.875rem;margin-bottom:1rem;"></div>
      <div class="skeleton-line" style="width:100%;height:0.9rem;margin-bottom:0.5rem;"></div>
      <div class="skeleton-line" style="width:80%;height:0.9rem;"></div>
    </div>`;
  document.getElementById('posts-list').innerHTML =
    '<div class="loading-spinner"></div>' + card.repeat(3);
}

async function loadPosts() {
  const cached = getCachedPosts();
  if (cached) {
    posts = cached;
    renderPosts();
  } else if (!('ssr' in document.getElementById('posts-list').dataset)) {
    // 서버가 홈에 목록을 그려 보냈다면(data-ssr) 스켈레톤으로 지우지 않고 받아올 때까지 둔다
    showSkeleton();
  }

  try {
    const response = await fetch(`${API_BASE}/posts`);
    const data = await response.json();
    posts = data.map(post => ({
      id: post.id,
      title: post.title,
      date: post.date,
      category: post.category,
      tags: post.tags || [],
      excerpt: post.excerpt || '',
      series: post.series || null,
      seriesOrder: post.seriesOrder ?? null,
    }));
    setCachedPosts(posts);
    renderPosts();
  } catch (err) {
    console.error('Failed to load posts:', err);
    if (!cached) {
      document.getElementById('posts-list').innerHTML =
        '<div class="empty-state"><p>글을 불러오지 못했습니다. 잠시 후 새로고침 해주세요.</p></div>';
    }
  }
}



// ---- 라우팅 ----
// 글 상세만 경로, 나머지는 해시다. 글은 미리보기·검색을 위해 서버가 주소별로 <head> 를 채워 줘야 해서
// 고유 경로가 필요하고, 목록 화면들은 그럴 필요가 없어 해시로 둔다.
// /post/<slug>  글 상세 (slug = 파일명에서 .md 를 뺀 것. 뒤에 붙는 #appendix 는 본문 앵커)
// /             전체 목록 1페이지      /#/2       전체 목록 2페이지
// /#/dev        카테고리 목록 1페이지   /#/ai/3    카테고리 목록 3페이지
// /#/series     시리즈 목록            /#/series/<이름>/2  시리즈 글 2페이지
// 목록 화면에서 #/ 로 시작하지 않는 해시는 라우트가 아니므로 건드리지 않는다.
const POST_PATH_PREFIX = '/post/';
// 첫 세그먼트로 예약된 이름 — 같은 이름의 카테고리는 만들 수 없다
const SERIES_ROUTE = 'series';

// 서버가 글 주소에는 글 제목을 넣어 보내므로, 화면을 바꿀 때 탭 제목도 같이 맞춘다
const SITE_TITLE = 'LimJhyeok - AI Engineer Blog';

const idToSlug = id => id.replace(/\.md$/, '');
const slugToId = slug => `${slug}.md`;

function parseRoute() {
  const { pathname, hash } = location;
  // 글 주소의 해시는 본문 앵커라 라우트에 영향을 주지 않는다
  if (pathname.startsWith(POST_PATH_PREFIX)) {
    return { view: 'post', id: slugToId(decodeURIComponent(pathname.slice(POST_PATH_PREFIX.length))) };
  }

  if (hash === '' || hash === '#') return { view: 'list', filter: 'all', page: 1 };
  if (!hash.startsWith('#/')) return null;

  const raw = decodeURIComponent(hash.slice(2));
  // 숫자만인 세그먼트는 페이지 번호, 아니면 카테고리 (카테고리명과 겹치지 않는다)
  const [first = '', second = '', third = ''] = raw.split('/');
  const isPageNum = seg => /^\d+$/.test(seg);

  if (first === SERIES_ROUTE) {
    // 이름이 없으면(#/series) 시리즈 목록, 있으면 그 시리즈의 글 목록
    const name = isPageNum(second) ? '' : second;
    const pageSeg = name ? third : '';
    return { view: 'series', series: name || null, page: isPageNum(pageSeg) ? Number(pageSeg) : 1 };
  }

  const filter = isPageNum(first) ? 'all' : first || 'all';
  const pageSeg = isPageNum(first) ? first : second;
  return { view: 'list', filter, page: isPageNum(pageSeg) ? Number(pageSeg) : 1 };
}

function routeToUrl(route) {
  if (route.view === 'post') return `${POST_PATH_PREFIX}${encodeURIComponent(idToSlug(route.id))}`;

  let segments;
  if (route.view === 'series') {
    const name = route.series ? encodeURIComponent(route.series) : '';
    const seriesPage = (route.page ?? 1) > 1 && name ? String(route.page) : '';
    segments = [SERIES_ROUTE, name, seriesPage];
  } else {
    const filter = route.filter === 'all' ? '' : encodeURIComponent(route.filter);
    const page = (route.page ?? 1) > 1 ? String(route.page) : '';
    segments = [filter, page];
  }
  const path = segments.filter(Boolean).join('/');
  return path ? `/#/${path}` : '/';
}

// 라우트로 비교할 현재 주소. 글 화면에서는 본문 앵커(해시)를 빼고 본다.
function currentUrl(route) {
  return route.view === 'post' ? location.pathname : location.pathname + location.hash;
}

// 클릭은 주소만 바꾸고, 실제 렌더링은 applyRoute 한 곳에서만 한다.
// 경로(/post/…)와 해시(/#/…)를 오가야 하므로 location.hash 가 아니라 pushState 를 쓴다.
// pushState 는 이벤트를 내지 않으므로 applyRoute 를 직접 부르고, 뒤로/앞으로가기는 popstate 가 맡는다.
function navigate(route) {
  const url = routeToUrl(route);
  if (url !== location.pathname + location.hash) history.pushState(null, '', url);
  applyRoute();
}

let renderedUrl = null;

function applyRoute() {
  const route = parseRoute();
  if (route === null) return; // 인-페이지 앵커 — 화면 전환 없음

  if (route.view === 'list') {
    currentSeries = null;
    setFilter(route.filter);
    // 범위 밖 페이지(#/dev/9 같은 링크)는 마지막 페이지로 보정한다
    currentPage = Math.min(Math.max(1, route.page), totalPages());
    route.page = currentPage;
  }

  if (route.view === 'series') {
    // 없는 시리즈를 가리키는 주소는 빈 목록 대신 시리즈 목록으로 되돌린다
    const known = route.series && posts.some(p => p.series === route.series);
    route.series = known ? route.series : null;
    currentSeries = route.series;
    setFilter(SERIES_ROUTE);
    currentPage = route.series ? Math.min(Math.max(1, route.page), totalPages()) : 1;
    route.page = currentPage;
  }

  const url = routeToUrl(route);
  // 보정된 주소를 히스토리에 새로 쌓지 않고 조용히 정정한다. 글 주소는 본문 앵커를 보존한다.
  if (url !== currentUrl(route)) {
    history.replaceState(null, '', route.view === 'post' ? url + location.hash : url);
  }
  if (url === renderedUrl) return; // 각주에서 뒤로 온 경우 등 불필요한 재렌더 방지
  renderedUrl = url;

  if (route.view === 'post') {
    showPostDetail(route.id);
  } else if (route.view === 'series' && !route.series) {
    renderSeriesIndex();
    showListView();
  } else {
    renderPosts();
    showListView(); // 글 상세를 보던 중이면 목록으로 되돌려야 필터 결과가 보인다
  }
}

function filteredPosts() {
  if (currentSeries) {
    return posts
      .filter(post => post.series === currentSeries)
      .sort((a, b) => (a.seriesOrder ?? 0) - (b.seriesOrder ?? 0));
  }
  return currentFilter === 'all' ? posts : posts.filter(post => post.category === currentFilter);
}

// 목록으로 돌아가는 라우트 — 시리즈를 보던 중이면 그 시리즈로 돌아간다
function listRoute(page = currentPage) {
  return currentSeries
    ? { view: 'series', series: currentSeries, page }
    : { view: 'list', filter: currentFilter, page };
}

function totalPages() {
  return Math.max(1, Math.ceil(filteredPosts().length / PAGE_SIZE));
}

// currentFilter 상태와 버튼 active 클래스만 담당 (렌더링과 분리)
function setFilter(filter) {
  const buttons = [...document.querySelectorAll('.filter-btn')];
  const known = buttons.some(b => b.dataset.filter === filter);
  currentFilter = known ? filter : 'all';
  buttons.forEach(b => b.classList.toggle('active', b.dataset.filter === currentFilter));

  // 모바일 한 줄 헤더에서는 활성 버튼이 가로 스크롤 밖에 있을 수 있어 끌어온다
  buttons
    .find(b => b.classList.contains('active'))
    ?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
}

// 7페이지까지는 번호를 전부, 그 이상은 1 … 4 5 6 … 10 형태로 축약
const ELLIPSIS = '…';

function pageWindow(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1);

  const pages = new Set([1, total, current - 1, current, current + 1]);
  // 현재 페이지가 양 끝에 붙어 있을 때도 보이는 번호 개수를 유지한다
  if (current <= 3) [2, 3, 4].forEach(n => pages.add(n));
  if (current >= total - 2) [total - 3, total - 2, total - 1].forEach(n => pages.add(n));

  const sorted = [...pages].filter(n => n >= 1 && n <= total).sort((a, b) => a - b);
  return sorted.flatMap((n, i) => (i > 0 && n - sorted[i - 1] > 1 ? [ELLIPSIS, n] : [n]));
}

// 한 페이지에 다 들어가면(글 5개 이하) 페이지 UI 자체를 그리지 않는다
function renderPagination(total) {
  const nav = document.getElementById('pagination');
  const pages = Math.ceil(total / PAGE_SIZE);
  if (pages <= 1) {
    nav.innerHTML = '';
    return;
  }

  const btn = (label, page, { disabled = false, active = false } = {}) =>
    disabled
      ? `<span class="page-btn disabled" aria-hidden="true">${label}</span>`
      : `<button class="page-btn${active ? ' active' : ''}" data-page="${page}"` +
        `${active ? ' aria-current="page"' : ''}>${label}</button>`;

  nav.innerHTML =
    btn('←', currentPage - 1, { disabled: currentPage === 1 }) +
    pageWindow(currentPage, pages)
      .map(n => (n === ELLIPSIS
        ? '<span class="page-ellipsis">…</span>'
        : btn(n, n, { active: n === currentPage })))
      .join('') +
    btn('→', currentPage + 1, { disabled: currentPage === pages });

  nav.querySelectorAll('.page-btn[data-page]').forEach(el => {
    el.addEventListener('click', () => navigate(listRoute(Number(el.dataset.page))));
  });
}

// 글 렌더링
function renderPosts() {
  const postsList = document.getElementById('posts-list');
  const filtered = filteredPosts();

  if (filtered.length === 0) {
    postsList.innerHTML = '<div class="empty-state"><p>글이 없습니다.</p></div>';
    renderPagination(0);
    return;
  }
  
  // 시리즈 목록은 filteredPosts() 가 이미 편 순서로 정렬해 뒀다 — 날짜순으로 뒤집지 않는다
  if (!currentSeries) filtered.sort((a, b) => {
    const byDate = new Date(b.date) - new Date(a.date);
    if (byDate !== 0) return byDate;
    // 같은 날짜: 같은 시리즈끼리 모으고, 시리즈 안에서는 편 순서대로
    const bySeries = (a.series || '').localeCompare(b.series || '');
    if (bySeries !== 0) return bySeries;
    return (a.seriesOrder ?? 0) - (b.seriesOrder ?? 0);
  });

  // 필터와 무관하게 시리즈 전체 편수를 세어 배지에 표시
  const seriesTotals = posts.reduce((acc, p) => {
    if (p.series) acc[p.series] = (acc[p.series] || 0) + 1;
    return acc;
  }, {});
  
  const seriesHead = currentSeries ? `
    <div class="series-head">
      <button class="series-back">← 시리즈 목록</button>
      <div class="series-head-title">
        <h2 class="series-head-name">${currentSeries}</h2>
        <span class="series-head-count">${filtered.length}편</span>
      </div>
    </div>
  ` : '';

  const pageStart = (currentPage - 1) * PAGE_SIZE;
  postsList.innerHTML = seriesHead + filtered.slice(pageStart, pageStart + PAGE_SIZE).map(post => `
    <a class="post-item" href="${routeToUrl({ view: 'post', id: post.id })}">
      ${post.series ? `
        <div class="post-item-series">
          <span class="series-badge-name">${post.series} 시리즈</span>
          <span class="series-badge-count">${post.seriesOrder} / ${seriesTotals[post.series]}</span>
        </div>
      ` : ''}
      <div class="post-item-header">
        <div>
          <h2 class="post-item-title">${post.title}</h2>
          <p class="post-item-date">${new Date(post.date).toLocaleDateString('ko-KR')}</p>
        </div>
        <span class="post-item-category">${post.category}</span>
      </div>
      <p class="post-item-excerpt">${post.excerpt}</p>
      ${post.tags.length > 0 ? `
        <div class="post-item-tags">
          ${post.tags.map(tag => `<span class="post-tag">#${tag}</span>`).join('')}
        </div>
      ` : ''}
    </a>
  `).join('');

  renderPagination(filtered.length);

  postsList.querySelector('.series-back')
    ?.addEventListener('click', () => navigate({ view: 'series', series: null }));

  document.querySelectorAll('.post-item-excerpt').forEach(el => {
    renderMathInElement(el, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '$', right: '$', display: false },
      ],
      ignoredClasses: ['literal-dollar'],
    });
  });
}

// 시리즈별 요약 — 편수, 1편, 가장 최근 글 (최근 글이 있는 시리즈가 위로)
function seriesSummaries() {
  const grouped = posts.reduce((acc, post) => {
    if (post.series) (acc[post.series] ||= []).push(post);
    return acc;
  }, {});

  return Object.entries(grouped)
    .map(([name, parts]) => {
      const ordered = [...parts].sort((a, b) => (a.seriesOrder ?? 0) - (b.seriesOrder ?? 0));
      const latest = parts.reduce((a, b) => (new Date(b.date) > new Date(a.date) ? b : a));
      return { name, count: parts.length, first: ordered[0], latest };
    })
    .sort((a, b) => new Date(b.latest.date) - new Date(a.latest.date));
}

// 시리즈 목록 화면 (#/series) — 카드를 누르면 그 시리즈의 글만 보여준다
function renderSeriesIndex() {
  const postsList = document.getElementById('posts-list');
  const all = seriesSummaries();

  if (all.length === 0) {
    postsList.innerHTML = '<div class="empty-state"><p>아직 시리즈가 없습니다.</p></div>';
    renderPagination(0);
    return;
  }

  postsList.innerHTML = all.map(s => `
    <div class="series-card" data-series="${s.name}">
      <div class="series-card-head">
        <h2 class="series-card-name">${s.name}</h2>
        <span class="series-card-count">${s.count}편</span>
      </div>
      <p class="series-card-excerpt">${s.first.title}</p>
      <p class="series-card-date">최신 글 ${new Date(s.latest.date).toLocaleDateString('ko-KR')}</p>
    </div>
  `).join('');

  renderPagination(0); // 시리즈 목록은 페이지를 나누지 않는다

  postsList.querySelectorAll('.series-card').forEach(card => {
    card.addEventListener('click', () => navigate({ view: 'series', series: card.dataset.series }));
  });
}

// 시리즈 목차 — posts 데이터에서 자동 생성 (현재 글 강조)
function buildSeriesToc(meta, currentId) {
  if (!meta.series) return '';

  const parts = posts
    .filter(p => p.series === meta.series)
    .sort((a, b) => (a.seriesOrder ?? 0) - (b.seriesOrder ?? 0));

  if (parts.length === 0) return '';

  const items = parts.map(p => {
    const isCurrent = p.id === currentId;
    const title = isCurrent
      ? `<span class="series-toc-title">${p.title}<span class="series-toc-here">현재 글</span></span>`
      : `<a class="series-toc-title" href="${routeToUrl({ view: 'post', id: p.id })}">${p.title}</a>`;
    return `
      <li class="series-toc-item${isCurrent ? ' current' : ''}">
        <span class="series-toc-num">${p.seriesOrder}</span>
        ${title}
      </li>`;
  }).join('');

  const repo = meta.series_repo ? `
    <div class="series-toc-repo">
      원본 예제 코드:
      <a href="${meta.series_repo}" target="_blank" rel="noopener noreferrer">${meta.series_repo.replace(/^https?:\/\/(www\.)?github\.com\//, '')}</a>
    </div>` : '';

  return `
    <nav class="series-toc" aria-label="${meta.series} 시리즈 목차">
      <div class="series-toc-head">
        <span class="series-toc-name">${meta.series} 시리즈</span>
        <span class="series-toc-progress">${meta.series_order} / ${parts.length}</span>
      </div>
      <ol class="series-toc-list">${items}</ol>
      ${repo}
    </nav>`;
}

// 본문 제목(h2·h3)에 앵커 id 를 붙인다. 제목이 겹치거나 본문에 이미 있는 앵커(#appendix 등)와
// 같으면 -1, -2 를 덧붙인다. KaTeX 가 돌면 textContent 에 수식이 두 번 들어가므로 그 전에 부른다.
function assignHeadingIds(contentEl) {
  const headings = [...contentEl.querySelectorAll('.post-body :is(h2, h3)')];
  headings.forEach(heading => {
    if (heading.id) return;
    const base = heading.textContent.trim().toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, '')
      .replace(/\s+/g, '-') || 'section';
    let id = base;
    for (let n = 1; document.getElementById(id); n++) id = `${base}-${n}`;
    heading.id = id;
  });
  return headings;
}

let tocEntries = []; // 지금 글의 { heading, link } — 본문 순서

// 본문 옆 목차. 링크는 평범한 인-페이지 앵커라 라우터를 거치지 않는다.
// 좁은 화면에서는 CSS 가 숨긴다. 수식이 든 제목을 그대로 옮기려고 KaTeX 렌더링 뒤에 부른다.
function renderPostToc(headings) {
  const tocEl = document.getElementById('post-toc');
  tocEl.replaceChildren();
  tocEntries = [];
  if (headings.length < 2) return;

  const list = document.createElement('ul');
  headings.forEach(heading => {
    const label = heading.cloneNode(true);
    label.querySelectorAll('a').forEach(a => a.replaceWith(...a.childNodes));
    label.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));

    const link = document.createElement('a');
    link.href = `#${encodeURIComponent(heading.id)}`;
    link.append(...label.childNodes);

    const item = document.createElement('li');
    item.className = `post-toc-${heading.tagName.toLowerCase()}`;
    item.append(link);
    list.append(item);
    tocEntries.push({ heading, link });
  });
  tocEl.append(list);
}

// 읽고 있는 제목(고정 헤더 바로 아래를 지나간 마지막 제목)을 목차에서 강조한다
function updateTocHighlight() {
  const tocEl = document.getElementById('post-toc');
  if (tocEntries.length === 0 || tocEl.getClientRects().length === 0) return; // 좁은 화면·목록

  // 목차를 눌러 이동한 제목은 scroll-margin-top 만큼 아래에 멈추므로 여유를 둔다
  const line = document.querySelector('.header').getBoundingClientRect().bottom + 24;
  // 짧은 마지막 절은 맨 위까지 올라오지 못하므로, 페이지 끝이면 마지막 제목으로 본다
  const atEnd = window.scrollY > 0
    && window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 2;
  const current = atEnd
    ? tocEntries.at(-1)
    : tocEntries.findLast(({ heading }) => heading.getBoundingClientRect().top <= line);

  const previous = tocEl.querySelector('[aria-current]');
  if (previous === (current?.link ?? null)) return;
  previous?.removeAttribute('aria-current');
  if (!current) {
    tocEl.scrollTop = 0; // 첫 제목보다 위
    return;
  }
  current.link.setAttribute('aria-current', 'location');

  // scrollIntoView 는 본문까지 움직일 수 있어 목차의 스크롤만 직접 옮긴다
  const box = tocEl.getBoundingClientRect();
  const rect = current.link.getBoundingClientRect();
  if (rect.top < box.top || rect.bottom > box.bottom) {
    tocEl.scrollTop += rect.top - box.top - box.height / 2;
  }
}

let tocFrame = 0;
function scheduleTocHighlight() {
  tocFrame ||= requestAnimationFrame(() => {
    tocFrame = 0;
    updateTocHighlight();
  });
}

// 가장자리가 대부분 흰색에 가까운 그림(다이어그램·차트)에 표시를 단다 — 다크 모드에서만 모양이 달라진다.
// 32×32 로 줄여 가장자리 픽셀만 본다.
function markLightImages(contentEl) {
  const SIZE = 32;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const mark = img => {
    if (!ctx || !img.naturalWidth) return;
    try {
      ctx.clearRect(0, 0, SIZE, SIZE);
      ctx.drawImage(img, 0, 0, SIZE, SIZE);
      const { data } = ctx.getImageData(0, 0, SIZE, SIZE);
      let edge = 0;
      let light = 0;
      for (let i = 0; i < SIZE * SIZE; i++) {
        const x = i % SIZE;
        const y = Math.floor(i / SIZE);
        if (x > 0 && x < SIZE - 1 && y > 0 && y < SIZE - 1) continue;
        const [r, g, b] = data.subarray(i * 4, i * 4 + 3);
        edge++;
        if (0.299 * r + 0.587 * g + 0.114 * b >= 235) light++;
      }
      img.classList.toggle('is-light-surface', light / edge >= 0.5);
    } catch {
      // 다른 도메인의 그림은 픽셀을 읽을 수 없다 — 표시 없이 둔다
    }
  };

  contentEl.querySelectorAll('img').forEach(img => {
    if (img.complete) mark(img);
    else img.addEventListener('load', () => mark(img), { once: true });
  });
}

const strokeIcon = (className, size, paths) =>
  `<svg class="${className}" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

const COPY_ICON = strokeIcon('llm-icon', 15,
  '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>');
const AI_ICON = strokeIcon('llm-icon', 16,
  '<path d="M11 4l1.9 5.1L18 11l-5.1 1.9L11 18l-1.9-5.1L4 11l5.1-1.9z"/><path d="M19 15v6M16 18h6"/>');
const EXTERNAL_ICON = strokeIcon('llm-chevron', 13, '<path d="M7 17L17 7M8 7h9v9"/>');
const CHEVRON_ICON = strokeIcon('llm-chevron', 13, '<path d="M6 9l6 6 6-6"/>');

// 누르면 getText() 의 결과를 클립보드에 넣고 2초간 결과를 보여주는 버튼.
// copy() 는 버튼을 누르는 것과 같은 동작이고, 복사에 성공했는지를 돌려준다.
function createCopyButton(className, label, getText, icon = '') {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.innerHTML = icon;
  const text = document.createElement('span');
  text.textContent = label;
  button.append(text);

  let timer;
  const copy = async () => {
    let copied = true;
    try {
      await navigator.clipboard.writeText(getText());
    } catch {
      copied = false; // 권한 거부, 또는 https 가 아니라 clipboard API 가 없는 경우
    }
    text.textContent = copied ? '복사됨' : '복사 실패';
    clearTimeout(timer);
    timer = setTimeout(() => {
      text.textContent = label;
    }, 2000);
    return copied;
  };
  button.addEventListener('click', copy);
  return { button, copy };
}

// 코드(첫 그룹)는 그대로 두고, 그 밖의 `](/…)` · `src="/…"` · `href="/…"` 만 찾는다
const CODE_OR_ROOT_PATH = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`)|(\]\(|\b(?:src|href)=")\/(?!\/)/g;

// LLM 에 붙여넣을 마크다운: 원문 앞에 제목·출처를 붙이고, 사이트 밖에서는 열 수 없는
// 그림·글 링크의 상대 경로를 전체 주소로 바꾼다.
function buildLlmMarkdown(meta, content, postId) {
  const body = content.replace(CODE_OR_ROOT_PATH, (matched, code, prefix) =>
    code ? matched : `${prefix}${location.origin}/`
  );
  return [
    `# ${meta.title}`,
    '',
    `- 원문: ${location.origin}/post/${encodeURIComponent(idToSlug(postId))}`,
    `- 작성일: ${meta.date}`,
    '',
    body.trim(),
    '',
  ].join('\n');
}

// window.open 은 쓰지 않는다 — 확장 프로그램(팝업 차단 등)이 함수가 아닌 값으로 바꿔 놓는
// 경우가 있었다. 일반 링크를 누르는 방식은 그 영향을 받지 않는다.
function openInNewTab(url) {
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.click();
}

const CHATBOTS = [
  { name: 'ChatGPT', url: 'https://chat.openai.com/' },
  { name: 'Claude', url: 'https://claude.ai/new' },
  { name: 'Gemini', url: 'https://gemini.google.com/app' },
];

// 글 제목 아래의 [LLM용 복사 | AI 사이트에서 질문]. 글은 URL 에 담기엔 길어서, 복사해 두고
// 챗봇을 새 탭으로 열어 독자가 붙여넣게 한다.
function createLlmActions(getMarkdown) {
  const { button, copy } = createCopyButton('copy-button', 'LLM용 복사', getMarkdown, COPY_ICON);

  // 바깥 클릭·Esc 로 닫히는 동작은 popover 가 해준다
  const menu = document.createElement('div');
  menu.id = 'llm-menu';
  menu.className = 'llm-menu';
  menu.popover = 'auto';
  menu.innerHTML = '<p>복사된 글을 붙여넣고 질문해 보세요</p>';
  CHATBOTS.forEach(({ name, url }) => {
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.innerHTML = `<span>${name}로 이동</span>${EXTERNAL_ICON}`;
    link.addEventListener('click', async event => {
      // 새 탭이 먼저 열리면 이 페이지가 포커스를 잃어 복사가 거부된다 — 복사를 끝내고 연다
      event.preventDefault();
      menu.hidePopover();
      if (await copy()) openInNewTab(url);
    });
    menu.append(link);
  });

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'copy-button';
  toggle.innerHTML = `${AI_ICON}<span>AI 사이트에서 질문</span>${CHEVRON_ICON}`;
  toggle.setAttribute('popovertarget', menu.id);
  // popover 는 페이지 기준으로 놓이므로 버튼 아래, 오른쪽 끝에 직접 맞춘다
  menu.addEventListener('beforetoggle', event => {
    if (event.newState !== 'open') return;
    const rect = toggle.getBoundingClientRect();
    menu.style.top = `${rect.bottom + window.scrollY + 6}px`;
    menu.style.right = `${document.documentElement.clientWidth - rect.right}px`;
  });

  const group = document.createElement('div');
  group.className = 'llm-actions';
  group.append(button, toggle, menu);
  return group;
}

// 코드 블록마다 복사 버튼을 붙인다. 노트북 실행 결과(.nb-output)는 소스 코드가 아니라서 뺀다.
// 버튼은 <pre> 바깥의 래퍼에 둔다 — 긴 코드를 가로로 스크롤해도 제자리에 있게 하기 위해서다.
function addCopyButtons(contentEl) {
  contentEl.querySelectorAll('pre > code').forEach(code => {
    if (code.closest('.nb-output')) return;

    // marked 가 코드 끝에 붙인 줄바꿈은 뺀다 (터미널에 붙여넣을 때 바로 실행되지 않게)
    const { button } = createCopyButton('copy-button code-copy', '복사', () =>
      code.textContent.replace(/\n$/, '')
    );

    const pre = code.parentElement;
    const wrapper = document.createElement('div');
    wrapper.className = 'code-block';
    pre.replaceWith(wrapper);
    wrapper.append(pre, button);
  });
}

async function showPostDetail(postId) {
  try {
    // Markdown 원문 가져오기
    const res = await fetch(`${API_BASE}/posts/${postId}`);
    if (res.status === 404) {
      // 없는 글(파일명이 바뀐 옛 링크 등)은 빈 화면 대신 전체 목록으로 — 없는 카테고리와 같은 처리
      history.replaceState(null, '', '/');
      applyRoute();
      return;
    }
    const { meta, content } = await res.json();

    // 목록을 거치지 않고 바로 상세로 들어온 경우에도 목차를 만들 수 있게 보강
    if (posts.length === 0) {
      try {
        const listRes = await fetch(`${API_BASE}/posts`);
        posts = await listRes.json();
      } catch {
        // 목록을 못 가져오면 목차 없이 본문만 렌더링
      }
    }
    

    const modal = document.getElementById('post-detail');
    const contentEl = document.getElementById('post-content');

    demoCounter = 0;
    const html = parseMarkdownWithMath(content);

    contentEl.innerHTML = `
      <h1>${meta.title}</h1>
      <div class="post-meta-row" style="display:flex;flex-wrap:wrap;gap:0.5rem;justify-content:space-between;align-items:center;margin-bottom:2rem;color:var(--secondary-color);font-size:0.9rem;">
        <span>${new Date(meta.date).toLocaleDateString('ko-KR')} · ${meta.category}</span>
      </div>

      ${buildSeriesToc(meta, postId)}

      <div class="post-body">
        ${html}
      </div>
    `;
    contentEl.querySelector('.post-meta-row').append(
      createLlmActions(() => buildLlmMarkdown(meta, content, postId))
    );
    const headings = assignHeadingIds(contentEl);
    contentEl.querySelectorAll('.demo-block').forEach(block => {
      block.querySelectorAll('.demo-tab').forEach(tab => {
        tab.addEventListener('click', () => {
          const target = tab.dataset.target;
          block.querySelectorAll('.demo-tab').forEach(t => t.classList.remove('active'));
          block.querySelectorAll('.demo-panel').forEach(p => p.classList.remove('active'));
          tab.classList.add('active');
          block.querySelector(`.demo-panel-${target}`).classList.add('active');

          if (target === 'result') {
            const iframe = block.querySelector('iframe[data-srcdoc]');
            if (iframe) {
              iframe.srcdoc = iframe.dataset.srcdoc;
              iframe.removeAttribute('data-srcdoc');
            }
          }
        });
      });
    });

    contentEl.querySelectorAll('pre code').forEach(el => hljs.highlightElement(el));
    addCopyButtons(contentEl);
    renderMathInElement(contentEl, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '$', right: '$', display: false }
      ],
      ignoredClasses: ['literal-dollar'],
    });
    renderPostToc(headings);
    markLightImages(contentEl);

    document.title = `${meta.title} - LimJhyeok`;
    document.querySelector('.posts-section').classList.add('hidden');
    modal.classList.add('active');
    // 서버가 미리 그려 보낸 본문을 처음 덮어쓰는 경우엔 맨 위로 올리지 않는다 — 그 사이 독자가
    // 스크롤했을 수 있다. #앵커로 들어왔다면 목차·수식이 들어가며 밀린 앵커 위치로 다시 맞춘다.
    if ('ssr' in contentEl.dataset) {
      delete contentEl.dataset.ssr;
      const anchor = location.hash ? document.getElementById(decodeURIComponent(location.hash.slice(1))) : null;
      anchor?.scrollIntoView();
    } else {
      window.scrollTo(0, 0);
    }

    scheduleTocHighlight();

    // 스크롤 위치를 정한 뒤에 붙여야, 이전 글을 읽던 위치 때문에 댓글을 미리 불러오지 않는다
    window.Comments?.show(postId);
  } catch (err) {
    console.error('Failed to load post detail:', err);
    renderedUrl = null; // 실패한 라우트를 '렌더 완료'로 남겨두면 재시도가 막힌다
  }
}

function showListView() {
  window.Comments?.hide(); // comments.js 를 못 불러와도 글과 목록은 동작해야 한다
  document.title = SITE_TITLE;
  document.getElementById('post-detail').classList.remove('active');
  document.querySelector('.posts-section').classList.remove('hidden');
  window.scrollTo(0, 0);
}

async function loadProfile() {
  try {
    const res = await fetch(`${API_BASE}/profile`);
    const { github, linkedin } = await res.json();
    setupSocialIcon('github-icon', github);
    setupSocialIcon('linkedin-icon', linkedin);
  } catch {
    setupSocialIcon('github-icon', null);
    setupSocialIcon('linkedin-icon', null);
  }
}

function setupSocialIcon(id, url) {
  const btn = document.getElementById(id);
  if (url) {
    btn.addEventListener('click', () => openInNewTab(url));
  } else {
    btn.classList.add('social-icon--unset');
    btn.addEventListener('click', () => showSocialTooltip(btn, '링크 미설정'));
  }
}

function showSocialTooltip(anchor, message) {
  const tooltip = document.getElementById('social-tooltip');
  const rect = anchor.getBoundingClientRect();
  tooltip.textContent = message;
  tooltip.style.left = `${rect.left + rect.width / 2}px`;
  tooltip.style.top  = `${rect.bottom + 6}px`;
  tooltip.classList.add('visible');
  clearTimeout(tooltip._timer);
  tooltip._timer = setTimeout(() => tooltip.classList.remove('visible'), 2000);
}

// 다크 모드 버튼. 저장된 테마를 처음 적용하는 일은 index.html 의 <head> 스크립트가 한다.
function setupThemeToggle() {
  const root = document.documentElement;
  const btn = document.getElementById('theme-toggle');
  const isDark = () => root.dataset.theme === 'dark';
  btn.setAttribute('aria-pressed', isDark());

  btn.addEventListener('click', () => {
    const dark = !isDark();
    // 요소마다 전환 시간이 달라 얼룩져 보이지 않도록, 바꾸는 순간에는 transition 을 끈다
    root.classList.add('theme-switching');
    if (dark) root.dataset.theme = 'dark';
    else delete root.dataset.theme;
    document.getElementById('hljs-dark').media = dark ? 'all' : 'not all';
    btn.setAttribute('aria-pressed', dark);
    void root.offsetHeight; // 새 색을 transition 없이 확정한 뒤에 되살린다
    requestAnimationFrame(() => root.classList.remove('theme-switching'));
    try {
      localStorage.setItem('theme', dark ? 'dark' : 'light');
    } catch {
      // 저장하지 못하면 이번 방문에만 적용된다
    }
  });
}

// 초기화
document.addEventListener('DOMContentLoaded', async () => {
  // history.back() 을 쓰면 시리즈 목차로 글 A → 글 B 를 오간 뒤에
  // '목록으로' 가 글 A 로 가버리므로, 목록 라우트를 새로 쌓는다
  document.querySelector('.back-btn')
    .addEventListener('click', () => navigate(listRoute()));
  loadProfile();
  setupThemeToggle();

  document.querySelectorAll('.filter-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      navigate(btn.dataset.filter === SERIES_ROUTE
        ? { view: 'series', series: null }
        : { view: 'list', filter: btn.dataset.filter });
    });
  });

  // 글 링크(/post/<slug>) — 목록 항목, 시리즈 목차, 본문 속 다른 글 — 는 진짜 href 를 가져
  // 크롤러가 따라갈 수 있게 두고, 클릭만 가로채 페이지를 새로 불러오지 않고 라우터로 넘긴다.
  // 새 탭 열기(수정키·휠 클릭)는 브라우저 기본 동작에 맡긴다.
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = e.target.closest(`a[href^="${POST_PATH_PREFIX}"]`);
    if (!link || link.target) return;
    e.preventDefault();
    const slug = decodeURIComponent(new URL(link.href).pathname.slice(POST_PATH_PREFIX.length));
    navigate({ view: 'post', id: slugToId(slug) });
  });

  // 뒤로/앞으로가기와 본문 앵커 이동 모두 popstate 로 온다 (pushState 로 경로를 바꾸므로 hashchange 로는 부족)
  window.addEventListener('popstate', applyRoute);

  window.addEventListener('scroll', scheduleTocHighlight, { passive: true });
  window.addEventListener('resize', scheduleTocHighlight);

  // 새로고침/딥링크 복원 — 목록을 그리기 전에 필터부터 확정한다
  const initial = parseRoute();
  if (initial?.view === 'list') setFilter(initial.filter);
  if (initial?.view === 'series') setFilter(SERIES_ROUTE);
  await loadPosts();
  applyRoute();
});
