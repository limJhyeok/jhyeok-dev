-- 댓글 테이블. Neon 콘솔의 SQL Editor 에서 한 번 실행한다 (여러 번 실행해도 안전하다).
-- 길이 제한은 api/lib/comments.js 의 NICKNAME_MAX · CONTENT_MAX 와 맞춘다.
CREATE TABLE IF NOT EXISTS comments (
  id         integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  post_id    text        NOT NULL, -- 글 파일명 (….md). 파일명을 바꾸면 댓글도 UPDATE 해야 따라온다
  nickname   text        NOT NULL CHECK (char_length(nickname) BETWEEN 1 AND 20),
  content    text        NOT NULL CHECK (char_length(content) BETWEEN 1 AND 1000),
  ip_hash    text        NOT NULL, -- 작성 횟수 제한용. IP 원문은 저장하지 않는다
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz,          -- 수정한 적이 있을 때만
  password_hash   text,            -- 수정·삭제용. 비밀번호 없이 쓴 댓글은 NULL
  failed_attempts integer NOT NULL DEFAULT 0, -- 비밀번호 대입 방지
  last_attempt_at timestamptz
);

CREATE INDEX IF NOT EXISTS comments_post_idx ON comments (post_id, id);
CREATE INDEX IF NOT EXISTS comments_rate_idx ON comments (ip_hash, created_at);
