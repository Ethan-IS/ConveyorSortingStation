# 분류 스테이션

카메라나 사진에서 실제 라벨을 인식하고, 상자마다 정해진 시간 안에 들어온 판정으로 Sort A, Sort B, 수동 검사 경로를 선택합니다. 인식기는 macOS의 Apple Vision으로 QR·바코드와 인쇄된 글자를 읽습니다. C 제어기가 단조 시계로 마감을 관리하고, 콘솔이 사진과 분류·검사 이력을 로컬 SQLite에 저장합니다.

## 실행

macOS에서 Xcode 명령줄 도구와 Node.js 24 이상을 사용합니다.

```sh
make station
node station/server.mjs
```

[운영 콘솔](http://127.0.0.1:4376/)을 열고 다음 순서로 사용합니다.

1. **설정**에서 Sort A와 Sort B에 사용할 라벨을 지정합니다. 처음에는 `SORT-A`와 `SORT-B`가 등록되어 있습니다. 라벨을 출력하거나 화면에 크게 띄운 뒤 사진을 찍어도 됩니다.
2. **분류**에서 카메라로 라벨을 촬영하거나 JPEG·PNG 사진을 선택해 등록합니다. 바코드와 OCR이 신뢰도 기준을 충족하는 정확한 라벨을 찾습니다. 카메라 사진을 등록하면 촬영 화면이 다시 열려 다음 상자를 이어서 등록할 수 있습니다.
3. **분류 시점**은 등록 후 설정한 시간이 지난 시점 또는 게이트 도착 신호 중에서 고릅니다. 도착 신호를 사용하는 상자는 처리 목록에서 **도착 신호**를 직접 보내거나 연동 API로 보낼 수 있습니다. 마감 이후에 도착한 판정은 이력에 남기고, 정해진 경로는 유지합니다.
4. 게이트 도착 모드에서는 설비 응답을 받거나, 작업자가 실제 이동을 보고 **실행 확인**을 기록할 수 있습니다. 확인 시간은 기본 10초이며 설정에서 조정할 수 있습니다.
5. **수동 검사**에서 사진, 인식된 문자, 대기열에 들어온 이유를 확인하고 최종 이동 경로 또는 보류와 검사 메모를 기록합니다. **이력**에서 상자 ID로 검색하거나 CSV를 저장할 수 있습니다. 첫 페이지의 목록은 자동으로 갱신됩니다. **더 보기**로 이전 기록을 보는 동안 변경이 생기면 **목록 갱신** 버튼이 나타납니다. CSV에는 내보내기를 시작한 시점의 기록이 담깁니다.

기본 데이터 경로는 `.data/station.sqlite`이며 사진도 같은 데이터베이스에 저장됩니다. 서버를 종료한 상태에서 파일을 백업할 수 있습니다. 테스트와 다른 운영 데이터는 `STATION_DATABASE`로 분리하고, 포트는 `STATION_PORT`로 지정합니다. 서버는 루프백 주소에서 동작합니다.

## 분류 규칙과 오류 처리

- 등록할 때 분류 규칙을 상자와 함께 저장합니다. 마감·라벨 설정을 수정하면 이후 등록하는 상자에 적용됩니다.
- 결과 없음, 낮은 신뢰도, 충돌하는 라벨은 수동 검사로 보냅니다. 도착 신호 모드는 판정 마감 뒤 8초까지 게이트 신호를 기다린 뒤 미도착 건을 검사 대기열에 넣습니다.
- 게이트 결정은 상자당 한 번 기록됩니다. 제어기 연결이 끊기거나 운영 콘솔이 재시작되면 진행 중이던 상자를 수동 검사 대기열로 넘깁니다. 검사자가 적은 후속 처리 결과는 최초 게이트 판정과 별도 항목에 남습니다.
- 게이트 도착 모드의 Sort A·B 집계는 실행이 확인된 뒤 증가합니다. 실행 실패, 확인 기한 초과, 관측한 이동 경로와 지시 불일치, 실행 확인 대기 중 재시작은 수동 검사에 표시됩니다. 기한 이후 도착한 응답은 이력에 남고 검사 대기열에서는 작업자가 처리합니다. 시스템 시각이 바뀌어도 실행 확인에는 명령을 내린 뒤 실제로 흐른 시간을 적용합니다. 이전 버전의 게이트 결과는 실행 확인 기록 없이 조회할 수 있습니다.

## 외부 스캐너·인식기 연동

연동 프로세스는 운영 콘솔과 같은 컴퓨터에서 HTTP를 호출합니다. 상자 ID는 벨트에서 상자를 고유하게 추적할 수 있는 값으로 지정합니다.

```sh
curl -sS http://127.0.0.1:4376/api/parcels \
  -H 'Content-Type: application/json' \
  -d '{"id":"BOX-LINE-001","input":"external","mode":"sensor"}'

curl -sS http://127.0.0.1:4376/api/parcels/BOX-LINE-001/prediction \
  -H 'Content-Type: application/json' \
  -d '{"label":"SORT-B","confidence":0.98}'

curl -sS http://127.0.0.1:4376/api/parcels/BOX-LINE-001/gate \
  -H 'Content-Type: application/json' \
  -d '{}'
```

첫 게이트 응답의 `dispatch: true`와 `parcel.route`가 설비 어댑터에 전달할 결정입니다. `parcel.actuation.commandId`는 실행 명령의 식별자이며 `confirmBy`는 확인 기한입니다. 같은 게이트 신호를 다시 보내면 기존 결정과 같은 명령 ID를 반환하며 `dispatch`는 `false`입니다. 어댑터는 물체 이동을 관측한 뒤 다음과 같이 실행 결과를 보냅니다.

```sh
curl -sS http://127.0.0.1:4376/api/parcels/BOX-LINE-001/actuation \
  -H 'Content-Type: application/json' \
  -d '{"commandId":"게이트 응답의 명령 ID","outcome":"applied","observedRoute":"b"}'
```

`observedRoute`는 센서나 작업자가 실제로 관측한 `a`, `b`, `manual` 중 하나입니다. 지시와 다르면 관측 경로를 남기고 수동 검사로 보냅니다. 이동 실패를 확인했으면 `outcome`을 `failed`로 보냅니다. 관측 경로 필드가 없는 기존 응답은 기록된 경로에 대한 실행 확인으로 처리합니다. 같은 명령 ID에 같은 결과를 다시 보내면 기존 기록을 반환합니다. 사진을 통한 등록 API는 `input: "vision"`과 `image: {mime, base64}`를 받습니다. JPEG·PNG 형식과 5 MB 이하가 지원됩니다.

## QNX 8.0 제어기

### VM 안에서 단독 시연

QNX Developer Desktop이 포함된 QEMU 이미지에서 프로젝트 폴더를 열고 내장 Clang으로 제어기를 빌드합니다. 시연에는 `station/controller.c`와 `station/demo-controller.sh`를 사용합니다. [QEMU 이미지 안내](https://www.qnx.com/developers/docs/qnxeverywhere/com.qnx.doc.target_images/topic/qsti_qemu/getting_started.html) · [VM 내 개발 도구 안내](https://qnx.com/developers/docs/qnxeverywhere/com.qnx.doc.qdd/topic/dev_env.html)

```sh
mkdir -p build
clang -std=c11 -O2 -Wall -Wextra -Wpedantic -Werror -D_QNX_SOURCE \
  station/controller.c -o build/conveyor-controller
sh station/demo-controller.sh ./build/conveyor-controller
```

스크립트는 OS 버전과 제어기가 보고한 런타임을 출력합니다. 테스트 입력으로 정상 판정 → Sort B, 마감 뒤 판정 → 수동 검사 유지, 중복 도착 신호 → Sort A 한 번을 확인합니다. QNX 8.0.0 x86_64와 macOS에서 세 시나리오를 통과했습니다. QNX 검증에는 SDP의 mkqnximage로 생성한 QEMU 이미지를 사용했습니다. [QNX 이미지 생성 도구](https://www.qnx.com/developers/docs/8.0/com.qnx.doc.neutrino.utilities/topic/m/mkqnximage.html)

macOS에서 같은 제어기를 재현하려면 다음을 실행합니다.

```sh
make build/conveyor-controller
sh station/demo-controller.sh ./build/conveyor-controller
```

### Mac 운영 콘솔 연동

QNX에서 제어기를 실행하고 Mac에서 운영 화면과 Vision 인식기를 쓰는 구성입니다. [QNX Everywhere 라이선스](https://qnx.software/en/developers/get-started/qnx-everywhere)

1. 지원되는 개발 호스트에서 SDP 환경을 로드한 뒤 `make qnx-station`으로 `build/conveyor-controller-qnx`를 빌드합니다. 기본 타깃은 x86_64입니다.
2. QNX VM으로 바이너리를 옮긴 뒤 표준 입력과 출력을 연결하는 SSH 실행 파일을 준비합니다.

```sh
#!/bin/sh
exec ssh -T -o BatchMode=yes -o ConnectTimeout=5 QNX_USER@QNX_VM /tmp/conveyor-controller-qnx
```

3. 맥에서 `CONVEYOR_CONTROLLER=/절대/경로/qnx-runner node station/server.mjs`로 실행합니다. QNX 바이너리가 시작되면 콘솔에 QNX 제어기 연결 상태가 표시됩니다.
4. 콘솔의 연결 상태가 **QNX 제어기 연결됨**으로 바뀌면 샘플 라벨을 등록합니다. QNX VM에 연결한 Mac 콘솔에서 QR 라벨의 Sort B 분류와 충돌 라벨의 수동 검사·보류 저장 및 이력 조회를 확인했습니다. 실물 게이트의 작동 확인은 운영자나 설비 어댑터의 결과를 받습니다.

## 검증

```sh
make test-station
```

실제 Vision OCR·QR 인식, 모호한 라벨의 수동 검사, 상자별 판정 마감, 중복 게이트 요청, 잘못된 경로 보고, 시각 변경 중 확인 제한 시간, 재시작 복구와 제어기 장애 후 재연결을 임시 데이터베이스로 검증합니다. 브라우저 테스트에서 사진 교체, 카메라 반복 촬영, 수동 검사, 조회 및 CSV 다운로드를 확인했습니다.

기존 시나리오 재생기는 `make` 후 `node server.mjs`를 실행해 4375번 포트에서 확인할 수 있습니다.
