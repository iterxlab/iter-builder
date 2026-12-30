# iter-builder

English | [简体中文](docs/README.zh-CN.md)

**Build, flash and simulate any Arduino-ecosystem board — from one tiny, open, cross-platform tool.**

`iterb` is a zero-native-dependency Node.js toolchain for microcontrollers (only two optional MIT pure-JS simulator dependencies: `avr8js` and `rp2040js`). It reads the same open
`package_index.json` / `platform.txt` / `boards.txt` data that every Arduino board vendor already
publishes, so **every board those vendors support works out of the box** — AVR, ESP32 (all variants),
ESP8266, RP2040/RP2350, STM32, nRF52, SAMD/SAM, Renesas RA, Teensy, CH32V, GD32, and more —
on **Linux, macOS and Windows**.

```bash
npm i -g github:iterxlab/iter-builder#main        # stable (production)
# npm i -g github:iterxlab/iter-builder#dev       # development branch
iterb build  MySketch -b uno                      # installs only what this board needs, then compiles
iterb sim    MySketch -b pico                     # runs the firmware in a simulator
iterb upload MySketch -b esp32-s3 -p /dev/ttyUSB0 # short names or any full FQBN
iterb monitor -p /dev/ttyUSB0 --baud 115200
```

## Why

| | iterb | typical IDE toolchain |
| --- | --- | --- |
| Install size | **~1.3 MB** tarball (~3.5 MB unpacked), no native modules | hundreds of MB before the first board |
| Board install | **on demand**: only the tools a board's recipes reference (an ESP32 build fetches 3 of the platform's 18 tools) | the whole platform closure |
| Correctness | **byte-identical** firmware to `arduino-cli` (see below) | — |
| Speed | parallel compile, global core and object cache (a library is compiled once for all projects and for device and simulation builds), speculative parallel library discovery, content-fingerprinted incremental builds | serial discovery, per-project core and library rebuilds |
| Simulation | built in: AVR (avr8js), RP2040 (rp2040js + official boot ROM), ESP32-C3/C5/C6/H2/P4/S3 (Espressif esp-emu WASM), classic ESP32 (Espressif QEMU), STM32F1/F4 & supported ARM boards (Renode) — all auto-installed | separate products |
| Automation | every command has `--json` (one envelope, stable error codes, `fix` hints, exit codes) | text scraping |
| Openness | Apache-2.0, any third-party board index, Node API | — |

## Verified byte-identical to arduino-cli

Same sketch, same platform version, same build path, `SOURCE_DATE_EPOCH` fixed (the platforms embed `__TIME__`), and arduino-cli started from `ITERB_HOME/cache/cwd` — iterb runs every build recipe in that fixed working directory, because GCC writes the working directory into the debug info (`DW_AT_comp_dir`) and the caller's own directory is not a build input:

| Family | Boards | Artifacts identical |
| --- | --- | --- |
| AVR | Uno, Mega 2560, Leonardo, Nano (old bootloader) | `.hex .eep .elf .with_bootloader.hex/.bin` |
| ESP32 | ESP32, ESP32-S3, ESP32-C3, ESP32-C6 | `.bin .bootloader.bin .partitions.bin .merged.bin .elf .map` |
| ESP8266 | NodeMCU v2, D1 mini | `.bin .elf .map` |
| SAMD | MKR Zero, Zero (native), Seeed XIAO M0, Wio Terminal | `.bin .hex .elf .map .with_bootloader.*` |
| SAM | Arduino Due | `.bin .elf .map` |
| Renesas RA | UNO R4 WiFi, UNO R4 Minima, Seeed XIAO RA4M1 | `.bin .hex .elf .map` |
| STM32 | Nucleo-64, Generic F4 | `.bin .hex .elf .map` |
| Libraries | Wire/SPI/EEPROM (AVR), WiFi/Preferences/Network (ESP32) | all of the above |

The Uno Blink HEX is `fca1d74f…84c3` on **macOS, Linux and Windows** alike; `npm run test:e2e` re-proves it locally.

## How it works

There is **no chip-specific code**. The engine executes the platform's own recipes, exactly as the
[Arduino Platform Specification](https://arduino.github.io/arduino-cli/latest/platform-specification/) defines them:

```
FQBN ─▶ index lookup ─▶ platform + boards.txt + menus + host overrides ─▶ property map
     ─▶ on-demand tools (only those the recipes reference)
     ─▶ prebuild hooks ─▶ sketch (.ino merge + prototypes) ─▶ library discovery (compiler-driven)
     ─▶ parallel compile (sketch · libraries · cached core) ─▶ link ─▶ objcopy ─▶ size ─▶ artifacts
```

**Fast incremental loop.** Unchanged objects are never recompiled, and a *link stamp* (all recipe commands + object
stats + top-level build files) skips link/objcopy/size entirely when nothing changed. ESP images are produced
**in-process**: `esptool elf2image` and `merge-bin` are reimplemented from Espressif's published app image format
(output byte-identical to esptool on ESP32, S2, S3, C3, C5, C6, H2, P4; golden hashes in `test/native.test.mjs`),
which removes ~2 s of PyInstaller start-up per call. Arguments outside that scope are handed to the real esptool; `ITERB_NATIVE_ESPTOOL=0` disables it. On Windows the platform's `cmd /c` hooks (copy partition table / sdkconfig, `type nul >`, `echo >`) run in-process when their meaning is fully determined (anything else goes to the real `cmd`), and the PyInstaller `gen_esp32part.exe` result is reused when program, flags and input bytes are unchanged (`ITERB_NATIVE_CMD=0`, `ITERB_NATIVE_MEMO=0` disable them).

| macOS M-series, warm | iterb | before |
| --- | --- | --- |
| UNO, nothing changed | 10 ms | 250 ms |
| ESP32, nothing changed | 0.13 s | 7.3 s |
| ESP32, one line changed | 1.9 s | 7.9 s |
| `iterb dev --sim` (UNO), save → serial output | ~0.4 s | — |

Upload uses the platform's `tools.<uploader>.upload.pattern` (verified to match `arduino-cli -v` command lines).
`iterb upload … --virtual` runs that same command with the real avrdude against an in-process STK500v1/v2 bootloader
(Uno, Nano, Mega…), compares the written flash byte for byte and runs the read-back image in avr8js — no hardware needed.
 serial ports and the monitor use the
official `serial-discovery` / `serial-monitor` pluggable tools — so there are no native Node modules on any OS.

## Also built from scratch on Linux

RP2040 (Pico, arduino-pico 6.3.1 → `.uf2`), CH32V003 (WCH RISC-V), megaAVR (Nano Every), MiniCore, Digispark.
Platform-specific host requirements are passed through unchanged: Adafruit nRF52 on Linux needs `pip install adafruit-nrfutil`
and sketches using `Serial` must `#include <Adafruit_TinyUSB.h>`; Teensy's post-build hook needs PJRC's udev rules / Teensy Loader.

## Common boards

`-b` accepts ~50 short names (`iterb boards --common`) or any FQBN; append options as `esp32-s3:PSRAM=opi`.

| Family | Short names |
| --- | --- |
| Arduino AVR / megaAVR | `uno` `nano` `nano-old` `mega` `leonardo` `micro` `nano-every` |
| Arduino ARM | `uno-r4-minima` `uno-r4-wifi` `uno-q` `zero` `mkrzero` `mkr1010` `due` `nano-33-ble` `nano-rp2040` `giga` `portenta-h7` |
| ESP32 | `esp32` `esp32-s2` `esp32-s3` `esp32-c3` `esp32-c6` `esp32-h2` `nano-esp32` `xiao-esp32c3` `xiao-esp32s3` `m5stack-core` |
| ESP8266 | `nodemcu` `d1-mini` |
| Raspberry Pi | `pico` `pico-w` `pico2` `xiao-rp2040` |
| STM32 | `bluepill` `blackpill` `nucleo-f401re` |
| Seeed / Adafruit / RAK | `xiao-samd21` `wio-terminal` `xiao-ra4m1` `xiao-nrf52840` `feather-m0` `feather-nrf52840` `rak4631` |
| Others | `teensy40` `teensy41` `artemis` `ch32v003` `ch552` `lgt8f328` `atmega328-minicore` |

`npm run verify:boards` builds every one of them locally (installing per platform, deleting afterwards).
Tools that platforms expect on the host but that are trivial (Nordic `mergehex`) are built in, so nothing extra has to be installed.

## Commands

```
iterb update                       refresh all board indexes
iterb search <text>                find boards/platforms in all indexes
iterb install <vendor:arch[@ver]>  install a platform (tools are fetched on demand)
iterb boards [text] [--common]     FQBNs of installed boards; --common: short names
iterb new <dir>                    create a sketch skeleton
iterb build [sketch] -b <fqbn>     [--output-dir d] [--build-dir d] [--clean] [--lock]
                                   [--library dir]… [--build-property key=value]…  (repeatable)
                                   [--data dir [--filesystem littlefs|spiffs] [--data-partition label]]
iterb upload [sketch] -b <fqbn>    [-p port]  (auto-detects a uniquely matching board by USB VID/PID)
                                   [--data dir [--data-only]]  also flash a LittleFS/SPIFFS image of dir
iterb dev [sketch] -b <fqbn>       [-p port | --sim | --virtual]  save → build → flash + monitor / simulate
iterb sim [sketch] -b <fqbn>       [--duration 2s] [--until re] [--expect re]… [--gdb port] [--cpu]
                                   [--circuit f.json] [--media-root dir]… [--unsupported fail|report]
                                   [--events f.ndjson] [--stdin] [--realtime] [--seed n] [--eeprom image.bin]
                                   [--data dir [--filesystem littlefs|spiffs] [--data-partition label]]
iterb sim-devices                  list the peripheral types a circuit can use
iterb runtime-info [--json]        package version, API contract and runtime implementation digest
iterb debug [sketch] -b <fqbn>     [--info] [--port 3333]  on-chip debugging: platform OpenOCD + gdb
iterb monitor -p <port>            [--baud 115200] [--timeout 10s] [--until <regex>]
iterb ports | list | remove | doctor | gc [--all|--build] | mirror export <dir>
iterb lib search <text> | lib install <name[@ver]> | lib list
```

Global: `--json` (one envelope on stdout, NDJSON progress events on stderr), `--verbose`, `--quiet`. Environment: `ITERB_HOME` (default `~/.iterb`), `ITERB_MIRROR=auto|cn|off` (auto enables the official Espressif China mirror in mainland China),
`ITERB_MIRRORS=<url,…>` (your own sha256-addressed mirror, filled with `iterb mirror export <dir>`; it also carries index snapshots, tried before upstream indexes), `ITERB_INDEXES`
(extra index URLs, comma-separated), `ITERB_JOBS` (max concurrent compiler/linker processes for the whole process, shared by parallel builds; the first build's value wins; default: the logical CPU count, lowered to one per 800 MiB of free memory read when the build starts, at least 1), `ITERB_CACHE_LIMIT` (capacity of the global object + library-discovery caches and the default build directories under `cache/builds`, bytes or `500M` / `2G`, default `2G`, `0` = no limit; also `cacheLimit` in `config.json`: least recently used cache keys and build directories are evicted after a build that compiled something and by `iterb gc`, never one used in the last 10 minutes nor a build directory a running build or simulation holds), `ITERB_REUSE_ARDUINO=0` (don't reuse an existing
Arduino15 install read-only), `ITERB_KEEP_DOWNLOADS=1`, `SOURCE_DATE_EPOCH` (reproducible `__DATE__`/`__TIME__`).

## On-chip debugging

`iterb debug -b <board> --info` resolves the platform's own `debug.*` properties (plus the chip section named by
`debug.additional_config`) into the ELF, the matching gdb, the OpenOCD binary, scripts and SVD file — the same data as
`arduino-cli debug -I` (checked identical on ESP32-S3). Without `--info` it builds incrementally, installs OpenOCD and
gdb on demand, starts OpenOCD as a GDB server and prints the gdb command (ESP32-S3/C3/C6/H2/P4 over their built-in
USB-JTAG, RP2040 over a CMSIS-DAP probe…). No probe attached → `DEBUG_PROBE_NOT_FOUND` with OpenOCD's own log.

## Reproducible builds

`iterb build --lock` writes `iterb.lock.json` next to the sketch (platform version, the exact tool closure the
recipes used, library versions). Later builds use the locked platform version and fail with `LOCK_MISMATCH`
if anything drifts. Combine with `SOURCE_DATE_EPOCH` for bit-for-bit identical firmware.

Library releases coexist at `ITERB_HOME/libraries/<Name>/<version>/`; installing a new release never replaces
another project's version. Builds use the library versions in the lock, installing missing exact versions on demand.
The Node API also accepts `lockedLibraries: ['Name@1.2.3']` (or `{name, version}` entries), which overrides the
lock file's library selection while retaining its platform/tool checks. Include the dependency closure;
`[]` hides all globally installed libraries, while omitting the option and lock selects each stored library's
highest version. Project library roots and platform libraries remain available unless they conflict with a pin.
Legacy flat installations migrate offline on first use. Library discovery results share a global cache across
projects and device/simulation builds; different compiler options, library versions or local headers invalidate reuse.

## Node API

```js
import { createContext, build, prepare, simulate, simCapabilities, runtimeInfo, upload, VERSION } from '@iterx/builder';
const info = await runtimeInfo(); // no context/network: { schema, apiVersion, package, implementation: { algorithm, scope, digest }, features }
const ctx = await createContext({ onEvent: (e) => console.error(e) }); // structured progress events (or { quiet: true })
const r = await build(ctx, {
  sketch: './Blink', fqbn: 'arduino:avr:uno',
  platformVersion: '1.8.8',               // optional: pin the platform (installed on demand), beats iterb.lock
  properties: ['build.extra_flags=-DFOO'], // same as --build-property
  libraries: ['./my-libs'],                // extra library roots
});
console.log(r.artifacts, r.size, r.timings, VERSION);
await prepare(ctx, { fqbn: 'arduino:avr:uno' });   // pre-install uploader + serial tools: flashing works offline

// data/ → filesystem image for the board's data partition (ESP32 family, ESP8266)
const b = await build(ctx, { sketch: './Web', fqbn: 'esp32:esp32:esp32c3', data: { dir: './Web/data', filesystem: 'littlefs' } });
b.data;  // { filesystem, partition: {offset, size, label, source}, geometry, files, bytes, imageSha256, image, tool }
await upload(ctx, { sketch: './Web', fqbn: 'esp32:esp32:esp32c3', port: 'COM5', data: true });  // firmware, then the image at its offset
await simulate(ctx, { sketch: './Web', fqbn: 'esp32:esp32:esp32c3', data: true });             // LittleFS.begin() sees data/ (esp-emu, QEMU)
```

**Filesystem images (`data`).** The partition comes from the build's own partition table (ESP32) or the board's
`build.spiffs_*` range (ESP8266); page, block and name limits come from the platform's SDK config and headers;
the image is made by the platform's own `mklittlefs` / `mkspiffs` (installed on demand) with the same arguments as
the Arduino IDE LittleFS/SPIFFS upload plugins. Links, special files, names over the filesystem's limit and data
larger than the partition fail with stable codes (`DATA_SOURCE_INVALID`, `DATA_PATH_TOO_LONG`,
`DATA_IMAGE_TOO_LARGE`…). FAT is not supported. Details: [docs/HOST_CONTRACT.md §11](docs/HOST_CONTRACT.md).
`import { VERSION } from '@iterx/builder'` gives the engine version for build receipts.

The library never touches the host process: no Ctrl+C handler, no stdout/stdin. The host passes an `AbortSignal` and callbacks, and injects networking and the Node runtime:

```js
const ctx = await createContext({
  onEvent: (e) => {},                                   // progress events
  fetch: net.fetch,                                     // every download and index request (e.g. Electron's net.fetch, system proxy)
  node: { execPath: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } }, // runtime for the in-process esptool stand-in
});
const ac = new AbortController();                       // ac.abort('user-stop') ends the run; the string lands in stoppedBy
const control = {};
const r = await simulate(ctx, {
  sketch: './Blink', fqbn: 'arduino:avr:uno', duration: '2s', platformVersion: '1.8.8', signal: ac.signal,
  libraries: ['./my-libs'], properties: ['build.extra_flags=-DSIM'],  // passed to the internal build, as in build()
  onSerial: (chunk) => {},                              // live serial output
  onDeviceEvent: (e) => {},                             // {us, device, kind, data}: frame / light / pin / serial / audio / power …
  control,                                              // control.send({device: 'btn', action: 'press'}) while running
  circuit: {
    devices: [...],
    observe: ['D13'],                                   // MCU pins that emit {device: null, kind: 'pin', data: {pin, level, driven, dutyPct, frequencyHz}}; or 'all'
    expect: [{ pin: 'LED_BUILTIN', path: 'level', from: '100ms', to: '400ms', mode: 'always', equals: 1 }],  // device or MCU pin targets
    probes: [{ device: 'led', path: 'dutyPct', from: 0, to: '2s', every: '100ms' }],                         // read-only sampling: r.probes[].values
  },
  unsupported: 'report',                                // devices the engine cannot host go to r.unsupported[], their checks ok:null
});
r.clock;      // { controlled: true } — QEMU engines report false with a reason (wall clock)
r.firmware;   // { fqbn, elf: {path, sha256}, image: {path, sha256} } — what actually ran
await simCapabilities(ctx, { fqbn: 'esp32:esp32:esp32c3' });
// { engine: 'esp-emu', clock: {controlled: true}, circuit: {supported: true}, capabilities: [...], deviceTypes: [...], eeprom: null } — no build, no run
await monitor(ctx, { port: 'COM5', baud: 115200, signal: ac.signal, onData: (chunk) => {}, input: someReadable });
```
Cancelling `build` / `upload` / `prepare` / `simulate` also stops on-demand installs: the download is aborted, its `.part` removed and the lock released (`ABORTED`). A download that fails on the network keeps its `.part`, and the next call resumes it. An install lock left by a process that no longer exists is reclaimed at once; one held by a live process is waited for as long as that process runs; the log says who holds it at the start and once a minute, and aborting `signal` stops waiting.

The full host contract (time-window checks, pin targets, probes, `level`/`via`, `unsupported[].code`, event shapes) is in [docs/HOST_CONTRACT.md](docs/HOST_CONTRACT.md).

## Simulation scope

| Chips | Engine | What you get |
| --- | --- | --- |
| ATmega328P/168/2560/1280/32U4 | avr8js (in-process) | serial (USART0), GPIO timeline, simulated time |
| ESP32-C3 / C5 / C6 / H2 / P4 / S3 | Espressif esp-emu 1.3.0 (WASM, all hosts) | serial, GPIO timeline, simulated time; Wi-Fi/BLE/RMT modelled by the emulator |
| ESP32 (classic) | Espressif QEMU | serial |
| RP2040 | rp2040js + official boot ROM | UART0 + USB CDC serial, GPIO timeline, simulated time |
| STM32F1 (Blue Pill), STM32F4 (Black Pill, Nucleo-F401RE…) | Renode 1.17 + iterb bridge (all hosts) | serial from every UART, GPIO timeline, simulated time; the firmware's clock is read at boot. Arduino, HAL, FreeRTOS and CubeMX firmware runs unmodified |
| SAMD21 (`Serial1`), UNO R4 WiFi, Due, Wio Terminal (`Serial1`) | Renode 1.17 (all hosts) | serial from every UART in the model, simulated time |

Everything is downloaded on first use, pinned by version and sha256. Other chips report `SIM_UNSUPPORTED`, including ESP32-S2 and ESP8266, which still build and flash.

- `--expect <regex>` (repeatable) turns a run into a test: exit 1 with `SIM_EXPECTATION_FAILED` unless the serial output matches.
- `--until <regex>` stops as soon as the output matches.
- `--gdb <port>` keeps the target running under a GDB server (QEMU, Renode, rp2040js) until Ctrl+C and prints the
  matching debugger command (`xtensa-esp32-elf-gdb`, `arm-none-eabi-gdb`…, installed on demand from the platform).
- `--cpu` (esp-emu: ESP32-C3/C5/C6/H2/P4/S3) samples every core's PC while the firmware runs and reports where each core
  ended up, the hottest functions of the last samples and the raw PCs for `addr2line`: it answers "where is my firmware stuck".
- `--seed <n>` (ESP32 family with `--circuit`) is the run seed for the firmware's hardware random numbers (`esp_random()`,
  `esp_fill_random()`, Arduino `random()` without `randomSeed`): the same firmware, circuit and seed give the same numbers on
  every run, and on esp-emu the same serial bytes. Runs are reproducible by default (seed 0); the result reports the seed as `random.seed`.
`npm run verify:sim` builds and simulates every simulatable common board locally and checks the serial output.

## CMake projects (CubeMX)

A directory with a `CMakeLists.txt` and no `.ino` is a CMake project: no `-b`, the project's own CMake files and toolchain file decide everything. iterb provides pinned CMake, Ninja and `arm-none-eabi-gcc`.

```sh
iterb build ./firmware                                  # options: --build-type Debug --define K=V --toolchain-file f --output-dir d
iterb sim   ./firmware --duration 3s --circuit c.json   # chip comes from the CubeMX .ioc, or --chip STM32F407VE
```

Simulation covers STM32F1 and STM32F4. Circuits use chip pin names (`PA5`), and a `console` stimulus types into the firmware's UART. `upload` and `dev` still need an Arduino sketch.

## Peripherals (`--circuit`)

Wire devices to real firmware with data. iterb produces data only (final state, NDJSON events, assertions); rendering belongs to whoever consumes it.

```json
{
  "devices": [
    { "id": "btn",  "type": "button",  "pins": { "pin": "D2" } },
    { "id": "oled", "type": "ssd1306", "pins": { "sda": "A4", "scl": "A5" } },
    { "id": "ring", "type": "ws2812",  "pins": { "din": "D6" }, "count": 12 }
  ],
  "stimuli": [
    { "at": "100ms", "device": "btn", "action": "hold", "ms": 50 },
    { "at": "1s", "power": false },
    { "at": "1200ms", "power": true }
  ],
  "expect": [ { "device": "ring", "path": "pixels.0", "equals": [255, 0, 0] } ]
}
```

`iterb sim-devices` lists every type with its pins, parameters and actions (`h-bridge` also lists the pins of each chip under `variants`; `chipsBy` maps each value of the parameter that selects the part — `chip` of `h-bridge`, `bldc-3pwm`, `bldc-hall-driver`, `digital-sensor` and `stepper-driver`, `model` of `at-modem`, `uart-bridge`, `uart-event`, `fingerprint`, `mhz19`, `winsen-gas`, `ld2410` and `ld2450`, `part` of `tcs34725` — to the part numbers it covers). On AVR boards `--eeprom image.bin` (or `eeprom: [{at, data}]` in the Node API) presets the EEPROM; the result returns its final contents. A device the chosen engine cannot host fails up front with `SIM_DEVICE_UNSUPPORTED`; it is never silently ignored. With `--unsupported report` (Node API `unsupported: 'report'`) such devices are listed in the result's `unsupported` array with a stable `code` instead, and checks on them come back `ok: null`, `level: "unverifiable"`.

An `expect` entry checks a state path at the end of the run, at `at`, or over a window: `{ "from": "100ms", "to": "1s", "mode": "always" | "ever" | "never", "every": "1ms" }` samples every step and on every event of that device, and reports `firstAt` (µs) and `samples`. Its target is a device (`"device"`) or an MCU pin (`"pin": "D13"`, state `{level, driven, dutyPct, frequencyHz, transitions}`, sampled on every edge too), so a sketch that only blinks the on-board LED can be checked with no devices at all. `"observe": ["D13"]` (or `"all"`) streams `pin` events for board pin indicators, and `"probes"` record values at the same three kinds of times without judging them.

On the ESP32 family, text drawn through Adafruit GFX, U8g2 or TFT_eSPI is reported with its position, size, colour and screen (TFT_eSPI text has no screen: it bypasses the SPI HAL, so assert it with `"*"`): `expect`/`probes` accept `{ "text": "oled", "path": "text", "matches": "GAME OVER" }` (`"*"` for all text), and results carry `text` (`level: "library"`; `TEXT_UNOBSERVABLE` when the firmware draws text another way, such as U8x8 or its own font bitmaps; text drawn into a `TFT_eSprite` or `GFXcanvas` is listed in `text.blind`). Simple I2C sensors can be described as data (`i2c-sensor` with an inline descriptor; see docs/HOST_CONTRACT.md §13). Parts with no model can still be watched on the bus: `i2c-monitor` records every I2C transaction, and `spi-monitor` on a part's CS pin records each CS transaction (wire-order MOSI bytes, the MISO the firmware really read, the MCU's SPI mode checked against an expected `mode`, counts per first command byte), optionally answering a fixed `reply` byte on MISO; both report `level: "interface"` (docs/HOST_CONTRACT.md §15).

`button` takes `pull: "up" | "down"` for modules with an on-board resistor; `uart-peer` is a generic serial peer (`send` text, hex, bytes or base64; received bytes and lines in its state; `serial` events); `ble-central` reads, writes and subscribes by `uuid` or by `handle` from the attribute table it discovered; `ble-peripheral` advertises (beacons, raw AD layouts) and serves a declared GATT table to firmware acting as central, recording its reads, writes and subscriptions. Classic Bluetooth (BR/EDR, `BluetoothSerial`) is not modeled: the virtual controller is LE-only and the result says so (`radio.linked` `bt-classic` plus a warning). Display `frame` events carry the panel switches (`on`, `inverted`, …).

| Capability | UNO, Nano, Mega | Leonardo, Pro Micro | Pico, Pico W, XIAO RP2040 | ESP32-C3, S3, C5, C6, H2, P4 | ESP32 classic |
| --- | --- | --- | --- | --- | --- |
| Buttons, LEDs, PWM, ADC, power cycling | yes | yes (no PWM on Timer4 pins D6, D13) | yes | yes | yes |
| Servo, WS2812, speaker | yes | yes | yes | yes | yes |
| Speaker "sounding" state per sample (`active`) and per-sound durations (`onCount`, `lastOnMs`, `longestOnMs`…) for time-window checks | yes | not run | not run | C3: yes | not run |
| I2C and SPI displays, I2C registers | yes | yes | yes | yes | yes |
| SH1106 I2C OLED, U8g2 page buffer | UNO: yes | not run | not run | C3: yes | not run |
| SSD1315 / SSD1309 I2C OLED (own command tables; U8g2 2.36.19 SSD1315/SSD1309/72x40 drivers, Adafruit SSD1306 2.5.17; text facts on C3) | UNO: yes | not run | not run | C3: yes | not run |
| ST7789V3 colour TFT on the `st7789` model (172x320, Adafruit ST7735 and ST7789 1.12.0) | UNO: yes | not run | not run | C3: yes | not run |
| SPI bus monitor for parts with no model (`spi-monitor`, interface level) | yes | not run | not run | C3, S3: yes | yes |
| DS3231 RTC, MAX30102 pulse oximeter (I2C) | yes | yes | yes | yes | yes |
| H-bridge motor drivers (TB6612FNG, L298N, DRV8833, RZ TA6586, TI L293D, HGSEMI and UMW L9110S) | yes | yes | yes | yes | yes |
| Stepper drivers A4988 and DRV8825 (STEP/DIR, ENABLE/SLEEP/RESET, microstep pins) | UNO: yes | not run | not run | C3: yes | not run |
| EEPROM (`EEPROM.h`, kept across power cycles, preset with `--eeprom`) | yes | yes | no model | no model | no model |
| Committed Flash writes (Preferences/NVS, LittleFS) kept across power cycles within one run; every run starts from the build image | no model | no model | no model | C3, S3: yes | yes |
| I2S amplifier and microphone | no hardware | no hardware | yes | yes | yes |
| VC0706 camera (UART) | yes | yes (Serial1) | yes | yes (Serial1; Serial2 on S3) | yes (Serial1, Serial2) |
| HX711 load cell ADC (Rob Tillaart HX711) | UNO: yes | not run | not run | C3: yes | not run |
| TM1637 4-digit 7-segment display (two-wire CLK/DIO, bit-banged) | yes | not run | not run | C3: yes | not run |
| ST7735, GC9A01 colour TFTs (SPI, real libraries) | UNO: yes | not run | not run | C3: yes | not run |
| ST7735S colour TFT (SPI) | model; no separate firmware case | not run | not run | not run | not run |
| ILI9488 colour TFT (18-bit SPI, Arduino_GFX 1.6.9) | UNO: HWSPI | not run | not run | C3: display driver + HAL DataBus adapter; the library's own ESP buses (Arduino_HWSPI, the default Arduino_ESP32SPI, Arduino_SWSPI) write GPIO/SPI registers directly and are refused before power-up with `DEVICE_DRIVER_BYPASSED` (C3/S3) | not run |
| 74HC595 shift register | yes | not run | not run | not run | not run |
| SHT30/SHT31/SHT35 temperature and humidity (I2C, descriptor) | yes | not run | not run | yes (S3) | not run |
| BME280 pressure, temperature and humidity (I2C, Adafruit) | UNO: yes | not run | not run | C3: yes | not run |
| BMP280 (I2C/SPI) and BME280 hardware SPI | UNO: yes | not run | not run | C3: yes | not run |
| BMP180 / BMP085 barometer (I2C) | yes | not run | not run | not run | not run |
| BH1750 ambient light sensor (descriptor) | yes | not run | not run | yes (S3) | not run |
| TMP102 temperature sensor (I2C, descriptor) | yes | not run | not run | yes (S3) | not run |
| PCF8574, MCP23017 I/O expanders; PCA9685 PWM; MCP4725 DAC (descriptors, Adafruit libraries) | UNO: yes | not run | not run | C3: yes | not run |
| SHT4x, HDC1080 temperature and humidity; ADS1115 ADC; INA3221 triple current monitor; ADXL345 accelerometer (I2C, descriptor) | yes | not run | not run | not run | not run |
| SHT2x / HTU21D temperature and humidity; ADS1015 ADC; SGP40 VOC raw signal, incl. the off-datasheet get_feature_set 0x202F real chips answer (I2C, descriptor) | offline tests only | not run | not run | not run | not run |
| Any simple I2C sensor from an inline descriptor (`i2c-sensor`) | yes | yes | yes | yes | yes |
| DS18B20 1-Wire thermometer | yes | not run | not run | no | no |
| INA219 current/power monitor (Adafruit) | UNO: yes | not run | not run | C3: yes | not run |
| INA226 current/power monitor | UNO: yes | not run | not run | C3: yes | not run |
| LIS3DH accelerometer (I2C) | UNO: yes | not run | not run | C3: yes | not run |
| HX710A/HX710B pressure ADC | yes | not run | not run | not run | not run |
| TCS3200 colour sensor (TCS3210, TCS230) | yes | not run | not run | no | no |
| VL6180X ToF ranging and ambient light (I2C) | UNO: yes | not run | not run | C3: yes | not run |
| VL53L1X ToF ranging (I2C, SparkFun 1.2.12) | UNO: yes | not run | not run | C3: yes | not run |
| VL53L0X ToF ranging (I2C, Pololu 1.3.1) | UNO: yes | not run | not run | C3: yes | not run |
| MPU-6050 accelerometer and gyroscope (I2C, Adafruit) | UNO: yes | not run | not run | C3: yes | not run |
| MPU-6500 / MPU-9250 accelerometer and gyroscope (I2C) | UNO: yes | not run | not run | C3: yes | not run |
| HMC5883L, QMC5883L magnetometers (GY-271, I2C) | UNO: yes | not run | not run | C3: yes | not run |
| SC7A20 accelerometer (I2C) | yes | not run | not run | not run | not run |
| SCD30 CO2, temperature and humidity (I2C) | UNO: yes | not run | not run | C3: yes | not run |
| SCD40 / SCD41 CO2, temperature and humidity (I2C) | UNO: Sensirion 1.1.0 | not run | not run | C3: Sensirion 1.1.0 | not run |
| SGP30 air quality sensor, TVOC/eCO2 (I2C) | UNO: Adafruit 2.0.3 | not run | not run | C3: SGP30 0.3.3 async API | not run |
| MH-Z19B CO2 sensor (UART, AlashMHZ19; the off-manual 0x85 "unlimited" read that WifWaf MH-Z19 uses is modelled from real-module captures, 0xA0/0xA2 are unmodeled) | UNO: yes | not run | not run | C3: yes | not run |
| MH-Z19C CO2 sensor (UART) | model; no separate firmware case | not run | not run | not run | not run |
| PMS5003 particulate matter sensor (UART, PMS Library) | UNO: yes | not run | not run | C3: yes | not run |
| PMS7003 particulate matter sensor (UART) | model; offline boundary tests | not run | not run | not run | not run |
| IR receiver with an NEC remote (VS1838B/TSOP382xx class, IRremote) | UNO: yes | not run | not run | C3: yes | not run |
| MFRC522 RFID reader with an ISO 14443 A card over SPI (MFRC522; MIFARE Classic MFAuthent, READ and WRITE modelled) | UNO: yes | not run | not run | C3: yes | not run |
| PN532 NFC controller with an ISO 14443 A card over I2C (Adafruit PN532; InDataExchange MIFARE Classic auth, read, write modelled) | UNO: yes | not run | not run | C3: yes | not run |
| MAX6675 type-K thermocouple converter, read-only SPI without MOSI (Adafruit "MAX6675 library" 1.1.2, bit-banged) | UNO: yes | not run | not run | C3: yes | not run |
| MAX31855 thermocouple converter with cold junction and OC/SCG/SCV faults, read-only SPI (Adafruit MAX31855 library 1.4.2) | UNO: hardware and software SPI | not run | not run | C3: hardware SPI (BusIO software SPI writes GPIO registers directly on ESP32 and is not seen) | not run |
| MAX31865 RTD converter, SPI modes 1/3, 1-shot, thresholds and fault detection cycles (descriptor; Adafruit MAX31865 library 1.6.2) | UNO: hardware and software SPI | not run | not run | C3: hardware SPI (same BusIO software-SPI limit) | not run |
| DFPlayer Mini MP3 module over UART (DFRobotDFPlayerMini) | UNO: yes | not run | not run | C3: yes | not run |
| HLK-LD2410 24 GHz presence radar (UART at 256000, MyLD2410) | no: SoftwareSerial cannot receive 256000 | not run | not run | C3: yes | not run |
| TSL2591 high dynamic range light sensor (I2C) | UNO: yes | not run | not run | C3: yes | not run |
| TCS34725 RGB colour sensor (I2C, Adafruit TCS34725 1.4.4 default reads; see note) | UNO: yes | not run | not run | C3: yes | not run |
| AS5600 magnetic rotary encoder (I2C, RobTillaart AS5600 0.6.7) | UNO: yes | not run | not run | C3: yes | not run |
| BMP388 pressure and temperature (I2C, Adafruit BMP3XX 2.1.6) | UNO: yes | not run | not run | C3: yes | not run |
| ENS160 air quality, AQI/TVOC/eCO2 (I2C, ENS160 - Adafruit Fork 3.0.1) | UNO: yes | not run | not run | C3: yes | not run |
| PAJ7620U2 gesture sensor (I2C, RevEng PAJ7620 1.5.0; gestures are injected) | UNO: yes | not run | not run | C3: yes | not run |
| LM75 family temperature sensors (TI LM75B/C as `lm75`, NXP LM75A/LM75B, TMP75, TMP275; I2C) | yes | not run | not run | not run | not run |
| Rotary encoder with push switch, EC11 20d20p (Encoder) | UNO: yes | not run | not run | C3: yes | not run |
| AHT10 and factory-calibrated AHT20 (I2C, Adafruit AHTX0) | UNO: yes | not run | not run | C3: yes | not run |
| AHT25/AHT30 temperature and humidity (I2C) | model; no firmware case | not run | not run | not run | not run |
| DS1307 real-time clock (I2C, RTClib) | UNO: yes | not run | not run | C3: yes | not run |
| BME680 / BME688 gas, pressure, humidity and temperature (I2C, hardware SPI) | UNO: yes | not run | not run | C3: yes | not run |
| GNSS NEO-6M, NMEA over UART (TinyGPSPlus) | UNO: yes (SoftwareSerial) | not run | not run | C3: yes (Serial1) | not run |
| GNSS AT6558/AT6558R | model; no firmware case | not run | not run | not run | not run |
| 4x3 membrane matrix keypad (Keypad) | UNO: yes | not run | not run | C3: yes | not run |
| Other membrane matrix keypad sizes | model; no firmware case | not run | not run | not run | not run |
| Low-side MOSFET/transistor switch (`low-side-switch`), ULN2003 unipolar stepper (`uln2003-stepper`), dynamic bus gates (`bus-gate`) | UNO: yes | not run | not run | C3: yes | not run |
| Audio codec & players (`wm8960` I2S/I2C codec, `audio-amp`, `yx5300`, `jq-dy-player`, `trigger-player`, `syn6288`) | UNO: yes (UART/GPIO) | not run | not run | C3: yes (incl. WM8960 I2S) | not run |
| CAN, AT modems, serial HMI & UART modules (`mcp2515`, `esp-at`, `at-modem`, `serial-hmi`, `rs485`, `rs232`, `uart-bridge`, `uart-event`, `fingerprint`) | UNO: yes | not run | not run | C3: yes | not run |
| Additional gas, radar, motion, magnetic, thermal & environmental sensors (`winsen-gas`, `ld2450`, `bma400`, `amg8833`, `mt6701`, `ad9833`, `ms5611`/`ms5803`/`ms5837`, `lsm6ds3`/`lsm6dso`, `veml7700`, `opt3001`/`opt3002`, `bmp580`, `lps25h`/`lps35hw`, `xl9535`/`xl9555`, `qmc5883p`, `ak09911`, `mcp9808`/`mcp9600`, `max31856`, `max17043`/`max17044`, `shtc3`, `htu31d`, etc. — 191 total types; run `iterb sim-devices`) | UNO: yes | not run | not run | C3: yes (representative HAL paths + chip-specific cases) | not run |
| DHT, HC-SR04 | yes (bit-level timing) | yes (bit-level timing) | yes (bit-level timing) | Adafruit DHT library and `pulseIn()` only | Adafruit DHT library and `pulseIn()` only |
| FastLED strips | yes | not run | yes | S3: yes; C3: with `-DFL_NO_EXCEPT=` in `build_opt.h`; C5, C6, H2, P4: fail up front | yes |
| Wi-Fi (`wifi-ap` virtual LAN + `wifi-client` virtual phone joining firmware soft AP) | no radio | no radio | no radio model | C3, S3, C5, C6: yes; H2, P4 have no Wi-Fi | no radio model; firmware fails up front |
| BLE (`ble-central` virtual phone + `ble-peripheral` virtual GATT server/beacon) | no radio | no radio | no radio model | C3, S3: yes; C5, C6, H2: firmware fails up front | yes |
| Deep sleep (`esp_deep_sleep_start`): fast-forward to the wake, RTC memory kept, wake cause; firmware restarts and panics reported | no model | no model | no model | C3, S3: yes (timer, C3 GPIO, S3 ext0/ext1); C5, C6, H2, P4: same shim, not run; ULP wake stops the run | not fast-forwarded (QEMU wall clock); panics reported |

E3 library coverage is scoped to the fixtures in `test/sim/e3-closeout.firmware.test.mjs` (pinned versions, UNO AVR 1.8.8 and ESP32-C3 core 3.3.12), plus the existing `e3-libraries`, `e3-peripherals`, `models` and `published` firmware tests. A model or family name does not imply every variant was tested. SGP30 on C3 uses Rob Tillaart 0.3.3 asynchronous calls with elapsed-time checks (init 10 ms, read gates 13/26 ms); Adafruit 2.0.3 also runs on C3/S3 now that commands complete at their datasheet typical durations (see below). MPU9250 coverage is accelerometer/gyro/temperature, not the separate AK8963 magnetometer. HMC5883L and MPU9250_WE expectations account explicitly for their library conversion coefficients while preserving datasheet raw values. SCD40/41 on UNO and C3 use Sensirion I2C SCD4x 1.1.0; on C3 its `delay(1)` reads land inside the Table 9 1 ms bound and are counted `unmodeled` (see below); the tests also check datasheet raw words. ILI9488 on C3 uses the unmodified Arduino_ILI9488_18bit display driver with a fixture transport implementing its public Arduino_DataBus interface through SPI and digitalWrite; the default Arduino_HWSPI direct GPIO path bypasses the shim and is rejected before execution with `DEVICE_DRIVER_BYPASSED` (`SIM_DEVICE_UNSUPPORTED` in fail mode). Like the existing TFT_eSPI check, this is conservative library-level attribution to SPI devices, not runtime pin analysis. Invalid scene values are distinct from register saturation and from missing-address/unpowered behavior. `e3-boundaries.test.mjs` adds offline input, address and power boundaries for TSL2591, VL6180X, SCD30, MH-Z19 and PMS; it does not claim those negative paths ran through the real libraries.

Command timing of command/response sensors: a command completes at the datasheet **typical** execution time when the datasheet gives one (SHT2x/HTU21D measurement, SHT4x measurement and power-up, SGP30 Table 10, SGP40 Table 8); the tables are quoted in each model file header. Where the datasheet gives only an upper bound (SHT2x/HTU21D soft reset "less than 15 ms", SHT4x soft reset tSR max 1 ms, every SCD4x command: Table 9 / "Max. command duration") the bound is when the chip is guaranteed ready, not how long it takes: left alone, the command completes at the bound; a read header or a new command that arrives inside it is handled as if the command had already completed (the answer is read, a single-shot measurement is taken then, the new command runs) and counted as `unmodeled` with `atUs` (how far into the window) and `maxUs` (the bound), because the datasheet does not say how the chip answers there. On ESP32 cores `delay(n)` is `vTaskDelay(n)` and waits between n−1 and n ms, so libraries that wait exactly the bound reach the chip inside it: Sensirion I2C SCD4x 1.1.0 (`delay(1)` before reading; the read header comes 600–975 µs after the command on ESP32-C3), Adafruit SHT4x 1.0.5 (`delay(1)` after soft reset) and Adafruit HTU21DF 1.1.2 (`delay(15)`). They read values in the simulator, as on boards, and the result says they relied on the chip being faster than the datasheet bound. SHT2x 0.5.6 (Rob Tillaart) sends its first measurement right after the soft reset without any wait: it now runs and is counted `unmodeled` with `atUs: 0`. A stated hold is different: SCD4x `stop_periodic_measurement` says the sensor "will only respond to other commands 500 ms after" (3.6.3), so commands inside those 500 ms are still refused (`rejected`, reason `busy`).

UART command/response modules (AT modems, `uart-bridge` configuration, LD2410/LD2450, MH-Z19, Winsen, DFPlayer/YX5300, JQ/DY players, SYN6288, VC0706) give no response latency in their manuals, so no processing-time constant is used: a reply starts once the port has been quiet for one 8N1 character time (no MCU byte in flight or received, the module's own echo sent). For AT command lines this puts the reply after the LF the host appends to CR (ITU-T V.250 §5.6.1) and after its echo, so a SoftwareSerial host, which cannot receive while it transmits, reads the `OK` intact (HOST_CONTRACT §12.1).

Deep sleep with a circuit (esp-emu): the shim takes over `esp_deep_sleep_start`, the CPU stops executing and the virtual clock moves event to event (stimuli, device timers, check and probe samples, the wake) instead of in 3 ms slices, so a design that measures every 30 minutes and sleeps in between runs two hours of firmware time in seconds. The wake is a reset with RTC memory (`RTC_DATA_ATTR`) kept, `esp_sleep_get_wakeup_cause()` and `esp_reset_reason()` as on silicon, held pins (`gpio_hold_en`, per the ESP-IDF rules) kept and the rest released while asleep. On ESP32-C3 a sleep with timer and/or GPIO wake-up runs natively on esp-emu 1.3.0: it prints `rst:0x5 (DSLEEP)` and RTC memory and the wake facts come from the emulated hardware (`deepSleeps[].native`); other wake sources and chips are carried by the shim. The result's `sleep` and the `deep-sleep` / `sleep-skip` events say exactly which spans were skipped; `boot.restarts` lists every restart that was not a power-on, with a reason (`panic` with its text, `sw`, watchdogs, `deep-sleep`) and `unexpected`. Light sleep (`esp_light_sleep_start`): on ESP32-C3 with only a timer wake-up esp-emu 1.3.0 sleeps and resumes the chip itself; the call returns `ESP_OK` with RAM, pins and `esp_timer` continuity kept, the span is recorded in `sleep.lightSleeps` and counted as sleep, and long sleeps are fast-forwarded. Where the emulator cannot do it faithfully (S3/C5/C6/H2/P4 do not return from light sleep; a C3 light sleep that also arms a GPIO/UART/Wi-Fi/BT wake; a host PWM/RMT waveform still running) the run stops at the sleep with `stoppedBy: 'light-sleep-unsupported'` and a structured `unsupported.gap`. See `docs/HOST_CONTRACT.md` §18 and §18.5.

Chip names map to device types through the datasheet-checked `chips` list of each device description (HOST_CONTRACT §19), not by name similarity. SSD1315 and SSD1309 differ from SSD1306 in their command tables (argument counts, IREF/fade/zoom/content scroll, no charge pump and a command lock on SSD1309), so they are their own types; opcodes outside a table and effects the frame does not render count as `unmodeled`. ST7789V3 equals ST7789V for every modelled command and is declared on `st7789`. BME688 has its own model (`bme688` / `bme688-spi`) separate from BME680. TCS34725: TYPE 00 reads advance through the data block 0x14..0x1B, unlike the literal TAOS135 Table 4 (which repeats the same register); this follows how the main libraries are used on real chips and has not been checked on hardware: Adafruit TCS34725 1.4.4 `Adafruit_TCS34725.cpp` `read16()` (lines 72–77; `getRawData()` lines 207–210), hideakitai TCS34725 0.1.2 `TCS34725.h` `update()` (lines 224–232, eight bytes from 0x14) and DFRobot_TCS34725 1.0.0 `DFRobot_TCS34725.cpp` `readReg()`/`readRegword()` (lines 193–215; called at lines 73–76). Other registers, writes and reads past 0x1B keep Table 4 (the last one is reported as `unmodeled`). BMP388: register 0x30 reads the trimming CRC that Bosch-derived drivers check; that value comes from the drivers, not from the datasheet. ENS160: the STANDARD-mode data period (default 1 s) is a model parameter; the datasheet does not give it. PAJ7620U2: gesture recognition is not modelled; the `gesture` action sets the interrupt flag the chip would set.

The SH1106, MPU6050, BME280, AHT, DS1307 and INA219 rows link to the scope exercised by [the real library fixtures](test/sim/e3-libraries.firmware.test.mjs). AHTX0 2.0.6 initializes AHT10 but rejects an uncalibrated AHT20 because it sends the AHT10 initialization command.

[Register-pin library fixtures](test/sim/register-pins.firmware.test.mjs) exercise PCF8574 1.1.2, MCP23017 2.3.2, PWM Servo Driver 3.0.3 and MCP4725 2.0.2 from Adafruit on UNO and C3, including MCU GPIO/ADC readback, wrong address and power cycles. Digital and PWM outputs can also feed `net:` peripheral nets. MCP23017 currently models BANK=0 sequential IODIR/IPOL/GPIO/OLAT/GPPU; interrupt-on-change and other addressing modes emit `unmodeled`. PCA9685 uses a nominal 25 MHz oscillator; external clock, address aliases and analog drive strength are outside the model. MCP4725 models fast/DAC-register writes, factory midscale and unloaded power-down grounding; EEPROM programming emits `unmodeled` and does not claim persistence. An unwired DAC output is observable as voltage state; a wired output requires an MCU ADC pin. Floating analog inputs, output impedance and electrical settling are not modeled.

The encoder, HX711, keypad and NEO-6M rows are covered by [the real input fixtures](test/sim/e3-peripherals.firmware.test.mjs).

Not every cell has a dedicated test on every board in its column: `test/sim/firmware.test.mjs` and `test/sim/boards.test.mjs` (`npm run test:sim`) list what actually ran. MAX7219, SSD1680 and parallel HD44780 were verified on UNO, ESP32-C3, classic ESP32 and Pico; I2S on C3, S3, classic ESP32 and Pico; the camera, DHT and HC-SR04 on UNO, Pico (except HC-SR04) and every chip in the ESP32 family columns. DS3231 (Adafruit RTClib) and MAX30102 (SparkFun MAX3010x) on UNO and ESP32-C3; H-bridges and EEPROM on UNO (`test/sim/models.firmware.test.mjs`); HX711 on UNO and C3 (Rob Tillaart HX711 0.6.6); TM1637 (avishorp TM1637Display 1.2.0) on UNO and ESP32-C3. Combinations marked "no" or "not yet" fail up front with `SIM_DEVICE_UNSUPPORTED`.

Pin names come from the board's own variant (`D6` is GP0 on a XIAO RP2040). Pico 2, Nano Every, SAMD, nRF52 and Teensy have no device world.

**STM32** runs on Renode's chip models with no firmware changes and no shim, so Arduino, HAL, FreeRTOS and bare-metal code all work the same way. Buttons, LEDs, PWM, ADC, Servo, WS2812, speakers, I2C and SPI devices, UART devices, DHT, HC-SR04 and power cycling are verified on Blue Pill and Black Pill (`test/sim/stm32.test.mjs`); Nucleo-F401RE verified with `D13`/`A0` board names. USB is not modelled, so firmware talking over USB CDC needs a UART for its console. There is no I2S, Wi-Fi or BLE model. Adafruit's ST77xx library does not compile against STM32duino 3.0 (it includes a missing `wiring_private.h`); the ST7789 device itself works.

On ESP boards, peripherals are reached through a firmware shim on the Arduino HAL (plus the IDF RMT TX API, `pulseIn()`, the Adafruit DHT library's read path and `Serial1`/`Serial2`). **Before power-on, iterb reads the firmware's ELF symbols and checks them against a table:**

- Firmware that cannot run here fails with `SIM_FIRMWARE_UNSUPPORTED` instead of hanging: Wi-Fi on classic ESP32, BLE on ESP32-C5/C6/H2.
- A driver that bypasses the shim (FastLED on chips where it picks the parallel-IO driver, TFT_eSPI, `spi_device_*`, IDF I2C drivers, legacy `driver/i2s.h` and `driver/rmt.h`) fails with `SIM_DEVICE_UNSUPPORTED` when a device in the circuit would receive no data. Otherwise it appears in the `warnings` field of the result (`[{driver, symbols, message}]`) and in the log.
- HC-SR04 and DHT have no cycle-accurate pins on ESP: they fail with `SIM_DEVICE_UNSUPPORTED` unless the firmware really calls `pulseIn()`/`pulseInLong()` or reads through the Adafruit DHT sensor library. Hand-written bit timing and other DHT or ultrasonic libraries are not supported there, and the width of the HC-SR04 trigger pulse is not checked.
- The table only knows what has been checked. A library outside it that writes peripheral registers still reaches nothing, silently.

TFT_eSPI writes SPI registers directly, so its panel receives no data (reported, not simulated), though its text is still observed; Adafruit GFX display drivers work. TFT_eSPI 2.5.43 crashes in `init()` on S3/C3 with arduino-esp32 3.x (wrong default SPI port, on real hardware too) unless built with `-DUSE_FSPI_PORT`. `Serial1.onReceive()` callbacks do not fire in simulation. UART0 carries the simulation protocol, so a UART device can only talk through `Serial1`/`Serial2`; if no firmware UART opened its pins during the run, that is reported in `warnings`. FastLED 3.10.8 does not compile on RISC-V ESP32 chips (a `noexcept` mismatch inside the library, same error from `arduino-cli`); LedControl does not compile on ESP32 (`avr/pgmspace.h`). The Wi-Fi virtual LAN only answers what the circuit declares; it does not reach the real internet. It does run a time server by default (NTP, RFC 5905): common public NTP names resolve to it and the time is the circuit's `ntp.time` plus the simulated clock, so `configTime()`/`getLocalTime()` work and are repeatable. TLS is not answered: a ClientHello is recorded with its SNI and the connection is reset. HTTP routes can select a response by method and path and optionally record the completed request body. Set wifi-ap.mqtt to model a plaintext MQTT 3.1.1 broker and use mqtt-disconnect to verify reconnect behavior. A connection to an undeclared service whose first bytes are neither an HTTP request nor a TLS ClientHello is recorded as `unanswered` with the recognized protocol (`mqtt`, or `null`) and its first bytes, then reset; UDP records say whether anything answered. ESP32 results carry `radio`: which radios the firmware links (Wi-Fi, soft AP, ESP-NOW, BLE, SNTP, TLS) and, with a circuit, the Wi-Fi credentials the firmware handed to the driver (and whether they came from storage: a `wifi-ap` is provisioned by default, its credentials are pre-written into the NVS partition so `WiFi.begin()`/WiFiManager connect unchanged) and the driver's own connect/disconnect reasons (see docs/HOST_CONTRACT.md §16).

## Roadmap

- More simulators: nRF52840, SAMD51, RA4M1 native-USB boards (need peripheral models beyond stock Renode), RP2350.
- Network uploads (OTA via `mdns-discovery`) and programmer-based uploads; virtual targets for esptool (esp-emu `--uart-tcp`).
- Remote/shared core & object cache.
- probe-rs as a second debug server for ARM SWD probes (OpenOCD is already wired from the platform data).
- Single-file executables for machines without Node.js.

## Requirements

Node.js ≥ 20.19.0 (22 LTS recommended; `avr8js` requires `>= 20.19.0`). System `tar` handles `.tar.xz` and `.tar.bz2` packages (install `xz-utils bzip2` on Linux).
On Windows, if system `tar` lacks built-in bzip2 support, iterb streams modern `.tar.bz2` and `.tbz2` packages through its own decoder. No separate `bzip2.exe` is needed.
`.zip`, `.tar.gz` and `.tar.zst` are extracted in-process.

## License

Apache-2.0 (see [LICENSE](LICENSE) and [NOTICE](NOTICE)); version 0.2.0 alone was published under GPL-3.0-only. Toolchains, cores and simulators that `iterb` downloads keep
their own upstream licenses — see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Contributions: [CONTRIBUTING.md](CONTRIBUTING.md)
(DCO sign-off); security reports: [SECURITY.md](SECURITY.md).
