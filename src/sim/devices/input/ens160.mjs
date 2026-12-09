/**
 * [INPUT]: 依赖 core/errors 的 fail、EXIT，../define 的 address、int、num、text、inputs、observe。
 * [OUTPUT]: 对外提供 ens160（ScioSense ENS160 数字金属氧化物多气体传感器，I2C 0x52 / 0x53）与 ens160Spi（四线 SPI 模式 0，地址字节 bits[7:1] + bit0 R/W）设备定义。
 * [POS]: sim/devices/input 的空气质量传感器；依据 ScioSense《ENS160 Datasheet》Version 1.3（SC-001224-DS-9，2023-03-29）实现：
 *        地址（§14.1.1）：MISO/ADDR 低 0x52、高 0x53；单字节寄存器地址，读写都自动递增。寄存器（表 16–37，小端）：
 *        PART_ID 0x00 = 0x0160；OPMODE 0x10（复位 0x01 IDLE；0x00 DEEP SLEEP、0x02 STANDARD、0xF0 RESET；随时可写，当前模式终止、新模式开始）；
 *        CONFIG 0x11（INTEN 位 0、INTDAT 位 1、INTGPR 位 3、INT_CFG 位 5 推挽、INTPOL 位 6 高有效）；COMMAND 0x12（只在 IDLE 执行：0x00 NOP、
 *        0x0E GET_APPVER → GPR_READ4..6 = 主.次.修订号并置 NEWGPR、0xCC CLRGPR 清 GPR_READ）；TEMP_IN 0x13 / RH_IN 0x15（写 MSB 时生效，K × 64、%RH × 512），
 *        DATA_T 0x30 / DATA_RH 0x32 报告计算所用的值（复位 0x4A8A = 25 °C、0x6400 = 50 %RH）；DEVICE_STATUS 0x20（STATAS 位 7 有模式在运行、STATER 位 6 错误、
 *        VALIDITY 位 3:2、NEWDAT 位 1 首次读 DATA_x 清、NEWGPR 位 0 首次读 GPR_READx 清）；DATA_AQI 0x21（1..5）、DATA_TVOC 0x22（ppb）、DATA_ECO2 0x24（ppm）；
 *        DATA_MISR 0x38：每读一个 0x20..0x37 的寄存器按多项式 0x1D 更新（§16.2.14 示例代码，取其“最高位为 0 时只移位异或”的本意），复位 0；GPR_WRITE 0x40..0x47 只在 IDLE 可写。
 *        有效性标志（表 10）：上电后 3 分钟为 1（Warm-up）；未完成初次启动（参数 conditioned = false）时本次上电的第 1 小时为 2（Initial Start-up），
 *        手册注 24：连续运行满 24 小时才把完成状态写入 NVM，不满就掉电则下次上电重新开始；之后为 0。uptimeS 参数是仿真开始时已上电的秒数。
 *        物理量 aqi、tvoc、eco2 是芯片算法输出的结果（表 4 的量程），在 STANDARD 模式下每个更新周期写入数据寄存器并置 NEWDAT、按 CONFIG 驱动可选 int 脚（INTn）。
 *        手册没有给出 STANDARD 模式的数据更新周期：periodMs 参数（默认 1000 ms，ScioSense 驱动按 1 s 轮询）是模组假设，不是手册数据。
 *        手册没有写、这里不编造的（计 unmodeled 并发事件）：表外的 OPMODE 值（置 STATER，模式不变）、表外命令（如驱动的 SETTH 0x02、SETSEQ 0xC2）、
 *        DEEP SLEEP 下的寄存器写入；GPR_READ 在 STANDARD 下的原始电阻（表 8，对数单位）不建模，保持上次命令的结果；TEMP_IN/RH_IN 对输出的补偿作用不建模；
 *        保留地址读 0、写不生效。SPI（§14.2）：模式 0，首字节 (addr << 1) | rw（bit0 = 1 读 / 0 写），数据字节连续自动递增。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { address, flag, inputs, int, num, observe, text } from '../define.mjs';

const REG = { partId: 0x00, opmode: 0x10, config: 0x11, command: 0x12, tempIn: 0x13, rhIn: 0x15, status: 0x20, aqi: 0x21, tvoc: 0x22, eco2: 0x24, dataT: 0x30, dataRh: 0x32, misr: 0x38, gprWrite: 0x40, gprRead: 0x48 };
const MODE = { deepSleep: 0x00, idle: 0x01, standard: 0x02, reset: 0xf0 };
const MODE_NAMES = { 0: 'deep-sleep', 1: 'idle', 2: 'standard' };
const NEWDAT = 0x02; const NEWGPR = 0x01; const STATAS = 0x80; const STATER = 0x40;
const WARMUP_US = 180e6; const INITIAL_US = 3.6e9; const NVM_HOURS = 24;
const POLY = 0x1d;

const SCENE = { aqi: int(1, 5, 1), tvoc: num(0, 65000, 50), eco2: num(400, 65000, 450) };
const OBSERVATIONS = observe({
  number: 'aqi tvoc eco2 validity status updates misr unmodeled',
  string: 'mode appVersion', boolean: 'newData newGpr interrupt error',
}, { tvoc: 'ppb', eco2: 'ppm' });
const SET_PARAMS = inputs(SCENE, {
  aqi: [null, 'Air Quality Index according to UBA, 1 (excellent) .. 5 (unhealthy).'],
  tvoc: ['ppb', 'Total volatile organic compounds reported by the chip.'],
  eco2: ['ppm', 'Equivalent CO2 reported by the chip.'],
});
const SHARED_PARAMS = {
  ...SCENE,
  uptimeS: num(0, 1e7, 0), conditioned: flag(true), periodMs: int(100, 60000, 1000),
  appVersion: text('^\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$', '5.4.6', 'firmware version major.minor.release'),
};

function createEns160(io, typeName) {
  const scene = Object.fromEntries(Object.keys(SCENE).map((k) => [k, io.params[k]]));
  const version = io.params.appVersion.split('.').map(Number);
  const periodUs = io.params.periodMs * 1000;
  const hasInt = io.has('int');
  const regs = new Uint8Array(0x50);
  let misr = 0; let timer = null; let updates = 0; let unmodeled = 0; let driven;
  let poweredAt = io.nowUs() - io.params.uptimeS * 1e6; let conditioned = io.params.conditioned;
  const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };

  const sessionHours = () => (io.nowUs() - poweredAt) / 3.6e9;
  const validity = () => {
    const elapsed = io.nowUs() - poweredAt;
    if (elapsed < WARMUP_US) return 1;
    if (!conditioned && elapsed < INITIAL_US) return 2;
    return 0;
  };
  const statusReg = () => (regs[REG.status] & (STATER | NEWDAT | NEWGPR)) | (regs[REG.opmode] === MODE.standard ? STATAS : 0) | (validity() << 2);
  const asserted = () => {
    const c = regs[REG.config];
    return Boolean(c & 1) && Boolean((c & 2 && regs[REG.status] & NEWDAT) || (c & 8 && regs[REG.status] & NEWGPR));
  };
  const updateInt = () => {
    if (!hasInt) return;
    const c = regs[REG.config]; const activeHigh = Boolean(c & 0x40); const pushPull = Boolean(c & 0x20);
    const level = asserted() === activeHigh ? 1 : 0;
    const next = !pushPull && level === 1 ? null : level;
    if (next !== driven) { driven = next; io.drive('int', next); }
  };
  const put16 = (a, v) => { regs[a] = v & 0xff; regs[a + 1] = (v >> 8) & 0xff; };
  const publishData = () => {
    const tvoc = Math.round(scene.tvoc);
    const eco2 = Math.round(scene.eco2);
    regs[REG.aqi] = scene.aqi & 0x07;
    put16(REG.tvoc, tvoc); put16(REG.eco2, eco2);
    regs[REG.status] |= NEWDAT; updates++;
    io.emit('air', { aqi: scene.aqi, tvoc, eco2, validity: validity(), updates });
    updateInt(); io.mark();
  };
  const stop = () => { if (timer) { timer(); timer = null; } };
  const onTick = () => { publishData(); timer = io.after(periodUs, onTick); };
  const startStandard = () => {
    stop();
    timer = io.after(periodUs, onTick);
  };
  const reset = () => {
    stop(); regs.fill(0); put16(REG.partId, 0x0160); regs[REG.opmode] = MODE.idle; regs[REG.aqi] = 0x01;
    put16(REG.dataT, 0x4a8a); put16(REG.dataRh, 0x6400); misr = 0; updateInt();
  };
  const setMode = (v) => {
    if (v === MODE.reset) { reset(); io.mark(); return; }
    if (!(v in MODE_NAMES)) { regs[REG.status] |= STATER; report('OPMODE value outside Table 18', { opmode: v }); return; }
    regs[REG.status] &= ~STATER;
    regs[REG.opmode] = v;
    if (v === MODE.standard) startStandard(); else stop();
    io.mark();
  };
  const command = (v) => {
    regs[REG.command] = v;
    if (regs[REG.opmode] !== MODE.idle) return;
    if (v === 0x00) return;
    if (v === 0x0e) { regs.fill(0, REG.gprRead, REG.gprRead + 8); regs[REG.gprRead + 4] = version[0]; regs[REG.gprRead + 5] = version[1]; regs[REG.gprRead + 6] = version[2]; regs[REG.status] |= NEWGPR; updateInt(); return; }
    if (v === 0xcc) { regs.fill(0, REG.gprRead, REG.gprRead + 8); return; }
    report('command outside Table 20', { command: v });
  };
  const writeRegister = (a, v) => {
    if (a === REG.opmode) { setMode(v); return; }
    if (regs[REG.opmode] === MODE.deepSleep) { report('register write in DEEP SLEEP', { register: a }); return; }
    if (a === REG.config) { regs[a] = v & 0x6b; updateInt(); return; }
    if (a === REG.command) { command(v); return; }
    if (a === REG.tempIn || a === REG.rhIn) { regs[a] = v; return; }
    if (a === REG.tempIn + 1) { regs[a] = v; regs[REG.dataT] = regs[REG.tempIn]; regs[REG.dataT + 1] = v; return; }
    if (a === REG.rhIn + 1) { regs[a] = v; regs[REG.dataRh] = regs[REG.rhIn]; regs[REG.dataRh + 1] = v; return; }
    if (a >= REG.gprWrite && a < REG.gprWrite + 8) { if (regs[REG.opmode] === MODE.idle) regs[a] = v; else report('GPR_WRITE outside IDLE mode', { register: a }); }
  };
  const misrUpdate = (data) => { const x = ((misr << 1) ^ data) & 0xff; misr = misr & 0x80 ? x ^ POLY : x; };
  const peekRegister = (a) => (a === REG.status ? statusReg() : a === REG.misr ? misr : a < 0x50 ? regs[a] : 0);
  const readRegister = (a) => {
    if (a === REG.status) { const v = statusReg(); misrUpdate(v); return v; }
    if (a >= REG.aqi && a <= 0x37) {
      const v = regs[a];
      if (regs[REG.status] & NEWDAT) { regs[REG.status] &= ~NEWDAT; updateInt(); }
      misrUpdate(v);
      return v;
    }
    if (a === REG.misr) return misr;
    if (a >= REG.gprRead && a < REG.gprRead + 8) {
      const v = regs[a];
      if (regs[REG.status] & NEWGPR) { regs[REG.status] &= ~NEWGPR; updateInt(); }
      return v;
    }
    return a < 0x50 ? regs[a] : 0;
  };
  reset();

  const valid = (key, raw) => {
    const spec = SCENE[key]; const v = spec.parse(raw);
    if (!spec.check(v)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (${typeName}): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
    return v;
  };
  return {
    report, writeRegister, readRegister, peekRegister,
    device: {
      state: () => ({
        ...scene, mode: MODE_NAMES[regs[REG.opmode]], validity: validity(), status: statusReg(), newData: Boolean(regs[REG.status] & NEWDAT),
        newGpr: Boolean(regs[REG.status] & NEWGPR), error: Boolean(regs[REG.status] & STATER), interrupt: asserted(), appVersion: io.params.appVersion,
        updates, misr, unmodeled,
      }),
      /* 掉电：手册注 24，运行不满 24 小时的累计不写入 NVM */
      power: (on) => {
        stop();
        if (on) { poweredAt = io.nowUs(); reset(); return; }
        if (sessionHours() >= NVM_HOURS) conditioned = true;
        driven = undefined;
      },
      actions: {
        set: (a) => {
          const next = Object.fromEntries(Object.keys(SCENE).filter((k) => a[k] !== undefined).map((k) => [k, valid(k, a[k])]));
          Object.assign(scene, next);
        },
      },
    },
  };
}

export const ens160 = {
  type: 'ens160', chips: ['ENS160'], needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['int'], actions: ['set'],
  observations: OBSERVATIONS, setParams: SET_PARAMS,
  params: { ...SHARED_PARAMS, address: { ...address(0x53), check: (v) => v === 0x52 || v === 0x53, hint: '0x52 (ADDR low) | 0x53 (ADDR high)' } },
  create(io) {
    const core = createEns160(io, 'ens160');
    let pointer = 0; let got = false;
    io.i2c(io.params.address, {
      begin: (write) => { got = !write; },
      write(byte) {
        if (!got) { got = true; pointer = byte; return true; }
        core.writeRegister(pointer, byte); pointer = (pointer + 1) & 0xff; return true;
      },
      read: () => { const v = core.readRegister(pointer); pointer = (pointer + 1) & 0xff; return v; },
    });
    return core.device;
  },
};

export const ens160Spi = {
  type: 'ens160-spi', chips: ['ENS160'], needs: ['spi'], pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso', 'int'], actions: ['set'],
  observations: OBSERVATIONS, setParams: SET_PARAMS,
  params: { ...SHARED_PARAMS },
  create(io) {
    const core = createEns160(io, 'ens160-spi');
    let selected = false; let expectAddr = true; let reading = false; let pointer = 0; let lost = false;
    io.spi({
      clock: { cpol: 0, cpha: 0 },
      select(on) { selected = on; expectAddr = true; reading = false; lost = false; },
      next() { return selected && !lost && !expectAddr && reading ? core.peekRegister(pointer) : undefined; },
      byte(b, mode) {
        if (!selected || lost) return undefined;
        if (mode !== null && mode !== 0) { lost = true; core.report(`SPI mode ${mode}; ENS160 requires mode 0`, { mode }); return undefined; }
        if (b === null && (expectAddr || !reading)) { lost = true; core.report('no data on MOSI for ENS160 SPI header or write'); return undefined; }
        if (expectAddr) {
          reading = (b & 0x01) !== 0;
          pointer = (b >> 1) & 0x7f;
          expectAddr = false;
          return undefined;
        }
        if (reading) { const v = core.readRegister(pointer); pointer = (pointer + 1) & 0xff; return v; }
        core.writeRegister(pointer, b); pointer = (pointer + 1) & 0xff;
        return undefined;
      },
    });
    const origPower = core.device.power;
    return {
      ...core.device,
      power(on) { if (!on) { selected = false; expectAddr = true; reading = false; lost = false; } origPower(on); },
    };
  },
};
