/**
 * [INPUT]: 依赖 ../define 的 address、num。
 * [OUTPUT]: 对外提供 ina219、ina226、ina231（I2C 分流电流 / 总线电压 / 功率监测器）设备定义。
 * [POS]: sim/devices/input 的电流功率监测器族；两颗芯片共用一台寄存器机，LSB、量程、校准常数、转换时间表、状态位位置、ID 寄存器都是芯片表数据。
 *        依据 TI 公开数据手册：INA219 SBOS448G（2015-12）第 8.3–8.6 节与表 2–7；INA226 SBOS547C 第 6.3–6.5 节与第 7 章寄存器表。
 *        I2C：地址后第一个字节是寄存器指针，随后两字节高位在前写入；读从最后写入的指针取两字节，高位在前，指针保持不变。
 *        MODE 位 0 选分流、位 1 选总线、位 2 选连续；连续模式循环转换，触发模式每次写配置转换一次，写配置会中止并重启转换；离开掉电要 40 µs 恢复。
 *        转换完成时锁存分流码（INA219 10 µV、按 PGA 钳在 ±40/80/160/320 mV；INA226 2.5 µV、钳在 0x8000..0x7FFF）与总线码（INA219 4 mV、BRNG 16/32 V；INA226 1.25 mV、40.96 V），
 *        分流转换后算 电流码 = 分流码 × CAL / 4096（INA226 2048），总线转换后用上一次电流码算 功率码 = |电流码| × 总线码 / 5000（INA226 20000），向零截断；
 *        只转一路的模式下另一路的结果寄存器保持（INA226 第 6.3.1.1 节，INA219 手册未写，按同理处理）。越出 16 位就钳位，电流或功率任一钳位时 OVF 置位。CAL 为 0 时电流和功率为 0。
 *        CNVR/CVRF 在转换与乘法全部完成后置位；写配置（选掉电或关 ADC 除外）清除；INA219 读功率寄存器清除，INA226 读 Mask/Enable 清除。
 *        INA226 Alert：Mask/Enable D15..D11 最高位的功能优先，分流类在分流转换后、总线与功率类在总线转换后与 Alert Limit 比较并置 AFF；
 *        透明模式由下一次不越限的转换清除，锁存模式由读 Mask/Enable 或写配置清除；CNVR 使能时就绪也拉 Alert；开漏，APOL 选低有效或高有效。
 *        制造商 ID 0x5449、芯片 ID 0x2260。
 *        INA231（SBOS644D，2013-02，2022-07 修订）：表 8-3 只有 00h..07h 八个寄存器（没有 INA226 的 FEh/FFh ID 寄存器），配置复位 4127h，
 *        分流 2.5 µV、总线 1.25 mV（量程刻度 40.96 V，输入只允许 28 V，第 7 章注 (2)）、电流 = 分流 × CAL / 2048、功率 LSB = 25 × 电流 LSB（第 8.6.5 节、式 4），
 *        表 8-5/8-6/8-7 的平均次数与转换时间、Mask/Enable 位与 INA226 相同；建模 INA231A（上电连续转换）；INA231B 上电掉电（表 8-8）不在此列。输入在平均窗口内变化时取窗口结束时的值，不模拟窗口内样本的加权平均与 9–11 位分辨率的截位。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { address, num, inputs, observe } from '../define.mjs';

const RST = 0x8000;
const MODE = { shunt: 1, bus: 2, continuous: 4 };
const POWER_DOWN_RECOVERY_US = 40;
/* INA226 Mask/Enable：D15..D10 与 APOL/LEN 可写，AFF/CVRF/OVF 只读 */
const MASK_WRITABLE = 0xfc03;
const CNVR_ALERT = 0x0400;
const APOL = 0x0002;
const LEN = 0x0001;

const s16 = (v) => (v & 0x8000 ? v - 0x10000 : v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/* INA219 表 5：ADC4..ADC1 → 转换时间；0X00..0X11 为 9–12 位单次，1000..1111 为 12 位 1–128 次平均 */
const INA219_ADC_US = [84, 148, 276, 532, 84, 148, 276, 532, 532, 1060, 2130, 4260, 8510, 17020, 34050, 68100];
/* INA226 表 7-3 平均次数、表 7-4/7-5 转换时间；平均 N 次 = N 轮“分流 + 总线” */
const INA226_AVERAGES = [1, 4, 16, 64, 128, 256, 512, 1024];
const INA226_CT_US = [140, 204, 332, 588, 1100, 2116, 4156, 8244];

/* 告警功能按 Mask/Enable 位从高到低排列，最高位优先；after 是触发比较的那一路转换 */
const ALERT_FUNCTIONS = [
  { bit: 0x8000, after: MODE.shunt, hit: (s) => s.shunt > s16(s.alertLimit) },
  { bit: 0x4000, after: MODE.shunt, hit: (s) => s.shunt < s16(s.alertLimit) },
  { bit: 0x2000, after: MODE.bus, hit: (s) => s.bus > s.alertLimit },
  { bit: 0x1000, after: MODE.bus, hit: (s) => s.bus < s.alertLimit },
  { bit: 0x0800, after: MODE.bus, hit: (s) => s.power > s.alertLimit },
];

/* 寄存器的 16 位字；状态位的位置是芯片数据 */
const WORDS = {
  config: (s) => s.config,
  shunt: (s) => s.shunt & 0xffff,
  bus: (s, chip) => chip.busWord(s),
  power: (s) => s.power,
  current: (s) => s.current & 0xffff,
  calibration: (s) => s.calibration,
  maskEnable: (s) => (s.maskEnable & MASK_WRITABLE) | (s.aff << 4) | (s.ready << 3) | (s.overflow << 2),
  alertLimit: (s) => s.alertLimit,
  manufacturer: (s, chip) => chip.manufacturer,
  die: (s, chip) => chip.die,
};

const CHIPS = {
  ina219: {
    maxVolts: 26, configReset: 0x399f, calibrationMask: 0xfffe,
    shuntLsb: 10e-6, busLsb: 4e-3, currentDivisor: 4096, powerDivisor: 5000,
    shuntLo: (config) => -(4000 << ((config >> 11) & 3)),
    shuntHi: (config) => 4000 << ((config >> 11) & 3),
    busFull: (config) => (config & 0x2000 ? 8000 : 4000),
    cycleUs: (config) => {
      const mode = config & 7;
      return (mode & MODE.shunt ? INA219_ADC_US[(config >> 3) & 15] : 0) + (mode & MODE.bus ? INA219_ADC_US[(config >> 7) & 15] : 0);
    },
    /* 总线电压寄存器：BD12..BD0 在 D15..D3，CNVR 在 D1，OVF 在 D0 */
    busWord: (s) => (s.bus << 3) | (s.ready << 1) | s.overflow,
    powerDownModes: [0], readyClearedBy: 'power',
    registers: { 0x00: 'config', 0x01: 'shunt', 0x02: 'bus', 0x03: 'power', 0x04: 'current', 0x05: 'calibration' },
    optionalPins: [],
  },
  ina226: {
    maxVolts: 36, configReset: 0x4127, calibrationMask: 0x7fff,
    shuntLsb: 2.5e-6, busLsb: 1.25e-3, currentDivisor: 2048, powerDivisor: 20000,
    shuntLo: () => -0x8000,
    shuntHi: () => 0x7fff,
    busFull: () => 0x7fff,
    cycleUs: (config) => {
      const mode = config & 7;
      const n = INA226_AVERAGES[(config >> 9) & 7];
      return ((mode & MODE.shunt ? INA226_CT_US[(config >> 3) & 7] : 0) + (mode & MODE.bus ? INA226_CT_US[(config >> 6) & 7] : 0)) * n;
    },
    busWord: (s) => s.bus,
    powerDownModes: [0, 4], readyClearedBy: 'maskEnable',
    registers: {
      0x00: 'config', 0x01: 'shunt', 0x02: 'bus', 0x03: 'power', 0x04: 'current', 0x05: 'calibration',
      0x06: 'maskEnable', 0x07: 'alertLimit', 0xfe: 'manufacturer', 0xff: 'die',
    },
    manufacturer: 0x5449, die: 0x2260,
    optionalPins: ['alert'],
  },
};
/* INA231A：寄存器、LSB、时间表都与 INA226 相同，少了 ID 寄存器，总线输入只到 28 V（SBOS644D 表 8-3、第 7 章） */
CHIPS.ina231 = {
  ...CHIPS.ina226, maxVolts: 28,
  registers: Object.fromEntries(Object.entries(CHIPS.ina226.registers).filter(([reg]) => Number(reg) <= 0x07)),
  chips: ['INA231A', 'INA231AIYFFR', 'INA231AIYFFT', 'INA231AIYFDR', 'INA231AIYFDT'],
};

function monitor(type, chip) {
  const scene = { volts: num(0, chip.maxVolts, 0), amps: num(-1000, 1000, 0) };
  return {
    type, ...(chip.chips ? { chips: chip.chips } : {}), needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: chip.optionalPins, actions: ['set'],
    observations: observe({number: 'volts amps ohms shuntRaw busRaw currentRaw powerRaw conversions cycleUs', boolean: 'ready overflow alert', object: 'registers'}, {volts: 'V', amps: 'A', ohms: 'Ω', cycleUs: 'µs'}),
    params: { address: address(0x40), ...scene, ohms: num(1e-6, 1e4, 0.1) },
    setParams: inputs(scene, { volts: ['V', 'Bus voltage.'], amps: ['A', 'Current through the shunt, with sign.'] }),
    create(io) {
      const { ohms } = io.params;
      let { volts, amps } = io.params;
      let s = null; let pointer = 0; let got = 0; let high = 0; let sent = 0; let word = 0;
      let pending = null; let conversions = 0; let alert = false;

      const hasAlert = io.has('alert');
      const hasAlertRegs = chip.registers[0x06] !== undefined;
      const hasIdRegs = chip.registers[0xfe] !== undefined;
      const readyClearReg = chip.readyClearedBy === 'power' ? 0x03 : 0x06;
      let powerDownMask = 0;
      for (const m of chip.powerDownModes) powerDownMask |= 1 << m;
      const fresh = () => ({ config: chip.configReset, shunt: 0, bus: 0, power: 0, current: 0, calibration: 0, maskEnable: 0, alertLimit: 0, ready: 0, overflow: 0, currentOverflow: 0, powerOverflow: 0, aff: 0 });
      const cancel = () => { pending?.(); pending = null; };
      const cycleUs = () => chip.cycleUs(s.config);

      /* 开漏：有效且低有效、或无效且高有效时拉低，其余释放给上拉 */
      const driveAlert = () => {
        const active = Boolean(s.aff || ((s.maskEnable & CNVR_ALERT) && s.ready));
        if (active !== alert) { alert = active; io.emit('alert', { active }); }
        if (hasAlert) io.drive('alert', active !== Boolean(s.maskEnable & APOL) ? 0 : null);
      };

      const compareAlert = (converted) => {
        const mask = s.maskEnable;
        if ((mask & 0xf800) === 0) {
          if (!(mask & LEN)) s.aff = 0;
          return;
        }
        let fn = null;
        for (let i = 0; i < ALERT_FUNCTIONS.length; i++) {
          if (mask & ALERT_FUNCTIONS[i].bit) { fn = ALERT_FUNCTIONS[i]; break; }
        }
        if (fn && !(converted & fn.after)) return;
        if (fn?.hit(s)) s.aff = 1; else if (!(mask & LEN)) s.aff = 0;
      };

      /* 电流只跟在分流转换后算，功率只跟在总线转换后用上一次电流算；单路模式下另一路寄存器保持 */
      const convert = () => {
        const cfg = s.config;
        const mode = cfg & 7;
        if (mode & MODE.shunt) {
          s.shunt = clamp(Math.round((amps * ohms) / chip.shuntLsb), chip.shuntLo(cfg), chip.shuntHi(cfg));
          const current = Math.trunc((s.shunt * s.calibration) / chip.currentDivisor);
          s.current = clamp(current, -0x8000, 0x7fff);
          s.currentOverflow = current !== s.current ? 1 : 0;
        }
        if (mode & MODE.bus) {
          s.bus = clamp(Math.round(volts / chip.busLsb), 0, chip.busFull(cfg));
          const power = Math.trunc((Math.abs(s.current) * s.bus) / chip.powerDivisor);
          s.power = power < 0xffff ? power : 0xffff;
          s.powerOverflow = power !== s.power ? 1 : 0;
        }
        s.overflow = s.currentOverflow | s.powerOverflow;
        compareAlert(mode);
        s.ready = 1; conversions++;
        driveAlert();
      };

      const start = (wake) => {
        cancel();
        if (!(s.config & (MODE.shunt | MODE.bus))) return;
        pending = io.after(cycleUs() + (wake ? POWER_DOWN_RECOVERY_US : 0), () => {
          pending = null; convert();
          if (s.config & MODE.continuous) start(false);
        });
      };

      const reset = () => { s = fresh(); pointer = 0; start(false); driveAlert(); };

      const writeConfig = (value) => {
        if (value & RST) { reset(); return; }
        const wake = ((powerDownMask >> (s.config & 7)) & 1) !== 0;
        s.config = value;
        if (value & (MODE.shunt | MODE.bus)) s.ready = 0;
        if (s.maskEnable & LEN) s.aff = 0;
        start(wake);
        driveAlert();
      };

      const readRegister = (reg) => {
        let value;
        switch (reg) {
          case 0x00: value = s.config; break;
          case 0x01: value = s.shunt & 0xffff; break;
          case 0x02: value = chip.busWord(s); break;
          case 0x03: value = s.power; break;
          case 0x04: value = s.current & 0xffff; break;
          case 0x05: value = s.calibration; break;
          case 0x06: if (!hasAlertRegs) return 0; value = (s.maskEnable & MASK_WRITABLE) | (s.aff << 4) | (s.ready << 3) | (s.overflow << 2); break;
          case 0x07: if (!hasAlertRegs) return 0; value = s.alertLimit; break;
          case 0xfe: return hasIdRegs ? chip.manufacturer : 0;
          case 0xff: return hasIdRegs ? chip.die : 0;
          default: return 0;
        }
        if (reg === readyClearReg) {
          s.ready = 0;
          if (s.maskEnable & LEN) s.aff = 0;
          driveAlert();
        }
        return value;
      };
      const writeRegister = (reg, value) => {
        switch (reg) {
          case 0x00: writeConfig(value); break;
          case 0x05: s.calibration = value & chip.calibrationMask; break;
          case 0x06: if (!hasAlertRegs) return; s.maskEnable = value & MASK_WRITABLE; driveAlert(); break;
          case 0x07: if (!hasAlertRegs) return; s.alertLimit = value; break;
          default: return;
        }
        io.emit('write', { register: reg, value });
      };

      io.i2c(io.params.address, {
        begin: (write) => { if (write) got = 0; else sent = 0; },
        write(byte) {
          if (got === 0) pointer = byte;
          else if (got === 1) high = byte;
          else if (got === 2) writeRegister(pointer, (high << 8) | byte);
          got++;
          return true;
        },
        read() {
          if (sent === 0) word = readRegister(pointer);
          return sent++ % 2 === 0 ? word >> 8 : word & 0xff;
        },
      });
      reset();

      return {
        state: () => ({
          volts, amps, ohms,
          shuntRaw: s.shunt, busRaw: s.bus, currentRaw: s.current, powerRaw: s.power,
          ready: Boolean(s.ready), overflow: Boolean(s.overflow), alert, conversions, cycleUs: cycleUs(),
          registers: Object.fromEntries(Object.values(chip.registers).map((name) => [name, WORDS[name](s, chip)])),
        }),
        /* 掉电时 world 已释放引脚；有效的 Alert 补发一次释放事件，事件流与 state 一致 */
        power: (on) => {
          if (on) { reset(); return; }
          cancel();
          if (alert) { alert = false; io.emit('alert', { active: false }); }
        },
        actions: {
          set: (a) => {
            if (a.volts !== undefined) volts = Number(a.volts);
            if (a.amps !== undefined) amps = Number(a.amps);
          },
        },
      };
    },
  };
}

export const ina219 = monitor('ina219', CHIPS.ina219);
export const ina226 = monitor('ina226', CHIPS.ina226);
export const ina231 = monitor('ina231', CHIPS.ina231);
