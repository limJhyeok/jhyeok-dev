---
title: "AI 추론 Worker 설계 III: 상태 모델과 신뢰성"
date: 2026-12-25
category: ai
summary: TODO
tags: ["Worker", "State Machine", "Idempotency", "System Design"]
series: AI 추론 Worker 설계
series_order: 3
---

## 1. 상태 모델

- **상태 조회와 관측성:** Polling을 지원하려면 작업 상태(`queued` → `running` → `succeeded`/`failed`/`dead`)를 저장해야 합니다. 큐 길이, 대기 시간, 처리 시간, 실패율은 장애 감지와 Worker 오토스케일링의 기준이 됩니다.

<!-- TODO: 상태 전이도(queued → running → succeeded / failed / canceled / dead), 상태를 누가 언제 바꾸는지, 진행률(progress) 표현. 실패 쪽 세부 상태는 VIII편 -->

## 2. 원자성: 작업 저장과 큐 등록, 완료 기록과 이벤트

<!-- TODO: 개괄편 3.1 ①의 dual write 문제 → DB 기반 큐(한 트랜잭션) 또는 transactional outbox. 같은 원리를 완료 쪽에도 적용: 결과 저장 + 상태 succeeded + 완료 이벤트를 한 트랜잭션으로(II편 1.3). 이벤트 기반 접수에서 DB trigger를 쓰면 영상 등록과 작업 생성이 한 트랜잭션(II편 1.2) -->

## 3. 중복 막기: 멱등 키

<!-- TODO: 접수 쪽 - 응답 유실 후 재요청, 사용자 재업로드 → 클라이언트 Idempotency-Key, 같은 입력 해시로 기존 Job 반환. 이벤트 기반 접수의 중복 이벤트 → source_id(+ object version)를 멱등 키로(II편 1.2). 전달 쪽 - 완료 이벤트 중복 → event_id + 채널로 발송 기록 확인(II편 1.3) -->

## 4. 결과 전달의 신뢰성: 재시도, 서명, 보관

<!-- TODO: 개괄편 3.1 ③ 결과 전달 실패 → 채널별 재시도와 백오프, 끝내 실패한 전달의 처리(DLQ, 대체 채널), Webhook 서명 검증, Polling 병행(어떤 채널이 실패해도 조회 API로는 항상 확인 가능하게), 결과 보관 기간 -->

<!-- 아래 두 절은 II편 2.4 "전달에 실패했을 때"에서 옮겨 온 초안. II편에는 요약만 남아 있음 -->

### 받는 쪽이 진짜 알림인지 확인하게 합니다

Webhook 주소는 외부에 열려 있어 누구나 가짜 요청을 보낼 수 있습니다. 그래서 서명을 붙여 보낸 곳을 확인할 수 있게 합니다. 헤더 이름과 서명 방식은 [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md) 같은 공개 규격을 따르면 새로 설계할 필요가 없습니다. 이 규격에서는 이벤트 ID, 보낸 시각, 본문을 묶어 서명합니다.

- **보낸 시각을 함께 서명합니다.** 누군가 예전 요청을 가로채 그대로 다시 보내도, 받는 쪽이 오래된 요청을 거절할 수 있습니다. 이 시각은 `occurred_at`이 아니라 **이번에 보낸 시각**이므로 재시도할 때마다 새로 적고 서명도 다시 만듭니다.
- **받은 본문 그대로 검증하도록 안내합니다.** JSON을 읽었다가 다시 문자열로 만들면 공백이나 순서가 달라져 서명이 맞지 않습니다.
- **키를 바꿀 방법을 마련합니다.** 바꾸는 동안에는 옛 키와 새 키로 만든 서명을 함께 보내야, 고객사가 알림을 놓치지 않고 옮겨 갈 수 있습니다.

### 전달 상태도 모니터링합니다

분석이 모두 성공하면 작업 지표만으로는 문제가 보이지 않습니다. 알림이 끊겨도 알아차릴 수 있도록 채널별 전달 성공률, 완료부터 전달까지 걸린 시간, 재시도를 기다리는 알림 수를 함께 봅니다.
