/**
 * [INPUT]: 依赖 ../define 的 int、num、oneOf。
 * [OUTPUT]: 对外提供 ds18b20（1-Wire 数字温度计）设备定义。
 * [POS]: sim/devices/input 的 1-Wire 时序传感器；依据 Maxim DS18B20 公开数据手册（19-7487 Rev 6，含 AC 特性表、图 13/14 流程图、图 15/16 时序）实现：
 *        总线低 ≥300 µs 为复位（手册只给主机 ≥480 µs 与时隙 ≤120 µs，从机门限取中点），上升沿后等 30 µs 拉低 120 µs 应答（tPDHIGH 15–60、tPDLOW 60–240）；写时隙在下降沿后 30 µs 采样（窗口 15–60 µs），
 *        读时隙在下降沿拉低 30 µs 输出 0（tRDV 15 µs 之后、60 µs 时隙结束之前释放）；全部 LSB 先。
 *        ROM 命令 READ 33h / MATCH 55h / SKIP CCh / SEARCH F0h / ALARM SEARCH ECh；功能命令 CONVERT T 44h（R1R0 选 9–12 位，最长 93.75/187.5/375/750 ms，
 *        外部供电时读时隙报 0 = 忙、1 = 完成）、READ BEh / WRITE 4Eh / COPY 48h SCRATCHPAD（EEPROM 写 tWR 10 ms）、RECALL E2 B8h、READ POWER SUPPLY B4h（外部供电读 1）。
 *        64 位 ROM = 28h 家族码 + 48 位序列号 + CRC；暂存器第 9 字节为 CRC；CRC-8 多项式 X^8+X^5+X^4+1、移位寄存器初值 0、LSB 先。
 *        温度为 16 位符号扩展补码、0.0625 °C/LSB，取转换完成时刻的温度按当前分辨率就近量化，手册标为未定义的低位读 0；转换完成时用整数部分（位 11–4）与 TH/TL 比较更新报警标志。
 *        手册未定的细节取确定值：暂存器字节 6 读 0Ch；写暂存器每收满一个字节写入一个，复位打断时残缺字节丢弃；读满 9 字节后释放总线（读 1）；
 *        转换或拷贝进行中再发同一命令不重启；上电温度寄存器 +85 °C、从 EEPROM 恢复 TH/TL/配置、报警标志清零。EEPROM 跨掉电保留。
 *        一个设备可挂 count 颗芯片在同一条总线上（序列号 serial、serial+1…），线与在设备内部完成：世界层一只脚只有一个外部驱动，多颗芯片不能拆成多个设备接同一脚。
 *        只建模外部供电。有 edges 的引擎走真实引脚时序；没有的引擎（ESP 替身）经 answer('onewire') 的逻辑时隙拿同一套会话：替身接管 OneWire 库的公开方法
 *        （reset / write / read / write_bit / read_bit / select / skip / search……），每个时隙 = 所有芯片输出线与、再与主机写的位相与，每颗芯片按采样位推进，
 *        与引脚时序路径逐位等价（含 SEARCH 的原码/反码/方向位、转换忙读 0、85 °C 上电值），只是不量微秒电气时序；时隙的固件耗时由替身按手册典型值补足。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, num, oneOf, inputs, observe } from '../define.mjs';

const FAMILY = 0x28;
/* 手册给范围的时序，模型取确定值（µs）。复位门限：手册只规定主机复位低 tRSTL ≥ 480、时隙 tSLOT ≤ 120，
   没给从机判定点；取两者中点，长于任何合法时隙、又给主机的 480 µs 留出余量（UNO 上 delayMicroseconds(480) 实测 479.3 µs） */
const TSLOT_MAX_US = 120;
const TRSTL_MIN_US = 480;
const RESET_LOW_US = (TSLOT_MAX_US + TRSTL_MIN_US) / 2;
const PRESENCE_WAIT_US = 30;
const PRESENCE_LOW_US = 120;
const SAMPLE_US = 30;
const READ_HOLD_US = 30;
const COPY_US = 10_000;
/* 上电温度寄存器 +85 °C；保留字节 5、7 为 FFh、10h，字节 6 手册未给值，模型读 0Ch */
const POWER_UP_RAW = 0x0550;
const RESERVED = [0xff, 0x0c, 0x10];
const MIN_C = -55;
const MAX_C = 125;
/* 配置寄存器 R1R0 → 分辨率与最长转换时间（表 2：每少一位减半）；位 7 读 0、位 4–0 读 1 */
const RESOLUTIONS = [{ bits: 9, convUs: 93_750 }, { bits: 10, convUs: 187_500 }, { bits: 11, convUs: 375_000 }, { bits: 12, convUs: 750_000 }];
const configFor = (r) => 0x1f | (r << 5);
const resolutionOf = (config) => RESOLUTIONS[(config >> 5) & 3];

const signed8 = (b) => (b << 24) >> 24;
const bitOf = (bytes, i) => (bytes[i >> 3] >> (i & 7)) & 1;
const hex = (bytes) => bytes.map((b) => b.toString(16).padStart(2, '0')).join('');

/* CRC-8：X^8+X^5+X^4+1 的移位寄存器，LSB 先移入（反射写法即 8Ch） */
const CRC8_DALLAS = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let b = 0; b < 8; b++) c = (c & 1) ? (c >> 1) ^ 0x8c : (c >> 1);
  CRC8_DALLAS[i] = c;
}
function crc8(bytes, len = bytes.length) {
  let crc = 0;
  for (let i = 0; i < len; i++) crc = CRC8_DALLAS[crc ^ bytes[i]];
  return crc;
}

/* 48 位序列号小端放在家族码之后，最高字节是前 56 位的 CRC */
function romFor(serial) {
  const body = [FAMILY, ...Array.from({ length: 6 }, (_, i) => Math.floor(serial / 2 ** (8 * i)) % 256)];
  return [...body, crc8(body)];
}

/* 16 位补码，0.0625 °C/LSB；低分辨率就近取整到它的步长，未定义的低位为 0 */
function encode(celsius, bits) {
  const step = 2 ** (12 - bits);
  const t = Math.min(MAX_C, Math.max(MIN_C, celsius));
  return Math.round((t * 16) / step) * step;
}

/* ---------------- 每颗芯片的会话：显式有限状态机按时隙推进（零生成器 / 零逐位对象分配） ---------------- */
const S_IDLE = 0;
const S_ROM_CMD = 1;
const S_READ_ROM = 2;
const S_MATCH_ROM = 3;
const S_SEARCH = 4;
const S_FN_CMD = 5;
const S_SEND_SCRATCH = 6;
const S_WRITE_SCRATCH = 7;
const S_POLL_CONVERT = 8;
const S_POLL_COPY = 9;
const S_REPEAT_1 = 10;

function createChip(io, index, serial, eeprom) {
  const rom = romFor(serial);
  const romHex = hex(rom);
  const scratchBuf = new Uint8Array(9);
  scratchBuf[5] = RESERVED[0]; scratchBuf[6] = RESERVED[1]; scratchBuf[7] = RESERVED[2];
  let convertTimer = null; let copyTimer = null;
  let st = S_IDLE; let bitPos = 0; let rxByte = 0; let sub = 0; let bytePos = 0;

  const fillScratchpad = () => {
    scratchBuf[0] = chip.raw & 0xff;
    scratchBuf[1] = (chip.raw >> 8) & 0xff;
    scratchBuf[2] = chip.th;
    scratchBuf[3] = chip.tl;
    scratchBuf[4] = chip.config;
    scratchBuf[8] = crc8(scratchBuf, 8);
  };

  const chip = {
    rom, index, temperature: io.params.temperature, raw: POWER_UP_RAW, alarm: false, conversions: 0,
    th: eeprom.th, tl: eeprom.tl, config: eeprom.config, eeprom,
    converting: () => convertTimer !== null,
    copying: () => copyTimer !== null,
    convert() {
      if (convertTimer) return;
      const { bits, convUs } = resolutionOf(chip.config);
      convertTimer = io.after(convUs, () => {
        convertTimer = null;
        chip.raw = encode(chip.temperature, bits);
        const whole = chip.raw >> 4;
        chip.alarm = whole <= signed8(chip.tl) || whole >= signed8(chip.th);
        chip.conversions++;
        io.emit('convert', { sensor: index, rom: romHex, temperature: chip.temperature, celsius: chip.raw / 16, alarm: chip.alarm });
      });
    },
    copy() {
      if (copyTimer) return;
      const th = chip.th; const tl = chip.tl; const cfg = chip.config;
      copyTimer = io.after(COPY_US, () => { copyTimer = null; chip.eeprom.th = th; chip.eeprom.tl = tl; chip.eeprom.config = cfg; });
    },
    recall() { chip.th = chip.eeprom.th; chip.tl = chip.eeprom.tl; chip.config = chip.eeprom.config; },
    /* 复位开启新会话；上电是一次 RECALL E2，温度寄存器回到 +85 °C */
    start() { st = S_ROM_CMD; bitPos = 0; rxByte = 0; sub = 0; bytePos = 0; },
    output() {
      if (st === S_SEND_SCRATCH) return bitOf(scratchBuf, bitPos);
      if (st === S_READ_ROM) return bitOf(rom, bitPos);
      if (st === S_SEARCH) return sub === 0 ? bitOf(rom, bitPos) : sub === 1 ? (bitOf(rom, bitPos) ^ 1) : 1;
      if (st === S_POLL_CONVERT) return convertTimer !== null ? 0 : 1;
      if (st === S_POLL_COPY) return copyTimer !== null ? 0 : 1;
      return 1;
    },
    advance(bit) {
      if (st === S_SEND_SCRATCH) {
        if (++bitPos === 72) st = S_IDLE;
        return;
      }
      if (st === S_ROM_CMD) {
        rxByte |= bit << bitPos++;
        if (bitPos === 8) {
          const cmd = rxByte; bitPos = 0; rxByte = 0;
          if (cmd === 0xcc) st = S_FN_CMD;
          else if (cmd === 0x55) st = S_MATCH_ROM;
          else if (cmd === 0x33) st = S_READ_ROM;
          else if (cmd === 0xf0) { st = S_SEARCH; sub = 0; }
          else if (cmd === 0xec) { if (chip.alarm) { st = S_SEARCH; sub = 0; } else st = S_IDLE; }
          else st = S_IDLE;
        }
        return;
      }
      if (st === S_FN_CMD) {
        rxByte |= bit << bitPos++;
        if (bitPos === 8) {
          const fn = rxByte; bitPos = 0; rxByte = 0;
          if (fn === 0xbe) { fillScratchpad(); st = S_SEND_SCRATCH; }
          else if (fn === 0x44) { chip.convert(); st = S_POLL_CONVERT; }
          else if (fn === 0x4e) { bytePos = 0; st = S_WRITE_SCRATCH; }
          else if (fn === 0x48) { chip.copy(); st = S_POLL_COPY; }
          else if (fn === 0xb8) { chip.recall(); st = S_REPEAT_1; }
          else if (fn === 0xb4) st = S_REPEAT_1;
          else st = S_IDLE;
        }
        return;
      }
      if (st === S_MATCH_ROM) {
        if (bit !== bitOf(rom, bitPos)) st = S_IDLE;
        else if (++bitPos === 64) { st = S_FN_CMD; bitPos = 0; rxByte = 0; }
        return;
      }
      if (st === S_SEARCH) {
        if (sub < 2) { sub++; return; }
        sub = 0;
        if (bit !== bitOf(rom, bitPos)) st = S_IDLE;
        else if (++bitPos === 64) { st = S_FN_CMD; bitPos = 0; rxByte = 0; }
        return;
      }
      if (st === S_READ_ROM) {
        if (++bitPos === 64) { st = S_FN_CMD; bitPos = 0; rxByte = 0; }
        return;
      }
      if (st === S_WRITE_SCRATCH) {
        rxByte |= bit << bitPos++;
        if (bitPos === 8) {
          if (bytePos === 0) chip.th = rxByte;
          else if (bytePos === 1) chip.tl = rxByte;
          else { chip.config = configFor((rxByte >> 5) & 3); st = S_IDLE; }
          bytePos++; bitPos = 0; rxByte = 0;
        }
      }
    },
    power(on) {
      if (convertTimer) { convertTimer(); convertTimer = null; }
      if (copyTimer) { copyTimer(); copyTimer = null; }
      st = S_IDLE; bitPos = 0; rxByte = 0;
      if (on) { chip.raw = POWER_UP_RAW; chip.alarm = false; chip.recall(); }
    },
    state: () => ({
      rom: romHex, temperature: chip.temperature, celsius: chip.raw / 16, raw: chip.raw, resolution: resolutionOf(chip.config).bits,
      th: signed8(chip.th), tl: signed8(chip.tl), alarm: chip.alarm, converting: chip.converting(), conversions: chip.conversions,
      eeprom: { th: signed8(chip.eeprom.th), tl: signed8(chip.eeprom.tl), resolution: resolutionOf(chip.eeprom.config).bits },
    }),
  };
  return chip;
}

const MAX_SENSORS = 8;
const TEMPERATURE = num(MIN_C, MAX_C, 25);

export const ds18b20 = {
  type: 'ds18b20', needs: ['gpio-out', 'gpio-in', 'timed-read'], pins: ['dq'], actions: ['set'],
  observations: observe({number: 'resets', array: 'sensors'}),
  setParams: inputs({ temperature: TEMPERATURE, sensor: int(0, MAX_SENSORS - 1) }, {
    temperature: ['°C', 'Ambient temperature of the chosen sensor or all sensors if no index is supplied.', {
      required: true, settleMs: Math.max(...RESOLUTIONS.map((r) => r.convUs)) / 1000, settleDescription: 'Longest conversion time after the host starts a conversion.',
    }],
    sensor: [null, 'Optional zero-based sensor index on the bus.', { required: false, requires: ['temperature'], maxFrom: { param: 'count', offset: -1 } }],
  }),
  params: {
    temperature: TEMPERATURE, count: int(1, MAX_SENSORS, 1), serial: int(0, 2 ** 48 - 1, 1),
    resolution: oneOf(['9', '10', '11', '12'], '12'), th: int(-128, 127, 127), tl: int(-128, 127, -128),
  },
  create(io) {
    const { count, serial, th, tl } = io.params;
    const config = configFor(RESOLUTIONS.findIndex((r) => r.bits === Number(io.params.resolution)));
    const chips = Array.from({ length: count }, (_, i) => createChip(io, i, (serial + i) % 2 ** 48, { th: th & 0xff, tl: tl & 0xff, config }));
    let lowAt = null; let presenting = false; let pulledThisSlot = false; let ownEdge = false;
    let releaseTimer = null; let presenceTimer = null; let resets = 0;

    /* 开漏：只会拉低或释放；释放时主机仍在拉低，就从此刻起算这段低电平 */
    const release = (then) => {
      releaseTimer = null; io.drive('dq', null);
      if (io.level('dq') === 0 && lowAt === null) lowAt = io.nowUs();
      if (then) then();
    };
    const onReleasePlain = () => release(null);
    const onPresenceEnd = () => { presenting = false; };
    const onReleasePresence = () => release(onPresenceEnd);
    const pull = (us, onDone) => {
      ownEdge = true; io.drive('dq', 0); ownEdge = false;
      releaseTimer = io.after(us, onDone);
    };
    const stopPull = () => { if (!releaseTimer) return; releaseTimer(); releaseTimer = null; io.drive('dq', null); };
    const cancel = () => {
      stopPull(); if (presenceTimer) { presenceTimer(); presenceTimer = null; }
      lowAt = null; presenting = false; pulledThisSlot = false;
    };

    const onPresenceStart = () => { presenceTimer = null; pull(PRESENCE_LOW_US, onReleasePresence); };
    const reset = () => {
      resets++;
      stopPull(); if (presenceTimer) { presenceTimer(); presenceTimer = null; }
      for (let i = 0; i < count; i++) chips[i].start();
      presenting = true;
      presenceTimer = io.after(PRESENCE_WAIT_US, onPresenceStart);
    };
    const busOutput = () => {
      let acc = 1;
      for (let i = 0; i < count; i++) acc &= chips[i].output();
      return acc;
    };
    /* 时隙从主机下降沿开始：所有芯片的输出线与，有 0 就拉低 READ_HOLD_US */
    const slotStart = () => {
      pulledThisSlot = false;
      if (presenting) return;
      if (!busOutput()) { pulledThisSlot = true; pull(READ_HOLD_US, onReleasePlain); }
    };
    /* 时隙在上升沿结束：低够复位门限就是复位，否则按采样点的电平把这一位交给每颗芯片 */
    const slotEnd = (lowUs) => {
      if (lowUs >= RESET_LOW_US) { reset(); return; }
      if (presenting) return;
      const bit = pulledThisSlot || lowUs >= SAMPLE_US ? 0 : 1;
      for (let i = 0; i < count; i++) chips[i].advance(bit);
    };

    /* 逻辑时隙（ESP 替身）：0 复位 → 应答；1 一个时隙（写 0/1，读 = 写 1）→ 采样位；2 写一个字节；3 读一个字节 → 字节。全部 LSB 先 */
    const slot = (bit) => {
      const sampled = busOutput() & (bit ? 1 : 0);
      for (let i = 0; i < count; i++) chips[i].advance(sampled);
      return sampled;
    };
    const LOGIC = {
      0: () => { resets++; for (let i = 0; i < count; i++) chips[i].start(); return 1; },
      1: (bit) => slot(bit),
      2: (byte) => { for (let i = 0; i < 8; i++) slot((byte >> i) & 1); return 0; },
      3: () => { let v = 0; for (let i = 0; i < 8; i++) v |= slot(1) << i; return v; },
    };
    if (!io.preciseEdges) io.answer('onewire', 'dq', (op, value) => LOGIC[op]?.(value));

    io.wirePull('dq', 1);
    if (io.preciseEdges) io.onPin('dq', (level, us) => {
      if (level === 0) {
        if (ownEdge || lowAt !== null) return;
        lowAt = us; slotStart();
        return;
      }
      if (level === 1 && lowAt !== null) { const low = us - lowAt; lowAt = null; slotEnd(low); }
    });
    for (const chip of chips) chip.power(true);

    return {
      state: () => ({ resets, sensors: chips.map((chip) => chip.state()) }),
      power: (on) => { cancel(); for (const chip of chips) chip.power(on); },
      actions: {
        set: (a) => {
          if (a.temperature === undefined) return;
          const targets = a.sensor === undefined ? chips : [chips[Number(a.sensor)]].filter(Boolean);
          for (const chip of targets) chip.temperature = Number(a.temperature);
        },
      },
    };
  },
};
