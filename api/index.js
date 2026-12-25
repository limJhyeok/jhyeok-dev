import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { getAllPosts, getPost } from './lib/posts.js';
import {
  readTemplate, renderHomePage, renderPostPage, renderNotFoundPage, renderSitemap, renderRobots,
  slugToId, idToSlug,
} from './lib/page.js';
import {
  commentsEnabled, parseComment, parseContent, verifyTurnstile, isAdminKey, checkPassword,
  listComments, addComment, updateComment, deleteComment,
} from './lib/comments.js';

const app = express();

const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map(origin => origin.trim())
  .filter(Boolean); // 빈값 제거

// 브라우저는 same-origin 이라도 POST 에는 Origin 을 붙인다. 요청 host 와 같으면 허용해야
// ALLOWED_ORIGINS 에 없는 주소(preview 배포 등)에서도 댓글을 쓸 수 있다.
const isSameOrigin = (origin, req) => URL.canParse(origin) && new URL(origin).host === req.get('host');

app.use(cors((req, callback) => {
  const origin = req.get('origin');
  // Origin 없음 = same-origin GET / server-to-server
  if (!origin || isSameOrigin(origin, req) || allowedOrigins.includes(origin)) {
    return callback(null, { origin: true });
  }
  return callback(new Error('Not allowed by CORS'));
}));

app.use(express.json());

// npm run dev 전용: 파일 저장 시 브라우저 자동 새로고침
const liveReload = process.argv.includes('--live-reload')
  ? (await import('./lib/live-reload.js')).attachLiveReload(app)
  : null;

// stale-while-revalidate는 브라우저 캐시에도 적용돼, 개발 중엔 수정한 글 대신 이전 응답이 먼저 뜬다.
const cacheControl = value => (liveReload ? 'no-store' : value);

// og:url · canonical 은 절대 URL 이어야 한다. SITE_URL 이 없으면 요청 host 로 만든다
// (Vercel 은 프록시 뒤라 req.protocol 이 http 로 보이므로 x-forwarded-proto 를 먼저 본다).
function siteUrl(req) {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/+$/, '');
  const proto = req.get('x-forwarded-proto')?.split(',')[0] || req.protocol;
  return `${proto}://${req.get('host')}`;
}

// posting된 글 불러오기
app.get('/api/posts', async (_, res) => {
  res.set('Cache-Control', cacheControl('public, s-maxage=60, stale-while-revalidate=300'));
  res.json(await getAllPosts());
});

app.get('/api/posts/:id', async (req, res) => {
  const post = await getPost(req.params.id);
  // 파일명을 바꾸면 옛 주소가 404 가 된다. 그 404 를 edge 에 캐시하면 같은 이름으로 되돌려도 한동안 안 보인다.
  if (!post) return res.set('Cache-Control', 'no-store').status(404).json({ error: 'Post not found' });
  res.set('Cache-Control', cacheControl('public, s-maxage=300, stale-while-revalidate=600'));
  res.json(post);
});

// ============ Comments ============
// Vercel 이 x-real-ip 를 실제 접속 IP 로 덮어쓰므로 클라이언트가 위조할 수 없다
const clientIp = req => req.get('x-real-ip') || req.socket.remoteAddress || '';

// 댓글 요청 공통 처리. 설정이 없거나 DB 가 멈춰도 글은 그대로 보이고 댓글만 503 이 된다.
const commentRoute = handler => async (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!commentsEnabled()) return res.status(503).json({ error: '댓글을 사용할 수 없습니다.' });
  try {
    await handler(req, res);
  } catch (err) {
    console.error('Comment request failed:', err);
    res.set('Cache-Control', 'no-store').status(503)
      .json({ error: '댓글 서버에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.' });
  }
};

app.get('/api/posts/:id/comments', commentRoute(async (req, res) => {
  if (!await getPost(req.params.id)) return res.status(404).json({ error: 'Post not found' });
  const comments = await listComments(req.params.id);
  // 글을 열 때마다 DB 를 깨우지 않도록 edge 에만 짧게 캐시한다
  res.set('Cache-Control', cacheControl('public, max-age=0, s-maxage=30'));
  res.json({ comments, turnstileSiteKey: process.env.TURNSTILE_SITE_KEY });
}));

app.post('/api/posts/:id/comments', commentRoute(async (req, res) => {
  if (!await getPost(req.params.id)) return res.status(404).json({ error: 'Post not found' });
  const { error, ...input } = parseComment(req.body);
  if (error) return res.status(400).json({ error });

  const ip = clientIp(req);
  if (!await verifyTurnstile(req.body.turnstileToken, ip)) {
    return res.status(403).json({ error: '스팸 방지 확인에 실패했습니다. 다시 시도해 주세요.' });
  }

  const comment = await addComment(req.params.id, input, ip);
  if (!comment) return res.status(429).json({ error: '댓글을 너무 자주 쓰고 있습니다. 잠시 후 다시 시도해 주세요.' });
  res.status(201).json({ comment });
}));

const COMMENT_NOT_FOUND = [404, '이미 삭제된 댓글입니다.'];
const PASSWORD_ERRORS = {
  'not-found': COMMENT_NOT_FOUND,
  'no-password': [403, '비밀번호 없이 쓴 댓글은 수정하거나 삭제할 수 없습니다.'],
  locked: [429, '비밀번호를 여러 번 틀려 잠겼습니다. 10분 뒤에 다시 시도해 주세요.'],
  wrong: [403, '비밀번호가 맞지 않습니다.'],
};
const sendError = (res, [status, error]) => res.status(status).json({ error });

// 숫자가 아닌 id 는 라우트에 걸리지 않는다. 9자리면 Postgres integer 범위 안이다.
const COMMENT_PATH = '/api/comments/:id(\\d{1,9})';

// 수정은 작성자만 — 관리자가 고치면 쓰지 않은 말이 작성자 이름으로 남는다
app.patch(COMMENT_PATH, commentRoute(async (req, res) => {
  const { error, content } = parseContent(req.body);
  if (error) return res.status(400).json({ error });

  const id = Number(req.params.id);
  const result = await checkPassword(id, req.body.password);
  if (result !== 'ok') return sendError(res, PASSWORD_ERRORS[result]);

  const comment = await updateComment(id, content);
  if (!comment) return sendError(res, COMMENT_NOT_FOUND);
  res.json({ comment });
}));

// 비밀번호 자리에 관리자 키(COMMENT_ADMIN_KEY)를 넣으면 어떤 댓글이든 지운다
app.delete(COMMENT_PATH, commentRoute(async (req, res) => {
  const id = Number(req.params.id);
  const password = req.body?.password;
  if (!isAdminKey(password)) {
    const result = await checkPassword(id, password);
    if (result !== 'ok') return sendError(res, PASSWORD_ERRORS[result]);
  }
  if (!await deleteComment(id)) return sendError(res, COMMENT_NOT_FOUND);
  res.status(204).end();
}));

// ============ Profile ============
app.get('/api/profile', (_, res) => {
  res.json({
    github:   process.env.GITHUB_URL   || null,
    linkedin: process.env.LINKEDIN_URL || null,
  });
});

// ============ Health Check ============
app.get('/api/health', (_, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

const sendHtml = (res, html) => res.type('html').send(liveReload ? liveReload.injectClient(html) : html);

// ============ Home ============
// 목록 화면들(/#/2, /#/dev …)은 모두 이 한 문서다. 서버는 전체 글 목록을 <a href> 로 그려 보내
// 크롤러가 홈에서 모든 글로 갈 수 있게 하고, 클라이언트가 해시에 맞춰 다시 그린다.
app.get('/', async (req, res) => {
  const [template, posts] = await Promise.all([readTemplate(), getAllPosts()]);
  res.set('Cache-Control', cacheControl('public, s-maxage=60, stale-while-revalidate=300'));
  sendHtml(res, renderHomePage(template, { posts, siteUrl: siteUrl(req) }));
});

// ============ Post Page ============
// 글 고유 주소. <head> 는 미리보기·검색용으로 글에 맞추고, 본문·시리즈 목차는 크롤러용 대체본을 넣는다.
app.get('/post/:slug', async (req, res) => {
  const { slug } = req.params;
  // 파일명 그대로(.md)의 주소는 정식 주소로 보낸다
  if (slug.endsWith('.md')) return res.redirect(301, `/post/${encodeURIComponent(idToSlug(slug))}`);

  const [template, post, posts] = await Promise.all([
    readTemplate(), getPost(slugToId(slug)), getAllPosts(),
  ]);
  let html;
  if (post) {
    res.set('Cache-Control', cacheControl('public, s-maxage=300, stale-while-revalidate=600'));
    html = renderPostPage(template, { ...post, slug, posts, siteUrl: siteUrl(req) });
  } else {
    // /api/posts/:id 와 같은 이유로 404 는 edge 에 캐시하지 않는다
    res.set('Cache-Control', 'no-store').status(404);
    html = renderNotFoundPage(template);
  }
  sendHtml(res, html);
});

// ============ Sitemap / robots ============
app.get('/sitemap.xml', async (req, res) => {
  res.set('Cache-Control', cacheControl('public, s-maxage=3600, stale-while-revalidate=86400'));
  res.type('application/xml').send(renderSitemap(await getAllPosts(), siteUrl(req)));
});

app.get('/robots.txt', (req, res) => {
  res.set('Cache-Control', cacheControl('public, s-maxage=86400'));
  res.type('text/plain').send(renderRobots(siteUrl(req)));
});

// ============ Static Files (Fallback) ============
app.use(express.static('public'));

// SPA Fallback (npm run dev 전용 — Vercel 에서는 rewrite 되지 않은 주소가 404 다)
app.get('*', async (req, res) => {
  if (liveReload) res.set('Cache-Control', 'no-store');
  sendHtml(res, await readTemplate());
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

export default app;
