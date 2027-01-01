---
title: "GPU 최적화: CPU-GPU Overlap I"
date: 2026-12-09
category: ai
summary: CPU가 데이터를 준비하는 동안 GPU가 놀지 않으려면 전처리와 추론작업을 분리해야 합니다. Process와 Thread의 차이에서 출발해 주방 작업에 빗대어 Producer-Consumer pattern과 Overflow·Busy waiting·Deadlock·Race condition을 설명하고, Python Thread로 직접 구현하며 생긴 Race condition과 Busy waiting을 queue.Queue로 해결해 1.50초 걸리던 작업을 1.05초로 줄이는 과정을 살펴봅니다.
tags: ["Python", "Thread", "Multiprocessing", "Producer-Consumer", "Concurrency"]
series: CPU-GPU overlap
series_repo: https://github.com/limJhyeok/vopt-learning
series_order: 1
---

<div style="border:1px solid var(--light-border); border-radius:10px; padding:16px; margin-bottom:2rem;">
  <strong>🔗 vopt-learning</strong> · 실습 노트북<br/>
  Producer-Consumer pattern을 순차 처리·Multi Thread·queue.Queue로 구현해 비교한 코드가 들어 있습니다.<br/>
  <a href="https://github.com/limJhyeok/vopt-learning/blob/main/notebooks/host-device-overlap/01_producer_consumer_pattern.ipynb" target="_blank" rel="noopener noreferrer">GitHub에서 보기</a> · <a href="https://colab.research.google.com/github/limJhyeok/vopt-learning/blob/main/notebooks/host-device-overlap/01_producer_consumer_pattern.ipynb" target="_blank" rel="noopener noreferrer">Colab에서 열기</a>
</div>

AI 파이프라인의 처리 속도를 최적화하는 방법은 여러 가지가 있습니다. 이번 글에서는 그중 **Multi Thread** 또는 **Multi Process**를 활용해 데이터를 준비하는 주체(Producer)와 데이터를 소비하는 주체(Consumer)를 분리하여 속도를 높이는 방법을 소개하려 합니다. CPU가 다음 데이터를 읽고 전처리하는 동안 GPU는 이전 데이터로 추론을 하는 식으로, 이 시리즈에서 다룰 CPU-GPU overlap의 바탕이 되는 구조입니다.

본격적인 설명에 앞서, Multi Thread와 Multi Process의 개념을 먼저 짚고 넘어가면 이해가 훨씬 쉬울 것 같습니다.

## Process와 Thread

컴퓨터는 근본적으로 전기 신호를 주고받는 전자 장치들로 이루어져 있습니다. 그중 가장 핵심적인 장치는 **CPU**(중앙 처리 장치)와 **RAM**(메모리, 기억 장치)입니다. 컴퓨터가 "일을 한다"는 것은 RAM에 있는 데이터를 CPU가 읽어와 산술 연산(덧셈, 뺄셈 등)을 수행한다는 의미입니다.

다만 개발자가 RAM을 마음대로 조작할 수 있다면 여러 문제가 생길 수 있습니다. 그래서 메모리는 OS가 직접 관리하고, OS를 제외한 프로그램(예: 응용 프로그램)은 모두 OS에 요청해 메모리를 할당받는 방식으로 동작합니다.

컴퓨터는 보통 여러 프로그램을 동시에 실행하기 때문에, 각 프로그램이 할당받는 메모리 공간은 서로 나뉘어 있습니다. 하나의 프로그램은 하나 이상의 **Process**(프로세스)로 구성되고, 각 Process 안에는 다시 **Thread**(스레드)라는 단위가 존재합니다. 실제 연산은 이 Thread에서 순서대로 수행됩니다.

Process와 Thread를 구분 짓는 가장 큰 차이는 **메모리 공유 여부**입니다.

- **같은 Process 안의 Thread끼리는 메모리를 공유합니다.**
  Process A 안에 Thread 1A와 Thread 2A가 있다면, 두 Thread는 서로 메모리를 공유합니다.
- **서로 다른 Process의 Thread끼리는 메모리를 공유하지 않습니다.**
  Process B 안에 Thread 1B와 Thread 2B가 있다면, {Thread 1A, Thread 2A}와 {Thread 1B, Thread 2B}는 메모리를 공유하지 않습니다.
- **Process끼리도 메모리를 공유하지 않습니다.**
  즉, Process A와 Process B는 메모리를 공유하지 않습니다.

정리하면, Thread 1A에게 Thread 2A가 가진 메모리 주소를 가리키며 연산을 지시하는 것은 가능하지만, Process A에게 Process B가 가진 메모리 주소를 가리키며 연산을 지시하는 것은 일반적으로 불가능합니다.

![Process와 Thread의 메모리 공유 관계](/images/cpu-gpu-overlap-1/process-thread-basic.png)

이제 이 기본 개념을 바탕으로 Producer-Consumer pattern을 살펴보겠습니다.

## Producer-Consumer Pattern

컴퓨터 용어로 바로 설명하기보다는 실생활 예시로 먼저 설명하는 편이 이해가 빠를 것 같습니다.

여러분이 주방의 메인 셰프라고 가정해 보겠습니다. 주방에 여러분 혼자뿐이라면 재료 손질부터 요리까지 모든 과정을 직접 맡아야 합니다. 하지만 조수가 있다면 재료 손질은 조수에게 맡기고, 여러분은 요리에만 집중하는 식으로 작업을 나눌 수 있습니다.

![셰프와 조수의 작업 분담](/images/cpu-gpu-overlap-1/DOL.png)

요리를 빠르게 내야 하는 상황이라면, 조수는 계속 재료를 손질해 작업대에 쌓아두고, 여러분은 작업대에 놓인 재료를 바로 가져다 요리하면 됩니다. 원래라면 요리 하나를 완성하는 데 (재료 손질 시간 + 요리 시간)이 필요했겠지만, 조수가 미리 재료를 준비해 두면 두 작업이 동시에 진행되면서 최종 완성 시간이 줄어들게 됩니다.

이처럼 재료(data)를 준비하는 작업자(**Producer**)와 준비된 재료(data)를 소비하는 작업자(**Consumer**)를 분리한 구조를 **Producer-Consumer pattern** 부릅니다. 그리고 이렇게 작업을 단계별로 나눠 각 단계의 실행 시간을 겹치게 만드는 방식을 **pipelining**이라고 합니다. 이때 둘 사이에서 재료를 주고받는 작업대가 컴퓨터에서는 Queue(버퍼)에 해당합니다.

![Producer와 Consumer 사이의 Queue](/images/cpu-gpu-overlap-1/producer-consumer-basic.png)

### 주의할 점

큰 개념은 이와 같지만, 실제로 구현할 때는 몇 가지 주의해야 할 점이 있습니다.

- **작업대가 넘치는 경우 (Overflow)**

  ![작업대가 넘치는 경우](/images/cpu-gpu-overlap-1/producer-consumer-overflow.png)

  조수(Producer)가 셰프(Consumer)보다 훨씬 빠르면 작업대에 재료가 계속 쌓입니다. 요리하는 입장에서는 오히려 방해가 되고, 심하면 작업대가 재료로 가득 차 주방이 마비됩니다. 컴퓨터에서는 Queue가 메모리를 계속 차지하다가 결국 메모리가 부족해지는 상황입니다. 그래서 보통 작업대의 크기를 정해두고, 꽉 차면 조수가 잠시 손을 멈추고 자리가 날 때까지 기다리게 합니다.
- **셰프가 작업대를 계속 들여다보는 경우 (Busy waiting)**

  ![셰프가 작업대를 계속 들여다보는 경우](/images/cpu-gpu-overlap-1/busy-waiting.png)

  셰프가 재료가 왔는지 확인하려고 수시로 작업대를 들여다본다면, 정작 다른 일을 할 시간을 낭비하게 됩니다. 컴퓨터에서도 Consumer가 데이터가 있는지 반복해서 확인(polling)하면, 실제로는 아무 일도 하지 않으면서 CPU 자원만 소모합니다.

  ![재료가 올라오면 알려주는 작업대](/images/cpu-gpu-overlap-1/alert.png)

  반면 똑똑한 작업대라면 재료가 올라왔을 때 셰프에게 "재료 준비됐어요"라고 알려줄 수 있습니다. 셰프는 그때까지 쉬고 있다가 알림을 받으면 바로 재료를 가져가면 되니 낭비가 없습니다.
- **서로가 서로를 기다리는 경우 (Deadlock)**

  ![서로가 서로를 기다리는 경우](/images/cpu-gpu-overlap-1/deadlock.png)

  작업대는 한 번에 한 사람만 써야 한다는 규칙이 있고, 작업대를 쓰려면 하나뿐인 칼(Lock)을 쥐어야 한다고 가정해 보겠습니다. 조수는 칼을 쥔 채로 작업대에 빈자리가 나기를 기다리고 있습니다. 그런데 셰프는 재료를 가져가려면 그 칼이 필요해서 조수가 칼을 내려놓기만 기다립니다. 셰프가 재료를 가져가야 빈자리가 생기는데, 셰프는 칼이 없어 재료를 가져갈 수 없으니 둘 다 영원히 멈춰버립니다. 이처럼 서로가 상대방을 기다리면서 아무도 진행하지 못하는 상황을 Deadlock이라고 합니다.
- **같은 재료를 중복 처리하는 경우 (Race condition)**

  ![같은 재료를 중복 처리하는 경우](/images/cpu-gpu-overlap-1/race-condition.png)

  셰프가 여러 명이라면, 두 셰프가 동시에 작업대의 같은 재료를 보고 각자 가져가서 요리를 시작할 수 있습니다. 컴퓨터에서는 작업대의 재료가 메모리에 존재합니다. 그래서 "재료가 있는지 확인하는 동작"과 "재료를 가져가는 동작" 사이의 짧은 틈에 다른 Consumer가 끼어들면, 같은 데이터를 두 번 처리하거나 내가 처리했다고 생각한 데이터를 이미 다른 Consumer가 처리하는 상황이 생깁니다. 조수가 여러 명일 때도 마찬가지로, 같은 자리에 동시에 재료를 올리려다 서로 덮어쓸 수 있습니다. 따라서 확인하고 가져가는(또는 올리는) 동작은 한 번에(atomic) 이루어져야 합니다.

작업은 보통 먼저 들어온 순서대로 처리되므로, 작업대(Queue)는 특별한 이유가 없다면 FIFO(First In, First Out) 구조로 구현합니다.

이제 Producer-Consumer pattern을 코드로 옮기기 전에, 각 구성 요소가 갖춰야 할 특징을 먼저 정리해 보겠습니다.

- **Producer**
  - Consumer와 독립적으로 작업(task)을 처리해야 한다.
  - 전체 작업은 Producer부터 시작한다.
  - 메모리를 보호하기 위해 Queue가 가득 차면 대기해야 한다.
- **Consumer**
  - Producer와 독립적으로 작업(task)을 처리해야 한다.
  - Producer가 만든 산출물을 받아서 처리해야 한다.
- **작업대(Queue)**
  - Multi Thread나 Multi Process 환경에서 사용하려면 Lock 기능이 필요하다. (지금은 생략)
  - 작업이 끝났는지 확인할 수 있도록 명확한 종료 신호(stop signal)가 있어야 한다.

이 특징들을 Python으로 가장 단순하게 옮기면 다음과 같습니다.

```py
# FIFO 자료구조를 이용한 Producer-Consumer pattern
# 문제점: Producer가 생산하는 동안 Consumer는 대기하는 구조

from collections import deque
from time import sleep, perf_counter

PRODUCING_DELAY = 0.1
CONSUMING_DELAY = 0.05


def produce(q: deque, items: list[str]):
    for item in items:
        print(f"Producing {item}...")
        sleep(PRODUCING_DELAY)
        q.append(item)


def consume(q: deque):
    while q:
        item = q.popleft()
        print(f"Consuming {item}...")
        sleep(CONSUMING_DELAY)


def main():
    num_tasks = 10
    items = [f"item-{i}" for i in range(num_tasks)]

    q = deque()

    # --- 시간 측정 시작 ---
    start_time = perf_counter()

    produce(q, items)
    consume(q)

    end_time = perf_counter()

    print("Task done")
    print(f"Total time: {end_time - start_time:.2f} seconds")


main()
```

실행 결과:

```bash
Producing item-0...
...
Producing item-9...
Consuming item-0...
...
Consuming item-9...
Task done
Total time: 1.50 seconds
```

얼핏 보면 Producer와 Consumer가 각자 독립적으로 일하는 것처럼 보입니다. 하지만 실제로는 Producer가 item-9까지 모든 작업을 마칠 때까지 Consumer는 아무것도 하지 못하고 기다립니다. 그래서 전체 시간은 생산 시간(0.1초 × 10개)과 소비 시간(0.05초 × 10개)을 그대로 더한 1.5초가 됩니다. 앞의 주방 예시로 치면 혼자 일하는 셰프와 다를 바 없는 상황입니다.

주방 예시처럼 Producer와 Consumer가 실제로 각자 작업을 수행하게 하려면, 같은 PC에서 실행한다고 가정할 때 Multi Process 또는 Multi Thread를 이용해야 합니다.

## Python에서 작업을 나누는 방법

Python에서는 표준 라이브러리인 `threading`과 `multiprocessing`으로 작업을 여러 Thread나 Process에 나눌 수 있습니다. 두 모듈은 사용법이 거의 같습니다.

1. **생성:** 실행할 함수(`target`)와 그 함수에 넘길 인자(`args`)를 지정해 Thread 또는 Process 객체를 만듭니다.
2. **시작(`start()`):** 지정한 함수가 별도의 Thread 또는 Process에서 실행되기 시작합니다. `start()`를 호출한 쪽은 함수가 끝날 때까지 기다리지 않고 바로 다음 코드로 넘어갑니다.
3. **대기(`join()`):** 해당 Thread 또는 Process의 작업이 끝날 때까지 기다립니다.

핵심은 2번입니다. 일반 함수 호출은 함수가 끝나야 다음 줄로 넘어가지만, `start()`는 함수를 실행시켜 놓고 곧바로 다음 줄로 넘어갑니다. 그래서 여러 작업을 동시에 진행시킬 수 있습니다. 실제로 차이가 있는지 확인해 보겠습니다.

### 순차 실행 vs Thread 실행

```py
import threading
from time import sleep, perf_counter


def work(name: str):
    for i in range(3):
        print(f"{name}: step {i}")
        sleep(0.5)  # 0.5초 걸리는 작업이라고 가정


if __name__ == "__main__":
    # 1. 순차 실행: A가 끝나야 B가 시작됨
    start = perf_counter()
    work("A")
    work("B")
    print(f"순차 실행: {perf_counter() - start:.2f}초\n")

    # 2. Thread 실행: A와 B가 동시에 진행됨
    start = perf_counter()
    thread_a = threading.Thread(target=work, args=("A",))
    thread_b = threading.Thread(target=work, args=("B",))

    thread_a.start()  # A 시작 후 기다리지 않고 바로 다음 줄로
    thread_b.start()  # B 시작

    thread_a.join()   # A가 끝날 때까지 대기
    thread_b.join()   # B가 끝날 때까지 대기
    print(f"Thread 실행: {perf_counter() - start:.2f}초")
```

실행 결과:

```bash
A: step 0
A: step 1
A: step 2
B: step 0
B: step 1
B: step 2
순차 실행: 3.00초

A: step 0
B: step 0
A: step 1
B: step 1
A: step 2
B: step 2
Thread 실행: 1.50초
```

순차 실행에서는 A의 작업이 모두 끝난 뒤에야 B가 시작됩니다. 반면 Thread 실행에서는 A와 B의 출력이 번갈아 나타납니다. 두 작업이 서로를 기다리지 않고 각자 진행되었다는 뜻입니다. 그 결과 전체 시간도 절반으로 줄었습니다. 앞의 주방 예시로 치면, 셰프 혼자 재료 손질과 요리를 번갈아 하던 상황이 조수와 동시에 일하는 상황으로 바뀐 것입니다.

`threading.Thread`를 `multiprocessing.Process`로 바꿔도 같은 결과를 얻을 수 있습니다.

### Thread와 Process의 차이: 메모리 공유

동시에 실행된다는 점은 같지만, 앞에서 설명한 메모리 공유 여부의 차이는 코드에서도 그대로 드러납니다.

```py
import threading
import multiprocessing

results = []


def append_name(name: str):
    results.append(name)


if __name__ == "__main__":
    t = threading.Thread(target=append_name, args=("thread",))
    t.start()
    t.join()

    p = multiprocessing.Process(target=append_name, args=("process",))
    p.start()
    p.join()

    print(results)  # ['thread']
```

두 방식 모두 `results`에 값을 추가했지만, 결과에는 `'thread'`만 남아 있습니다.

- **Thread:** 메인 프로그램과 같은 Process 안에서 실행되므로 같은 메모리를 공유합니다. Thread가 추가한 값이 `results`에 그대로 남습니다.
- **Process:** 별도의 메모리 공간에서 실행됩니다. 자기 쪽에 있는 `results`의 복사본에 값을 추가했을 뿐이라, 메인 프로그램의 `results`에는 아무 변화가 없습니다.

`multiprocessing`을 사용할 때는 실행 코드를 반드시 `if __name__ == "__main__":` 아래에 작성해야 합니다. 운영체제에 따라(Windows, macOS의 기본 방식인 spawn) 새 Process가 코드 파일을 처음부터 다시 불러오는데, 이 조건이 없으면 Process 생성 코드가 반복 실행되어 에러가 발생합니다.

이제 Thread를 이용해 Producer와 Consumer를 실제로 분리해 보겠습니다.

## Multi Thread로 구현하기

이번에는 앞의 코드를 Multi Thread로 바꿔서, Producer와 Consumer가 각자의 Thread에서 동시에 일하도록 만들어 보겠습니다. 같은 Process 안의 Thread끼리는 메모리를 공유하므로, 하나의 `deque`를 작업대로 함께 사용할 수 있습니다.

달라진 점은 크게 세 가지입니다.

- Producer와 Consumer를 각각 별도의 Thread로 실행합니다.
- Consumer를 2개 띄웠습니다. Consumer가 여러 명일 때 생기는 문제를 보여주기 위해서입니다.
- 종료 신호(`STOP`)를 Consumer 수만큼 Queue 마지막에 넣었습니다. Thread 환경에서는 Consumer가 Producer보다 먼저 시작해서 빈 Queue를 볼 수 있습니다. 그래서 이전처럼 "Queue가 비면 종료"하는 방식(`while q:`)은 쓸 수 없고, `STOP`을 꺼냈을 때만 종료하도록 바꿨습니다.

```py
# Multi Thread를 이용한 Producer-Consumer pattern
# 문제점:
#   1. Race condition: 
#      Queue가 비어 있는지 확인하는 시점과 원소를 꺼내는 시점 사이에
#      다른 Thread가 끼어들어 원소를 먼저 가져갈 수 있음 (Consumer 2개로 재현)
#   2. Busy waiting: 
#      Consumer가 while 문에서 Queue에 원소가 들어왔는지 
#      계속 확인하므로 자원이 낭비됨

import threading
from collections import deque
from time import sleep, perf_counter

STOP = "STOP"
PRODUCING_DELAY = 0.1
CONSUMING_DELAY = 0.05
# Race condition을 재현하기 위한 의도적 지연
INTENDED_DELAY = 0.01         
# Queue가 비어 있을 때 대기 시간
QUEUE_WAITING_DELAY = 0.0001  

errors = []


def produce(q: deque, items: list[str]):
    for item in items:
        print(f"Producing {item}...")
        sleep(PRODUCING_DELAY)
        q.append(item)


def consume(q: deque):
    while True:
        if not q:
            # Queue가 비어 있으면 잠시 대기 후 다시 확인
            sleep(QUEUE_WAITING_DELAY)  
            continue

        # 의도적인 지연으로 Race condition 재현
        # - sleep 동안 다른 Thread가 실행되면서 Queue의 원소를 먼저 꺼내갈 수 있음
        # - Producing 시간을 Consuming 시간보다 길게 두어,
        #   Queue에 원소가 1개만 있는 상황이 자주 생기도록 함
        sleep(INTENDED_DELAY)
        try:
            item = q.popleft()
        except IndexError as e:
            errors.append(e)
            continue

        if item == STOP:
            break

        sleep(CONSUMING_DELAY)
        print(f"Consuming {item}...")


if __name__ == "__main__":
    num_tasks = 10
    num_consumers = 2
    q = deque()
    items = [f"item-{i}" for i in range(num_tasks)]

    # 마지막에 Consumer 수만큼 STOP 신호를 넣어 각 Consumer Thread가 종료되도록 함
    items += [STOP for _ in range(num_consumers)]

    producer = threading.Thread(target=produce, args=(q, items))
    consumers = [
        threading.Thread(target=consume, args=(q,))
        for _ in range(num_consumers)
    ]

    # --- 시간 측정 시작 ---
    start_time = perf_counter()

    producer.start()
    for consumer in consumers:
        consumer.start()

    producer.join()
    for consumer in consumers:
        consumer.join()

    # --- 시간 측정 종료 ---
    end_time = perf_counter()

    print("Task done")
    print(f"Total time: {end_time - start_time:.2f} seconds")
    print(f"Errors: {len(errors)}")
```

실행 결과:

```bash
...
Producing item-9...
Consuming item-8...
Producing STOP...
Consuming item-9...
Producing STOP...
Task done
Total time: 1.21 seconds
Errors: 11
```

이번에는 `STOP` 2개까지 Producer가 생산하므로, 순차 실행이었다면 생산 시간(0.1초 × 12개)과 소비 시간(0.05초 × 10개)을 더한 1.7초가 걸렸을 것입니다. 그런데 실제 전체 시간(1.21초)은 생산 시간(1.2초)과 거의 같습니다. 출력에서도 `Producing item-9...` 뒤에 `Consuming item-8...`이 나오듯, Producer가 다음 item을 만드는 동안 Consumer가 이전 item을 소비합니다. 소비 시간 0.5초가 생산 시간 뒤에 숨어 버린 것입니다. 주방 예시처럼 두 작업이 겹쳐서 진행되기 시작한 것이죠.

하지만 이 코드에는 앞에서 이야기한 주의할 점 중 두 가지가 그대로 드러납니다.

### 1. Race condition

`Errors: 11`은 Consumer가 원소를 꺼내려 했는데 Queue가 이미 비어 있었던 횟수입니다.

Producer가 Consumer보다 느리기 때문에 Queue에는 원소가 1개만 있는 경우가 대부분입니다. 이때 두 Consumer가 거의 동시에 `if not q:`로 확인하면, 둘 다 "원소가 있다"고 판단합니다. 그런데 실제로 원소를 꺼낼 수 있는 건 먼저 `popleft()`를 실행한 한쪽뿐이고, 나머지 한쪽은 빈 Queue에서 꺼내려다 `IndexError`가 발생합니다. 두 셰프가 동시에 작업대의 같은 재료를 보고 손을 뻗었는데, 한 명은 빈손으로 돌아가는 상황입니다.

여기서는 문제를 잘 보이게 하려고 `INTENDED_DELAY`로 "확인"과 "꺼내기" 사이의 틈을 일부러 벌렸습니다. 이 지연이 없어도 틈 자체는 존재합니다. 틈이 아주 짧아서 에러가 가끔씩만 발생할 뿐입니다. 언제 터질지 모르는 에러는 재현과 디버깅이 어려워서 오히려 더 위험합니다.

### 2. Busy waiting

Consumer는 Queue가 비어 있으면 `QUEUE_WAITING_DELAY`(0.0001초)만큼 쉬었다가 다시 확인하는 일을 계속 반복합니다. 셰프가 1만 분의 1초마다 작업대를 들여다보는 셈입니다. 실제로 처리하는 일은 없는데 CPU는 계속 확인 작업에 쓰입니다.

대기 시간을 늘리면 낭비는 줄지만, 재료가 올라와도 늦게 알아차리게 됩니다. 반대로 줄이면 반응은 빨라지지만 낭비가 커집니다. 결국 "재료가 올라오면 작업대가 알려주는" 방식이 필요합니다.

> 참고로 Producer-Consumer pattern은 Multi Process로도 구현할 수 있습니다. 다만 앞에서 설명했듯 Process끼리는 메모리를 공유하지 않기 때문에, 작업대(Queue)를 함께 쓰려면 IPC(Inter-Process Communication)를 통해 데이터를 주고받아야 합니다. (`multiprocessing.Queue`가 이 역할을 합니다.) 이 과정에서 데이터를 복사하고 전달하는 비용이 추가로 발생합니다. 일반적으로 파일 읽기처럼 I/O 대기가 많은 작업은 Thread, 이미지 전처리처럼 CPU 연산이 많은 작업은 Process가 유리하므로, 처리할 데이터의 크기와 작업의 특성에 맞게 선택해야 합니다.

## Thread-safe하게 구현하기

앞의 Multi Thread 코드에는 Race condition과 Busy waiting이라는 두 가지 문제가 있었습니다. 먼저 Race condition은 **Lock**으로 해결할 수 있습니다. Lock은 앞에서 비유한 "하나뿐인 칼"처럼, Lock을 쥔 Thread만 특정 코드 구간에 들어갈 수 있게 만드는 장치입니다.

```py
lock = threading.Lock()


def consume(q: deque):
    while True:
        with lock:  # Lock을 쥔 Thread 하나만 이 구간에 들어올 수 있음
            item = q.popleft() if q else None

        if item is None:
            sleep(QUEUE_WAITING_DELAY)  # 여전히 계속 확인해야 함
            continue
        ...
```

"확인"과 "꺼내기"를 Lock 안에서 한 번에 처리하므로, 두 Consumer가 같은 원소를 두고 다투는 일은 사라집니다. 하지만 Queue가 비어 있으면 여전히 반복해서 확인해야 하므로 Busy waiting은 그대로 남아 있습니다. 이를 해결하려면 "원소가 들어오면 기다리는 Thread를 깨워주는" 알림 장치(Condition)가 추가로 필요합니다. Queue 크기 제한까지 직접 구현하려면 코드는 더 복잡해지고, Lock을 잘못 다루면 Deadlock이 생길 위험도 커집니다.

다행히 Python 표준 라이브러리의 `queue.Queue`가 이 기능들을 이미 갖추고 있습니다. 앞에서 이야기한 "똑똑한 작업대"가 바로 `queue.Queue`입니다.

| 주의할 점 | `queue.Queue`의 해결 방식 |
| --- | --- |
| Race condition | `put()`, `get()` 내부에서 Lock을 사용해 한 번에 하나의 Thread만 Queue를 수정 |
| Busy waiting | `get()`은 Queue가 비어 있으면 원소가 들어올 때까지 잠든 채로 대기하고, 원소가 들어오면 알림을 받아 깨어남 |
| Overflow | `maxsize`를 지정하면, `put()`은 Queue가 가득 찼을 때 빈자리가 날 때까지 대기 |
| Deadlock | 대기하는 동안 내부 Lock을 놓아주므로, 다른 Thread가 Queue를 사용할 수 있음 |

이제 `queue.Queue`로 바꿔서 구현해 보겠습니다. 앞의 코드와 비교할 수 있도록 Consumer는 그대로 2개를 사용했습니다.

```py
# queue.Queue를 이용한 Thread-safe Producer-Consumer pattern

import threading
import queue
from time import sleep, perf_counter

STOP = "STOP"
PRODUCING_DELAY = 0.1
CONSUMING_DELAY = 0.05


def produce(q: queue.Queue, items: list[str]):
    for item in items:
        print(f"Producing {item}...")
        sleep(PRODUCING_DELAY)
        q.put(item)  # Queue가 가득 차 있으면 빈자리가 날 때까지 대기


def consume(q: queue.Queue, name: str):
    while True:
        item = q.get()  # Queue가 비어 있으면 원소가 들어올 때까지 대기
        if item == STOP:
            break

        print(f"[{name}] Consuming {item}...")
        sleep(CONSUMING_DELAY)


if __name__ == "__main__":
    num_tasks = 10
    num_consumers = 2
    q_size = 5

    q = queue.Queue(maxsize=q_size)
    items = [f"item-{i}" for i in range(num_tasks)]

    producer = threading.Thread(target=produce, args=(q, items))
    consumers = [
        threading.Thread(target=consume, args=(q, f"Consumer-{i}"))
        for i in range(1, num_consumers + 1)
    ]

    # --- 시간 측정 시작 ---
    start_time = perf_counter()

    producer.start()
    for consumer in consumers:
        consumer.start()

    producer.join()  # Producer가 모든 item을 넣을 때까지 대기

    # Consumer 수만큼 종료 신호 전달
    for _ in range(num_consumers):
        q.put(STOP)

    for consumer in consumers:
        consumer.join()

    # --- 시간 측정 종료 ---
    end_time = perf_counter()

    print("Task done")
    print(f"Total time: {end_time - start_time:.2f} seconds")
```

실행 결과:

```bash
...
Producing item-9...
[Consumer-2] Consuming item-8...
[Consumer-1] Consuming item-9...
Task done
Total time: 1.05 seconds
```

앞의 코드와 비교하면 다음과 같은 점이 달라졌습니다.

- **에러 처리 코드가 사라졌습니다.** `get()`은 원소를 확인하고 꺼내는 동작을 한 번에 처리하므로, 빈 Queue에서 꺼내다 `IndexError`가 나는 일이 없습니다. 어떤 Consumer가 어떤 item을 가져갈지는 실행할 때마다 달라지지만, 같은 item을 두 번 처리하거나 놓치는 일은 없습니다.
- **대기 코드가 사라졌습니다.** `if not q: sleep(...)` 같은 확인 반복문 없이 `q.get()` 한 줄이면 됩니다. Queue가 비어 있는 동안 Consumer는 CPU를 쓰지 않고 잠들어 있습니다.
- **종료 신호를 메인 Thread에서 보냅니다.** Producer가 모든 item을 넣은 뒤(`producer.join()`) Consumer 수만큼 `STOP`을 넣습니다. Queue는 FIFO이므로 `STOP`은 항상 실제 item들보다 뒤에 꺼내집니다. 따라서 Consumer는 남은 item을 모두 처리한 뒤에 종료됩니다. Producer는 Consumer가 몇 개인지 몰라도 되므로 역할 분리도 더 명확해집니다.

전체 시간은 Producer의 생산 시간(0.1초 × 10개)에 마지막 item의 소비 시간(0.05초)을 더한 약 1.05초입니다.

### 세 방식 비교

세 코드 모두 생산 시간(`PRODUCING_DELAY = 0.1`)과 소비 시간(`CONSUMING_DELAY = 0.05`)이 같고, 처리하는 item도 10개로 같습니다. 달라진 것은 생산과 소비를 어떻게 나눴는지뿐입니다.

| 방식 | 전체 시간 | 계산 | 문제점 |
| --- | --- | --- | --- |
| 순차 처리 (`deque`) | 1.50초 | 생산 1.0초 + 소비 0.5초 | 생산과 소비가 겹치지 않음 |
| Multi Thread (`deque`) | 1.21초 | 생산 1.2초 (`STOP` 2개 포함) | Race condition(`Errors: 11`), Busy waiting |
| Thread-safe (`queue.Queue`) | 1.05초 | 생산 1.0초 + 마지막 item 소비 0.05초 | 없음 |

Multi Thread와 Thread-safe 모두 소비 시간이 생산 시간 뒤에 숨는다는 점은 같습니다. 두 방식의 0.16초 차이는 주로 종료 신호에서 나옵니다. Multi Thread 코드는 Producer가 `STOP` 2개도 item처럼 0.1초씩 들여 생산하고, Thread-safe 코드는 메인 Thread가 `STOP`을 기다림 없이 바로 넣습니다. 결국 처음의 순차 처리(1.50초)와 비교하면, 생산과 소비를 겹친 만큼 소비 시간 0.5초 중 0.45초가 사라졌고, `queue.Queue` 덕분에 에러와 CPU 낭비 없이 이를 얻었습니다.

## 마무리

이번 글에서는 데이터를 준비하는 Producer와 소비하는 Consumer를 분리하고, 그 사이를 `queue.Queue`라는 똑똑한 작업대로 연결해 두 작업을 겹쳐 실행했습니다. 덕분에 전체 시간이 (생산 시간 + 소비 시간)에서 사실상 생산 시간으로 줄었습니다.

AI 파이프라인에서는 이 구조가 그대로 CPU와 GPU의 관계가 됩니다. CPU가 데이터를 읽고 전처리하는 동안 GPU는 이전 batch로 추론을 하는 식입니다. 다만 GPU는 Python Thread와는 다른 방식으로 일을 받습니다. [다음 글](/post/2026-12-09-cpu-gpu-overlap-2)에서는 CPU가 GPU에 일을 맡기는 대기열인 CUDA Stream과 Event를 살펴보고, 데이터 전송을 GPU 연산과 겹쳐 처리 시간을 줄여 보겠습니다.
