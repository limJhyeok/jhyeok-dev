---
title: "GPU 최적화: CPU-GPU Overlap II"
date: 2026-12-09
category: ai
summary: CPU가 GPU를 기다리지 않고 일하게 만드는 CUDA Stream과 Event의 동작 원리를 살펴봅니다. 이어서 Pinned Memory와 non_blocking 복사로 데이터 전송을 GPU 연산과 겹쳐 처리 시간을 239 ms에서 158 ms로 줄인 실험을 프로파일러로 분석합니다
tags: ["CUDA", "PyTorch", "GPU", "Stream", "Profiling"]
series: CPU-GPU overlap
series_repo: https://github.com/limJhyeok/vopt-learning
series_order: 2
---

<div style="border:1px solid var(--light-border); border-radius:10px; padding:16px; margin-bottom:2rem;">
  <strong>🔗 vopt-learning</strong> · 실습 노트북<br/>
  CUDA Stream·Event와 Pageable/Pinned Memory 전송을 비교한 실험 코드가 들어 있습니다.<br/>
  <a href="https://github.com/limJhyeok/vopt-learning/blob/main/notebooks/host-device-overlap/02_cpu_gpu_overlap.ipynb" target="_blank" rel="noopener noreferrer">GitHub에서 보기</a> · <a href="https://colab.research.google.com/github/limJhyeok/vopt-learning/blob/main/notebooks/host-device-overlap/02_cpu_gpu_overlap.ipynb" target="_blank" rel="noopener noreferrer">Colab에서 열기</a>
</div>

CPU와 GPU는 서로 독립적으로 돌아가는 연산 장치입니다. 그래서 일을 나눠 맡기면 두 장치가 **동시에** 일하게 만들 수 있습니다. 예를 들어 GPU가 AI 모델 추론을 하는 동안, CPU는 직전 추론 결과를 저장하거나 DB와 통신하는 식입니다.

이게 어떻게 가능한지 이해하려면 먼저 **Stream**을 알아야 합니다.

## Stream: CPU가 GPU에 일을 맡기는 대기열

프로그램은 기본적으로 CPU에서 실행됩니다. GPU에 시킬 일이 생기면 CPU는 그 일을 직접 기다리며 처리하는 대신, **Stream**이라는 대기열에 명령을 넣어 둡니다.

Stream은 FIFO(First-In, First-Out) 큐처럼 동작합니다. 같은 Stream에 들어간 명령은 **넣은 순서대로** 실행됩니다.

> **정확히 말하면:** Stream은 "이 순서대로 실행하라"는 논리적인 작업 순서이고, 실제로 명령이 GPU에 전달되는 경로는 드라이버가 관리하는 명령 버퍼입니다. 하지만 "순서가 보장되는 큐"로 생각해도 동작을 이해하는 데는 문제가 없습니다.

CPU가 Stream에 작업 `A`, `B`, `C`를 차례로 넣는다고 해 봅시다.

1. **A 등록:** CPU가 Stream에 `A`를 넣습니다. (`Stream: [A]`)
2. **CPU는 바로 다음 코드로:** CPU는 `A`를 넣자마자 다음 줄로 넘어갑니다. GPU가 `A`를 시작했는지, 끝냈는지는 기다리지 않습니다. GPU는 준비되는 대로 Stream에서 `A`를 꺼내 실행합니다. (`Stream: []`, GPU에서 `A` 실행 중)
3. **B, C 등록:** GPU가 `A`를 처리하는 동안 CPU는 다른 코드를 실행하다가 `B`와 `C`를 넣습니다. (`Stream: [B, C]`)
4. **B, C 순차 실행:** GPU는 `A`를 마치면 `B`, 이어서 `C`를 꺼내 처리합니다.

GPU 연산에 필요한 데이터는 **미리 GPU 메모리(VRAM)에 올라가 있어야 합니다.** CPU 메모리(RAM)에 있는 데이터를 쓰려면 "RAM → VRAM 복사"라는 명령을 먼저 Stream에 넣어야 하고, 이 복사도 `A`, `B`, `C`와 똑같이 Stream의 순서를 따르는 하나의 작업입니다. PyTorch에서 `tensor.to("cuda")`가 바로 이 복사 명령입니다.

핵심은 다음과 같습니다.
**CPU는 Stream에 일을 올려 두기만 하고, GPU가 그 일을 순서대로 처리하는 동안 다른 일(DB 기록, 다음 요청 수신, 다음 입력 준비 등)을 계속할 수 있습니다.**

> **주의: CPU가 GPU를 기다리게 되는 코드**
> CPU가 GPU의 **결과값**을 알아야 하는 순간에는 기다릴 수밖에 없습니다. `tensor.item()`, `tensor.cpu()`, `tensor.tolist()`, `print(tensor)`, GPU 텐서 값으로 분기하는 `if` 등은 GPU가 그 값을 다 계산할 때까지 CPU를 멈춰 세웁니다.

## Event: GPU 타임라인에 찍는 마커

CPU와 GPU가 따로 도는 상황을 더 자세히 이해하기 위해, CPU와 GPU의 작업 시간을 측정하는 예를 살펴보겠습니다.
일반적인 시각 측정 함수인 `time.perf_counter()`로 시각을 측정하면 **CPU가 명령을 Stream에 넣는 데 걸린 시간**만 측정할 수도 있습니다.
왜냐하면 GPU가 실제로 해당 일을 끝냈는지와는 무관하게 CPU는 이미 다음 줄에 도달하기 때문입니다.

이때 필요한 것이 **Event**입니다.
Event는 GPU 실행 흐름의 특정 위치에 찍는 **타임라인 마커**입니다.
`event.record()`를 호출하면 Event가 현재 Stream에 하나의 명령으로 들어가고, GPU가 그 위치까지 와서 앞선 작업을 모두 마치면 그 시점이 기록됩니다.
`enable_timing=True`로 만든 Event 두 개가 있으면 `elapsed_time()`으로 그 사이의 시간을 GPU 시계 기준으로 측정할 수 있습니다.

아래 `timed_gpu_run` 데코레이터에서 `fn`이 Stream에 `A`, `B`, `C`를 차례로 넣는다고 하고, 동작 순서를 따라가 보겠습니다.

```py
import time
from functools import wraps

import torch


def timed_gpu_run(fn):
    """Wall 시간과 CUDA Event 기준 GPU 구간 시간을 측정해 (결과, 타이밍)을 반환합니다."""

    @wraps(fn)
    def wrapper(*args, **kwargs):
        start_ev = torch.cuda.Event(enable_timing=True)
        end_ev = torch.cuda.Event(enable_timing=True)

        torch.cuda.synchronize()
        t0 = time.perf_counter()
        start_ev.record()

        result = fn(*args, **kwargs)

        end_ev.record()
        torch.cuda.synchronize()
        t1 = time.perf_counter()

        timing = {
            "wall_ms": (t1 - t0) * 1000,
            "gpu_ms": start_ev.elapsed_time(end_ev),
        }
        return result, timing

    return wrapper
```

### 단계별 실행 흐름

1. **이전 작업 비우기 (`torch.cuda.synchronize()`):**
   Stream에 이전 작업이 남아 있으면 측정 구간에 섞여 들어옵니다. `synchronize()`는 GPU가 지금까지 받은 작업을 모두 끝낼 때까지 CPU를 기다리게 하므로, Stream이 빈 상태에서 GPU 시간 측정을 시작할 수 있습니다.
2. **시작 시각 기록 (`t0`, `start_ev.record()`):**
   CPU 시각 `t0`를 기록하고 바로 `start_ev`를 Stream에 넣습니다. (`Stream: [start_ev]`) GPU는 놀고 있던 상태라 `start_ev`를 곧바로 처리하므로, `t0`와 `start_ev`는 거의 같은 순간을 가리킵니다.
3. **`fn` 실행 (`A`, `B`, `C` 등록):**
   CPU가 `fn`을 실행하면서 `A`, `B`, `C`를 차례로 Stream에 넣습니다. GPU는 `start_ev` 다음부터 `A`, `B`, `C`를 순서대로 실행합니다.
4. **종료 마커 (`end_ev.record()`):**
   `fn`이 반환되면 `end_ev`를 Stream 끝에 넣습니다. GPU가 `C`까지 마치고 `end_ev`에 도달하는 순간 종료 시각이 기록됩니다.
5. **완료 대기 후 종료 시각 기록 (`torch.cuda.synchronize()`, `t1`):**
   `synchronize()`로 GPU가 `end_ev`까지 처리할 때까지 기다린 뒤 `t1`을 기록합니다.

> 위에서 `Stream: [...]`는 넣은 순서를 보여 주기 위한 표기입니다. 실제로는 CPU가 `C`를 넣을 때쯤 GPU가 이미 `start_ev`와 `A`를 꺼내 처리했을 수도 있습니다.

### 두 측정값의 의미

* **`wall_ms` (CPU 시계):** `t0`부터 `t1`까지의 실제 경과 시간입니다. `fn`의 파이썬 코드 실행, 명령 등록, GPU의 `A → B → C` 실행이 **모두 끝날 때까지**의 시간입니다.
* **`gpu_ms` (GPU 시계):** GPU가 `start_ev`를 지난 시점부터 `end_ev`를 지난 시점까지의 시간입니다.

<figure style="margin:1.5rem 0;"><video src="/images/cpu-gpu-overlap-2/cuda-event-timer.mp4" autoplay muted loop playsinline controls preload="metadata" aria-label="CPU와 GPU 두 줄의 타임라인 애니메이션. ① CPU가 torch.cuda.synchronize()로 GPU의 이전 작업이 끝나길 기다린 뒤 t0를 기록한다. ② CPU는 rec(start), 커널 A·B·C, rec(end)를 큐에 넣자마자 다음 줄로 넘어가고, GPU는 이를 순서대로 나중에 실행한다. ③ CPU는 synchronize()에서 GPU가 end를 지날 때까지 기다린 뒤 t1을 기록한다. CPU 시계로 잰 wall_ms = t1 − t0와 GPU 시계로 잰 gpu_ms = start → end가 거의 같은 구간을 덮는다" style="width:100%;margin:0;display:block;"></video><figcaption style="font-size:0.82rem;color:var(--secondary-color);margin-top:0.5rem;line-height:1.6;">CPU는 명령을 큐에 넣고, GPU는 나중에 실행한다. 이 데코레이터에서는 wall_ms ≥ gpu_ms이지만, 그 차이는 양 끝의 짧은 지연뿐이다</figcaption></figure>

여기서 헷갈리기 쉬운 점이 하나 있습니다. **`gpu_ms`는 "GPU가 실제로 연산한 시간"이 아닙니다.** `start_ev`와 `end_ev` 사이의 **GPU 타임라인 경과 시간**이라서, 그 사이에 GPU가 놀았던 시간도 포함됩니다.

예를 들어 `fn` 안에서 `A`를 넣은 뒤 다른 작업이 오래 걸려 `B`를 늦게 넣으면, GPU는 `A`를 끝내고 `B`가 올 때까지 `idle` 상태로 남게 됩니다.
즉, 이 유휴 시간도 `gpu_ms`에 들어갑니다.
`fn`이 마지막 커널을 넣은 뒤 CPU 작업을 더 하다가 반환해도 마찬가지입니다.
`end_ev`가 늦게 들어오니 그만큼 `gpu_ms`가 늘어납니다.

그래서 이 데코레이터에서는 `wall_ms`와 `gpu_ms`가 거의 같게 나옵니다.
둘의 차이는 `t0 → start_ev` 처리, `end_ev` 처리 → `t1`이라는 양 끝의 짧은 지연(보통 수십 µs 이하)뿐입니다. **`wall_ms - gpu_ms`를 CPU 오버헤드로 읽으면 안 됩니다.**

CPU와 GPU 중 어느 쪽이 병목인지 보고 싶다면 이렇게 확인할 수 있습니다.

* **`fn`이 반환되는 시점**을 CPU 시계로 따로 기록합니다. 이 값이 `wall_ms`와 비슷하면 CPU가 명령을 넣는 속도가 병목이고(GPU가 명령을 기다리며 놀고 있음), 훨씬 작으면 GPU가 병목입니다(CPU는 이미 할 일을 다 넣고 기다리는 중).
* 커널별 실제 실행 시간은 `torch.profiler`나 Nsight Systems로 봅니다. 타임라인에서 GPU가 노는 구간도 바로 보입니다.

> **Tip: Stream을 여러 개 두면 GPU를 더 꽉 채워 쓸 수 있을까?**
>
> **Stream은 여러 개 만들 수 있습니다.** 같은 Stream 안의 작업은 순서대로 실행되지만, **서로 다른 Stream의 작업끼리는 순서 보장이 없어서** GPU 자원에 여유가 있으면 동시에 실행될 수 있습니다. GPU는 SM(Streaming Multiprocessor)이라는 연산 유닛을 수십~백여 개 가지고 있어서, 커널 하나가 GPU를 다 채우지 못할 때 다른 Stream의 커널이 남는 SM에서 함께 돌 수 있습니다.
>
> **다만 Stream을 늘린다고 무조건 빨라지지는 않습니다.**
>
> * **동시에 돌 자원이 없으면 효과가 없습니다.** 커널 하나가 이미 SM이나 메모리 대역폭을 거의 다 쓰고 있다면, 다른 Stream의 커널은 결국 기다렸다가 실행됩니다. 여러 Stream을 관리하고 동기화하는 비용만 늘어날 수 있습니다.
> * **메모리 수명을 직접 챙겨야 합니다.** PyTorch의 메모리 할당기는 텐서를 만든 Stream 기준으로 메모리를 재사용합니다. 다른 Stream에서 쓰는 텐서는 `tensor.record_stream()`으로 알려 주지 않으면, 아직 사용 중인 메모리가 재할당되어 덮어써질 수 있습니다. 이런 버그는 데이터 오염, 잘못된 결과, 간헐적인 illegal memory access처럼 재현과 디버깅이 어려운 형태로 나타납니다.
> * **순서와 의존성을 직접 설계해야 합니다.** Stream 사이의 순서는 `stream.wait_event()`, `stream.wait_stream()` 같은 동기화로 직접 맞춰야 합니다. 빠뜨리면 아직 계산되지 않은 값을 읽고, 너무 많이 넣으면 다시 직렬 실행이 되어 버립니다. Stream이 늘수록 코드가 복잡해지고 지연 시간 편차도 커지기 쉽습니다.

## Pageable Memory와 Pinned Memory

앞에서 짚었듯 GPU 연산에 필요한 데이터는 **미리 GPU 메모리(VRAM)에 올라가 있어야 합니다.** 그런데 이 복사 과정에서 한 가지 병목이 생깁니다.

일반적인 CPU 메모리(RAM)는 Pageable Memory(페이지 가능 메모리)입니다. 운영체제(OS)는 메모리를 효율적으로 쓰기 위해 프로그램의 가상 주소를 실제 물리 주소에 연결해 관리합니다. 그리고 필요하면 데이터를 디스크(스왑)로 내리거나 RAM 안에서 물리 위치를 옮길 수 있습니다.

![Pageable Memory의 가상 주소와 물리 위치](/images/cpu-gpu-overlap-2/page-memory-location.png)

문제는 GPU가 데이터를 가져가는 방식에 있습니다. GPU는 DMA 엔진(Copy Engine)을 이용해 CPU를 거치지 않고 RAM의 물리 주소에서 직접 데이터를 읽어 VRAM으로 옮깁니다. 그런데 Pageable Memory는 OS가 언제든 위치를 바꾸거나 디스크로 내릴 수 있습니다. 전송 도중 데이터가 사라지거나 옮겨질 수 있으니, Copy Engine은 이 메모리에 직접 접근할 수 없습니다.

그래서 CUDA 드라이버는 내부적으로 다음 과정을 거칩니다.

1. CPU가 Pageable 메모리의 데이터를 Pinned Memory(Page-locked Memory, 페이지 고정 메모리)로 먼저 복사합니다. Pinned Memory는 OS가 옮기거나 스왑하지 않도록 위치가 고정된 메모리입니다.
2. 위치가 고정된 Pinned Memory에서 GPU의 Copy Engine이 VRAM으로 데이터를 전송합니다.

결국 Pageable → Pinned → VRAM이라는 2단계 복사가 일어납니다. 이 과정에서 생기는 비용은 두 가지입니다.

- 복사가 한 번 더 일어납니다. 첫 번째 복사는 CPU가 직접 수행하므로 CPU 시간도 소모됩니다.
- 전송을 비동기로 처리하기 어렵습니다. CPU가 스테이징 복사를 마칠 때까지 기다려야 하므로, 데이터 전송과 GPU 연산을 겹쳐서 실행할 수 없습니다.

### `pin_memory`와 `non_blocking=True`로 비동기 복사 만들기

이를 해결하기 위해 처음부터 OS가 데이터를 스왑하지 못하게 **Pinned Memory**에 올려 두면 Copy Engine이 물리 주소를 바로 따라가며 CPU를 blocking하지 않고 VRAM으로 옮길 수 있습니다.
PyTorch에서는 `DataLoader(..., pin_memory=True)`를 쓰거나 텐서에 `.pin_memory()`를 호출해 Pinned Memory를 할당할 수 있습니다.

여기에 `.to("cuda", non_blocking=True)`를 함께 쓰면 **CPU를 블로킹하지 않고 비동기 복사**를 요청할 수 있습니다.

```python
# 1. CPU 측에 Pinned Memory 텐서 준비
x_pinned = x_cpu.pin_memory()

# 2. CPU를 멈춰 세우지 않고 GPU 전송 명령을 큐에 등록
x_gpu = x_pinned.to("cuda", non_blocking=True)

# CPU는 복사가 끝날 때까지 기다리지 않고 다음 작업을 바로 진행 가능
y_gpu = model(x_gpu)
```

여기서 핵심은 역할 분리입니다.

* **CPU:** 전송 명령만 넘겨 두고 다음 코드(전처리, 다음 배치 준비, 로깅 등)를 계속 실행합니다.
* **GPU Copy Engine:** Pinned Memory에서 VRAM으로 데이터를 복사합니다.
* **GPU 연산 엔진(SM):** 복사 순서와 Stream 규칙에 맞춰 연산을 이어갑니다.

> **주의: `non_blocking=True`를 썼다고 무조건 비동기로 도는 것은 아닙니다**
> 출발지 텐서가 Pinned Memory가 아니거나, 호스트-디바이스 전송 조건이 맞지 않으면 드라이버가 암묵적으로 동기(blocking) 동작으로 폴백할 수 있습니다. 또한 `x_gpu`를 GPU 커널이 실제로 읽기 전에 CPU 쪽 `x_pinned` 원본을 덮어쓰면 데이터가 꼬일 수 있으므로, 재사용 시점에는 Stream 동기화나 Event로 복사 완료를 확인해야 합니다.

### Pinned Memory를 무작정 많이 쓰면 안 되는 이유

Pinned Memory는 OS가 스왑하거나 재배치할 수 없도록 **물리 RAM을 잠가 두는 메모리**입니다. 따라서 너무 많이 할당하면 시스템 전체가 쓸 수 있는 가용 RAM이 줄어들어 OS 전체 성능이 떨어지거나 메모리 부족(OOM)을 유발할 수 있습니다.

그래서 보통은 **전체를 다 Pin하기보다**, `DataLoader`에서 실제로 GPU로 넘길 배치 크기만큼만 제한적으로 사용하는 편이 안전합니다.

> **어차피 Pinned Memory로 옮기는 건 똑같으니까 결국 같은 거 아닌가요?**
>
> 맞습니다. Pageable → Pinned 복사라는 작업 자체는 어느 쪽이든 똑같이 발생합니다. 차이는 **그 복사를 언제 하느냐**입니다.
>
> - **Pageable Memory를 그대로 쓰면**, GPU로 보내는 순간에 드라이버가 Pinned로 복사합니다. 이 복사가 끝날 때까지 전송을 시작할 수 없으므로 GPU는 기다려야 합니다.
> - **미리 Pinned Memory에 올려두면**, 복사를 GPU가 다른 일을 하는 동안 앞당겨 끝낼 수 있습니다. GPU는 필요한 순간에 바로 가져가기만 하면 됩니다.
>
> 예를 들어 CPU는 다음 배치(데이터)를 준비하고, GPU는 현재 배치(데이터)로 추론하는 상황을 생각해 보겠습니다.
>
> - **Pinned**: GPU가 추론하는 동안 CPU가 다음 배치를 Pinned Memory에 올려둡니다. 추론이 끝나면 GPU는 곧바로 다음 배치를 가져가 추론을 시작합니다.
> - **Pageable**: 추론이 끝난 뒤에야 Pinned로 옮기는 복사가 시작됩니다. 그 시간만큼 GPU는 놀게 됩니다.
>
> 즉, 해야 할 일의 양은 같습니다. 다만 그 일을 GPU 연산과 **겹쳐서 처리할 수 있느냐**에 따라 전체 처리 시간이 달라집니다.

## Pinned Memory를 직접 관리하기: Buffer Pool 패턴

데이터를 Pinned Memory에 올려 CPU와 GPU 작업을 겹치게 하는 방식은 PyTorch의 `DataLoader(pin_memory=True)`로 간단하게 쓸 수 있습니다. 하지만 DataLoader를 쓰지 않는 추론 서버나 직접 만든 파이프라인처럼, 이 흐름을 직접 제어해야 하는 경우도 있습니다.

이때 무작정 `pin_memory()`를 호출하면 두 가지 문제가 생깁니다.

- **Pinned Memory 할당은 느립니다.** 매번 새로 할당하면 할당 비용이 전송 이득을 갉아먹습니다.
- **Pinned Memory는 OS가 스왑할 수 없는 메모리입니다.** 앞에서 살펴봤듯 과도하게 쓰면 시스템 전체의 메모리가 부족해집니다.

그래서 **Pinned Memory를 쓸 수 있는 한도를 미리 정해 두고, 그 안에서 버퍼를 만들어 돌려 쓰는** 방식이 필요합니다. 도서관에 정해진 수의 책만 두고 빌려주고 반납받는 것과 같은 구조입니다.

```py
# 단일 스레드 기준의 단순화한 구현
# 멀티 스레드로 확장해 가속할 수 있다.
import queue
import torch

MAX_BUFFERS = 2  # (shape, dtype)별 최대 pinned 버퍼 수

_pools: dict[tuple, queue.Queue] = {}
_created: dict[tuple, int] = {}

def get_pinned_buffer(shape, dtype=torch.uint8):
    """(shape, dtype)별 pool에서 pinned 버퍼를 하나 빌려온다.
    남은 버퍼가 없으면 MAX_BUFFERS까지 새로 만들고, 상한이면 반납을 기다린다."""
    key = (tuple(shape), dtype)
    pool = _pools.setdefault(key, queue.Queue())

    # 남은 버퍼가 없고 아직 상한 전이면 새로 만든다
    if pool.empty() and _created.get(key, 0) < MAX_BUFFERS:
        _created[key] = _created.get(key, 0) + 1
        pool.put((torch.empty(shape, dtype=dtype, pin_memory=True), None))

    # 상한에 도달했다면 누군가 반납할 때까지 여기서 대기
    buffer, event = pool.get()

    # 이 버퍼로 진행 중이던 이전 복사(H2D)가 끝날 때까지 대기
    if event is not None:
        event.synchronize()

    def release(ev: torch.cuda.Event):
        pool.put((buffer, ev))

    return buffer, release
```

### 구조

`_pools`는 `(shape, dtype)`을 key로, 해당 크기의 버퍼를 담은 `Queue`를 value로 갖는 dict입니다. Queue에는 버퍼와 Event를 묶은 tuple이 들어갑니다.

```
_pools: dict[(shape, dtype), Queue[tuple[Tensor, Optional[Event]]]]
```

- **Tensor**: 실제 Pinned Memory 버퍼입니다. 한 번 만들면 해제하지 않고 계속 재사용합니다.
- **Event**: 이 버퍼로 시작한 GPU 복사가 끝났는지를 알려주는 표시입니다. 처음 만든 버퍼는 아직 복사한 적이 없으므로 `None`입니다.

### 왜 Event가 필요한가

`non_blocking=True`로 복사를 요청하면 CPU는 복사가 끝나기를 기다리지 않고 바로 다음 줄로 넘어갑니다. 이것이 CPU와 GPU 작업을 겹치게 해 주는 핵심입니다.

그런데 이 상태에서 버퍼를 바로 반납하고 다른 데이터를 덮어쓰면, GPU가 아직 읽어가는 중인 데이터가 망가집니다. 그래서 반납할 때 **복사 완료를 알려줄 Event를 함께 넣어 둡니다.** 다음에 이 버퍼를 빌려가는 쪽은 `event.synchronize()`로 이전 복사가 끝났는지 확인한 뒤에 사용합니다.

이렇게 하면 버퍼는 복사가 진행되는 중에도 곧바로 반납되고, 대기는 그 버퍼를 실제로 다시 써야 할 때만 발생합니다.

### 사용 예시

```py
def to_gpu(x_cpu: torch.Tensor) -> torch.Tensor:
    buffer, release = get_pinned_buffer(x_cpu.shape, x_cpu.dtype)

    # CPU: pageable → pinned
    buffer.copy_(x_cpu)
    # GPU: pinned → VRAM (비동기)
    x_gpu = buffer.to("cuda", non_blocking=True)

    ev = torch.cuda.Event()
    # 복사 완료 시점 표시
    ev.record()
    # 버퍼를 Event와 함께 반납
    release(ev)

    return x_gpu
```

`to_gpu()`는 GPU 복사가 끝나기 전에 반환되므로, CPU는 그동안 다음 배치를 준비할 수 있습니다. `MAX_BUFFERS = 2`이면 버퍼 두 개를 번갈아 쓰는 더블 버퍼링이 됩니다. GPU가 하나를 읽어가는 동안 CPU는 다른 하나에 다음 데이터를 채웁니다.

## 실험: Pinned Memory vs Pageable Memory

앞에서 만든 Buffer Pool을 이용해 두 방식의 실행 시간을 비교해 보겠습니다. 실험 시나리오는 다음과 같습니다.

- CPU가 이미지를 디코딩해 RAM(Pageable Memory)에 올려 둡니다.
- 이미지를 배치 단위로 GPU에 보내고, GPU에서 모델 연산을 수행합니다.
- 전송 방식만 바꿔 가며 전체 실행 시간을 측정합니다.

### 실험 코드

```py
from typing import Callable

import numpy as np
import torch

device = torch.device("cuda")

# --- Data ---

# 640장, 3x640x640 이미지
b, c, h, w = 16 * 40, 3, 640, 640
batch_size = 16

def image_decode(b, c, h, w):
    """
    CPU 디코딩을 흉내 낸 함수.
    결과는 Pageable Memory(RAM)에 올라간다.
    """
    rng = np.random.default_rng()
    return rng.integers(0, 256, (b, c, h, w), dtype=np.uint8)

images = image_decode(b, c, h, w)

# --- AI model ---
def model(x: torch.Tensor) -> torch.Tensor:
    return torch.softmax(x, dim=1)

# --- 공통 실행 루프 ---
@timed_gpu_run
def run_inference(
    images,
    batch_size: int,
    transfer_fn: Callable[[np.ndarray, torch.device], torch.Tensor],
    device: torch.device,
):
    last_out = None
    for i in range(0, len(images), batch_size):
        batch = images[i : i + batch_size]
        # CPU → GPU 전송
        data = transfer_fn(batch, device)
        # GPU 연산
        last_out = model(data.float().div_(255.0))
    return last_out

# --- 전송 방식 1: Pinned Memory (Buffer Pool 사용) ---
def transfer_pinned_pool(batch, device: torch.device) -> torch.Tensor:
    buf, release = get_pinned_buffer(batch.shape, torch.uint8)
    # Pageable → Pinned (CPU)
    buf.copy_(torch.from_numpy(batch))
    # Pinned → GPU (비동기)
    data = buf.to(device, non_blocking=True)

    ev = torch.cuda.Event()
    ev.record()
    release(ev)
    return data

# --- 전송 방식 2: Pageable Memory ---
def transfer_pageable(batch, device: torch.device) -> torch.Tensor:
    return torch.from_numpy(batch).to(device, non_blocking=False)  # 동기 복사

# --- 측정 (10회 반복 평균) ---
pinned_wall, pinned_gpu, pageable_wall, pageable_gpu = [], [], [], []

for _ in range(10):
    _, t_pin = run_inference(images, batch_size, transfer_pinned_pool, device)
    _, t_pageable = run_inference(images, batch_size, transfer_pageable, device)

    pinned_wall.append(t_pin["wall_ms"])
    pinned_gpu.append(t_pin["gpu_ms"])
    pageable_wall.append(t_pageable["wall_ms"])
    pageable_gpu.append(t_pageable["gpu_ms"])

print(f"Pinned memory   | Wall 평균: {np.mean(pinned_wall):.2f} ms | GPU 구간: {np.mean(pinned_gpu):.2f} ms")
print(f"Pageable memory | Wall 평균: {np.mean(pageable_wall):.2f} ms | GPU 구간: {np.mean(pageable_gpu):.2f} ms")
```

```
Pinned memory   | Wall 평균: 157.62 ms | GPU 구간: 157.58 ms
Pageable memory | Wall 평균: 239.53 ms | GPU 구간: 239.50 ms
```

### 결과 해석: 실행 시간

- **Wall time**은 CPU 기준으로 함수 시작부터 끝까지 걸린 실제 시간입니다.
- **GPU 구간**은 CUDA Event로 측정한 시간입니다.

두 값이 거의 같은 이유는 측정이 끝날 때 GPU 작업이 모두 끝날 때까지 동기화하기 때문입니다.
따라서 이 실험에서는 둘 다 "640장을 모두 처리하는 데 걸린 전체 시간"으로 읽으면 됩니다.

Pinned Memory 방식은 **239.53 ms → 157.62 ms로 약 34% 짧아졌습니다(약 1.5배).** 두 방식이 하는 일의 양은 같습니다. 차이는 두 가지에서 나옵니다.

1. **작업이 겹칩니다.** `non_blocking=True` 덕분에 CPU는 GPU 전송이 끝나기를 기다리지 않고, 그동안 다음 배치를 Pinned 버퍼에 채웁니다.
2. **전송 자체가 빠릅니다.** Pinned Memory에서는 GPU의 Copy Engine이 데이터를 직접 읽어 가므로, 드라이버가 중간에 스테이징 복사를 할 필요가 없습니다.

### 프로파일러로 내부 들여다보기

실행 시간만으로는 어디서 시간이 쓰였는지 알 수 없습니다. `torch.profiler`로 **Pinned** 방식의 8개 배치를 들여다보겠습니다.

```py
with torch.profiler.profile(
    activities=[
        torch.profiler.ProfilerActivity.CPU,
        torch.profiler.ProfilerActivity.CUDA,
    ],
    record_shapes=True,
) as prof:
    run_inference(images[: batch_size * 8], batch_size, transfer_pinned_pool, device)

print(prof.key_averages().table(sort_by="self_cuda_time_total", row_limit=10))
```

```
-------------------------------------------------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------
                                                   Name    Self CPU %      Self CPU   CPU total %     CPU total  CPU time avg     Self CUDA   Self CUDA %    CUDA total  CUDA time avg    # of Calls
-------------------------------------------------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------
                                            aten::copy_        57.15%      21.990ms        60.08%      23.115ms     963.135us      18.733ms        59.37%      18.733ms     780.546us            24
                         Memcpy HtoD (Pinned -> Device)         0.00%       0.000us         0.00%       0.000us       0.000us      12.799ms        40.56%      12.799ms       1.600ms             8
                                         aten::_softmax         0.40%     155.578us         0.67%     258.533us      32.317us       7.576ms        24.01%       7.576ms     947.000us             8
void at::native::(anonymous namespace)::cunn_Spatial...         0.00%       0.000us         0.00%       0.000us       0.000us       7.576ms        24.01%       7.576ms     947.000us             8
void at::native::unrolled_elementwise_kernel<at::nat...         0.00%       0.000us         0.00%       0.000us       0.000us       5.934ms        18.81%       5.934ms     741.701us             8
                                             aten::div_         0.35%     136.340us         0.57%     219.307us      27.413us       5.244ms        16.62%       5.244ms     655.527us             8
void at::native::vectorized_elementwise_kernel<4, at...         0.00%       0.000us         0.00%       0.000us       0.000us       5.244ms        16.62%       5.244ms     655.527us             8
                                  cudaDeviceSynchronize         9.73%       3.744ms         9.73%       3.744ms       1.248ms       0.000us         0.00%       0.000us       0.000us             3
                                Activity Buffer Request         2.14%     823.010us         2.14%     823.010us     823.010us       0.000us         0.00%       0.000us       0.000us             1
                                  cudaStreamIsCapturing         0.10%      37.350us         0.10%      37.350us       2.075us       0.000us         0.00%       0.000us       0.000us            18
-------------------------------------------------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------
Self CPU time total: 38.475ms
Self CUDA time total: 31.553ms
```

### 결과 해석: 프로파일러 표 읽는 법

**주요 열의 의미**

| 열 | 의미 |
|---|---|
| Self CPU | 해당 연산이 CPU에서 직접 쓴 시간 (하위 호출 제외) |
| CPU total | 하위 호출까지 포함한 CPU 시간 |
| Self CUDA | 해당 연산이 GPU에서 쓴 시간 |
| # of Calls | 호출 횟수 |

이름이 `aten::`으로 시작하는 행은 PyTorch 연산입니다. `void at::native::...` 같은 행은 그 연산이 GPU에서 실제로 실행한 커널입니다. 그래서 `aten::_softmax`와 `cunn_Spatial...` 커널의 CUDA 시간(7.576 ms)이 똑같습니다. 같은 작업을 PyTorch 연산 단위와 GPU 커널 단위로 두 번 보여주는 것입니다.

**1. Pinned 경로로 전송되었는지 확인하기**

`Memcpy HtoD (Pinned -> Device)` 행이 보이면 Copy Engine이 Pinned Memory에서 직접 데이터를 가져갔다는 뜻입니다. Pageable 방식으로 프로파일링하면 이 행이 `Memcpy HtoD (Pageable -> Device)`로 바뀝니다.

배치 하나(16 × 3 × 640 × 640 바이트 ≈ 19.7 MB)를 보내는 데 평균 1.6 ms가 걸렸으므로, 전송 속도는 약 12 GB/s입니다.

**2. `aten::copy_`가 24번 호출된 이유**

배치 8개마다 copy가 세 번씩 일어납니다.

| copy | 어디서 실행되나 | 표에서 보이는 위치 |
|---|---|---|
| `buf.copy_()` — Pageable → Pinned | CPU | `aten::copy_`의 Self CPU 21.99 ms 대부분 |
| `buf.to(device)` — Pinned → GPU | GPU Copy Engine | `Memcpy HtoD` 12.799 ms |
| `data.float()` — uint8 → float32 변환 | GPU 커널 | `unrolled_elementwise_kernel` 5.934 ms |

`aten::copy_`의 Self CUDA 18.733 ms는 12.799 ms(전송) + 5.934 ms(형 변환)를 더한 값입니다.

**3. 시간이 어디에 쓰였나**

GPU 전체 시간 31.6 ms 중 **전송(Memcpy)이 약 40%** 를 차지합니다. 실제 연산인 softmax(24%)와 나눗셈(17%)보다 큽니다. 이 실험의 모델이 아주 가볍기 때문에 데이터 전송이 전체 시간을 좌우하는 것입니다. 실제 모델에서는 연산 비중이 커지므로 개선 폭은 달라집니다. 대신 전송이 연산 뒤에 가려질 여지는 더 커집니다.

CPU 쪽을 보면, CPU 시간의 대부분(57%)도 Pageable → Pinned 복사에 쓰였습니다. 이 부분은 Pinned 방식에서도 피할 수 없는 비용입니다. 앞에서 설명했듯 Pinned 방식이 빠른 이유는 이 비용을 없애서가 아니라 GPU 작업과 겹쳐져서 가려지기 때문입니다.

### 결과 해석: Pageable 방식

같은 코드에서 `transfer_fn`만 `transfer_pageable`로 바꿔 프로파일링한 결과입니다.

```
-------------------------------------------------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------
                                                   Name    Self CPU %      Self CPU   CPU total %     CPU total  CPU time avg     Self CUDA   Self CUDA %    CUDA total  CUDA time avg    # of Calls
-------------------------------------------------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------
                                            aten::copy_         0.49%     267.011us        91.70%      49.677ms       3.105ms      38.580ms        75.08%      38.580ms       2.411ms            16
                       Memcpy HtoD (Pageable -> Device)         0.00%       0.000us         0.00%       0.000us       0.000us      32.666ms        63.57%      32.666ms       4.083ms             8
                                         aten::_softmax         0.26%     139.623us         0.41%     223.869us      27.984us       7.565ms        14.72%       7.565ms     945.656us             8
void at::native::(anonymous namespace)::cunn_Spatial...         0.00%       0.000us         0.00%       0.000us       0.000us       7.565ms        14.72%       7.565ms     945.656us             8
void at::native::unrolled_elementwise_kernel<at::nat...         0.00%       0.000us         0.00%       0.000us       0.000us       5.914ms        11.51%       5.914ms     739.245us             8
                                             aten::div_         0.22%     118.104us         0.35%     189.572us      23.696us       5.242ms        10.20%       5.242ms     655.280us             8
void at::native::vectorized_elementwise_kernel<4, at...         0.00%       0.000us         0.00%       0.000us       0.000us       5.242ms        10.20%       5.242ms     655.280us             8
                                  cudaDeviceSynchronize         4.16%       2.255ms         4.16%       2.255ms     751.764us       0.000us         0.00%       0.000us       0.000us             3
                                Activity Buffer Request         2.30%       1.246ms         2.30%       1.246ms       1.246ms       0.000us         0.00%       0.000us       0.000us             1
                                  cudaStreamIsCapturing         0.10%      52.085us         0.10%      52.085us       5.208us       0.000us         0.00%       0.000us       0.000us            10
-------------------------------------------------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------  ------------
Self CPU time total: 54.172ms
Self CUDA time total: 51.388ms
```

**1. 전송 경로가 바뀌었습니다**

`Memcpy HtoD (Pinned -> Device)` 대신 `Memcpy HtoD (Pageable -> Device)`가 나타납니다. Copy Engine이 데이터를 직접 가져가지 못하고, 드라이버가 스테이징 복사를 거쳐 전송했다는 뜻입니다.

**2. `aten::copy_`가 16번으로 줄었습니다**

Pinned 방식에서는 배치마다 copy가 세 번(Pageable → Pinned, Pinned → GPU, 형 변환) 일어났습니다. Pageable 방식에서는 코드상 Pinned 버퍼로 옮기는 단계가 없으므로 두 번(전송, 형 변환)만 보입니다.

하지만 복사가 사라진 것은 아닙니다. **Pageable → Pinned 복사가 드라이버 내부로 숨어 들어갔을 뿐입니다.** 이것은 `aten::copy_`의 CPU 시간에서 확인할 수 있습니다.

- Self CPU: 0.27 ms
- CPU total: 49.68 ms

연산 자체가 CPU에서 쓴 시간은 거의 없는데, 하위 호출까지 포함하면 약 50 ms가 걸렸습니다. 이 시간은 드라이버가 스테이징 복사를 하고 전송이 끝나기를 기다리는 동안, CPU가 그 호출 안에 묶여 있던 시간입니다. 그동안 CPU는 다음 배치를 준비하는 등 다른 일을 할 수 없습니다.

**3. 전송 시간이 2.5배 늘었습니다**

배치 하나를 보내는 데 평균 4.08 ms가 걸렸습니다. Pinned의 1.6 ms보다 약 2.5배 느리고, 전송 속도로 환산하면 약 12 GB/s에서 약 5 GB/s로 떨어졌습니다. GPU 전송 시간 안에 CPU의 스테이징 복사를 기다리는 시간까지 포함되기 때문입니다.

### 두 방식 비교

| 항목 | Pinned | Pageable |
|---|---|---|
| 전송 경로 | Pinned → Device | Pageable → Device |
| 배치당 전송 시간 | 1.60 ms | 4.08 ms |
| 전송 시간 합계 (8배치) | 12.80 ms | 32.67 ms |
| 전송이 GPU 시간에서 차지하는 비중 | 40.6% | 63.6% |
| softmax | 7.58 ms | 7.57 ms |
| div | 5.24 ms | 5.24 ms |
| 형 변환 (uint8 → float) | 5.93 ms | 5.91 ms |
| GPU 시간 합계 | 31.55 ms | 51.39 ms |
| CPU 시간 합계 | 38.48 ms | 54.17 ms |

표에서 읽을 수 있는 점은 세 가지입니다.

- **연산 시간은 그대로입니다.** softmax, div, 형 변환은 두 방식에서 거의 같습니다. 데이터가 GPU에 도착한 뒤의 작업은 메모리 방식과 무관하다는 뜻이고, 실험이 공정하게 진행되었다는 확인이기도 합니다.
- **차이는 전부 전송에서 나옵니다.** GPU 시간 합계의 차이(51.39 − 31.55 = 19.84 ms)가 전송 시간의 차이(32.67 − 12.80 = 19.87 ms)와 거의 정확히 일치합니다.
- **CPU는 Pinned 방식에서 더 적게 쓰였습니다.** Pinned 방식은 CPU가 Pinned 버퍼로 직접 복사(약 22 ms)하고 나서 바로 다음 일로 넘어갑니다. Pageable 방식은 같은 복사를 드라이버가 하는 동안 CPU가 전송이 끝날 때까지 함께 묶여 있습니다(약 50 ms).

### 정리

Pageable 방식에서도 Pageable → Pinned 복사는 똑같이 일어납니다. 다만 그 복사가 드라이버 안에서 전송과 묶여 동기적으로 처리되기 때문에, CPU는 기다리고 GPU 전송은 느려집니다.

Pinned 방식은 이 복사를 코드 밖으로 꺼내 직접 관리합니다. 그 결과 GPU는 빠른 경로로 데이터를 가져가고, CPU는 전송을 기다리지 않고 다음 작업을 준비할 수 있습니다. 앞에서 본 **239.53 ms → 157.62 ms**의 차이가 바로 여기서 나옵니다.

## Reference

- [PyTorch Tutorials — A guide on good usage of `non_blocking` and `pin_memory()` in PyTorch](https://docs.pytorch.org/tutorials/intermediate/pinmem_nonblock.html)
- [Abhik Sarkar — Pinned Memory and DMA Transfers in PyTorch](https://www.abhik.ai/concepts/language-internals/pytorch-pin-memory)
- [NVIDIA Technical Blog — How to Optimize Data Transfers in CUDA C/C++](https://developer.nvidia.com/blog/how-optimize-data-transfers-cuda-cc/)
- [NVIDIA Technical Blog — How to Overlap Data Transfers in CUDA C/C++](https://developer.nvidia.com/blog/how-overlap-data-transfers-cuda-cc/)
