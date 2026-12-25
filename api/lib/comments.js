// 익명 댓글. 저장은 Neon(Postgres), 봇 차단은 Cloudflare Turnstile.
// 테이블은 scripts/comments-schema.sql 로 만든다.
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'crypto';
import { promisify } from 'util';
import { neon } from '@neondatabase/serverless';

const NICKNAME_MAX = 20;
const CONTENT_MAX = 1000;
const PASSWORD_MIN = 4;
const PASSWORD_MAX = 64;
const DEFAULT_NICKNAME = '익명';

// 같은 IP 는 RATE_WINDOW_MINUTES 분에 RATE_MAX 개까지
const RATE_MAX = 5;
const RATE_WINDOW_MINUTES = 10;

// 한 댓글의 비밀번호를 PASSWORD_TRIES 번 틀리면 마지막 시도부터 LOCK_MINUTES 분 동안 잠근다
const PASSWORD_TRIES = 5;
const LOCK_MINUTES = 10;

// 관리자 키에는 잠금이 걸리지 않으므로, 대입할 수 있을 만큼 짧은 키는 없는 것으로 친다
const ADMIN_KEY_MIN = 20;

const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export const commentsEnabled = () => Boolean(
  process.env.DATABASE_URL && process.env.TURNSTILE_SITE_KEY && process.env.TURNSTILE_SECRET_KEY,
);

// 연결 문자열이 잘못돼도 서버 전체가 아니라 댓글 요청만 실패하도록 처음 쓸 때 만든다
let client = null;
const db = () => (client ??= neon(process.env.DATABASE_URL));

// DB 의 char_length 와 같게 UTF-16 단위가 아닌 코드포인트로 센다 (이모지 하나 = 1)
const lengthOf = text => [...text].length;

// { content } 또는 { error }. 화면이 텍스트로만 그리므로 HTML 이스케이프는 하지 않는다.
export function parseContent(body) {
  if (typeof body?.content !== 'string') return { error: '잘못된 요청입니다.' };
  // Postgres text 는 NUL 문자를 저장하지 못한다
  const content = body.content.replaceAll('\0', '').replace(/\r\n?/g, '\n').trim();
  if (!content) return { error: '내용을 입력해 주세요.' };
  if (lengthOf(content) > CONTENT_MAX) return { error: `내용은 ${CONTENT_MAX}자까지 쓸 수 있습니다.` };
  return { content };
}

// { nickname, content, password } 또는 { error }. password 는 선택이라 '' 일 수 있다.
export function parseComment(body) {
  const { error, content } = parseContent(body);
  if (error) return { error };

  const { nickname = '', password = '' } = body;
  if (typeof nickname !== 'string' || typeof password !== 'string') return { error: '잘못된 요청입니다.' };
  const name = nickname.replaceAll('\0', '').replace(/\s+/g, ' ').trim() || DEFAULT_NICKNAME;
  if (lengthOf(name) > NICKNAME_MAX) return { error: `닉네임은 ${NICKNAME_MAX}자까지 쓸 수 있습니다.` };
  if (password && (password.length < PASSWORD_MIN || password.length > PASSWORD_MAX)) {
    return { error: `비밀번호는 ${PASSWORD_MIN}~${PASSWORD_MAX}자로 입력해 주세요.` };
  }
  return { nickname: name, content, password };
}

export async function verifyTurnstile(token, ip) {
  if (typeof token !== 'string' || !token) return false;
  const res = await fetch(TURNSTILE_VERIFY_URL, {
    method: 'POST',
    body: new URLSearchParams({
      secret: process.env.TURNSTILE_SECRET_KEY,
      response: token,
      remoteip: ip,
    }),
    signal: AbortSignal.timeout(5000),
  });
  return (await res.json()).success === true;
}

// IPv4 는 경우의 수가 적어 단순 해시로는 되돌릴 수 있으므로 비밀 키를 섞는다.
// 키를 교체하면 진행 중이던 횟수 제한만 초기화된다.
const hashIp = ip => createHmac('sha256', process.env.TURNSTILE_SECRET_KEY).update(ip).digest('hex');

const scryptAsync = promisify(scrypt);

async function hashPassword(password) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scryptAsync(password, salt, 32)).toString('hex')}`;
}

async function matchesPassword(password, stored) {
  const [salt, hash] = stored.split(':').map(hex => Buffer.from(hex, 'hex'));
  return timingSafeEqual(await scryptAsync(password, salt, 32), hash);
}

export function isAdminKey(key) {
  const adminKey = process.env.COMMENT_ADMIN_KEY || '';
  if (adminKey.length < ADMIN_KEY_MIN || typeof key !== 'string') return false;
  // timingSafeEqual 은 길이가 같아야 하므로 해시끼리 비교한다
  const digest = text => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(key), digest(adminKey));
}

export function listComments(postId) {
  return db()`
    SELECT id, nickname, content, created_at AS "createdAt", updated_at AS "updatedAt",
           password_hash IS NOT NULL AS "hasPassword"
    FROM comments WHERE post_id = ${postId} ORDER BY id`;
}

// 저장한 댓글. 작성 횟수 제한에 걸리면 null.
export async function addComment(postId, { nickname, content, password }, ip) {
  const ipHash = hashIp(ip);
  const passwordHash = password ? await hashPassword(password) : null;
  const [comment] = await db()`
    INSERT INTO comments (post_id, nickname, content, ip_hash, password_hash)
    SELECT ${postId}::text, ${nickname}::text, ${content}::text, ${ipHash}::text, ${passwordHash}::text
    WHERE (
      SELECT count(*) FROM comments
      WHERE ip_hash = ${ipHash}::text
        AND created_at > now() - make_interval(mins => ${RATE_WINDOW_MINUTES}::int)
    ) < ${RATE_MAX}::int
    RETURNING id, nickname, content, created_at AS "createdAt", updated_at AS "updatedAt",
              password_hash IS NOT NULL AS "hasPassword"`;
  return comment ?? null;
}

// 작성자 확인: 'ok' | 'not-found' | 'no-password' | 'locked' | 'wrong'
export async function checkPassword(id, password) {
  const [comment] = await db()`
    SELECT password_hash IS NOT NULL AS "hasPassword" FROM comments WHERE id = ${id}`;
  if (!comment) return 'not-found';
  if (!comment.hasPassword) return 'no-password';

  // 비교하기 전에 시도 횟수부터 올린다. 틀린 뒤에 올리면 동시에 보낸 요청들이 제한을 빠져나간다.
  const [attempt] = await db()`
    UPDATE comments SET
      failed_attempts = CASE
        WHEN last_attempt_at < now() - make_interval(mins => ${LOCK_MINUTES}::int) THEN 1
        ELSE failed_attempts + 1 END,
      last_attempt_at = now()
    WHERE id = ${id} AND (
      failed_attempts < ${PASSWORD_TRIES}::int
      OR last_attempt_at < now() - make_interval(mins => ${LOCK_MINUTES}::int)
    )
    RETURNING password_hash AS "passwordHash"`;
  if (!attempt) return 'locked';

  const valid = typeof password === 'string' && password.length <= PASSWORD_MAX
    && await matchesPassword(password, attempt.passwordHash);
  if (!valid) return 'wrong';
  await db()`UPDATE comments SET failed_attempts = 0 WHERE id = ${id}`;
  return 'ok';
}

// 수정한 댓글. 그 사이 삭제됐으면 null.
export async function updateComment(id, content) {
  const [comment] = await db()`
    UPDATE comments SET content = ${content}, updated_at = now() WHERE id = ${id}
    RETURNING id, nickname, content, created_at AS "createdAt", updated_at AS "updatedAt",
              password_hash IS NOT NULL AS "hasPassword"`;
  return comment ?? null;
}

// 지운 댓글이 있으면 true
export async function deleteComment(id) {
  const rows = await db()`DELETE FROM comments WHERE id = ${id} RETURNING id`;
  return rows.length > 0;
}
