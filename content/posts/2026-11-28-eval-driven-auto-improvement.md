---
title: "coding agent로 RAG 자율 개선하기"
date: 2026-11-28
category: ai
summary: 지난 글에서 만든 RAG 평가를 coding agent에게 넘기고 "평가를 모두 통과할 때까지 알아서 고쳐라"고 시켰습니다. 20분 만에 16/25가 25/25가 된 과정과, 문제를 푸는 사람보다 문제를 풀 수 있는 환경을 설계하는 사람이 중요해지는 이유를 정리합니다
tags: ["RAG", "Evaluation", "Coding Agent", "Claude Code", "Lean"]
series: RAG 평가
series_order: 3
series_repo: https://github.com/limJhyeok/evalrag
---

> **이 글의 코드는 `main`이 아니라 [`feat/auto-dev` 브랜치](https://github.com/limJhyeok/evalrag/tree/feat/auto-dev)에 있습니다.** 위 시리즈 저장소 링크는 지난 글 기준인 `main`을 가리킵니다. Claude Code가 만든 변경은 [commit `fcab7ed`](https://github.com/limJhyeok/evalrag/commit/fcab7ed6c35ca59d24c7971b7dc75bc25b7c6fb4)에서, 브랜치 전체 변경은 [`main...feat/auto-dev` 비교](https://github.com/limJhyeok/evalrag/compare/main...feat/auto-dev)에서 볼 수 있습니다.

> **TL;DR**
>
> [지난 글](/post/2026-09-09-rag-evaluation)에서 RAG 평가 하네스를 만들고 실패 사례에서 개선점을 **도출**까지만 했습니다. 이번에는 그 평가를 Claude Code에게 넘기고, 규칙 문서 한 장(`auto-eval.md`)만 쥐여 준 채 "평가를 모두 통과할 때까지 사람 개입 없이 개선하라"고 시켰습니다.
>
> 결과는 **약 20분, iteration 1회, 16/25 → 25/25 (3회 연속 통과)** 였고, 그동안 사람은 한 번도 개입하지 않았습니다. 이번 실험에서 사람이 한 일은 코드를 고치는 게 아니라 **무엇이 "개선"인지 정의하는 평가**와 **해서는 안 되는 일을 정한 규칙**을 만드는 것이었습니다.
>
> 그리고 이 구조는 소프트웨어에만 해당하지 않는다고 생각합니다. 최근 Claude와 함께 만든 리만 가설의 Lean 증명이 공개된 일을 보면, 이제 중요한 질문은 "누가 문제를 푸는가"보다 **"AI가 문제를 풀 수 있는 환경을 누가, 어떻게 설계하고 검증하는가"** 로 옮겨 가는 것 같습니다.

## 1. 지난 글에서 멈춘 곳

[「내가 만든 RAG는 잘 작동할까?」](/post/2026-09-09-rag-evaluation)에서는 「2025년 8월 온라인쇼핑동향」 PDF 한 부와 12문항짜리 소량 데이터셋으로 RAG 파이프라인을 평가했습니다.

| 평가 항목 | 방식 | 통과 기준 |
| --- | --- | --- |
| 답변 정확성 (Generator) | LLM-as-a-Judge | 1~5점 중 4점 이상 |
| 검색 문서 관련성 (Retriever) | LLM-as-a-Judge | 1~5점 중 4점 이상 |
| 코사인 유사도 (Embedding) | 정량 계산 | reference 유사도의 0.8배 이상 |

검색은 그럭저럭 됐지만 **생성 정확성과 표 해석에서 실패**했고, 글은 "Query Rewriting, Reranking, Table-aware Chunking 같은 개선이 필요하다"는 **개선 방향 목록**으로 끝났습니다.

보통이라면 이다음은 개발자가 가설을 하나씩 골라 코드를 고치고, 평가를 돌리고, 점수를 비교하는 반복 작업입니다. 그런데 생각해 보면 이 반복에 필요한 재료는 이미 다 있었습니다.

- **무엇이 좋아진 것인지** 판정하는 기준 → 평가 코드와 threshold
- **어디가 문제인지** 알려 주는 신호 → 실패 케이스와 judge의 rationale
- **언제 멈출지** → "전부 통과"

그래서 이번에는 이 루프를 통째로 coding agent에게 맡겨 봤습니다.

## 2. 평가가 있어야 agent가 일할 수 있다

Coding agent에게 "RAG 좀 좋게 만들어 줘"라고만 하면 무슨 일이 생길까요? agent는 그럴듯한 변경을 하고 "개선했습니다"라고 보고할 겁니다. 하지만 **정말 좋아졌는지 agent도 모르고, 저도 모릅니다.** 결국 사람이 결과를 하나하나 확인해야 하고, 그 순간 "자율"은 사라집니다.

평가가 있으면 이야기가 달라집니다. 평가는 agent에게 세 가지를 줍니다.

1. **방향(gradient)** — 어떤 케이스가, 왜 실패했는지. agent는 이걸 보고 다음 가설을 세웁니다.
2. **판정(reward)** — 변경이 개선인지 악화인지. commit할지 revert할지를 agent 스스로 결정할 수 있습니다.
3. **종료 조건(stop)** — 언제 일을 끝내도 되는지. 사람에게 "다 됐나요?"라고 물을 필요가 없습니다.

소프트웨어 개발자에게는 익숙한 구조입니다. 테스트가 잘 갖춰진 저장소에서는 리팩터링을 과감하게 할 수 있고, 테스트가 없는 저장소에서는 한 줄 고치는 것도 무섭습니다. **사람에게 테스트가 안전망이라면, agent에게 평가는 안전망이자 나침반입니다.** 사람은 맥락과 직관으로 테스트의 빈틈을 메우지만, agent는 주어진 신호에 훨씬 더 충실하게, 그리고 훨씬 더 빠르게 움직이기 때문입니다.

## 3. 실험 셋업: 규칙 문서 한 장

agent에게 준 지시는 `@auto-eval.md 기반으로 개선해 줘. API key나 사람의 개입이 필요하면 요청할 것`이 전부였습니다. 핵심은 이 문서입니다.

```markdown
## 목표
tests/evals의 evaluation 코드는 data/2025년 8월 온라인쇼핑동향.pdf를 기준으로 현재 RAG pipeline을 평가한다.
이 evaluation이 모두 통과할 때까지 사람의 개입 없이 pipeline을 반복해서 개선해줘.

## 시작 전
- 먼저 evaluation을 실행해 baseline 결과(통과/실패 항목과 점수)를 기록한다.
- 실패한 케이스는 retrieval 실패인지 generation 실패인지 원인별로 분류한다.

## 수정 가능 범위
- 수정 가능: chunking, parsing(표 추출 포함), embedding, retrieval/reranking, prompt, 후처리
- 수정 금지: tests/evals 내 코드, 정답 데이터, 평가 기준(threshold), PDF 원본

## 금지 사항
- 평가 질문이나 정답을 코드나 prompt에 하드코딩하지 않는다.
- 특정 질문만 감지해서 분기하는 로직을 넣지 않는다.
- 다른 월 보고서에도 그대로 적용할 수 있는 일반적인 개선만 한다.

## 반복 규칙
- 한 번의 iteration에서는 가설 하나만 검증한다(변경 → 평가 → 결과 기록).
- 점수가 개선되면 commit하고, 악화되면 revert한다.
- LLM 결과에 편차가 있을 수 있으므로, 통과로 판정하기 전에 같은 평가를 3회 실행해 모두 통과하는지 확인한다.
- 기존 unit test도 계속 통과해야 한다.

## 진행 기록
- 각 iteration의 가설, 변경 내용, 점수 변화를 docs/eval_log.md에 남긴다.

## 종료 조건
- 성공: 모든 evaluation이 3회 연속 통과하면 종료한다.
- 중단: 최대 20회 iteration을 넘기거나, 5회 연속으로 개선이 없으면 멈춘다.
  이때 남은 실패 원인과 다음에 시도할 방향을 정리해 보고한다.
```

문서 각 섹션은 agent를 "일 잘하는 동료"로 만들기 위한 장치입니다.

| 섹션 | 막으려는 것 |
| --- | --- |
| 시작 전 (baseline + 원인 분류) | 진단 없이 아무거나 바꿔 보는 것. 비교 기준점이 없는 것 |
| 수정 금지 범위 | **평가 자체를 고쳐서 통과하는 것** — 시험지를 고치는 학생 |
| 금지 사항 | **정답 외우기(reward hacking)** — 질문을 감지해 정답을 반환하는 분기 |
| 가설 하나씩 + commit/revert | 여러 변경이 섞여 무엇이 효과였는지 모르게 되는 것 |
| 3회 반복 | LLM judge와 생성의 편차로 **운 좋게 한 번 통과**한 것을 성공으로 착각하는 것 |
| 진행 기록 | 사람이 나중에 결과를 검토할 수 없는 것 |
| 종료 조건 | 끝없이 돌거나, 반대로 너무 빨리 포기하는 것 |

특히 **수정 금지**와 **금지 사항**이 중요하다고 생각합니다. 평가 점수를 목표로 주면, 최적화하는 주체는 점수를 올리는 가장 쉬운 길을 찾습니다. 사람도 그렇고, agent는 더 그렇습니다. 평가가 "무엇을 원하는지"를 정의한다면, 금지 규칙은 "어떤 방법으로는 원하지 않는지"를 정의합니다. 둘 다 있어야 원하는 방향으로 일이 됩니다.

## 4. 결과: 20분, iteration 1회

세션 로그를 시간순으로 정리하면 다음과 같습니다.

| 시각 | 단계 | 내용 |
| --- | --- | --- |
| 14:57 | 탐색 | 저장소 구조, `src/main.py`, 평가 코드, 데이터 확인 |
| 14:58 | 환경 설정 | `uv sync`, 없던 `config.yaml` 생성, PDF 텍스트 추출 |
| 14:59 | Baseline | 전체 pytest를 백그라운드로 실행 |
| 15:00 | 도구 준비 | 반복 평가용 스크립트 `run_eval.sh` 작성 |
| 15:01–15:02 | 진단 | 임베딩 유사도 분석, 가설을 오프라인으로 먼저 검증 |
| 15:02 | Baseline 결과 | **16/25**, 실패 원인 분류 |
| 15:03 | Iteration 1 구현 | 표 머리글을 보존하는 chunking + 인덱스 자동 재생성 |
| 15:06–15:10 | 검증 | 3회 연속 **25/25** |
| 15:10–15:13 | 안전성 보완 | 벡터 DB 삭제 조건 강화 후 재검증 **25/25** |
| 15:13–15:16 | 마무리 | 문서 갱신, commit, 최종 보고 |

평가는 총 25건(generation 12 + retriever 12 + embedding 1)입니다.

### 4-1. Baseline과 원인 분류

| 실패 케이스 | 원인 분류 | 근거 |
| --- | --- | --- |
| 모바일쇼핑 거래액 (gen, ret) | retrieval | 검색된 chunk에 총 거래액 수치가 없음 |
| 상품군별 모바일 비중 최고 (gen, ret) | retrieval | p.8 모바일 비중 표가 검색되지 않음 |
| 가전·전자 전년동월대비 (gen) | generation (표 해석) | 전월대비 열(-20.6%)을 전년동월대비로 오독 |
| 여행 및 교통서비스 전년대비 (gen) | retrieval + 표 해석 | 모바일 표(-2.1%)를 근거로 답변 |
| 2025년 연간 거래액 예측 (gen, ret) | retrieval | 연도별/월별 통계표(p.12)가 검색되지 않음 |
| embedding (p.12 chunk 유사도) | chunking | 표 머리글 없는 숫자뿐인 chunk의 유사도 0.76/0.79 < 0.8 |

> 지난 글의 수동 실행에서는 답변 정확성이 6/11 + 0/1이었고, 이번 baseline은 generation 7/12였습니다. 같은 코드에서도 LLM 편차로 ±1~2건이 흔들립니다. 규칙에 "3회 반복"을 넣은 이유입니다.

여기서 인상적이었던 점은 agent가 **증상이 아니라 공통 원인**을 찾았다는 것입니다. 실패 6건은 겉보기에 retrieval, 표 해석, 임베딩으로 제각각이지만, agent는 이를 하나로 묶었습니다.

> 통계표가 1000자 단위로 잘리면 뒤쪽 chunk에는 **표 제목과 열 이름이 사라지고 숫자만 남는다.** 그래서 검색도(무슨 표인지 모름), 임베딩 유사도도(숫자만으로는 의미가 없음), 열 해석도(전월대비인지 전년동월대비인지 모름) 함께 실패한다.

그리고 바로 코드를 고치지 않고, 각 chunk 앞에 문서명 + 표 제목 + 열 이름을 붙였을 때 유사도가 어떻게 변하는지 **오프라인으로 먼저 확인**했습니다. p.12 chunk의 질문 유사도가 0.74~0.89에서 **0.90~0.92**로 올라가는 것을 본 뒤에야 구현에 들어갔습니다. 비싼 전체 평가를 돌리기 전에 싼 실험으로 가설을 거르는, 사람이 해도 좋은 습관입니다.

### 4-2. Iteration 1: 표 머리글을 보존하는 contextual chunking

변경은 `src/main.py` 하나에 들어갔습니다.

- 페이지마다 첫 데이터 행(숫자 토큰 60% 이상) 이전의 줄들을 **머리글(표 제목·단위·열 이름)** 로 추출
- 모든 chunk 앞에 `[문서명 | 인쇄 쪽번호] 표 제목 + 열 이름`을 반복해서 붙임
- 쪽번호 줄(`- 12 -`)은 본문에서 지우고 `printed_page` 메타데이터로 보존
- 페이지 경계를 넘지 않도록 페이지 단위로 분할 (`chunk_size=1000`, `chunk_overlap=100`)
- `INDEX_VERSION`이나 PDF가 바뀌면 벡터 DB를 자동으로 다시 생성

```python
def _split_page(text: str) -> tuple[str | None, str, str]:
    """페이지를 (인쇄 쪽번호, 머리글, 본문)으로 나눈다.

    머리글은 첫 번째 데이터 행 이전의 줄들(표 제목, 단위, 열 이름)이다.
    표가 없는 페이지이거나 머리글이 너무 길면 처음 두 줄만 머리글로 쓴다.
    """
    lines = [line.rstrip() for line in text.splitlines() if line.strip()]
    printed_page = None
    if lines and _PAGE_NUMBER_RE.match(lines[0]):
        printed_page = re.sub(r"\D", "", lines[0])
        lines = lines[1:]
    first_row = next((i for i, line in enumerate(lines) if _is_numeric_row(line)), None)
    if first_row is not None and 0 < first_row and len(" ".join(lines[:first_row])) <= 400:
        header_lines = lines[:first_row]
        body_lines = lines[first_row:]
    else:
        header_lines = lines[:2]
        body_lines = lines[2:]
    return printed_page, " ".join(" ".join(header_lines).split()), "\n".join(body_lines)
```

문서명은 파일 이름(`pdf_path.stem`)에서, 머리글은 "숫자 비율"이라는 일반 규칙에서 가져옵니다. 평가 질문이나 이 보고서에만 있는 문자열은 코드 어디에도 없습니다. 규칙 문서의 "다른 월 보고서에도 그대로 적용할 수 있는 일반적인 개선만"을 지킨 셈입니다.

| 실행 | 결과 | 비고 |
| --- | --- | --- |
| `it1_a` | 25/25 | |
| `it1_b` | 25/25 | |
| `it1_c` | 25/25 | 3회 연속 통과 → 종료 조건 충족 |
| `it1_d` | 25/25 | 삭제 가드 추가 후 DB를 새로 빌드해 재확인 |

가전·전자, 여행 및 교통서비스의 열 오독도 함께 사라졌습니다. 열 이름이 chunk 안에 있으니 생성 모델이 어떤 숫자가 전년동월대비인지 읽을 수 있게 된 것입니다. 지난 글에서 제가 개선 후보로 적어 둔 **Table-aware Chunking**을 agent가 스스로 찾아 구현하고 검증한 결과입니다.

### 4-3. 시키지 않았는데 한 일

종료 조건을 충족한 뒤에도 agent는 자기 코드를 다시 봤습니다. 오래된 인덱스를 지우는 로직이 `vectorstore_path`를 **통째로** `rmtree`하고 있었는데, 설정이 잘못되면 엉뚱한 디렉터리를 날릴 수 있습니다. agent는 이를 `chroma.sqlite3`가 있는 디렉터리일 때만 지우도록 제한하고, DB를 새로 빌드해 한 번 더 검증한 뒤(`it1_d`) commit했습니다.

또 처음부터 수정돼 있던 `.gitignore`는 자기 변경이 아니라며 commit에서 뺐고, 최종 보고에는 **"제가 `config.yaml`을 임의로 만들었으니 확인해 달라"** 와 **남은 리스크**를 따로 적었습니다.

## 5. 25/25를 얼마나 믿을 수 있나

여기서 흥분을 조금 가라앉혀야 합니다. 25/25는 **"이 25개 평가에 대해"** 통과했다는 뜻이지, RAG가 일반적으로 좋아졌다는 증명이 아닙니다.

- **held-out이 없습니다.** agent는 점수를 보며 개선했고, 같은 점수로 성공을 판정받았습니다. 머신러닝으로 치면 train set 점수만 있는 상태입니다. 규칙으로 하드코딩을 막았고 변경 내용도 일반적인 기법이라 과적합 가능성은 낮다고 보지만, 이는 **측정한 사실이 아니라 추정**입니다.
- **평가셋이 작습니다.** 12문항, 문서 1부입니다. agent 스스로도 "과적합 여부를 판단하기 어렵다, 다른 월 보고서로 교차 확인을 권한다"고 보고했습니다.
- **judge도 LLM입니다.** LLM-as-a-Judge의 판정이 사람의 판단과 얼마나 일치하는지는 이번에 따로 검증하지 않았습니다.
- **agent가 남긴 리스크도 그대로입니다.** 표 중간에서 잘린 월별 행(`5 222,900 …`)에는 연도가 없어 2024년과 2025년이 헷갈릴 수 있고, top-k=2라서 근거가 여러 chunk에 흩어진 질문에는 여전히 약합니다.

이 한계는 agent의 한계라기보다 **제가 만든 평가의 한계**입니다. agent는 주어진 평가를 정확히 통과했습니다. 평가가 좁으면 통과도 그만큼 좁은 의미밖에 없습니다. 다음에 이 루프를 더 믿을 만하게 만들려면 손봐야 할 곳은 `src/main.py`가 아니라 `tests/evals`입니다. 예를 들면

1. 다른 월 보고서로 만든 **held-out 셋을 agent가 보지 못하게** 두고, 모든 iteration이 끝난 뒤 한 번만 돌려 보기
2. 문항 수를 늘리고, 표 해석·다중 chunk 추론처럼 실패 유형별로 문항을 고르게 배치하기
3. judge 판정 일부를 사람이 직접 채점해 judge 자체를 검증하기

결국 **agent의 성능 상한은 평가의 품질이 정합니다.**

## 6. 개발자의 일이 바뀌고 있다

이번 실험에서 제가 직접 한 일을 다시 정리하면 다음과 같습니다.

1. 평가 데이터셋과 평가 코드를 만들었다 (지난 글)
2. 무엇을 바꿔도 되고 무엇을 바꾸면 안 되는지, 언제 멈출지 규칙을 썼다
3. agent가 남긴 로그와 diff, 리스크를 읽고 판단했다

코드는 한 줄도 쓰지 않았습니다. 그렇다고 일을 덜 한 것은 아닙니다. 1과 2가 없었다면 agent는 20분 만에 끝낼 수 없었을 것이고, 3이 없었다면 그 결과를 믿을 근거가 없습니다.

저는 이 지점에서 개발자의 핵심 역량 중 하나가 바뀌고 있다고 느낍니다. **문제를 직접 푸는 능력**보다 **agent가 문제를 풀 수 있는 환경을 만드는 능력** — eval(데이터셋, architecture 구축 등)을 설계하고, 금지 규칙으로 지름길을 막고, 결과를 검증하는 능력 — 이 점점 더 중요해집니다.

## 7. 리만 가설과 Lean

저는 이 흐름이 소프트웨어에서 끝나지 않을 거라고 봅니다. 최근 가장 극적인 사례가 수학에서 나왔습니다.

2026년 11월 20일, Anthropic 소속 수학자 Levent Alpöge가 Claude와 함께 **리만 가설(과 Dirichlet L-함수에 대한 일반화된 리만 가설)의 증명**을 찾았다고 발표했습니다. 이 증명은 사람이 읽는 논문이 아니라 **Lean 코드로만** 공개됐습니다. [Lean](https://lean-lang.org/)은 증명의 모든 논리 단계를 기계가 검사하는 증명 보조기(proof assistant)입니다. 다음 날 Lean FRO와 Mathlib Initiative가 증명이 올바르다는 데 "full confidence"를 표명했고, 이후 Anthropic의 Luke Sernau가 약 1,700만 줄이던 원본을 30만 줄 규모로 줄인 버전을 공개했습니다. ([phys.org](https://phys.org/news/2026-11-anthropic-claude-math-greatest-riddle.html), [The Next Web](https://thenextweb.com/news/anthropic-alpoge-claude-riemann-hypothesis-proof-lean), [Wikipedia](https://en.wikipedia.org/wiki/Alp%C3%B6ge's_proof_of_the_Riemann_hypothesis))

> 아직 사람이 읽을 수 있는 완전한 해설은 나오지 않았고, Brian Conrad처럼 이런 방식의 공개를 강하게 비판하는 수학자도 있습니다. Alpöge 본인도 증명을 둘러싼 수학을 아직 다 이해하지 못했다고 말했습니다. 아래 내용은 "증명이 맞다"는 주장이 아니라, 이 사건의 **구조**에 대한 제 생각입니다.

제가 주목한 것은 이 구조가 이번 글의 실험과 놀랍도록 닮았다는 점입니다.

| | RAG 자율 개선 | 리만 가설 증명 |
| --- | --- | --- |
| 문제를 푸는 존재 | Claude Code | Claude |
| 평가 / 판정 | `tests/evals` (pytest) | Lean 커널 (타입 검사) |
| 고치면 안 되는 것 | 평가 코드, 정답, threshold | **증명할 명제 자체** — Mathlib에서 이미 검증된 리만 가설 정의를 써야 하고, 명제를 재정의하지 않았는지 도구로 확인 |
| 사람이 이해해야 하는 것 | diff, 로그, 남은 리스크 | 1,700만 줄짜리 증명의 수학적 의미 |

Lean 커뮤니티가 증명을 받아들이며 확인한 항목 중 하나가 "리만 가설의 명제를 몰래 바꿔치기하지 않았는가"였다는 점이 특히 흥미롭습니다. 제가 `auto-eval.md`에 "tests/evals 수정 금지"를 적은 것과 정확히 같은 고민입니다. **문제를 푸는 존재가 나보다 빠르고 강할수록, 가장 먼저 지켜야 할 것은 문제의 정의 그 자체**입니다.

예전에는 리만 가설을 **직접 푸는 사람**이 수학에서 가장 큰 영향력을 가졌습니다. 그런데 AI가 증명을 생산할 수 있게 되면, 중요한 역할이 다음과 같이 옮겨 간다고 생각합니다.

1. **설계 — AI가 풀 수 있게 만드는 사람.** Lean과 Mathlib 같은 형식화 체계는 수학계의 '평가 하네스'입니다. 수십 년간 쌓인 정의와 정리가 기계 검증 가능한 형태로 존재했기에 AI 증명의 옳고 그름을 가릴 수 있었습니다. 이런 검증 기반이 없었다면 지금의 AI로도 난제를 풀기는 쉽지 않았을지 모르고 올바르게 증명했는지는 지금보다 더더욱 알기 어려웠을 것입니다. 관건은 다른 영역에서도 이 같은 체계, 즉 '[Auto Math](https://en.wikipedia.org/wiki/Automath)'를 누가 어떻게 만들어낼 것인가입니다.
2. **번역과 교육 — AI의 결과를 사람이 이해할 수 있게 만드는 사람.** 1,700만 줄은 기계에게는 검증 가능하지만 사람에게는 읽을 수 없습니다. 증명이 맞는 것과 증명을 이해하는 것은 다른 일이고, 이해하지 못한 지식은 다음 연구로 이어지기 어렵습니다. 실제로 증명을 줄이고, 해설 문서를 쓰는 작업이 이미 이어지고 있습니다.
3. **비전 — 다음에 무엇을 풀지 정하는 사람.** 결과를 이해한 뒤 "그래서 이것으로 무엇을 할 수 있는가, 다음 문제는 무엇인가"를 제시하는 일은 여전히 사람의 몫입니다. 무엇이 중요한 문제인지 정하는 것은 평가를 설계하는 것과 같은 종류의 일입니다.
4. **검증 — AI의 결과가 맞다는 것을 다각도로 증명하는 사람.** AI의 속도는 사람이 따라갈 수 없습니다. 소프트웨어가 unit test, integration test, property-based test, 코드 리뷰를 겹겹이 쌓아 코드의 안정성과 의도를 확인하듯, 다른 분야에서도 AI의 결과를 여러 각도에서 확인하는 체계가 필요합니다. 가능한 방법 중 하나로 AI가 도출한 수학 이론을 물리학, 공학, 암호학 같은 인접 영역에 직접 적용해 보는 것입니다. 수학 이론의 연역적 증명 자체를 사람이 일일이 따라가기 어렵다면, 여러 도메인에 대입해 모순이 없는지 확인하는 귀납적 검증으로 결과의 타당성을 입증할 수 있을 것이라 생각합니다. 동시에 이는 기존에 오래 걸리던 수학적 성과의 타 분야 확산을 앞당기는 길이기도 합니다. 결국 검증과 확산을 함께 자동화할 때 비로소 AI의 속도를 온전한 혁신으로 바꿀 수 있다고 생각합니다.

## 8. 나보다 똑똑한 존재를 어떻게 다룰 것인가

정리하면, 저는 이제 **"문제를 풀 수 있는 사람"에서 "나보다 똑똑한 존재가 문제를 원하는 방향으로 풀게 만드는 사람"으로** 모두의 역할이 옮겨 가는 시기라고 생각합니다.

이것은 인프라를 설계하는 사람의 관점과 비슷합니다. 인프라 엔지니어는 서비스 코드를 직접 짜지 않지만, 어떤 자원을 주고, 어떤 권한을 막고, 무엇을 모니터링할지 정해서 그 위의 서비스가 안전하게 돌아가게 합니다. 정부나 정책 결정자도 비슷합니다. 시장의 모든 문제를 직접 풀지 않고, 규칙과 인센티브를 설계해서 각 주체가 문제를 풀게 합니다. 그리고 잘못 설계된 인센티브가 어떤 결과를 낳는지(지표만 맞추고 본래 목적은 무너지는 것)도 우리는 많이 봐 왔습니다.

AI를 대하는 일도 같은 질문으로 정리됩니다.

- 원하는 결과를 **어떻게 측정할 것인가** (평가)
- 측정을 속이는 지름길을 **어떻게 막을 것인가** (금지 규칙, 명제 고정)
- 나보다 빠른 존재의 결과를 **어떻게 믿을 것인가** (다각도 검증)
- 그 결과를 **어떻게 이해하고 다음 방향으로 이어 갈 것인가** (번역, 비전)

이번 RAG 실험은 아주 작은 규모지만, 이 네 질문이 모두 들어 있었습니다. 평가와 규칙이 좋았던 부분에서는 agent가 사람보다 빠르게 일했고, 평가가 좁았던 부분은 결과의 의미도 그만큼 좁게 남았습니다.

## 9. 맺음말

지난 글은 "평가 없는 RAG는 개선도 없다"로 끝났습니다. 이번 글에서는 한 걸음 더 나아가고 싶습니다. **이제는 평가가 곧 문제해결 지시서입니다.** coding agent에게 "잘 만들어 줘"라고 말하는 대신, 무엇이 잘 만든 것인지를 코드로 정의해 주면 agent는 그 정의를 향해 스스로 일합니다.

그래서 앞으로 제가 더 공들여야 할 것은 `src/`가 아니라 `tests/`와 `eval/`이고, 코드보다 그 코드가 지켜야 할 기준이라고 생각합니다.

---

**출처 및 참고**

1. 평가용 문서: 경제동향통계심의관 서비스업동향과, 「2025년 8월 온라인쇼핑동향」 — [korea.kr](https://www.korea.kr/archive/expDocView.do?docId=41385&group=S) ([저작권 안내](https://www.korea.kr/guide/copyRight.do))
2. 코드 저장소: [limJhyeok/evalrag — `feat/auto-dev` 브랜치](https://github.com/limJhyeok/evalrag/tree/feat/auto-dev)
    - 규칙 문서 [`auto-eval.md`](https://github.com/limJhyeok/evalrag/blob/feat/auto-dev/auto-eval.md)
    - 진행 기록 [`docs/eval_log.md`](https://github.com/limJhyeok/evalrag/blob/feat/auto-dev/docs/eval_log.md)
    - agent 세션 로그 [`.claude/logs/`](https://github.com/limJhyeok/evalrag/tree/feat/auto-dev/.claude/logs)
3. [Anthropic researcher says he and Claude proved the Riemann hypothesis, first posed in 1859 — phys.org](https://phys.org/news/2026-11-anthropic-claude-math-greatest-riddle.html)
4. [Anthropic mathematician says he and Claude proved the Riemann hypothesis — The Next Web](https://thenextweb.com/news/anthropic-alpoge-claude-riemann-hypothesis-proof-lean)
5. [Alpöge's proof of the Riemann hypothesis — Wikipedia](https://en.wikipedia.org/wiki/Alp%C3%B6ge's_proof_of_the_Riemann_hypothesis)
6. [Weng et al., Autoformalization in the Era of Large Language Models: A Survey — arXiv:2505.23486](https://arxiv.org/abs/2505.23486) — 자연어 수학을 Lean 같은 기계 검증 가능한 형식 언어로 옮기는 autoformalization의 데이터셋·모델·평가 정리
7. [About Automath — TU Eindhoven Automath Archive](https://www.win.tue.nl/automath/aboutautomath.htm) — N.G. de Bruijn이 1967년 시작한 최초의 컴퓨터 증명 검사 언어로, Lean 같은 현대 증명 보조기의 원형. 1970년대에 Landau의 『Foundations of Analysis』를 통째로 Automath로 옮겨 검증했습니다
    - [Geuvers & Nederpelt, Characteristics of de Bruijn's early proof checker Automath — arXiv:2203.01173](https://arxiv.org/abs/2203.01173)
8. [Lean — 공식 사이트](https://lean-lang.org/) — 증명 보조기이자 함수형 프로그래밍 언어. 증명을 코드로 쓰면 커널이 모든 논리 단계를 검사합니다
    - [Theorem Proving in Lean 4](https://lean-lang.org/theorem_proving_in_lean4/) — Lean으로 정리를 증명하는 법을 처음부터 설명하는 공식 입문서
    - [Lean Community / Mathlib](https://leanprover-community.github.io/) — 이번 리만 가설 증명이 기반으로 삼은 커뮤니티 수학 라이브러리
