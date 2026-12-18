/*
 * Cleanroom WebAssembly host bridge for the MIT-licensed LX106 ESP8266 emulator core.
 * Provides controlled virtual-clock stepping (emu_run_until), UART0/UART1 buffers,
 * timestamped MCU GPIO driver events, native HSPI callbacks, and a synchronous
 * MMIO host bridge at 0x3FF40000 for iter-builder simulation circuits.
 */
#include "emu.h"
#include <emscripten.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>


enum {
    RJ_SOFT = 3,
    RJ_WDT  = 4,
    RJ_HALT = 5,
};

enum {
    RUN_SLICE      = 0,
    RUN_SOFT_RESET = 1,
    RUN_WDT_RESET  = 2,
    RUN_HALT       = 3,
};

#define UART_BUF_CAP 16384u
#define PIN_EVENT_CAP 4096u
#define SCRATCH_CAP 4096u

typedef struct {
    uint32_t tick_lo;
    uint32_t tick_hi;
    uint8_t  pin;
    int8_t   out;
    int8_t   pull;
    uint8_t  pad;
} pin_event_t;

static uint8_t uart_tx_buf[2][UART_BUF_CAP];
static uint32_t uart_tx_len[2];

static pin_event_t pin_events[PIN_EVENT_CAP];
static uint32_t pin_event_count;

static uint8_t scratch_buf[SCRATCH_CAP];
static char halt_msg[512];
static char log_buf[512];

static uint32_t bridge_arg[4];
static uint32_t bridge_ret;
static uint32_t net_poll_fn;
static int net_pending;
static int net_busy;

/* JS host callbacks attached to Module instance before stepping */
EM_JS(void, js_on_pin_flush, (void), {
    if (Module._onPinFlush) Module._onPinFlush();
});

EM_JS(void, js_on_uart_flush, (int u), {
    if (Module._onUartFlush) Module._onUartFlush(u);
});

EM_JS(void, js_on_spi, (uint32_t mode, uint32_t duplex, uint32_t ptr, uint32_t len), {
    if (Module._onSpi) Module._onSpi(mode >>> 0, duplex >>> 0, ptr >>> 0, len >>> 0);
});

EM_JS(uint32_t, js_on_bridge, (uint32_t op, uint32_t a0, uint32_t a1, uint32_t a2, uint32_t a3), {
    if (Module._onBridge) return Module._onBridge(op >>> 0, a0 >>> 0, a1 >>> 0, a2 >>> 0, a3 >>> 0) >>> 0;
    return 0;
});

EM_JS(void, js_on_log, (const char *msg), {
    if (Module._onLog) Module._onLog(UTF8ToString(msg));
});

/* ---------------- Core callbacks required by cpu.c / soc.c / rom.c ---------------- */
void host_service(void) {}
void ev_stage(int stage) { E.stage = stage; }
void pin_edge(int pin, int level, char mode) { (void)pin; (void)level; (void)mode; }
void ctrace_log(uint32_t from, uint32_t to) { (void)from; (void)to; }
void mtrace_log(int write, uint32_t addr, uint32_t val) { (void)write; (void)addr; (void)val; }

void ev_printf(const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(log_buf, sizeof log_buf, fmt, ap);
    va_end(ap);
    js_on_log(log_buf);
}

void ev_log(const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(log_buf, sizeof log_buf, fmt, ap);
    va_end(ap);
    js_on_log(log_buf);
}

void emu_halt(const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(halt_msg, sizeof halt_msg, fmt, ap);
    va_end(ap);
    E.stage = STAGE_HALTED;
    longjmp(E.reset_jmp, RJ_HALT);
}

void emu_watchdog_reset(void)
{
    longjmp(E.reset_jmp, RJ_WDT);
}

void uart_tx_byte(int u, uint8_t b)
{
    int idx = u & 1;
    if (uart_tx_len[idx] >= UART_BUF_CAP) js_on_uart_flush(idx);
    if (uart_tx_len[idx] < UART_BUF_CAP) uart_tx_buf[idx][uart_tx_len[idx]++] = b;
}

void iterb_pin_driver(uint64_t tick, int pin, int out, int pull)
{
    if (pin_event_count >= PIN_EVENT_CAP) js_on_pin_flush();
    if (pin_event_count < PIN_EVENT_CAP) {
        pin_event_t *ev = &pin_events[pin_event_count++];
        ev->tick_lo = (uint32_t)(tick & 0xFFFFFFFFu);
        ev->tick_hi = (uint32_t)(tick >> 32);
        ev->pin = (uint8_t)pin;
        ev->out = (int8_t)out;
        ev->pull = (int8_t)pull;
        ev->pad = 0;
    }
}

void iterb_spi_transfer(uint32_t mode, uint32_t duplex, uint8_t *buf, uint32_t nbytes)
{
    if (pin_event_count) js_on_pin_flush();
    if (nbytes > SCRATCH_CAP) nbytes = SCRATCH_CAP;
    memcpy(scratch_buf, buf, nbytes);
    js_on_spi(mode, duplex, (uint32_t)(uintptr_t)scratch_buf, nbytes);
    memcpy(buf, scratch_buf, nbytes);
}

static void wasm_guest_service(void)
{
    if (!net_poll_fn || !net_pending || net_busy || E.call_depth ||
        (C.ps & (PS_INTLEVEL | PS_EXCM))) return;
    net_pending = 0;
    net_busy = 1;
    bool waiting = C.waiting;
    C.waiting = 0;
    guest_call(net_poll_fn, 0, NULL);
    C.waiting = waiting;
    net_busy = 0;
}

uint32_t iterb_bridge_read(uint32_t off)
{
    switch (off) {
    case 0x00: return bridge_arg[0];
    case 0x04: return bridge_arg[1];
    case 0x08: return bridge_arg[2];
    case 0x0C: return bridge_arg[3];
    case 0x10: return 0x49544552u; /* 'ITER' emulator detect magic */
    case 0x14: return bridge_ret;
    case 0x18: return (uint32_t)(now_us() & 0xFFFFFFFFu);
    case 0x1C: return (uint32_t)(now_us() >> 32);
    case 0x20: return net_poll_fn;
    default:   return 0;
    }
}

void iterb_bridge_write(uint32_t off, uint32_t val)
{
    switch (off) {
    case 0x00: bridge_arg[0] = val; break;
    case 0x04: bridge_arg[1] = val; break;
    case 0x08: bridge_arg[2] = val; break;
    case 0x0C: bridge_arg[3] = val; break;
    case 0x10:
        if (pin_event_count) js_on_pin_flush();
        bridge_ret = js_on_bridge(val, bridge_arg[0], bridge_arg[1], bridge_arg[2], bridge_arg[3]);
        break;
    case 0x20:
        net_poll_fn = val;
        E.guest_service = val ? wasm_guest_service : NULL;
        break;
    default:
        break;
    }
}

/* ---------------- Exported WASM API ---------------- */
static uint32_t flash_size_from_header(uint8_t b3)
{
    switch (b3 >> 4) {
    case 0: return 0x80000u;
    case 1: return 0x40000u;
    case 2: return 0x100000u;
    case 3: return 0x200000u;
    case 4: return 0x400000u;
    case 5: return 0x200000u;
    case 6: return 0x400000u;
    case 8: return 0x800000u;
    case 9: return 0x1000000u;
    default: return 0x400000u;
    }
}

EMSCRIPTEN_KEEPALIVE
int emu_init(const char *profile_name, uint32_t flash_size, uint32_t seed)
{
    if (E.flash) { free(E.flash); E.flash = NULL; }
    memset(&E, 0, sizeof E);
    halt_msg[0] = 0;
    uart_tx_len[0] = uart_tx_len[1] = 0;
    pin_event_count = 0;
    net_poll_fn = 0;
    net_pending = 0;
    net_busy = 0;

    const struct chip_profile *prof = chip_profile_find(profile_name && profile_name[0] ? profile_name : "esp8266");
    if (!prof) prof = chip_profile_find("esp8266");
    E.chip_profile = prof;

    uint32_t size = flash_size ? flash_size : prof->default_flash_size;
    if (prof->embedded_flash && !prof->flash_size_override_allowed) size = prof->default_flash_size;
    if (size < 0x40000u) size = 0x40000u;
    if (size > 0x1000000u) size = 0x1000000u;

    E.flash = (uint8_t *)malloc(size + 8);
    if (!E.flash) {
        snprintf(halt_msg, sizeof halt_msg, "cannot allocate %u-byte flash", size);
        return -1;
    }
    memset(E.flash, 0xFF, size + 8);
    E.flash_size = size;
    int cap = 0;
    while ((1u << cap) < size) cap++;
    E.flash_id = 0xEFu | (0x40u << 8) | ((uint32_t)cap << 16);

    soc_set_rng_seed(seed);
    rom_init();
    return 0;
}

EMSCRIPTEN_KEEPALIVE
uint32_t emu_detect_flash_size(uint8_t hdr3)
{
    return flash_size_from_header(hdr3);
}

EMSCRIPTEN_KEEPALIVE
uint8_t *emu_flash_ptr(void) { return E.flash; }

EMSCRIPTEN_KEEPALIVE
uint32_t emu_flash_size(void) { return E.flash_size; }

EMSCRIPTEN_KEEPALIVE
int emu_boot(int reset_reason, int keep_rtc, uint32_t seed)
{
    halt_msg[0] = 0;
    net_poll_fn = 0;
    net_pending = 0;
    net_busy = 0;
    E.guest_service = NULL;
    E.call_depth = 0;
    E.fault_jmp = NULL;
    E.stop = STOP_NONE;
    E.reset_reason = reset_reason > 0 ? reset_reason : 1;

    if (seed) soc_set_rng_seed(seed);

    int code = setjmp(E.reset_jmp);
    if (code == RJ_HALT) return RUN_HALT;

    if (!keep_rtc && reset_reason == 1) {
        soc_power_on();
    } else if (reset_reason != 3) {
        soc_reset(keep_rtc != 0);
    }
    E.boot_count++;
    E.tick_epoch = E.tick;
    E.boot_cycles = E.cycles;
    cpu_fetch_invalidate();
    rom_boot();
    E.slice_end = UINT64_MAX;
    soc_schedule();
    return RUN_SLICE;
}

EMSCRIPTEN_KEEPALIVE
int emu_run_until(uint32_t delta_lo, uint32_t delta_hi)
{
    uint64_t delta = ((uint64_t)delta_hi << 32) | (uint64_t)delta_lo;
    if (!E.flash || E.stage == STAGE_HALTED) return RUN_HALT;
    if (delta == 0) return RUN_SLICE;

    int code = setjmp(E.reset_jmp);
    if (code == RJ_SOFT) return RUN_SOFT_RESET;
    if (code == RJ_WDT)  return RUN_WDT_RESET;
    if (code == RJ_HALT) return RUN_HALT;

    E.slice_end = E.tick + delta;
    E.stop = STOP_NONE;
    soc_schedule();
    cpu_run(0);
    return RUN_SLICE;
}

EMSCRIPTEN_KEEPALIVE uint32_t emu_tick_lo(void) { return (uint32_t)(E.tick & 0xFFFFFFFFu); }
EMSCRIPTEN_KEEPALIVE uint32_t emu_tick_hi(void) { return (uint32_t)(E.tick >> 32); }
EMSCRIPTEN_KEEPALIVE uint32_t emu_epoch_lo(void) { return (uint32_t)(E.tick_epoch & 0xFFFFFFFFu); }
EMSCRIPTEN_KEEPALIVE uint32_t emu_epoch_hi(void) { return (uint32_t)(E.tick_epoch >> 32); }
EMSCRIPTEN_KEEPALIVE uint32_t emu_cycles_lo(void) { return (uint32_t)(E.cycles & 0xFFFFFFFFu); }
EMSCRIPTEN_KEEPALIVE uint32_t emu_cycles_hi(void) { return (uint32_t)(E.cycles >> 32); }
EMSCRIPTEN_KEEPALIVE uint32_t emu_cpu_mhz(void) { return E.cpu_mhz; }
EMSCRIPTEN_KEEPALIVE uint32_t emu_cur_pc(void) { return E.cur_pc; }
EMSCRIPTEN_KEEPALIVE int emu_waiting(void) { return C.waiting; }
EMSCRIPTEN_KEEPALIVE int emu_stage(void) { return E.stage; }
EMSCRIPTEN_KEEPALIVE const char *emu_halt_reason(void) { return halt_msg; }

EMSCRIPTEN_KEEPALIVE uint8_t *emu_uart_tx_ptr(int u) { return uart_tx_buf[u & 1]; }
EMSCRIPTEN_KEEPALIVE uint32_t emu_uart_tx_len(int u) { return uart_tx_len[u & 1]; }
EMSCRIPTEN_KEEPALIVE void emu_uart_tx_clear(int u) { uart_tx_len[u & 1] = 0; }

EMSCRIPTEN_KEEPALIVE
void emu_uart_rx(int u, const uint8_t *data, uint32_t len)
{
    if (!data || !len) return;
    soc_uart_rx(u & 1, data, (int)len);
    rom_wake_scheduler();
}

EMSCRIPTEN_KEEPALIVE
void emu_gpio_set_input(int pin, int level)
{
    soc_set_input(pin, level);
}

EMSCRIPTEN_KEEPALIVE
void emu_notify_net(void)
{
    net_pending = 1;
    rom_wake_scheduler();
}

EMSCRIPTEN_KEEPALIVE uint8_t *emu_pin_events_ptr(void) { return (uint8_t *)pin_events; }
EMSCRIPTEN_KEEPALIVE uint32_t emu_pin_events_count(void) { return pin_event_count; }
EMSCRIPTEN_KEEPALIVE void emu_pin_events_clear(void) { pin_event_count = 0; }

EMSCRIPTEN_KEEPALIVE uint8_t *emu_scratch_ptr(void) { return scratch_buf; }
EMSCRIPTEN_KEEPALIVE uint32_t emu_scratch_cap(void) { return SCRATCH_CAP; }

EMSCRIPTEN_KEEPALIVE
uint32_t emu_read_guest(uint32_t guest_addr, uint32_t len)
{
    if (len > SCRATCH_CAP) len = SCRATCH_CAP;
    hle_read(guest_addr, scratch_buf, len);
    return len;
}

EMSCRIPTEN_KEEPALIVE
uint32_t emu_write_guest(uint32_t guest_addr, uint32_t len)
{
    if (len > SCRATCH_CAP) len = SCRATCH_CAP;
    hle_write(guest_addr, scratch_buf, len);
    return len;
}

EMSCRIPTEN_KEEPALIVE
void emu_free(void)
{
    if (E.flash) { free(E.flash); E.flash = NULL; }
    E.flash_size = 0;
}
