// 글 아래 댓글. app.js 가 글을 그린 뒤 Comments.show(postId), 목록으로 나갈 때 Comments.hide() 를 부른다.
// 댓글은 방문자가 쓴 값이라 innerHTML 을 쓰지 않고 el() 로 텍스트 노드만 만든다.
window.Comments = (() => {
  const TURNSTILE_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  const NETWORK_ERROR = '연결하지 못했습니다. 잠시 후 다시 시도해 주세요.';
  // 목록 응답은 edge 에 30초 캐시된다. 직접 쓰거나 고친 직후 새로고침해도 보이도록 그동안은 캐시를 피한다.
  const FRESH_MS = 60_000;

  let root = null;
  let observer = null;
  // 지금 보고 있는 글의 상태. 응답이 늦게 와도 state !== current 이면 버린다 (다른 글로 이동함).
  let current = null;

  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children.filter(child => child !== null));
    return node;
  }

  // 성공하면 응답 본문, 실패하면 화면에 그대로 보여줄 message 를 가진 Error
  async function request(url, method = 'GET', body) {
    let res;
    try {
      res = await fetch(url, body && {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      throw new Error(NETWORK_ERROR);
    }
    if (res.status === 204) return null;
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || NETWORK_ERROR);
    return data;
  }

  const freshKey = postId => `comments_changed:${postId}`;

  function markChanged(postId) {
    try {
      sessionStorage.setItem(freshKey(postId), Date.now());
    } catch {
      // sessionStorage 를 못 쓰면 새로고침 직후 최대 30초 늦게 보일 뿐이다
    }
  }

  function listUrl(postId) {
    const url = `/api/posts/${encodeURIComponent(postId)}/comments`;
    try {
      const changedAt = Number(sessionStorage.getItem(freshKey(postId)));
      if (Date.now() - changedAt < FRESH_MS) return `${url}?t=${Date.now()}`;
    } catch {
      // 위와 같다
    }
    return url;
  }

  // ---- Turnstile ----
  let turnstileLoading = null;

  function loadTurnstile() {
    turnstileLoading ??= new Promise((resolve, reject) => {
      const script = el('script', { src: TURNSTILE_SRC, async: true });
      script.onload = () => resolve(window.turnstile);
      script.onerror = () => {
        turnstileLoading = null; // 다음 시도에서 다시 불러온다
        script.remove();
        reject(new Error('스팸 방지 스크립트를 불러오지 못했습니다. 광고 차단 기능을 확인해 주세요.'));
      };
      document.head.append(script);
    });
    return turnstileLoading;
  }

  // 토큰은 한 번만 쓸 수 있고 5분이면 만료되므로 등록할 때마다 새로 받는다.
  // 평소엔 아무것도 보이지 않고, 의심스러운 접속일 때만 box 에 확인 상자가 나타난다.
  async function getTurnstileToken(state, box) {
    const turnstile = await loadTurnstile();
    if (state !== current) throw new Error(NETWORK_ERROR);
    removeWidget(state);
    return new Promise((resolve, reject) => {
      const fail = () => {
        reject(new Error('스팸 방지 확인에 실패했습니다. 다시 시도해 주세요.'));
        return true;
      };
      state.widgetId = turnstile.render(box, {
        sitekey: state.siteKey,
        appearance: 'interaction-only',
        language: 'ko',
        theme: document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light',
        retry: 'never',
        callback: resolve,
        'error-callback': fail,
        'timeout-callback': fail,
        'unsupported-callback': fail,
      });
    });
  }

  function removeWidget(state) {
    if (state.widgetId) window.turnstile.remove(state.widgetId);
    state.widgetId = null;
  }

  // ---- 폼 공통 ----
  // 제출 중 중복 클릭을 막고, 실패하면 입력한 내용은 둔 채 사유를 보여준다
  function buildForm({ className, fields, submitLabel, onSubmit, onCancel }) {
    const error = el('p', { className: 'comment-error' });
    error.setAttribute('role', 'alert');
    const submit = el('button', { type: 'submit', className: 'comment-submit', textContent: submitLabel });
    const cancel = onCancel
      ? el('button', { type: 'button', className: 'comment-action', textContent: '취소', onclick: onCancel })
      : null;
    const form = el('form', { className }, ...fields, error,
      el('div', { className: 'comment-form-buttons' }, cancel, submit));

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (submit.disabled) return;
      error.textContent = '';
      submit.disabled = true;
      try {
        await onSubmit(form);
      } catch (err) {
        error.textContent = err.message;
      } finally {
        submit.disabled = false;
      }
    });
    return form;
  }

  function input(props, label) {
    const node = el(props.type ? 'input' : 'textarea', { className: 'comment-input', ...props });
    node.setAttribute('aria-label', label);
    return node;
  }

  const contentInput = (value = '') => input(
    { name: 'content', value, rows: 4, maxLength: 1000, required: true, placeholder: '댓글을 남겨 주세요' }, '댓글 내용');

  // new-password: 브라우저가 다른 사이트용으로 저장한 비밀번호를 채우지 않게 한다
  const passwordInput = props => input(
    { name: 'password', type: 'password', autocomplete: 'new-password', placeholder: '비밀번호', ...props }, '비밀번호');

  // ---- 목록 ----
  const formatTime = iso => new Date(iso).toLocaleString('ko-KR', { dateStyle: 'medium', timeStyle: 'short' });

  function renderComment(state, comment) {
    const item = el('li', { className: 'comment' });
    const url = `/api/comments/${comment.id}`;

    const showComment = () => {
      const action = (label, onclick) =>
        el('button', { type: 'button', className: 'comment-action', textContent: label, onclick });
      item.replaceChildren(
        el('div', { className: 'comment-head' },
          el('span', { className: 'comment-name', textContent: comment.nickname }),
          el('time', {
            className: 'comment-date',
            dateTime: comment.createdAt,
            textContent: formatTime(comment.createdAt) + (comment.updatedAt ? ' (수정됨)' : ''),
          }),
          el('span', { className: 'comment-actions' },
            comment.hasPassword ? action('수정', showEdit) : null,
            // 비밀번호 없는 댓글도 관리자 키로는 지울 수 있으므로 삭제는 항상 둔다
            action('삭제', showDelete))),
        el('p', { className: 'comment-content', textContent: comment.content }),
      );
    };

    const showEdit = () => {
      showComment();
      const content = contentInput(comment.content);
      item.querySelector('.comment-content').replaceWith(buildForm({
        className: 'comment-form comment-form-inline',
        fields: [content, passwordInput({ required: true })],
        submitLabel: '저장',
        onCancel: showComment,
        onSubmit: async (form) => {
          const data = await request(url, 'PATCH', {
            content: content.value, password: form.elements.password.value,
          });
          markChanged(state.postId);
          comment = data.comment;
          showComment();
        },
      }));
      content.focus();
    };

    const showDelete = () => {
      showComment();
      item.append(buildForm({
        className: 'comment-form comment-form-inline',
        fields: [passwordInput({ required: true })],
        submitLabel: '삭제',
        onCancel: showComment,
        onSubmit: async (form) => {
          await request(url, 'DELETE', { password: form.elements.password.value });
          markChanged(state.postId);
          item.remove();
          updateCount(state);
        },
      }));
      item.querySelector('.comment-input').focus();
    };

    showComment();
    return item;
  }

  function updateCount(state) {
    const count = state.list.children.length;
    state.heading.textContent = count ? `댓글 ${count}` : '댓글';
    state.empty.hidden = count > 0;
  }

  function buildWriteForm(state) {
    const turnstileBox = el('div', { className: 'comment-turnstile' });
    const content = contentInput();
    return buildForm({
      className: 'comment-form',
      fields: [
        el('div', { className: 'comment-form-row' },
          input({ name: 'nickname', type: 'text', maxLength: 20, autocomplete: 'off', placeholder: '닉네임 (선택)' }, '닉네임'),
          passwordInput({ placeholder: '비밀번호 (선택)', minLength: 4, maxLength: 64 })),
        content,
        el('p', { className: 'comment-hint', textContent: '비밀번호를 입력하지 않으면 나중에 수정하거나 삭제할 수 없습니다.' }),
        turnstileBox,
      ],
      submitLabel: '등록',
      onSubmit: async (form) => {
        const { nickname, password } = form.elements;
        const turnstileToken = await getTurnstileToken(state, turnstileBox);
        const { comment } = await request(`/api/posts/${encodeURIComponent(state.postId)}/comments`, 'POST', {
          nickname: nickname.value, password: password.value, content: content.value, turnstileToken,
        });
        markChanged(state.postId);
        if (state !== current) return;
        removeWidget(state);
        state.list.append(renderComment(state, comment));
        updateCount(state);
        content.value = '';
      },
    });
  }

  async function load(state) {
    state.body.replaceChildren(el('p', { className: 'comment-hint', textContent: '댓글을 불러오는 중…' }));
    try {
      const { comments, turnstileSiteKey } = await request(listUrl(state.postId));
      if (state !== current) return;
      state.siteKey = turnstileSiteKey;
      state.list.replaceChildren(...comments.map(comment => renderComment(state, comment)));
      state.body.replaceChildren(state.empty, state.list, buildWriteForm(state));
      updateCount(state);
    } catch (err) {
      if (state !== current) return;
      state.body.replaceChildren(
        el('p', { className: 'comment-hint', textContent: err.message }),
        el('button', { type: 'button', className: 'comment-action', textContent: '다시 시도', onclick: () => load(state) }));
    }
  }

  function hide() {
    observer?.disconnect();
    if (current) removeWidget(current);
    current = null;
    root?.replaceChildren();
  }

  function show(postId) {
    root ??= document.getElementById('post-comments');
    hide();
    const state = {
      postId,
      siteKey: null,
      widgetId: null,
      heading: el('h2', { className: 'comments-title', textContent: '댓글' }),
      empty: el('p', { className: 'comment-hint', textContent: '첫 댓글을 남겨 주세요.' }),
      list: el('ul', { className: 'comment-list' }),
      body: el('div'),
    };
    current = state;
    root.replaceChildren(state.heading, state.body);

    // 끝까지 읽지 않는 방문자까지 DB 를 깨우지 않도록, 댓글 영역에 가까워지면 불러온다
    observer = new IntersectionObserver((entries, self) => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      self.disconnect();
      load(state);
    }, { rootMargin: '600px 0px' });
    observer.observe(root);
  }

  return { show, hide };
})();
