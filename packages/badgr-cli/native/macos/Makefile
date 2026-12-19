# Badgr Connect native runtime.
#   make        build badgrd (macOS only; universal arm64 + x86_64 when possible)
#   make test   build and run the portable engine tests (any POSIX host)
CC ?= cc
CFLAGS ?= -O2 -Wall -Wextra -Wno-unused-parameter
OUT ?= build

all: $(OUT)/badgrd

$(OUT)/badgrd: src/*.c src/*.h
	@mkdir -p $(OUT)
	$(CC) $(CFLAGS) -arch arm64 -arch x86_64 -o $@ src/main.c src/engine.c src/config.c src/platform_macos.c 2>/dev/null \
	  || $(CC) $(CFLAGS) -o $@ src/main.c src/engine.c src/config.c src/platform_macos.c

test: $(OUT)/test_engine
	$(abspath $(OUT))/test_engine

$(OUT)/test_engine: tests/test_engine.c src/engine.c src/config.c src/connect.h
	@mkdir -p $(OUT)
	$(CC) $(CFLAGS) -fsanitize=address,undefined -o $@ tests/test_engine.c src/engine.c src/config.c

clean:
	rm -rf $(OUT)
.PHONY: all test clean
