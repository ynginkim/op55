---
name: op55-sound
description: "op55 소리 라이브러리의 악기 하나를 만든다. 묘사나 논문에서 출처를 찾고, 상수표와 sound.json·voice.mjs를 쓰고, 오디션 클립을 렌더하고, 사용자의 판정을 원문으로 기록하고, 승인된 프리셋 목록을 돌려준다. mz-mode가 부르고, op55-compose는 목록만 읽는다."
disable-model-invocation: true
---

# op55 소리

Read ../resolve-op55-tools/SKILL.md. 아래 `$S`는 그 skill이 확인한 scripts 절대 경로이고, 라이브러리 위치도 그 skill이 확인한다.

당신은 악기를 만들고 소리를 들을 수 없다. 그래서 출처의 숫자로 만들고, 출처가 말한 성질을 렌더 결과에서 재고, 나머지는 사람의 귀에 묻는다. 파일 형식, 악기 API, 명령의 정본은 `references/package.md`다. 여기에 다시 적지 않는다.

## 입력과 결과

| 입력 | 결과 |
| --- | --- |
| 소리의 묘사, 이름, 또는 출처(논문, 문서) | 고른 출처와 이유, 비교한 후보 |
| 역할(lead, pad, bass)과 나레이션 아래에 쓸지 | 라이브러리의 `<id>/sound.json`, `voice.mjs` |
| 고칠 소리면 그 id와 사용자의 요청 원문 | 오디션 digest, 클립 위치, 측정은 op55-verify가 돌려준다 |
| 판정 단계면 사용자의 답 원문 | `verdicts.jsonl`에 기록한 줄과 프리셋별 상태 |

## 출처 찾기

1. `references/sources.md`의 후보를 먼저 본다. 거기 없으면 묘사에서 이름 있는 악기나 기법을 찾고, 그 소리를 측정하거나 수식으로 설명한 자료를 찾는다. 논문, 학위논문, 제조사 문서, 펌웨어 분석 순으로 믿는다.
2. 숫자는 출처 원문에서 가져온다. PDF는 받아서 `pdftotext`로 읽는다. 기억이나 요약에서 숫자를 쓰지 않는다. 받은 파일은 새 임시 폴더에 두고 실행하지 않는다.
3. 코드를 복사하지 않는다. 라이선스가 없는 코드(예: 홍찬 최의 220A Super Saw 데모)와 GPL 코드(예: gearmulator, Surge, Vital, `ccrma/music220a`의 예제 파일)는 읽고 사실만 확인한다. op55는 MIT다.
4. 후보마다 출처, 라이선스, 출처가 말하는 측정 가능한 성질, op55에 이미 있는 악기와의 차이를 적어 비교한다. 새 후보를 쓰면 `references/sources.md`에 한 줄 더한다.

## 패키지 쓰기

`node "$S/sounds.mjs" new <id>`(비슷한 소리가 있으면 `--from <id>`)로 시작하고 `references/package.md`의 형식대로 쓴다.

- 상수마다 `source`(출처 키와 표·절 위치)나 `guess`(이유)를 적는다. 둘 다 없는 값은 쓰지 않는다.
- 출처가 비운 값 가운데 소리를 바꾸는 것은 `axes`로 올리고, 축 값의 조합을 프리셋으로 만든다. 축은 셋, 프리셋은 아홉 이하다.
- claim은 출처가 말한 성질을 그 숫자 그대로 적는다. 출처의 공식을 계산한 값은 되지만, 모델이 정한 목표값은 claim이 아니다.
- `voice.mjs`는 다른 파일을 import하지 않는다. 받은 `dsp` 도구와 `rng`만 쓴다. 같은 음과 같은 rng면 같은 샘플이 나와야 한다.

## 오디션과 판정

- `node "$S/sounds.mjs" audition <id>`가 클립과 probe를 새 digest 폴더에 렌더한다. 그 폴더는 다시 쓰지 않는다. 측정은 op55-verify의 소리 검사가 한다.
- 사용자에게는 `index.html` 위치, 클립 번호별 축 값, claim과 적합성 수치를 보인다. 판정은 대화창에서 사용자의 말로 받는다.
- 기록은 `node "$S/sounds.mjs" verdict <id> --audition <digest> --clip <n> --approve|--change|--reject --words "<원문>"`이다. 사용자가 실제로 쓴 말만, 고치지 않고 기록한다. 한 답이 여러 클립을 말하면 클립마다 나눠 기록하되 각 줄의 원문은 그 클립을 말한 부분 그대로다.
- 애매한 답은 승인으로 기록하지 않고 다시 묻는다. 승인은 모든 claim이 통과한 오디션에서만 기록된다. 명령이 거절하면 우회하지 않고 그 이유를 보고한다.

## 목록

`node "$S/sounds.mjs"`는 지금 승인된 프리셋만 보인다. `--all`은 모든 프리셋의 상태(approved, change, rejected, stale, unheard, broken)와 이유, 다음 명령을 보인다. op55-compose는 승인 목록만 읽는다. score에는 목록이 보인 `recipe` pin을 그대로 쓴다.

## 지켜야 할 것

직접 불려도 아래는 그대로 지킨다.

- 음악 생성 서비스, 샘플 팩, 라이선스를 확인하지 않은 오디오를 쓰지 않는다.
- 라이선스가 없거나 GPL인 코드를 복사하지 않는다. 숫자와 사실만 옮기고 출처를 적는다.
- 사용자가 말하지 않은 판정을 기록하지 않는다. 판정 원문과 `verdicts.jsonl`의 기존 줄을 고치지 않는다.
- 승인 검사를 우회하지 않는다. 엔진의 레지스트리나 라이브러리 코드를 score에서 건드리지 않는다.
- 라이브러리는 사용자의 개인 폴더다. 공개 저장소에 사용자의 판정을 넣지 않는다.

판단에는 두 principle을 적용한다. 상수와 축과 claim을 정할 때 Read ../principle-measure-what-the-source-states/SKILL.md, 나레이션 아래에 쓸 소리면 Read ../principle-protect-the-voice/SKILL.md. 적용한 원칙 이름과 그 때문에 바뀐 선택 하나를 보고에 남긴다.

## 반환

- 고른 출처, 비교한 후보, 라이선스 판단.
- 패키지 경로, 상수별 출처와 guess, 축과 프리셋.
- 오디션 digest와 클립 위치, 명령이 거절했다면 그 메시지.
- 기록한 판정 줄과 프리셋별 상태. 승인된 프리셋이면 `ensemble` 한 줄(`sound`, `preset`, `recipe`).

다시 고칠지, 다시 들을지, 언제 멈출지는 이 skill을 부른 playbook이 정한다.
