/**
 * [INPUT]: I2C、GPIO 与定时器；ST DS11555 Rev 6 / UM2039 Rev 2 及 Pololu VL53L0X 1.3.1 的寄存器事务。
 * [OUTPUT]: VL53L0X 设备定义，包含虚拟参考 SPAD NVM、两阶段参考校准和锁存测距结果。
 * [POS]: 8 位寄存器索引，银行选择、单次/定时/背靠背量测、复位及改址。XSHUT（可选引脚 xshut，模块上拉）低 = 关断：不应答、易失寄存器与地址回到出厂 0x29，释放后 1.2 ms 启动；
 *        改址（0x8A）只改本器件的总线端点，多颗同址器件可同时接在一条总线上，同时应答才是冲突（由 world/bus 在事务时刻判定并报告）；未接 xshut 时上电即启动。仅覆盖裸件的参考校准和已定义的测距配置，不重建传感器光学或 ST 的完整 NVM。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, oneOf, inputs, observe } from '../define.mjs';

const ADDRESS = 0x29; // DS11555 §4: 0x52 write / 0x53 read on the wire.
const BOOT_US = 1200; // DS11555 §3.9 maximum.
const R = {
  start: 0x00, sequence: 0x01, period: 0x04, irqConfig: 0x0a, irqClear: 0x0b, irqStatus: 0x13,
  rangeStatus: 0x14, range: 0x1e, minSignal: 0x44, msrcTimeout: 0x46, preVcsel: 0x50, preTimeout: 0x51,
  finalVcsel: 0x70, finalTimeout: 0x71, privatePower: 0x80, irqPolarity: 0x84, address: 0x8a,
  refMap: 0xb0, reset: 0xbf, model: 0xc0, oscCalibrate: 0xf8, page: 0xff,
};
const PRIVATE = { control: 0x00, stop: 0x91, nvmGate: 0x83, nvmPower: 0x81, nvmClock: 0x80, strobe: 0x83, command: 0x94, reply: 0x92 };
const NVM_SELECT_SPADS = 0x6b;
const NVM_GATE_ENABLE = 4;
const RANGE_START = { single: 1, backToBack: 2, timed: 4, vhv: 0x41 };
const REF_SEQUENCE = { vhv: 1, phase: 2 };
const NEW_SAMPLE = 4; // SYSTEM_INTERRUPT_CONFIG_GPIO low 3 bits.
const RAW = { noUpdate: 0, signalFail: 4, phaseFail: 6, valid: 11 }; // ST API vl53l0x_device.h; RESULT_RANGE_STATUS bits 6:3.

// Virtual bare module: physically valid aperture map (indices 12..47), with 16 selected reference SPADs.
// The private stop byte is an opaque per-device token; none of these are hardware reset guarantees.
const VIRTUAL_NVM = { refCount: 16, aperture: 0x80, available: [0, 0xf0, 0xff, 0xff, 0xff, 0xff], stop: 0x1a, ticksPerMs: 1 };
const NVM_STROBE_US = 1; // Virtual ordering delay, not characterized silicon timing.
const REF_STAGE_US = 20_000; // Virtual equal split of UM2039 Figure 2's approximate 40 ms temperature calibration.
const SIGNAL_9_7 = 2 * 128; // Virtual target return of 2 MCPS in 9.7 fixed point; no ambient IR.
const INVALID_DISTANCE_BASE = 8192; // Virtual diagnostic payload per ST's invalid-range convention.
const API_STATUS = { signalFail: 2, phaseFail: 4 }; // UM2039 Table 1, distinct from raw status bits.
const DEFAULT_MAX_MM = 1200; // DS11555 §6.4 nominal profile, full field of view.
const SCENE = { mm: int(0, 10_000, 300), signal: oneOf(['present', 'absent'], 'present') };

/* Known configuration bytes in the supported protocol. The Pololu tuning writes are retained but not all
 * analog tuning features have effects; neither undefined addresses nor other banks are writable storage. */
const CONFIG = new Map([
  [0, new Set([
    R.sequence, R.period, R.period + 1, R.period + 2, R.period + 3, 0x09, R.irqConfig, 0x10, 0x11,
    0x24, 0x25, 0x27, 0x30, 0x31, 0x32, 0x34, 0x35, 0x40, R.minSignal, R.minSignal + 1, R.msrcTimeout,
    0x47, 0x48, R.preVcsel, R.preTimeout, R.preTimeout + 1, 0x54, 0x56, 0x57, 0x60, 0x61, 0x62,
    0x64, 0x65, 0x66, 0x67, R.finalVcsel, R.finalTimeout, R.finalTimeout + 1, 0x75, 0x76, 0x77, 0x78, 0x7a,
    0x7b, R.privatePower, R.irqPolarity, 0x88, 0x89, R.refMap, 0xb1, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
  ])],
  [1, new Set([PRIVATE.control, 0x0d, 0x0e, 0x20, 0x22, 0x23, 0x30, 0x31, 0x40, 0x42, 0x43, 0x44, 0x45,
    0x46, 0x47, 0x48, 0x49, 0x4a, 0x4b, 0x4c, 0x4d, 0x4e, 0x4f, 0x8e])],
  [6, new Set([PRIVATE.nvmGate])],
  [7, new Set([PRIVATE.nvmClock, PRIVATE.nvmPower, PRIVATE.strobe, PRIVATE.command])],
]);

const CONFIG_MASK = new Array(8).fill(null);
for (const [b, set] of CONFIG) {
  const m = new Uint8Array(256);
  for (const r of set) m[r] = 1;
  CONFIG_MASK[b] = m;
}
const POPCOUNT = new Uint8Array(256);
for (let i = 1; i < 256; i++) POPCOUNT[i] = POPCOUNT[i >> 1] + (i & 1);

// Pololu 1.3.1 documents the macro-clock encodings and the scheduler overheads (µs) from ST's API.
const OVERHEAD = { start: 1910, end: 960, msrc: 660, tcc: 590, dss: 690, pre: 660, final: 550 };
const MAX_MACRO_COUNT = 0xffff; // The documented timeout decoder returns a 16-bit macro-clock count.
const decodeTimeout = (word) => (word & 0xff) * 2 ** (word >> 8) + 1;
const macroUs = (n, vcsel) => Math.round(n * Math.round(2304 * (2 * (vcsel + 1)) * 1655 / 1000) / 1000);

export const vl53l0x = {
  type: 'vl53l0x', needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['xshut', 'gpio1'], actions: ['set'],
  params: SCENE,
  setParams: inputs(SCENE, { mm: ['mm', 'Physical distance from the sensor to the target.'], signal: [null, 'Whether the target returns a usable signal.'] }),
  observations: [
    ...observe({ number: 'mm address rawStatus measurements', string: 'signal phase rangeStatus', boolean: 'ready calibrated' }, { mm: 'mm' }),
    { path: 'rangeMm', type: 'number', unit: 'mm', nullable: true },
  ],
  create(io) {
    const scene = { ...io.params };
    const bankRegs = new Array(8).fill(null);
    const activeBanks = [];
    for (const b of CONFIG.keys()) {
      const buf = new Uint8Array(256);
      bankRegs[b] = buf;
      activeBanks.push(buf);
    }
    const bank0 = bankRegs[0];
    const get = (b, reg) => bankRegs[b][reg];
    const put = (b, reg, value) => { bankRegs[b][reg] = value; };
    const word = (reg) => (bank0[reg] << 8) | bank0[reg + 1];
    const shutdownLow = () => io.has('xshut') && io.level('xshut') === 0;
    let phase = 'off'; let address = ADDRESS;
    let bank = 0; let pointer = 0; let awaitingIndex = true;
    let cancel = null; let cancelNvm = null; let nvm = 'idle';
    let refVhv = false; let refPhase = false; let stopRestored = false;
    let mode = 0; let startedUs = 0; let ready = false; let measurements = 0;
    let rawStatus = RAW.noUpdate; let rawRange = 0; let rangeStatus = 'no-update'; let rangeMm = null;

    function updateGpio() {
      if (io.has('gpio1')) {
        const enabled = phase === 'ready' && (get(0, R.irqConfig) & 7) === NEW_SAMPLE;
        const high = ready === Boolean(get(0, R.irqPolarity) & 0x10);
        io.drive('gpio1', enabled && !high ? 0 : null);
      }
      io.mark();
    }
    function stopRange() { cancel?.(); cancel = null; mode = 0; ready = false; updateGpio(); }
    function stopNvm() { cancelNvm?.(); cancelNvm = null; nvm = 'idle'; }
    function resetVolatile(next) {
      phase = next; stopRange(); stopNvm();
      for (let i = 0; i < activeBanks.length; i++) activeBanks[i].fill(0);
      put(0, R.preTimeout + 1, 0x99); // DS11555 Table 5.
      VIRTUAL_NVM.available.forEach((byte, i) => put(0, R.refMap + i, byte));
      bank = 0; pointer = 0; awaitingIndex = true;
      refVhv = false; refPhase = false; stopRestored = false;
      rawStatus = RAW.noUpdate; rawRange = 0; rangeStatus = 'no-update'; rangeMm = null; measurements = 0;
    }
    /* 地址是器件自己的寄存器（0x8A）：改址只改自己在总线上的端点，同址器件是否冲突由总线在事务时刻判定 */
    function setAddress(next) { address = next; retarget(next); }
    /* XSHUT 低或断电：器件关断，不应答，易失状态（含 I2C 地址）丢失，下次启动回到出厂 0x29（DS11555 的 XSHUT 与地址说明：新地址不保存，掉电或硬件待机后回到 0x52/0x53；Pololu setAddress 同此） */
    function shutdown(next) { resetVolatile(next); setAddress(ADDRESS); }
    function boot() {
      resetVolatile('boot');
      setAddress(ADDRESS);
      cancel = io.after(BOOT_US, () => { cancel = null; phase = 'ready'; updateGpio(); });
    }
    const privateEnabled = () => get(0, R.privatePower) === 1 && get(1, PRIVATE.control) === 0;
    const nvmEnabled = () => privateEnabled() && (get(6, PRIVATE.nvmGate) & NVM_GATE_ENABLE) !== 0
      && get(7, PRIVATE.nvmPower) === 1 && get(7, PRIVATE.nvmClock) === 1;
    function nvmStrobe(byte) {
      if (byte === 0) {
        stopNvm();
        if (nvmEnabled() && get(7, PRIVATE.command) === NVM_SELECT_SPADS) {
          nvm = 'busy';
          cancelNvm = io.after(NVM_STROBE_US, () => {
            cancelNvm = null; nvm = nvmEnabled() ? 'ready' : 'idle';
          });
        }
      } else if (byte === 1 && nvm === 'ready' && nvmEnabled()) nvm = 'latched';
    }
    function validSpads() {
      let count = 0;
      const avail = VIRTUAL_NVM.available;
      for (let i = 0; i < avail.length; i++) {
        const active = bank0[R.refMap + i];
        if (active & ~avail[i]) return false;
        count += POPCOUNT[active];
      }
      return count === VIRTUAL_NVM.refCount;
    }
    function rangeBudget() {
      const steps = get(0, R.sequence);
      const preVcsel = get(0, R.preVcsel); const finalVcsel = get(0, R.finalVcsel);
      if (!(steps & 0x80) || preVcsel < 5 || preVcsel > 8 || finalVcsel < 3 || finalVcsel > 6) return null;
      const pre = steps & 0x40 ? decodeTimeout(word(R.preTimeout)) : 0;
      const finalCombined = decodeTimeout(word(R.finalTimeout));
      if (pre > MAX_MACRO_COUNT || finalCombined > MAX_MACRO_COUNT) return null;
      const final = finalCombined - pre; // Final timeout includes pre-range macro clocks.
      if (final <= 0) return null;
      const msrc = macroUs(get(0, R.msrcTimeout) + 1, preVcsel);
      let us = OVERHEAD.start + OVERHEAD.end + OVERHEAD.final + macroUs(final, finalVcsel);
      if (steps & 0x10) us += msrc + OVERHEAD.tcc;
      if (steps & 0x08) us += 2 * (msrc + OVERHEAD.dss);
      else if (steps & 0x04) us += msrc + OVERHEAD.msrc;
      if (pre) us += macroUs(pre, preVcsel) + OVERHEAD.pre;
      return us;
    }
    function completeRange() {
      if (scene.signal === 'absent' || SIGNAL_9_7 < word(R.minSignal)) {
        rawStatus = RAW.signalFail; rawRange = INVALID_DISTANCE_BASE - API_STATUS.signalFail;
        rangeStatus = 'signal-fail'; rangeMm = null;
      } else if (scene.mm > DEFAULT_MAX_MM) {
        rawStatus = RAW.phaseFail; rawRange = INVALID_DISTANCE_BASE - API_STATUS.phaseFail;
        rangeStatus = 'out-of-bounds'; rangeMm = null;
      } else {
        rawStatus = RAW.valid; rawRange = scene.mm; rangeStatus = 'valid'; rangeMm = scene.mm;
      }
      measurements++;
      if (mode === RANGE_START.single) mode = 0;
    }
    function schedule(at, duration, finish) {
      startedUs = at;
      cancel = io.at(at + duration, () => { cancel = null; finish(); ready = true; updateGpio(); });
    }
    function clearInterrupt() {
      if (!ready) return;
      ready = false;
      if (mode === RANGE_START.backToBack || mode === RANGE_START.timed) {
        const duration = rangeBudget();
        if (duration !== null) {
          const counts = word(R.period) * 65536 + word(R.period + 2);
          const period = mode === RANGE_START.timed ? counts * 1000 / VIRTUAL_NVM.ticksPerMs : 0;
          schedule(Math.max(io.nowUs(), startedUs + period), duration, completeRange);
        }
      }
      updateGpio();
    }
    function start(byte) {
      if (byte === 0 || (byte === RANGE_START.single && (mode === RANGE_START.backToBack || mode === RANGE_START.timed))) {
        stopRange(); return true;
      }
      const sequence = get(0, R.sequence);
      if ((get(0, R.irqConfig) & 7) !== NEW_SAMPLE || !validSpads()) return false;
      if (sequence === REF_SEQUENCE.vhv && byte === RANGE_START.vhv) {
        stopRange(); schedule(io.nowUs(), REF_STAGE_US, () => { refVhv = true; refPhase = false; }); return true;
      }
      if (sequence === REF_SEQUENCE.phase && byte === RANGE_START.single && refVhv) {
        stopRange(); schedule(io.nowUs(), REF_STAGE_US, () => { refPhase = true; }); return true;
      }
      if (!refVhv || !refPhase || !stopRestored || (byte !== RANGE_START.single && byte !== RANGE_START.backToBack && byte !== RANGE_START.timed)) return false;
      const duration = rangeBudget();
      if (duration === null) return false;
      stopRange(); mode = byte; schedule(io.nowUs(), duration, completeRange); return true;
    }
    function readRegister(reg) {
      if (reg === R.page) return bank;
      if (bank === 0) {
        switch (reg) {
          case R.start: return mode & ~1; // A single-shot start bit clears when the measurement starts.
          case R.irqStatus: return ready ? NEW_SAMPLE : 0;
          case R.rangeStatus: return rawStatus << 3;
          case R.range: return rawRange >> 8;
          case R.range + 1: return rawRange & 0xff;
          case R.address: return address;
          case R.reset: return Number(phase === 'ready');
          case R.model: return 0xee;
          case R.model + 1: return 0xaa;
          case R.model + 2: return 0x10;
          case R.oscCalibrate: return VIRTUAL_NVM.ticksPerMs >> 8;
          case R.oscCalibrate + 1: return VIRTUAL_NVM.ticksPerMs & 0xff;
        }
      }
      if (bank === 1 && reg === PRIVATE.stop && privateEnabled()) return VIRTUAL_NVM.stop;
      if (bank === 7 && reg === PRIVATE.strobe) return Number(nvmEnabled() && (nvm === 'ready' || nvm === 'latched'));
      if (bank === 7 && reg === PRIVATE.reply) return nvmEnabled() && nvm === 'latched' ? VIRTUAL_NVM.aperture | VIRTUAL_NVM.refCount : 0;
      return CONFIG_MASK[bank][reg] ? bankRegs[bank][reg] : undefined;
    }
    function writeRegister(reg, byte) {
      if (bank === 0 && reg === R.reset) {
        if (byte === 0) { resetVolatile('soft-reset'); return true; }
        if (byte === 1 && phase === 'soft-reset') { boot(); return true; }
        return false;
      }
      if (phase !== 'ready') return false;
      if (reg === R.page) { if (byte > 7 || !CONFIG_MASK[byte]) return false; bank = byte; return true; }
      if (bank === 0 && reg === R.address) {
        const next = byte & 0x7f;
        if (next < 0x03 || next > 0x77) return false;
        setAddress(next); io.mark(); return true;
      }
      if (bank === 0 && reg === R.start) return start(byte);
      if (bank === 0 && reg === R.irqClear) { if (byte & 1) clearInterrupt(); return true; }
      if (bank === 1 && reg === PRIVATE.stop && bankRegs[1][PRIVATE.control] === 0) {
        if (byte === 0) { stopRestored = false; stopRange(); return true; }
        if (!privateEnabled() || byte !== VIRTUAL_NVM.stop) return false;
        stopRestored = true; return true;
      }
      if (bank === 7 && reg === PRIVATE.strobe) { nvmStrobe(byte); return true; }
      if (!CONFIG_MASK[bank][reg]) return false;
      bankRegs[bank][reg] = byte;
      if (!nvmEnabled() && nvm !== 'idle') stopNvm();
      if (bank === 0 && (reg === R.irqConfig || reg === R.irqPolarity)) updateGpio();
      return true;
    }

    const retarget = io.i2c(ADDRESS, {
      accept: () => phase === 'ready' || phase === 'soft-reset',
      begin(write) { if (write) awaitingIndex = true; },
      write(byte) {
        if (awaitingIndex) { pointer = byte; awaitingIndex = false; return true; }
        const reg = pointer; pointer = (pointer + 1) & 0xff;
        return writeRegister(reg, byte);
      },
      read() { const reg = pointer; pointer = (pointer + 1) & 0xff; return readRegister(reg); },
    });
    if (io.has('gpio1')) io.wirePull('gpio1', 1);
    if (io.has('xshut')) {
      io.wirePull('xshut', 1);
      io.onPin('xshut', (level) => { if (level === 0) shutdown('standby'); else if (phase === 'standby') boot(); });
    }
    if (shutdownLow()) shutdown('standby'); else boot();
    const state = () => ({ ...scene, phase, address, calibrated: refVhv && refPhase, ready, measurements, rawStatus, rangeStatus, rangeMm });
    return {
      state, publish: () => ({ kind: 'tof-range', data: state() }),
      power(on) { if (!on) shutdown('off'); else if (shutdownLow()) shutdown('standby'); else boot(); },
      actions: { set(args) {
        for (const key of Object.keys(SCENE)) if (args[key] !== undefined) scene[key] = args[key];
        io.mark();
      } },
    };
  },
};
