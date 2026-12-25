/**
 * [INPUT]: 依赖 ../define。依据 Benewake《TF-Luna Product Manual》SJ-PM-TF-Luna A05（2020-07-23）：
 *          p.13 I2C 从机地址 0x10、范围 0x08–0x77、读写时序，设置立即生效、不保存就在重启后丢失；p.15 连续模式每秒测 500 次、输出频率 500/n Hz（1–250）、触发模式；
 *          p.16 信号强度低于门限（默认 100）时距离输出 dummy_dist（默认 0）；p.24 时间戳单位 ms；pp.34–35 I2C 寄存器表与初值。
 * [OUTPUT]: 对外提供 tfLuna（tf-luna）设备定义，只有 I2C 模式（引脚 5 接地）。
 * [POS]: sim/devices/input 的单点激光测距；ST ToF 系列在 vl53l0x / vl53l1x / vl6180x。
 *        A05 的 ENABLE 是 0 关 1 开、初值 1。场景距离不变时手册说的多次平均就是它自己，不另算平均。
 *        不建模（计 unmodeled）：省电与超低功耗模式；MIN_DIST / MAX_DIST——寄存器表写单位 mm，但初值 0x0320 按 mm 只有 0.8 m，与 p.16 的 0–900 cm 矛盾；
 *        不在 500/n 之列的频率；版本、序列号、错误码（手册没给值，读出 0）；保留寄存器。
 *        未核实：改地址从本次事务结束起生效（手册只说设置立即生效）；重启耗时没给，按立即完成；停测后数据寄存器保持旧值。引脚 6 的数据就绪信号没有接口。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { inputs, int, num, observe } from '../define.mjs';

const REG = {
  dist: 0x00, amp: 0x02, temp: 0x04, tick: 0x06, ultraLow: 0x1f, save: 0x20, reboot: 0x21, address: 0x22, mode: 0x23, trigger: 0x24, enable: 0x25,
  fps: 0x26, lowPower: 0x28, restore: 0x29, ampThreshold: 0x2a, dummy: 0x2c, minDist: 0x2e, signature: 0x3c,
};
const CONFIG = { from: REG.address, to: 0x31 };
/* 0x22–0x31 的出厂值；0x24、0x29 是只写命令，占位 0 */
const FACTORY = [0x10, 0x00, 0x00, 0x01, 0x64, 0x00, 0x00, 0x00, 0x64, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20, 0x03];
const SIGNATURE = [...'LUNA'].map((c) => c.charCodeAt(0));
const COMMANDS = { [REG.save]: 0x01, [REG.reboot]: 0x02, [REG.trigger]: 0x01, [REG.restore]: 0x01 };
const MEASURE_HZ = 500;
const RATES = new Set(Array.from({ length: MEASURE_HZ - 1 }, (_, i) => Math.floor(MEASURE_HZ / (i + 2))));
const addressSpec = int(0x08, 0x77, 0x10);

const SCENE = { distance: num(0, 800, 100), strength: int(0, 65535, 5000), temperature: num(-20, 85, 25) };
const SET = inputs(SCENE, {
  distance: ['cm', 'Target distance. The manual calls readings below 20 cm or above 800 cm unreliable.'],
  strength: [null, 'Return signal strength (Amp). Below the threshold register, 100 by default, the device reports its dummy distance.'],
  temperature: ['°C', 'Chip temperature.'],
});

export const tfLuna = {
  type: 'tf-luna', chips: ['TF-Luna', 'Benewake TF-Luna'], needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'],
  params: {
    address: { ...addressSpec, parse: (v) => (typeof v === 'string' ? parseInt(v, 16) : Number(v)), hint: '0x08..0x77 (factory 0x10)' },
    ...SCENE,
  },
  setParams: SET,
  observations: observe({
    number: 'distance strength temperature measurements reads writes ignored unmodeled', mixed: 'rawDistance fps', boolean: 'enabled triggerMode',
  }, { distance: 'cm', temperature: '°C' }),
  create(io) {
    const scene = { distance: io.params.distance, strength: io.params.strength, temperature: io.params.temperature };
    let saved = [io.params.address, ...FACTORY.slice(1)];
    let config = [...saved];
    let data = new Uint8Array(8); let rawDistance = null; let bootUs = io.nowUs();
    let measurements = 0; let reads = 0; let writes = 0; let ignored = 0; let unmodeled = 0;
    let pointer = 0; let pending = []; let first = true; let noted = false;
    let rate = 100; let running = null; let timer = null;

    const at = (reg) => config[reg - CONFIG.from];
    const word = (reg) => at(reg) | (at(reg + 1) << 8);
    const note = (reason, register) => { unmodeled++; io.emit('unmodeled', { reason, register }); };
    const enabled = () => at(REG.enable) === 1;
    const triggerMode = () => at(REG.mode) === 1;

    const measure = () => {
      const { distance, strength, temperature } = scene;
      rawDistance = strength < word(REG.ampThreshold) ? word(REG.dummy) : Math.round(distance);
      const words = [rawDistance, strength, Math.round(temperature * 100) & 0xffff, Math.floor((io.nowUs() - bootUs) / 1000) & 0xffff];
      words.forEach((value, i) => { data[2 * i] = value & 0xff; data[2 * i + 1] = value >> 8; });
      measurements++;
      io.mark();
    };
    /* 连续测量的节拍；频率、模式、开关没变就不重排 */
    const schedule = () => {
      const next = enabled() && !triggerMode() ? rate : 0;
      if (next === running) return;
      timer?.(); timer = null; running = next;
      const tick = (dueUs) => { timer = io.at(dueUs, () => { measure(); tick(dueUs + 1e6 / next); }); };
      if (next) tick(io.nowUs() + 1e6 / next);
    };
    const applyConfig = () => { rate = RATES.has(word(REG.fps)) ? word(REG.fps) : rate; moveTo(at(REG.address)); schedule(); };
    const reboot = () => {
      timer?.(); timer = null; running = null; rate = 100;
      config = [...saved]; data = new Uint8Array(8); rawDistance = null; bootUs = io.nowUs();
      applyConfig();
    };
    const run = {
      [REG.save]: () => { saved = [...config]; },
      [REG.reboot]: reboot,
      [REG.restore]: () => { config = [...FACTORY]; applyConfig(); },
      [REG.trigger]: () => {
        if (triggerMode() && enabled()) io.after(1e6 / MEASURE_HZ, measure);
        else { ignored++; io.emit('ignored', { reason: 'one-shot trigger works only in trigger mode', register: REG.trigger }); }
      },
    };
    /* 可写配置的合法值；其余组合手册没有描述 */
    const valid = {
      [REG.address]: (v) => addressSpec.check(v), [REG.mode]: (v) => v <= 1, [REG.enable]: (v) => v <= 1, [REG.lowPower]: (v) => v === 0,
      [REG.fps]: () => true, [REG.fps + 1]: () => true, [REG.ampThreshold]: () => true, [REG.ampThreshold + 1]: () => true, [REG.dummy]: () => true, [REG.dummy + 1]: () => true,
    };
    function commit() {
      const list = pending; pending = [];
      if (!list.length) return;
      writes++;
      const commands = list.filter(([reg, value]) => COMMANDS[reg] === value);
      const rejected = [];
      for (const [reg, value] of list) {
        if (COMMANDS[reg] === value || (reg === REG.ultraLow && value === 0)) continue;
        if (valid[reg]?.(value)) config[reg - CONFIG.from] = value; else rejected.push(reg);
      }
      if (rejected.length) note('register or value without a documented, modeled effect', rejected[0]);
      if (list.some(([reg]) => reg === REG.fps || reg === REG.fps + 1) && !RATES.has(word(REG.fps))) note('output rate is not one of the documented 500/n Hz values', REG.fps);
      applyConfig();
      for (const [reg] of commands) run[reg]();
    }
    const readable = (reg) => {
      if (reg < data.length) return data[reg];
      if (reg >= REG.signature && reg < REG.signature + SIGNATURE.length) return SIGNATURE[reg - REG.signature];
      if (reg >= CONFIG.from && reg <= CONFIG.to && !(reg in COMMANDS)) return at(reg);
      if (!noted) { noted = true; note('register without a documented value; reads 0', reg); }
      return 0;
    };
    const moveTo = io.i2c(io.params.address, {
      begin(write) { commit(); first = write; noted = false; if (!write) reads++; },
      write(byte) {
        if (first) { pointer = byte; first = false; } else pending.push([pointer++ & 0xff, byte]);
        return true;
      },
      read: () => readable(pointer++ & 0xff),
      end: commit,
    });
    schedule();
    return {
      state: () => ({
        ...scene, rawDistance, enabled: enabled(), triggerMode: triggerMode(), fps: enabled() && !triggerMode() ? rate : null, measurements, reads, writes, ignored, unmodeled,
      }),
      power(on) { timer?.(); timer = null; pending = []; if (on) reboot(); },
      actions: { set(args) { for (const key of Object.keys(scene)) scene[key] = args[key] ?? scene[key]; } },
    };
  },
};
