# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm install       # install dependencies
npm run dev       # start local dev server → http://localhost:3000
```

No build step, no test runner. The dev server serves both the API and static frontend.

## Architecture

This is a single-page blog with a Node.js/Express backend deployed on Vercel.

```
api/
  index.js          # Express app — all API routes, CORS
  lib/
    posts.js        # getAllPosts(), getPost(id) — reads content/posts/*.md
    page.js         # server HTML: / (post list) and /post/<slug> (head + body), sitemap, robots
    comments.js     # anonymous comments: validation, Turnstile, passwords, Neon queries
    frontmatter.js  # parseFrontmatter(raw) → { meta, content }
    live-reload.js  # npm run dev only — SSE reload, injected into server-sent HTML
content/
  posts/            # blog post markdown files (YYYY-MM-DD-slug.md)
views/
  index.html        # single HTML shell — two views + #pagination container; template for / and /post
public/
  scripts/app.js    # frontend logic (router, pagination, markdown, KaTeX)
  scripts/comments.js # comment section under a post (window.Comments)
  styles/main.css   # CSS variables + component styles
scripts/
  nb2post.mjs       # Jupyter notebook → post markdown (see *Notebook posts*)
  comments-schema.sql # comments table — run by hand in the Neon SQL Editor
```

### Two-view SPA pattern

The frontend toggles between two views:
- **List view**: `.posts-section` visible, `#post-detail` hidden
- **Detail view**: `.posts-section.hidden`, `#post-detail.active`

### Router

Views are addressable so the browser back button works. A post is a **path**;
every list screen is a **hash**:

```
/post/<slug>     post detail        (slug = file name without .md)
/                list, page 1       /#/2                 list, page 2
/#/dev           category, page 1   /#/ai/3              category, page 3
/#/series        series index       /#/series/RAG 평가/2  series posts, page 2
```

Posts need a real path because link-preview bots (KakaoTalk, Slack, …) don't
run JS and search engines don't index fragments: the server can only fill in
per-post `<head>` tags for a URL it actually receives (see *Server-rendered post
pages*). List screens don't need that, so they stay hash routes. The old
`#/post/<id>.md` form is gone and deliberately not redirected — it now parses
as an unknown category `post` and falls back to the full list.

A numeric segment is a page number, anything else is a category — they never
collide. Page 1 is omitted from the URL. `series` is a **reserved first
segment**: a category with that name would be swallowed by the series route.

Rules to keep intact when touching `app.js`:

- **Clicks only change the URL, via `navigate()`.** All rendering happens in
  `applyRoute()`. Never call `showPostDetail()` / `renderPosts()` directly from a
  click handler — the history entry would be skipped.
- **`pushState` + `popstate`, not `location.hash` + `hashchange`.** Moving
  between `/post/x` and `/#/dev` changes the path, which `location.hash =` can't
  do (it would produce `/post/x#/dev`). `pushState` fires no event, so
  `navigate()` calls `applyRoute()` itself; back/forward and in-page anchor jumps
  arrive as `popstate`.
- **On a post, the hash is an in-page anchor, never a route.** Post bodies
  contain anchors (`](#appendix)`). `parseRoute()` decides a post route from the
  pathname alone, and `currentUrl()` ignores the hash for posts, so following or
  returning from an anchor neither leaves the post nor strips the anchor. On list
  screens a hash that doesn't start with `#/` makes `parseRoute()` return `null`.
- `applyRoute()` skips re-rendering when the URL is unchanged (`renderedUrl`),
  so returning from an in-page anchor doesn't re-fetch the post.
- Out-of-range pages are clamped to the last page and the URL is corrected with
  `history.replaceState` — never `pushState`/`location.hash =`, which would add
  an entry.
- **Post links are real `<a href="/post/<slug>">`** — list items, series TOC and
  cross-post links in bodies — so crawlers can follow them. One document-level
  click listener turns plain left-clicks on them into `navigate()`; modified
  clicks (Ctrl/Cmd/Shift, middle button) and `target`ed links are left to the
  browser. Don't add per-element click handlers for post links.
- `document.title` is set on every view change (`SITE_TITLE` for lists, the post
  title for posts) — the server sends a post's title in `<title>`, so without
  this it would stick after navigating back to the list.
- `← 목록으로` navigates to the list route rather than `history.back()`: after
  hopping between posts via the series TOC, `back()` lands on another post.
  `listRoute()` builds that route, so a reader who came from a series returns to
  the series and not to the category list.

### Server-rendered pages

Every HTML document is server-rendered from `views/index.html` (`api/lib/page.js`).
The template lives outside `public/` on purpose: Vercel answers a static file
before applying rewrites, so a `public/index.html` would serve `/` itself and
the function would never see it.

**`GET /`** fills `#posts-list` with **every** post (not just page 1) as
`<a class="post-item" href="/post/…">`, marked `data-ssr`, plus a `canonical`.
List pages 2+ are hash routes crawlers can't reach, so this is what links every
post from the home page. The markup and sort order mirror `renderPosts()`, so the
first five items don't change when the client re-renders; the rest disappear
below the fold and become pagination. `loadPosts()` doesn't replace a `data-ssr`
list with the skeleton. Change the list markup or sort in one place → change the
other too.

**`GET /post/:slug`** returns the template with:

- **`<head>`**: post `<title>`, `description` (`summary`, else `makeExcerpt()`;
  `\$` unescaped to `$`), `canonical`, `og:type=article`, `og:title`,
  `og:description`, `og:url`, `article:published_time`, `article:modified_time`
  (only with `updated`), `article:tag`, and a `BlogPosting` JSON-LD block (`/`
  gets a `WebSite` one; `jsonLd()` escapes `<`, not `escapeHtml()`). The
  template's site-wide `description` / `og:type|title|description` tags are
  removed first (`OVERRIDDEN_META`) — a duplicate property is read differently by
  each bot. Adding a site-wide meta tag to `index.html` that should vary per post
  means adding it to that regex too. No `og:image` yet: there is no default
  image.
- **Body**: the detail view already open (`.posts-section.hidden`,
  `#post-detail.active`) with the post rendered by server-side `marked`, marked
  `data-ssr`, plus the series TOC (same markup as `buildSeriesToc()`, minus the
  repo link) so posts in a series link to each other in the raw HTML. This is a
  fallback for crawlers that render JS poorly (Naver) — it deliberately does
  **not** replicate the client's `marked` overrides or KaTeX. The client re-renders over it as usual; when it replaces
  `data-ssr` content it keeps the scroll position (or re-scrolls to `#anchor`,
  which the TOC/KaTeX shifted) instead of jumping to the top.

Unknown slug → `404` + `no-store` + `noindex`; the client then falls back to `/`.
A slug ending in `.md` is `301`-redirected to the slug without it. Values going
into the HTML pass through `escapeHtml()` — titles can contain `"`.

`marked` is pinned to the **same version** on the CDN (`index.html`) and in
`package.json` (15.0.12). The unversioned CDN URL silently served 15.x while npm
was on 18.x; keep them in lockstep when upgrading.

`og:url`, `canonical`, `sitemap.xml` and `robots.txt` need absolute URLs: they
use `SITE_URL`, falling back to the request's `x-forwarded-proto` + `host`.
`/sitemap.xml` lists `/` and every post (list screens are fragments, invisible
to crawlers). Both are routes, not static files, because they embed the
absolute URL.

Everything `views/index.html` loads must use **absolute paths** (`/styles/…`,
`/scripts/…`) — relative ones resolve under `/post/` and the `*` fallback
answers them with HTML.

### Series

`Series` in the nav is not a category — it is its own route. `/#/series` renders
`renderSeriesIndex()` (one card per `series:` value, most recently updated
first); a card opens `#/series/<name>`, which renders the normal post list
filtered to that series.

`currentSeries` is the switch: `filteredPosts()` returns the series in
`series_order` order and `renderPosts()` skips its date sort when it is set, so
a series always reads 1 → N. `applyRoute()` clears it on every list route —
leaving it set would silently filter the category views. A URL naming an unknown
series falls back to the index, mirroring how an unknown category falls back to
the full list.

The series name goes into the URL percent-encoded (`#/series/RAG%20평가`); there
is no slug field, so renaming a series in frontmatter changes its URL.

### Pagination

`PAGE_SIZE = 5`. `renderPagination()` draws nothing when everything fits on one
page. Page numbers are listed in full up to 7 pages, then abbreviated to
`1 … 4 5 6 … 10`.

`.pagination` base rules must stay **above** the `@media (width <= 768px)` block
in `main.css` — same specificity means the later rule wins, and putting them after
silently kills the mobile overrides. The `#pagination` element must have no
whitespace inside it in `index.html`, or `.pagination:empty` won't match.

### Mobile header

Under `@media (width <= 768px)` the header is a single row — brand · filters ·
social icons — at ~50px, so a post body isn't pushed off a phone screen by the
sticky header. The filter list (`.nav-menu`) doesn't wrap: it scrolls
horizontally, so adding a category never adds a second row. Keep
`min-width: 0` + `flex: 1 1 auto` on `.nav-menu` and `flex: 0 0 auto` on its
`li` — without them the flex row squeezes the items instead of scrolling.

The fade at both ends is the `background-attachment: local/scroll` trick: the
`local` layers scroll with the content and uncover the `scroll` shadow layers
only while there is more to scroll. They use `var(--light-bg)`, so a background
change needs those gradients updated too.

### Post loading flow

1. `loadPosts()` → `GET /api/posts` → `getAllPosts()` reads `content/posts/*.md`, parses frontmatter, returns metadata + excerpt
2. Clicking a post → `navigate()` → `/post/<slug>` → `applyRoute()` → `showPostDetail(id)` → `GET /api/posts/:id` → `getPost(id)` returns `{ meta, content }` (already parsed). The route keeps the file-name `id` (`….md`); only the URL drops `.md` (`idToSlug()` / `slugToId()`, on both server and client)
3. Frontend renders markdown via `marked.parse()`, then calls `renderMathInElement()` for KaTeX

`marked` renderer overrides live at the top of `app.js` (`html-demo` code blocks,
external links → `target="_blank"`) together with a `del` tokenizer override:
only `~~text~~` is strikethrough, a lone `~` stays literal, so range notation
like `5초~7초` needs no `\~` escaping. A literal dollar sign (prices) must be
written `\$`: two bare `$` on one line are rendered as inline math.
`parseMarkdownWithMath()` masks `\$` before `marked` (which would strip the
backslash) and restores it as `<span class="literal-dollar">`, which both
`renderMathInElement()` calls skip via `ignoredClasses`. This only applies to
the post body — `summary` is inserted as-is, so a `\$` there shows the backslash. When overriding a renderer method that
renders inline tokens, call the original with `originalFn.call(this, token)` —
binding it to the local `renderer` instance loses the `this.parser` that
`marked.use()` injects, and rendering throws.

The post API routes, `/post/:slug`, `/sitemap.xml` and `/robots.txt` set `Cache-Control` (`s-maxage`, mostly + `stale-while-revalidate`) so Vercel's edge serves repeat reads without invoking the function. 404s are `no-store`. `stale-while-revalidate` also applies to the browser cache, so the first reload after editing a post can still show the old body; `npm run dev` sends `no-store` everywhere to avoid that.

### Dark mode

Light is the default even when the OS prefers dark; `#theme-toggle` sets
`data-theme="dark"` on `<html>` and stores the choice in `localStorage.theme`.
An inline script in `<head>` applies the stored theme before first paint — moving
it to `app.js` brings back a white flash.

- Every color lives in the `:root` variables in `main.css`, with dark values in
  `:root[data-theme="dark"]`. Don't write a literal color in a rule, or in an
  inline `style` in a post (use `var(--secondary-color)`, `var(--light-border)`,
  `var(--surface)`, …): it won't follow the theme.
- `#hljs-dark` is loaded after the light highlight.js theme and switched with its
  `media` attribute.
- In dark mode every post image is dimmed slightly, and images with a mostly
  white edge get a paper-like frame: `markLightImages()` adds `.is-light-surface`
  by sampling edge pixels once the image loads. Nothing to mark by hand; light
  mode is unaffected.

### Post table of contents

`#post-toc` lists the post's `h2`/`h3` in the right margin (`h4` is left out:
some posts have 20+). It is `position: fixed` and only shown at `width >= 1380px`,
where the margin beside the centered 900px column fits it — changing
`.container`'s `max-width` means updating that breakpoint and the `460px` /
`480px` offsets.

- `assignHeadingIds()` runs **before** KaTeX (rendered math duplicates
  `textContent`), `renderPostToc()` **after** it (so the math is copied rendered).
- Ids come from the heading text, so renaming a heading breaks shared `#…` links
  to it. Clashes, including with hand-written anchors, get `-1`, `-2`.
- TOC links are plain in-page anchors; they don't go through `navigate()`.
- Headings need `scroll-margin-top` to clear the sticky header.
- `updateTocHighlight()` marks the last heading above the header's bottom edge
  + 24px with `aria-current`. That line must stay below `scroll-margin-top`
  (7rem), or a clicked heading highlights the one before it.

### Copy buttons

Both kinds come from `createCopyButton()`.

`LLM용 복사`, in the date row under the title, copies the post's raw markdown
(`buildLlmMarkdown()`): title, source URL and date, then the body with
root-relative `/images/…` and `/post/…` links made absolute. Paths inside code
are left alone.

`AI 사이트에서 질문` beside it opens a menu (native `popover`) of the sites in
`CHATBOTS`. The wording says the reader leaves for another site; don't make it
sound like the blog itself answers. Picking one copies the same markdown, then opens the site in a new
tab for the reader to paste into: posts are too long to pass in a URL. Keep that
order: opening the tab first takes focus away and the clipboard write is refused.

`addCopyButtons()` wraps each `<pre>` in `.code-block` and adds a `.code-copy`
button. The button sits outside the `<pre>` so it doesn't move when long code is
scrolled sideways. Notebook outputs (`.nb-output`) get none. It is always visible,
not only on hover, so readers notice it. The clipboard API needs https or
`localhost`: opening the dev server by LAN IP shows `복사 실패`.

### Comments

Posts come from `content/posts/*.md` only; the one thing persisted elsewhere is
comments, in Neon Postgres (Singapore). Never block post rendering on them: if
the env vars are missing or the DB is down, the comment routes answer `503` and
the post is unaffected.

```
GET    /api/posts/:id/comments   list + Turnstile site key (edge-cached 30s)
POST   /api/posts/:id/comments   { nickname?, password?, content, turnstileToken }
PATCH  /api/comments/:id         { content, password }
DELETE /api/comments/:id         { password }  — author's password or COMMENT_ADMIN_KEY
```

- **No accounts.** An optional per-comment password (scrypt hash) proves
  authorship; a comment written without one can only be deleted by the admin.
  The admin key goes in the same delete-password box, so every comment shows a
  delete button. The admin cannot edit — that would put words under the author's
  name.
- `checkPassword()` counts the attempt *before* comparing, in one conditional
  `UPDATE`. Comparing first would let parallel requests slip past the 5-try lock.
  The admin key has no lock, so keys under 20 characters are ignored.
- Writes are limited to 5 per IP per 10 minutes. Only an HMAC of the IP is stored,
  keyed with `TURNSTILE_SECRET_KEY` (rotating it just resets the limits).
- **Comments are untrusted input.** `comments.js` builds DOM with `el()` /
  `textContent`; never put a comment field into `innerHTML`.
- `app.js` calls `Comments.show(postId)` after rendering a post and
  `Comments.hide()` on lists. Loading waits until the section is within 600px of
  the viewport, so readers who don't scroll down never wake the DB. A response
  that arrives after moving to another post is dropped (`state !== current`).
- After a write, `sessionStorage` makes that tab add `?t=` to the list URL for
  60s, bypassing the edge cache so the author sees the change on reload. Other
  readers can see the old list for up to about 30s.
- Comments are keyed by the post's **file name**. Renaming a post orphans them
  until you run `UPDATE comments SET post_id = 'new.md' WHERE post_id = 'old.md'`.
- Length limits live in both `api/lib/comments.js` and the schema's `CHECK`s.
  There is no migration tool: change the schema file and run the matching
  `ALTER TABLE` by hand.

### Post frontmatter

```markdown
---
title: "글 제목"
date: 2025-03-01
category: dev        # used for nav filter (All/Dev/AI)
tags: ["tag1", "tag2"]
summary: "Optional. If set, used as excerpt in list view instead of auto-generated."
updated: 2025-04-01  # optional, set on a substantial edit: sitemap lastmod + dateModified (not shown on screen)
---
```

`series` / `series_order` / `series_repo` drive both the in-post TOC and the
`#/series` screens; posts sharing a `series` string are one series, and
`series_order` is their reading order.

To link to another post from a body, write the path: `[제목](/post/2026-10-22-tau-bench)`
— not the file name and not a `#/…` hash. The click listener keeps it in-app.

### Code blocks in posts

A phone (390px) fits about 48 characters per code line; longer lines scroll
sideways. When writing a code block in a post:

- **Keep lines to about 60 characters** (a Korean character counts as 2). This
  is a recommendation, not a hard limit: don't put every argument on its own line
  just to reach 48, and leave a line long if breaking it hurts readability.
- **Put comments on the line above the code**, not at the end of the line.
- Split nested calls into intermediate variables, and replace arguments or
  logging irrelevant to the explanation with `...`.

Existing posts don't need a bulk rewrite. For notebook posts, apply this in the
notebook, not in the generated markdown.

### Prose in posts

Sentences wrap on their own: no character limit, and don't break lines by hand
to fit a width. Only elements that don't wrap need care on a phone:

- **Tables**: aim for 3 columns or fewer, with short phrases in the cells. Cells
  are `white-space: nowrap`, so one long sentence makes the whole table scroll.
  A comparison that really needs more columns is fine.
- **Long URLs**: write `[제목](URL)`, not the bare URL.
- **Inline code** over about 40 characters: move it to a code block.

A bare URL or inline code wider than the screen pushes the whole page sideways,
because post bodies deliberately have no `overflow-wrap`.

### Notebook posts

The `딥러닝 기초` series (`2026-12-18-dl-basics-N.md`) is **generated** from the
notebooks in the sibling repo `../dl-basics`
(https://github.com/limJhyeok/dl-basics). The notebook is the source of truth:
edit it, then regenerate — hand edits to the post body are overwritten.

```bash
node scripts/nb2post.mjs ../dl-basics/0N_*.ipynb content/posts/2026-12-18-dl-basics-N.md
```

- Only the body is regenerated; the post's existing frontmatter is kept (the
  post file must already exist with one, including `series_repo`, which builds
  the GitHub/Colab box).
- Figures the notebook loads from `raw.githubusercontent.com/<repo>/…/images/`
  are copied from `../dl-basics/images/` into `public/images/dl-basics-N/`;
  image outputs are extracted there as `out-<cell>-<n>.png`. Old files in that
  folder are not removed — delete ones the post no longer references.
- The first cell's Colab badge, `# ` title and series line are dropped (they
  duplicate the frontmatter title and the box).
- Code cells over 40 lines are collapsed in `<details>`; stdout over 60 lines
  is truncated; stderr is dropped. Outputs are wrapped in `<div class="nb-output">`
  (styled in `main.css`).
- Check the result under `npm run dev`: no `.katex-error`, no broken image.
  KaTeX's "Unicode text character used in math mode" console warnings for
  Korean inside `$…$` are harmless.

`category` value must match the `data-filter` attribute in `index.html` nav exactly (case-sensitive) — a post whose category has no matching nav button only ever shows under All. The category also appears in the URL (`/#/dev`); a URL naming an unknown category falls back to the full list instead of rendering an empty page.

### Security decisions made

- CORS: `ALLOWED_ORIGINS` env var (comma-separated) — **set `ALLOWED_ORIGINS` in Vercel before deploying**. An empty value rejects every cross-origin request; same-origin requests always pass.
- Browsers send `Origin` on same-origin `POST`/`PATCH`/`DELETE` too, so the CORS check also accepts an `Origin` whose host equals the request host. Without that, comments fail on any domain missing from `ALLOWED_ORIGINS` (e.g. previews).
- The comment routes are the only write endpoints, and comments the only user-supplied input; they are stored raw and rendered as text nodes (see *Comments*). Server-side, `escapeHtml()` in `page.js` covers frontmatter values written into `/post` HTML (attributes break on a `"` in a title). Client innerHTML in `app.js` is unescaped author content — don't insert anything user-supplied there.

### Deployment

`vercel.json` pins `regions: ["icn1"]` (Seoul) — the audience is Korean, and the default US region added 200ms+ per round trip.

Only `/`, `/api/*`, `/post/:slug`, `/sitemap.xml` and `/robots.txt` are rewritten to
the Express function; everything else is served from `public/` by Vercel. A new
server-rendered URL needs a rewrite there too — it works under `npm run dev`
(Express serves everything) and 404s on Vercel without one. The function's
`includeFiles` must cover `content/**` **and** `views/index.html` (the template);
check `/` and a `/post/<slug>` URL on a preview deployment after touching it.

Visits are counted by Vercel Web Analytics (`/_vercel/insights/script.js` in
`index.html`, enabled in the Vercel dashboard). Vercel serves that path itself on
deployments; under `npm run dev` Express's `*` fallback answers it with HTML, so
a console error there is expected. Hobby keeps only the last month of data.
Search Console counts Google search impressions/clicks only, not visits.

### Environment variables

See `.env.example`. All are optional; the app runs without any of them.
- `ALLOWED_ORIGINS` — CORS whitelist (e.g. `https://your-blog.vercel.app`)
- `SITE_URL` — absolute origin for `og:url` / `canonical` / sitemap (no trailing slash). Unset falls back to the request host, which on a preview deployment puts the preview domain into `canonical` — set it for production
- `DATABASE_URL`, `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` — comments; all three or comments are off. The production Turnstile keys only work on the registered hostname, so local and Vercel Preview use Cloudflare's test keys (in `.env.example`). Local values go in `.env` — `.env.local` is not read
- `COMMENT_ADMIN_KEY` — optional, deletes any comment
- `GITHUB_URL`, `LINKEDIN_URL` — header social icons; unset renders them as disabled
