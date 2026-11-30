# Third-Party Notices

`@iterx/builder` (the `iterb` CLI) is licensed under Apache-2.0 (see `LICENSE` and `NOTICE`). This file lists:

1. third-party source code bundled or adapted inside this package;
2. optional npm dependencies and reference material used by iterb's own code;
3. tools that iterb downloads on demand directly from their upstream publishers.

## 1. Bundled / adapted third-party source code

| Component | Version / Revision | License | Copyright | Source | Where used |
| --- | --- | --- | --- | --- | --- |
| Renode `STM32F1_I2C` model | Renode 1.17.0 (`renode-infrastructure` `066a7f13`) | MIT | Copyright (c) 2010-2026 Antmicro | https://github.com/renode/renode-infrastructure | Adapted as `IterbStm32I2c` in `src/sim/engines/renode/bridge/IterbBridge.cs` (per-byte device ACK/NACK and `SR1.AF` handling) |

### Antmicro MIT License (Renode `STM32F1_I2C`)

```text
Copyright (c) 2010-2026 Antmicro

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 2. Optional npm dependencies and reference material

| Component | Version | License | Copyright | Source |
| --- | --- | --- | --- | --- |
| avr8js (optional npm dependency; pinned because `src/sim/engines/avr/timer.mjs` subclasses `AVRTimer` and corrects its compare-match timing) | 0.21.1 | MIT | (c) 2019-2025 Uri Shaked | https://github.com/wokwi/avr8js |
| rp2040js (optional npm dependency) | 1.3.3 | MIT | (c) 2021 Uri Shaked | https://github.com/wokwi/rp2040js |
| ESP-IDF chip constants (image header layout, chip ids, memory map; used by the clean-room writer in `src/native/`, see `src/native/PROVENANCE.md`) | v5.5 | Apache-2.0 | (c) Espressif Systems (Shanghai) Co., Ltd. | https://github.com/espressif/esp-idf |
| SplitMix64 PRNG algorithm specification (used for deterministic simulation seeding in `src/sim/esp/random.mjs` and `src/sim/esp/firmware/esp32_shim.cpp`) | — | CC0 / Public Domain | Sebastiano Vigna | https://prng.di.unimi.it/splitmix64.c |

## 3. Downloaded at runtime from upstream (not distributed by iterxlab)

The user's machine fetches these files from the upstream URL, and their checksums are verified. In mainland China,
iterb first tries Espressif's official mirror `dl.espressif.cn` for `github.com/espressif/*` assets; the content
there is byte-identical. Each component keeps its own license.

| Component | License | Source / download | When downloaded |
| --- | --- | --- | --- |
| Arduino package index, board platforms and their tools (cores, compilers, uploaders, OpenOCD, gdb) | Per package (e.g. cores LGPL-2.1, GCC GPL-3.0 with runtime exception, avrdude / esptool / OpenOCD GPL-2.0) | https://downloads.arduino.cc/packages/package_index.json and the third-party indexes listed in `src/core/config.mjs` | `iterb update`; first build, upload or debug for a board |
| Arduino library index and libraries | Per library | https://downloads.arduino.cc/libraries/library_index.json.gz | `iterb lib install`; sketch library dependencies |
| Arduino serial-discovery (`builtin`) | GPL-3.0 | https://github.com/arduino/serial-discovery | first port listing |
| Arduino serial-monitor (`builtin`) | GPL-3.0 | https://github.com/arduino/serial-monitor | first serial monitor session |
| Espressif QEMU `esp-develop-9.2.2-20260417` (xtensa, riscv32) | GPL-2.0 | https://github.com/espressif/qemu/releases/tag/esp-develop-9.2.2-20260417 | `iterb sim` for classic ESP32 |
| Espressif esp-emulator 1.3.0 (WASM) | Apache-2.0 | https://github.com/espressif/esp-emulator/releases/tag/v1.3.0 | `iterb sim` for ESP32-C3/C5/C6/H2/P4/S3 |
| Renode 1.17.0 portable | MIT (the package bundles further third-party components; see its own notices) | https://github.com/renode/renode/releases/tag/v1.17.0 | `iterb sim` for supported ARM boards |
| CMake 3.31.8 | BSD-3-Clause | https://github.com/Kitware/CMake/releases/tag/v3.31.8 | `iterb build` / `iterb sim` on CMake projects |
| Ninja 1.12.1 | Apache-2.0 | https://github.com/ninja-build/ninja/releases/tag/v1.12.1 | `iterb build` / `iterb sim` on CMake projects |
| Raspberry Pi RP2040 boot ROM b2 | BSD-3-Clause | https://github.com/raspberrypi/pico-bootrom-rp2040/releases/tag/b2 | `iterb sim` for RP2040 |

## Earlier versions

Versions 0.1.0 and 0.2.0 also downloaded QEMU and 7-Zip binaries hosted by iterxlab for ESP32-S2 and ESP8266 simulation.
0.2.0 lists them in the `THIRD_PARTY_NOTICES.md` it shipped; 0.1.0 shipped no notices file. This version does not download them.
