# Conveyor Sorting Station

[한국어 설명](README.ko.md) · [Build and run on QNX](docs/qnx-run.md) · [MIT license](LICENSE)

A parcel can reach a sorting gate before its label analysis has finished. The station assigns a routing deadline to each parcel, uses a timely result to select a lane, and sends unresolved parcels to manual inspection. The operator can review the source image, the recognition result and the decision history before recording a final disposition.

The station has a C deadline controller and a macOS operator console. The console uses Vision to read QR codes, barcodes and printed labels, and SQLite to persist photos and audit events. The C controller reads scan, prediction and gate events on standard input and emits decisions on standard output. Its clock and routing state can be exercised independently on the target system.

## Run the operator console on macOS

Use Node.js 24 or later and the Xcode command-line tools.

```sh
make station
node station/server.mjs
```

Open the [local console](http://127.0.0.1:4376/). The default labels are `SORT-A` and `SORT-B`. Generate three sample images with the following commands.

```sh
conveyor_labels_dir="$(mktemp -d -t conveyor-labels)"
swift station/fixtures.swift "$conveyor_labels_dir"
printf '%s\n' "$conveyor_labels_dir"
```

1. In **Operations** (분류), choose `qr-b.png` and register it with a unique parcel ID. The timer mode uses the registered deadline and records a Sort B decision.
2. Register `ambiguous.png` as another parcel. The image contains both route labels and goes to **Manual inspection** (수동 검사).
3. Open the inspection record, choose **Hold** (보류), and save a note. Search by parcel ID in **History** (이력) to check the disposition and source evidence. History also supports CSV export.
4. For an independent OCR example, register `ocr-a.png`. Its printed `SORT-A` label selects Sort A with the default rules.

Timer mode records a routing decision. Gate-sensor mode also supports an execution receipt. A missing, expired or mismatched receipt requires manual inspection. Data is local to the workstation by default. Start a separate instance with `STATION_DATABASE=:memory:` and a different `STATION_PORT` for a disposable trial.

## Exercise the controller on QNX 8.0 inside QEMU

The hackathon build uses QNX 8.0.0 on x86_64 QEMU. Follow the [tested SDK and QEMU procedure](docs/qnx-run.md) to build and deploy it with QNX SDP. If you are using the QEMU Quick Start Target Image with QNX Developer Desktop, you can also build the controller inside that guest. From the project root inside the running guest, use its Clang toolchain.

```sh
mkdir -p build
clang -std=c11 -O2 -Wall -Wextra -Wpedantic -Werror -D_QNX_SOURCE \
  station/controller.c -o build/conveyor-controller
sh station/demo-controller.sh ./build/conveyor-controller
```

The script prints the operating-system release and checks the controller's reported runtime. On the QNX guest, the controller should report `"runtime":"qnx"`. The script sends controlled inputs and checks three decisions.

| Parcel | Input | Expected result |
| --- | --- | --- |
| 101 | Sort B prediction arrives within a 500 ms budget | One Sort B decision |
| 102 | Sort B prediction arrives after the deadline | One manual inspection decision and a late-prediction acknowledgment |
| 103 | A valid Sort A result followed by two identical gate signals | One Sort A decision and no second dispatch |

A supported development host with QNX SDP 8.0 can also build the same program with `make qnx-station` after loading the SDK environment. The Makefile uses `qcc -Vgcc_ntox86_64` by default and writes `build/conveyor-controller-qnx`. The target command then takes the path to the transferred executable.

```sh
sh station/demo-controller.sh ./conveyor-controller-qnx
```

[QEMU image setup](https://www.qnx.com/developers/docs/qnxeverywhere/com.qnx.doc.target_images/topic/qsti_qemu/getting_started.html) · [QNX Developer Desktop toolchain](https://qnx.com/developers/docs/qnxeverywhere/com.qnx.doc.qdd/topic/dev_env.html)

## Console controls

| Korean UI | English |
| --- | --- |
| 분류 | Operations |
| 사진 선택 | Choose photo |
| 상자 ID | Parcel ID |
| 분류 시점 | Routing mode |
| 설정한 시간이 지나면 분류 | Route on the configured deadline |
| 게이트 도착 신호로 분류 | Route when a gate event arrives |
| 사진 인식 및 등록 | Read label and register parcel |
| QNX 제어기 연결됨 | QNX controller connected |
| 수동 검사 | Manual inspection |
| 보류 | Hold |
| 검사 결과 저장 | Save inspection result |
| 이력 | History |
| CSV 내보내기 | Export CSV |

## Verification status

QNX SDP built the x86_64 controller. The three controller scenarios passed on QNX 8.0.0 in a QEMU image generated with mkqnximage. With the Mac console connected to the QNX controller over SSH, a QR label routed to Sort B and a conflicting label went to manual inspection. The saved hold appeared in history. The console uses sample label images and local SQLite. The gate signals in the demo are controlled test inputs. In gate-sensor mode, an operator or equipment adapter can report the observed lane. [Recorded QNX controller output](docs/qnx-runtime.txt).

```sh
make test-station
sh station/demo-controller.sh ./build/conveyor-controller
```
