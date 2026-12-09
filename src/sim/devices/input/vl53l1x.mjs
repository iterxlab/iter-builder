/**
 * [INPUT]: 依赖设备参数声明和 I2C、GPIO、定时器；寄存器事实来自 ST DS12385 Rev 8、UM2356 Rev 3、UM2510 Rev 6 与 SparkFun VL53L1X 1.2.12 的 ULD。
 * [OUTPUT]: VL53L1X 测距设备：场景距离/信号输入、独立的锁存结果及 I2C 状态。
 * [POS]: I2C 器件模型。支持 ULD 短距/长距配置、单次/连续量测、数据就绪中断、改址（只改本器件的总线端点；多颗同址器件可同时接在一条总线上，同时应答才是冲突，由 world/bus 在事务时刻判定）、XSHUT（可选引脚 xshut，模块上拉；低 = 关断、不应答，地址回到出厂 0x29）和软复位；不计算光学噪声、ROI 几何或工厂个体差异。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, oneOf, inputs, observe } from '../define.mjs';

const ADDRESS = 0x29; // DS12385 §4: 0x52 write / 0x53 read on the wire.
const BOOT_US = 1200; // DS12385 §3.6 maximum, used as the virtual part's deterministic boot time.
const REG = {
  reset: 0x0000, address: 0x0001, vhvLoop: 0x0008, vhvInit: 0x000b,
  gpioMux: 0x0030, gpioStatus: 0x0031, irqConfig: 0x0046,
  requestedSpads: 0x0054, timeoutA: 0x005e, vcselA: 0x0060, timeoutB: 0x0061, vcselB: 0x0063,
  signalLimit: 0x0066, period: 0x006c, sequence: 0x0081, irqClear: 0x0086, mode: 0x0087,
  rangeStatus: 0x0089, stream: 0x008b, actualSpads: 0x008c, peakSignal: 0x008e, ambient: 0x0090,
  distance: 0x0096, correctedSignal: 0x0098, oscillator: 0x00de, boot: 0x00e5, model: 0x010f,
};
const MODE = { standby: 0, single: 0x10, timed: 0x40 };
const NEW_SAMPLE_IRQ = 0x20; // UM2510 §3.6.4.
const CONFIG_START = 0x002d;
const CONFIG_END = REG.mode;
const ULD_RANGE_STEP = 0x80; // SYSTEM__SEQUENCE_CONFIG bit 7 enables the range step.
const IRQ_ACTIVE_LOW = 0x10;

/* ULD programs the A/B timeout words together with the short/long VCSEL periods.
 * These are protocol values, including the fixed SparkFun startup configuration (100 ms).
 * Other firmware presets and optical sensitivity are outside this model. */
const MODES = {
  '7/5': { maxMm: 1300, budgets: [
    [15, 0x001d, 0x0027], [20, 0x0051, 0x006e], [33, 0x00d6, 0x006e], [50, 0x01ae, 0x01e8],
    [100, 0x02e1, 0x0388], [200, 0x03e1, 0x0496], [500, 0x0591, 0x05c1],
  ] },
  '15/13': { maxMm: 3600, extendedMm: 4000, budgets: [
    [20, 0x001e, 0x0022], [33, 0x0060, 0x006e], [50, 0x00ad, 0x00c6], [100, 0x01cc, 0x01ea],
    [100, 0x01db, 0x01f1], [200, 0x02d9, 0x02f8], [500, 0x048f, 0x04a4],
  ] },
};

// Virtual bare module, not silicon NVM defaults: ULD's startup count 0x0f89 / (37 × 1.075)
// reproduces the 100 ms default period documented in UM2510 §3.6.2 (within one count).
const VIRTUAL_PLL_CALIBRATION = 37;
const ULD_PERIOD_SCALE = 1.075;
const VIRTUAL_SIGNAL_MCPS = 2;
const COUNT_RATE_SCALE = 128; // 9.7 fixed point counts per MCPS.
const MIN_MM = 40; // DS12385 §7.3, minimum ensured range.
const LONG_EXTENSION_BUDGET_MS = 140; // DS12385 §3.5.2.
const RANGE = {
  idle: 0, valid: 9, signalFail: 4, phaseFail: 5, minClipped: 8,
};
// Virtual result payload follows ST's documented example convention (8192 − API status).
// It is not a distance or a promise about the invalid payload of real silicon.
const INVALID_DISTANCE_BASE = 8192;
const API_STATUS = { signalFail: 2, phaseFail: 4 };
const SCENE = { mm: int(0, 10_000, 400), signal: oneOf(['present', 'absent'], 'present') };

export const vl53l1x = {
  type: 'vl53l1x', needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['xshut', 'gpio1'], actions: ['set'],
  params: SCENE,
  setParams: inputs(SCENE, { mm: ['mm', 'Physical distance from the sensor to the target.'], signal: [null, 'Whether the target returns a usable signal.'] }),
  observations: [
    ...observe({ number: 'mm address rawStatus measurements', string: 'signal phase rangeStatus', boolean: 'ready' }, { mm: 'mm' }),
    { path: 'rangeMm', type: 'number', unit: 'mm', nullable: true },
  ],
  create(io) {
    const scene = { ...io.params };
    const regs = new Uint8Array(CONFIG_END - CONFIG_START + 1);
    const config = (reg) => regs[reg - CONFIG_START];
    const save = (reg, byte) => { regs[reg - CONFIG_START] = byte; };
    const configWord = (reg) => config(reg) * 256 + config(reg + 1);
    const periodUs = () => Math.round((configWord(REG.period) * 65536 + configWord(REG.period + 2)) * 1000 / (VIRTUAL_PLL_CALIBRATION * ULD_PERIOD_SCALE));
    const shutdownLow = () => io.has('xshut') && io.level('xshut') === 0;
    let phase = 'off';
    let address = ADDRESS;
    let index = 0; let pointerBytes = 0; let indexHigh = 0;
    let cancel = null; let startUs = 0; let mode = MODE.standby; let stopping = false;
    let ready = false; let measurements = 0;
    let rawRangeWord = 0; let rangeMm = null; let rawStatus = RANGE.idle; let rangeStatus = 'no-update';
    let spads = 0; let peak = 0; let vhvLoop = 0; let vhvInit = 0;

    function cancelPending() { cancel?.(); cancel = null; }
    function gpioLevel() { return Number(ready !== Boolean(config(REG.gpioMux) & IRQ_ACTIVE_LOW)); }
    function updateGpio() {
      if (io.has('gpio1')) io.drive('gpio1', phase === 'ready' && gpioLevel() === 0 ? 0 : null);
      io.mark();
    }
    function resetVolatile(next) {
      cancelPending(); regs.fill(0);
      phase = next; mode = MODE.standby; stopping = false; ready = false;
      index = 0; pointerBytes = 0; measurements = 0;
      rawRangeWord = 0; rangeMm = null; rawStatus = RANGE.idle; rangeStatus = 'no-update';
      spads = 0; peak = 0; vhvLoop = 0; vhvInit = 0;
      updateGpio();
    }
    /* 地址是器件自己的寄存器（0x0001）：改址只改自己在总线上的端点，同址器件是否冲突由总线在事务时刻判定 */
    function setAddress(next) { address = next; retarget(next); }
    /* XSHUT 低或断电：器件关断，不应答，易失状态（含 I2C 地址）丢失，下次启动回到出厂 0x29（DS12385 的 XSHUT 与地址说明；ULD VL53L1X_SetI2CAddress 同此） */
    function shutdown(next) { resetVolatile(next); setAddress(ADDRESS); }
    function boot() {
      resetVolatile('boot');
      setAddress(ADDRESS);
      cancel = io.after(BOOT_US, () => { cancel = null; phase = 'ready'; updateGpio(); });
    }

    function timingProfile() {
      if (!(config(REG.sequence) & ULD_RANGE_STEP) || config(REG.irqConfig) !== NEW_SAMPLE_IRQ) return null;
      const va = config(REG.vcselA);
      const vb = config(REG.vcselB);
      const spec = va === 7 && vb === 5 ? MODES['7/5'] : va === 15 && vb === 13 ? MODES['15/13'] : null;
      if (!spec) return null;
      const ta = configWord(REG.timeoutA);
      const tb = configWord(REG.timeoutB);
      const budgets = spec.budgets;
      for (let i = 0; i < budgets.length; i++) {
        const entry = budgets[i];
        if (entry[1] === ta && entry[2] === tb) {
          const budgetMs = entry[0];
          return { budgetMs, maxMm: budgetMs >= LONG_EXTENSION_BUDGET_MS && spec.extendedMm ? spec.extendedMm : spec.maxMm };
        }
      }
      return null;
    }
    function measure({ maxMm }) {
      peak = scene.signal === 'present' ? VIRTUAL_SIGNAL_MCPS * COUNT_RATE_SCALE : 0;
      spads = configWord(REG.requestedSpads); // 8.8 fixed point, ideal virtual selection.
      if (peak === 0 || peak < configWord(REG.signalLimit)) {
        rawStatus = RANGE.signalFail; rawRangeWord = INVALID_DISTANCE_BASE - API_STATUS.signalFail;
        rangeStatus = 'signal-fail'; rangeMm = null;
      } else if (scene.mm > maxMm) {
        rawStatus = RANGE.phaseFail; rawRangeWord = INVALID_DISTANCE_BASE - API_STATUS.phaseFail;
        rangeStatus = 'out-of-bounds'; rangeMm = null;
      } else if (scene.mm < MIN_MM) {
        rawStatus = RANGE.minClipped; rawRangeWord = MIN_MM; rangeStatus = 'min-range-clipped'; rangeMm = null;
      } else {
        rawStatus = RANGE.valid; rawRangeWord = scene.mm; rangeStatus = 'valid'; rangeMm = scene.mm;
      }
      measurements++;
      ready = true;
      if (mode === MODE.single || stopping) { mode = MODE.standby; stopping = false; }
      updateGpio();
    }
    function schedule(profile, start) {
      startUs = start;
      cancel = io.at(start + profile.budgetMs * 1000, () => { cancel = null; measure(profile); });
    }
    function clearInterrupt() {
      if (!ready) return;
      ready = false;
      if (mode === MODE.timed) {
        const profile = timingProfile();
        if (profile) schedule(profile, Math.max(io.nowUs(), startUs + periodUs()));
      }
      updateGpio();
    }
    function changeMode(value) {
      if (value === MODE.standby) {
        // UM2510 §3.5.7: an in-flight range completes before stopping.
        if (cancel && io.nowUs() >= startUs) stopping = true;
        else { cancelPending(); mode = MODE.standby; clearInterrupt(); }
        return true;
      }
      if (value !== MODE.single && value !== MODE.timed) return false;
      const profile = timingProfile();
      if (!profile) return false;
      cancelPending(); ready = false; stopping = false; mode = value;
      schedule(profile, io.nowUs()); updateGpio();
      return true;
    }

    const wordBytes = (value, low) => (low ? value : value >> 8) & 0xff;
    function readRegister(reg) {
      switch (reg) {
        case REG.reset: return Number(phase === 'ready');
        case REG.address: return address;
        case REG.boot: return Number(phase === 'ready');
        case REG.model: return 0xea;
        case REG.model + 1: return 0xcc;
        case REG.model + 2: return 0x10;
        case REG.oscillator: return wordBytes(VIRTUAL_PLL_CALIBRATION, false);
        case REG.oscillator + 1: return wordBytes(VIRTUAL_PLL_CALIBRATION, true);
        case REG.gpioStatus: return (config(reg) & 0xfe) | gpioLevel();
        case REG.mode: return mode;
        case REG.vhvLoop: return vhvLoop;
        case REG.vhvInit: return vhvInit;
        case REG.rangeStatus: return rawStatus;
        case REG.stream: return measurements === 0 ? 0 : (measurements - 1) & 0xff;
        case REG.ambient: case REG.ambient + 1: return 0; // The virtual scene has no ambient IR.
        case REG.actualSpads: return (spads >> 8) & 0xff;
        case REG.actualSpads + 1: return spads & 0xff;
        case REG.peakSignal: case REG.correctedSignal: return (peak >> 8) & 0xff;
        case REG.peakSignal + 1: case REG.correctedSignal + 1: return peak & 0xff;
        case REG.distance: return (rawRangeWord >> 8) & 0xff;
        case REG.distance + 1: return rawRangeWord & 0xff;
        default:
          if (reg >= CONFIG_START && reg <= CONFIG_END) return config(reg);
          return undefined; // Unmodeled registers have no data; the bus returns its idle value.
      }
    }
    function writeRegister(reg, byte) {
      if (reg === REG.reset) {
        if (byte === 0) { resetVolatile('soft-reset'); return true; }
        if (byte === 1 && phase === 'soft-reset') { boot(); return true; }
        return false;
      }
      if (phase !== 'ready') return false;
      if (reg === REG.address) {
        const next = byte & 0x7f;
        if (next < 0x03 || next > 0x77) return false;
        setAddress(next); io.mark(); return true;
      }
      if (reg === REG.vhvLoop) { vhvLoop = byte; return true; }
      if (reg === REG.vhvInit) { vhvInit = byte; return true; }
      if (reg === REG.mode) return changeMode(byte);
      if (reg === REG.irqClear) { if (byte & 1) clearInterrupt(); return true; }
      if (reg < CONFIG_START || reg > CONFIG_END) return false;
      // ULD writes the whole configuration block; unmodeled tuning parameters retain their written value.
      save(reg, byte);
      if (reg === REG.gpioMux || reg === REG.gpioStatus) updateGpio();
      return true;
    }

    const retarget = io.i2c(ADDRESS, {
      accept: () => phase === 'ready' || phase === 'soft-reset',
      begin(write) { if (write) pointerBytes = 0; },
      write(byte) {
        if (pointerBytes === 0) { indexHigh = byte; pointerBytes++; return true; }
        if (pointerBytes === 1) { index = indexHigh * 256 + byte; pointerBytes++; return true; }
        const reg = index; index = (index + 1) & 0xffff;
        return writeRegister(reg, byte);
      },
      read() { const reg = index; index = (index + 1) & 0xffff; return readRegister(reg); },
    });
    if (io.has('gpio1')) io.wirePull('gpio1', 1);
    if (io.has('xshut')) {
      io.wirePull('xshut', 1);
      io.onPin('xshut', (level) => { if (level === 0) shutdown('standby'); else if (phase === 'standby') boot(); });
    }
    if (shutdownLow()) shutdown('standby'); else boot();

    const state = () => ({ ...scene, phase, address, ready, measurements, rawStatus, rangeStatus, rangeMm });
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
