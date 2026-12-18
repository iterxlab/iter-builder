#!/usr/bin/env bash
# Reproducible cleanroom build script for esp8266_emu.wasm + esp8266_emu.mjs.
# Upstream core: https://github.com/digitake/esp8266-emulator (MIT License)
# Pinned commit: c4c840d59b6081c01cab56c6079fc089243c294d
# Toolchain: Emscripten 7.0.5 (emcc -O3 -std=gnu11 -DITERB_WASM)
#
# Usage:
#   EMSDK_ENV=/path/to/emsdk_env.sh UPSTREAM_DIR=/path/to/digitake-esp8266-emulator ./build-wasm.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
UPSTREAM_DIR="${UPSTREAM_DIR:?Set UPSTREAM_DIR to a checkout of digitake/esp8266-emulator @ c4c840d59b6081c01cab56c6079fc089243c294d}"
if [ -n "${EMSDK_ENV:-}" ]; then
  # shellcheck disable=SC1090
  source "$EMSDK_ENV" >/dev/null 2>&1
fi

TMP_BUILD="$(mktemp -d)"
trap 'rm -rf "$TMP_BUILD"' EXIT

mkdir -p "$TMP_BUILD/src"
cp "$UPSTREAM_DIR/src/"{cpu.c,soc.c,rom.c,crypto.c,crypto.h,chip_profile.c,chip_profile.h,emu.h} "$TMP_BUILD/src/"
cp "$SCRIPT_DIR/wasm_bridge.c" "$TMP_BUILD/src/wasm_bridge.c"

python3 - "$TMP_BUILD/src" << 'PYEOF'
import pathlib, sys
src = pathlib.Path(sys.argv[1])

emu_h = (src / "emu.h").read_text()
emu_h = emu_h.replace(
    "enum stop_reason { STOP_NONE = 0, STOP_RET, STOP_RESET, STOP_HALT, STOP_QUIT };",
    "enum stop_reason { STOP_NONE = 0, STOP_RET, STOP_RESET, STOP_HALT, STOP_QUIT, STOP_SLICE };"
).replace(
    "#define PERI_SIZE      0x00010000u",
    "#define PERI_SIZE      0x00010000u\n#define BRIDGE_BASE    0x3FF40000u\n#define BRIDGE_SIZE    0x00000100u"
) + """
#ifdef ITERB_WASM
void soc_set_rng_seed(uint32_t seed);
uint32_t iterb_bridge_read(uint32_t off);
void iterb_bridge_write(uint32_t off, uint32_t val);
void iterb_spi_transfer(uint32_t mode, uint32_t duplex, uint8_t *buf, uint32_t nbytes);
void iterb_pin_driver(uint64_t tick, int pin, int out, int pull);
#endif
"""
(src / "emu.h").write_text(emu_h)

cpu_c = (src / "cpu.c").read_text()
cpu_c = cpu_c.replace(
    "        if (E.tick >= E.next_event) soc_events();\n        if (E.irq_req) take_irq();",
    "        if (E.tick >= E.next_event) soc_events();\n#ifdef ITERB_WASM\n        if (E.stop && stop_pc == 0) { E.fault_jmp = prev; return E.stop; }\n#endif\n        if (E.irq_req) take_irq();",
    1,
)
(src / "cpu.c").write_text(cpu_c)

soc_c = (src / "soc.c").read_text()
soc_c = soc_c.replace(
    "static uint32_t rng_state = 0x9E3779B9u;",
    "static uint32_t rng_state = 0x9E3779B9u;\n#ifdef ITERB_WASM\nvoid soc_set_rng_seed(uint32_t seed) { rng_state = seed ? seed : 0x9E3779B9u; }\n#endif",
    1,
).replace(
    "    int is_gpio = pin_func(pin) == gpio_func_of(pin);\n    if (is_gpio && (gpio_en >> pin & 1)) return (gpio_out >> pin) & 1;",
    "    int is_gpio = pin_func(pin) == gpio_func_of(pin);\n    if (is_gpio && (gpio_en >> pin & 1)) {\n        int out = (gpio_out >> pin) & 1;\n        if (!(gpio_pin[pin] & 4) || out == 0) return out;\n    }",
    1,
).replace(
    "void pin_edge(int pin, int level, char mode);   // main.c: timestamped transition record\n\nstatic void gpio_eval(void)",
    """void pin_edge(int pin, int level, char mode);   // main.c: timestamped transition record
#ifdef ITERB_WASM
static int8_t drv_out_now[17];
static int8_t drv_pull_now[17];
static void mcu_driver_of(int pin, int *out, int *pull)
{
    if (pin == 16) {
        if (gp16_en & 1) { *out = (int)(gp16_out & 1); *pull = -1; }
        else { *out = -1; *pull = (gp16_func & (1u << 3)) ? 0 : -1; }
        return;
    }
    int is_gpio = pin_func(pin) == gpio_func_of(pin);
    int pu = (peri[(0x800 + iomux_off[pin]) / 4] & 0x80) ? 1 : -1;
    if (is_gpio && ((gpio_en >> pin) & 1)) {
        int o = (int)((gpio_out >> pin) & 1);
        if ((gpio_pin[pin] & 4) && o == 1) { *out = -1; *pull = pu; }
        else { *out = o; *pull = -1; }
    } else {
        *out = -1;
        *pull = is_gpio ? pu : -1;
    }
}
#endif

static void gpio_eval(void)""",
    1,
).replace(
    """        if (m != mode_now[p] || (changed >> p & 1)) {
            mode_now[p] = m;
            pin_edge(p, (int)((nl >> p) & 1), m);
            pins_dirty = 1;
        }""",
    """        if (m != mode_now[p] || (changed >> p & 1)) {
            mode_now[p] = m;
            pin_edge(p, (int)((nl >> p) & 1), m);
            pins_dirty = 1;
        }
#ifdef ITERB_WASM
        int dout = -1, dpull = -1;
        mcu_driver_of(p, &dout, &dpull);
        if (dout != drv_out_now[p] || dpull != drv_pull_now[p]) {
            drv_out_now[p] = (int8_t)dout;
            drv_pull_now[p] = (int8_t)dpull;
            iterb_pin_driver(E.tick, p, dout, dpull);
        }
#endif""",
    1,
).replace(
    "    level_now = 0;\n    memset(mode_now, 0, sizeof mode_now);",
    "    level_now = 0;\n    memset(mode_now, 0, sizeof mode_now);\n#ifdef ITERB_WASM\n    for (int p = 0; p <= 16; p++) { drv_out_now[p] = -2; drv_pull_now[p] = -2; }\n#endif",
    1,
).replace(
    "    case 0x200: soc_flash_command(v); break;                  // SPI0 CMD",
    """    case 0x200: soc_flash_command(v); break;                  // SPI0 CMD
#ifdef ITERB_WASM
    case 0x100:                                               // SPI1 (HSPI) CMD
        if (v & (1u << 18)) {
            static const uint8_t bitrev[16] = {0,8,4,12,2,10,6,14,1,9,5,13,3,11,7,15};
            uint32_t u = peri[0x11C / 4];
            uint32_t u1 = peri[0x120 / 4];
            uint32_t ctrl = peri[0x108 / 4];
            uint32_t pinr = peri[0x12C / 4];
            int has_mosi = (u & (1u << 27)) != 0;
            int has_miso = (u & (1u << 28)) != 0;
            int duplex = (u & 1u) != 0;
            uint32_t mosi_bits = has_mosi ? (((u1 >> 17) & 0x1FFu) + 1u) : 0u;
            uint32_t miso_bits = has_miso ? (((u1 >> 8) & 0x1FFu) + 1u) : 0u;
            uint32_t bits = (duplex || has_mosi) ? mosi_bits : miso_bits;
            uint32_t nbytes = (bits + 7u) / 8u;
            if (nbytes > 64u) nbytes = 64u;
            if (nbytes > 0u) {
                uint8_t buf[64];
                int mosi_base = (u & (1u << 25)) ? (0x160 / 4) : (0x140 / 4);
                int miso_base = (u & (1u << 24)) ? (0x160 / 4) : (0x140 / 4);
                int wr_lsb = (ctrl & (1u << 26)) != 0;
                int rd_lsb = (ctrl & (1u << 25)) != 0;
                for (uint32_t i = 0; i < nbytes; i++) {
                    uint8_t b = (has_mosi || duplex) ? (uint8_t)(peri[mosi_base + (i >> 2)] >> ((i & 3u) * 8u)) : 0xFFu;
                    if (wr_lsb) b = (uint8_t)((bitrev[b & 15u] << 4) | bitrev[b >> 4]);
                    buf[i] = b;
                }
                uint32_t cpol = (pinr >> 29) & 1u;
                uint32_t cpha_raw = (u >> 7) & 1u;
                uint32_t mode = (cpol << 1) | (cpol ? (cpha_raw ^ 1u) : cpha_raw);
                iterb_spi_transfer(mode, (duplex || has_miso) ? 1u : 0u, buf, nbytes);
                if (duplex || has_miso) {
                    for (uint32_t i = 0; i < nbytes; i++) {
                        uint8_t b = buf[i];
                        if (rd_lsb) b = (uint8_t)((bitrev[b & 15u] << 4) | bitrev[b >> 4]);
                        uint32_t wi = (uint32_t)miso_base + (i >> 2);
                        uint32_t sh = (i & 3u) * 8u;
                        peri[wi] = (peri[wi] & ~(0xFFu << sh)) | ((uint32_t)b << sh);
                    }
                }
            }
            peri[0x100 / 4] &= ~(1u << 18);
        }
        break;
#endif""",
    1,
).replace(
    "    if (a - DPORT_BASE < DPORT_SIZE) return dport_read((a - DPORT_BASE) & ~3u);",
    "    if (a - DPORT_BASE < DPORT_SIZE) return dport_read((a - DPORT_BASE) & ~3u);\n#ifdef ITERB_WASM\n    if (a - BRIDGE_BASE < BRIDGE_SIZE) return iterb_bridge_read((a - BRIDGE_BASE) & ~3u);\n#endif",
    1,
).replace(
    "    if (a - DPORT_BASE < DPORT_SIZE) { dport_write((a - DPORT_BASE) & ~3u, v); return 1; }",
    "    if (a - DPORT_BASE < DPORT_SIZE) { dport_write((a - DPORT_BASE) & ~3u, v); return 1; }\n#ifdef ITERB_WASM\n    if (a - BRIDGE_BASE < BRIDGE_SIZE) { iterb_bridge_write((a - BRIDGE_BASE) & ~3u, v); return 1; }\n#endif",
    1,
).replace(
    "static int is_mmio(uint32_t a) { return a - PERI_BASE < PERI_SIZE || a - DPORT_BASE < DPORT_SIZE; }",
    "#ifdef ITERB_WASM\nstatic int is_mmio(uint32_t a) { return a - PERI_BASE < PERI_SIZE || a - DPORT_BASE < DPORT_SIZE || a - BRIDGE_BASE < BRIDGE_SIZE; }\n#else\nstatic int is_mmio(uint32_t a) { return a - PERI_BASE < PERI_SIZE || a - DPORT_BASE < DPORT_SIZE; }\n#endif",
    1,
).replace(
    """    if (now >= E.slice_end) {
        E.slice_end = now + SLICE_TICKS;
        soc_schedule();
        host_service();
    }""",
    """    if (now >= E.slice_end) {
#ifdef ITERB_WASM
        E.slice_end = UINT64_MAX;
        E.stop = STOP_SLICE;
#else
        E.slice_end = now + SLICE_TICKS;
        soc_schedule();
        host_service();
#endif
    }""",
    1,
)
(src / "soc.c").write_text(soc_c)
PYEOF

emcc -O3 -std=gnu11 -DITERB_WASM -Wall -Wextra -Wno-unused-parameter -Wno-sign-compare \
    -I"$TMP_BUILD/src" \
    "$TMP_BUILD/src/cpu.c" \
    "$TMP_BUILD/src/soc.c" \
    "$TMP_BUILD/src/rom.c" \
    "$TMP_BUILD/src/crypto.c" \
    "$TMP_BUILD/src/chip_profile.c" \
    "$TMP_BUILD/src/wasm_bridge.c" \
    -lm \
    -sMODULARIZE=1 \
    -sEXPORT_ES6=1 \
    -sENVIRONMENT=node,worker,web \
    -sFILESYSTEM=0 \
    -sSUPPORT_LONGJMP=emscripten \
    -sALLOW_MEMORY_GROWTH=1 \
    -sINITIAL_MEMORY=33554432 \
    -sEXPORTED_FUNCTIONS='["_malloc","_free","_emu_init","_emu_detect_flash_size","_emu_flash_ptr","_emu_flash_size","_emu_boot","_emu_run_until","_emu_tick_lo","_emu_tick_hi","_emu_epoch_lo","_emu_epoch_hi","_emu_cycles_lo","_emu_cycles_hi","_emu_cpu_mhz","_emu_cur_pc","_emu_waiting","_emu_stage","_emu_halt_reason","_emu_uart_tx_ptr","_emu_uart_tx_len","_emu_uart_tx_clear","_emu_uart_rx","_emu_gpio_set_input","_emu_notify_net","_emu_pin_events_ptr","_emu_pin_events_count","_emu_pin_events_clear","_emu_scratch_ptr","_emu_scratch_cap","_emu_read_guest","_emu_write_guest","_emu_free"]' \
    -sEXPORTED_RUNTIME_METHODS='["HEAPU8","HEAP8","HEAPU32","UTF8ToString","stringToUTF8"]' \
    -o "$SCRIPT_DIR/esp8266_emu.mjs"

python3 - "$SCRIPT_DIR/esp8266_emu.wasm" "$SCRIPT_DIR/esp8266_emu_wasm.mjs" "$UPSTREAM_COMMIT" <<'PYEOF'
import base64, hashlib, pathlib, sys
wasm_path = pathlib.Path(sys.argv[1])
out_path = pathlib.Path(sys.argv[2])
commit = sys.argv[3]
raw = wasm_path.read_bytes()
sha = hashlib.sha256(raw).hexdigest()
b64 = base64.b64encode(raw).decode("ascii")
chunks = [f"  '{b64[i:i+120]}'," for i in range(0, len(b64), 120)]
out = "\n".join([
    "/**",
    " * [INPUT]: ./esp8266_emu.mjs (Emscripten ES6 glue).",
    " * [OUTPUT]: Pure-ASCII base64-encoded cleanroom MIT LX106 WASM payload (ESP8266_EMU_WASM_BASE64) and cached loader createEsp8266Wasm().",
    " * [POS]: sim/engines/esp8266/wasm; generated by build-wasm.sh so package diffs stay 100% text-only (compatible with pnpm patch).",
    f" * [PROVENANCE]: digitake/esp8266-emulator@{commit} (MIT), raw={len(raw)} bytes, sha256={sha}",
    " * [PROTOCOL]: Regenerate via build-wasm.sh when WASM changes, then check AGENTS.md",
    " */",
    "import createRawModule from './esp8266_emu.mjs';",
    "",
    "export const ESP8266_EMU_WASM_BASE64 = [",
    *chunks,
    "].join('');",
    "",
    "let compiledPromise = null;",
    "",
    "function getCompiledModule() {",
    "  compiledPromise ??= WebAssembly.compile(Buffer.from(ESP8266_EMU_WASM_BASE64, 'base64'));",
    "  return compiledPromise;",
    "}",
    "",
    "export default async function createEsp8266Wasm(moduleArg = {}) {",
    "  const wasmMod = await getCompiledModule();",
    "  return createRawModule({",
    "    ...moduleArg,",
    "    instantiateWasm(imports, receiveInstance) {",
    "      WebAssembly.instantiate(wasmMod, imports).then((instance) => receiveInstance(instance, wasmMod));",
    "      return {};",
    "    },",
    "  });",
    "}",
    "",
])
out_path.write_text(out, encoding="ascii")
wasm_path.unlink()
PYEOF

ls -lh "$SCRIPT_DIR/esp8266_emu.mjs" "$SCRIPT_DIR/esp8266_emu_wasm.mjs"
