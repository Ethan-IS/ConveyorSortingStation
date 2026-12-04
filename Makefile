CC ?= cc
QCC ?= qcc
QNX_VARIANT ?= gcc_ntox86_64
SWIFTC ?= swiftc
WARNINGS = -std=c11 -O2 -Wall -Wextra -Wpedantic -Werror

.PHONY: all qnx station qnx-station test-station

all: build/conveyor-engine

qnx: build/conveyor-engine-qnx

station: build/conveyor-controller build/vision-reader

qnx-station: build/conveyor-controller-qnx

test-station: station
	node --test station/integration.test.mjs

build:
	mkdir -p $@

build/conveyor-engine: engine.c | build
	$(CC) $(WARNINGS) -D_POSIX_C_SOURCE=200809L $< -o $@

build/conveyor-engine-qnx: engine.c | build
	$(QCC) -V$(QNX_VARIANT) $(WARNINGS) -D_QNX_SOURCE $< -o $@

build/conveyor-controller: station/controller.c | build
	$(CC) $(WARNINGS) -D_POSIX_C_SOURCE=200809L $< -o $@

build/conveyor-controller-qnx: station/controller.c | build
	$(QCC) -V$(QNX_VARIANT) $(WARNINGS) -D_QNX_SOURCE $< -o $@

build/vision-reader: station/vision.swift | build
	$(SWIFTC) -O $< -o $@
