/**
 * [INPUT]: 依赖 ../define 的 input、int、observe、publisher、publishes；协议依据公开数据手册：
 *          Texas Instruments《SN74HC165 8-Bit Parallel-Load Shift Registers》SCLS116G（Dec 1982, Rev. Aug 2022）Table 1 & §7.2，
 *          Nexperia《74HC165; 74HCT165 8-bit parallel-in/serial-out shift register》Rev. 6（2021）§§6–7，
 *          与 TI《CD74HC165》SCHS156。
 * [OUTPUT]: 对外提供 hc165（74HC165 / 74HCT165 / CD74HC165 8 位并入串出移位寄存器）设备定义。
 * [POS]: sim/devices/input 的并行输入扩展芯片；引脚按 TI 命名（括号内 Nexperia 名）：
 *        - shld（SH/LD# / PL#）低电平异步并行装入 8 位数据（片 0 优先采用已接线的 d0..d7 引脚电平，未接线位与级联后续片来自配置/set 的 inputs 字节），装入后最高位 bit 7（H）立即可在 qh（QH / Q7）与反相 qhn（QH# / Q7#）读出；
 *        - shld 高电平时，内部 2 输入或门（CLK OR CLK_INH）的上升沿把移位寄存器左移 1 位（最高位先出，级联下一片 QH 进本片 SER，末片接外部 ser 引脚，未接默认 0）；
 *        - clkinh（CLK INH / CE#）高电平禁止时钟移位，未接按低电平（允许移位）处理；
 *        - 精确边沿引擎上对 ser 记录沿前建立值，支持两颗独立 hc165 通过 qh -> ser 共用 clk 级联，也支持单设备 count=1..32 内部级联；
 *        - 导出 inputs、qh、loading、inhibited 发布状态及多片 bytes / shift / loads / clocks 观测。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { input, int, observe, publisher, publishes } from '../define.mjs';

const MAX_CHIPS = 32;
const PARALLEL_PINS = ['d0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'];
const INPUT_BYTE = int(0, 255, 0);

const SET_PARAMS = {
  inputs: input(INPUT_BYTE, null, 'Parallel 8-bit input byte (bit 0 = D0/A .. bit 7 = D7/H) for the selected chip or chip 0.', { required: true }),
  chip: input(int(0, MAX_CHIPS - 1), null, 'Optional zero-based chip index in a cascaded chain (0 is the chip whose QH connects to the MCU).', {
    required: false,
    requires: ['inputs'],
    maxFrom: { param: 'count', offset: -1 },
  }),
};

const OUTPUTS = publishes('inputs', {
  inputs: ['number', 'Effective 8-bit parallel input byte on chip 0 (wired d0..d7 pins override configured input bits).'],
  qh: ['number', 'Current logic level (0 or 1) driven onto the QH serial output pin of chip 0.'],
  loading: ['boolean', 'Asynchronous parallel load active (true while the active-low SH/LD pin is held low).'],
  inhibited: ['boolean', 'Shift clock inhibited (true while the active-high CLK INH pin is held high).'],
});

export const hc165 = {
  type: 'hc165',
  chips: ['74HC165', '74HCT165', 'CD74HC165'],
  needs: ['gpio-out', 'gpio-in'],
  pins: ['shld', 'clk', 'qh'],
  optionalPins: ['clkinh', 'ser', 'qhn', ...PARALLEL_PINS],
  actions: ['set'],
  params: {
    count: int(1, MAX_CHIPS, 1),
    inputs: INPUT_BYTE,
  },
  setParams: SET_PARAMS,
  observations: [
    ...OUTPUTS,
    ...observe({
      number: 'count loads clocks',
      array: 'bytes shift',
    }),
  ],
  create(io) {
    const { count } = io.params;
    const exact = io.preciseEdges;
    const configured = new Array(count).fill(0);
    configured[0] = io.params.inputs & 0xff;
    let shift = new Array(count).fill(0);
    let on = true;
    let loads = 0;
    let clocks = 0;
    let ser = { now: 0, before: 0, at: null };

    const hasClkinh = io.has('clkinh');
    const hasQhn = io.has('qhn');
    const hasSer = io.has('ser');
    const wiredParallel = [];
    for (let b = 0; b < 8; b++) {
      const pin = PARALLEL_PINS[b];
      if (io.has(pin)) wiredParallel.push({ bit: b, pin });
    }

    const isLoading = () => io.level('shld') === 0;
    const isInhibited = () => hasClkinh && io.level('clkinh') === 1;
    const effectiveClk = () => io.level('clk') === 1 || isInhibited();
    let prevEffClk = effectiveClk();

    const effectiveByte = (index) => {
      let byte = configured[index] & 0xff;
      if (index === 0 && wiredParallel.length > 0) {
        for (let i = 0; i < wiredParallel.length; i++) {
          const { bit, pin } = wiredParallel[i];
          if (io.level(pin) === 1) byte |= 1 << bit;
          else byte &= ~(1 << bit);
        }
      }
      return byte & 0xff;
    };

    const qhLevel = () => (shift[0] >> 7) & 1;
    const driveOutputs = () => {
      const bit = qhLevel();
      io.drive('qh', on ? bit : null);
      if (hasQhn) io.drive('qhn', on ? 1 - bit : null);
    };

    const trackSer = () => {
      const level = hasSer && io.level('ser') === 1 ? 1 : 0;
      ser = { now: level, before: level, at: null };
    };
    trackSer();
    if (hasSer) {
      io.onPin('ser', (level, us) => {
        const bit = level === 1 ? 1 : 0;
        if (us !== ser.at) ser.before = ser.now;
        ser.now = bit;
        ser.at = us;
      });
    }
    const sampleSer = (us) => (exact && us === ser.at ? ser.before : ser.now);

    const loadAll = (countLoad) => {
      for (let i = 0; i < count; i++) shift[i] = effectiveByte(i);
      if (countLoad) loads++;
      driveOutputs();
      io.mark();
    };

    const commitSer = () => {
      ser.before = ser.now;
      ser.at = null;
    };

    const onClockOrInhibit = (_level, us) => {
      const next = effectiveClk();
      const rising = !prevEffClk && next;
      prevEffClk = next;
      if (rising && !isLoading()) {
        const serBit = sampleSer(us);
        for (let i = 0; i < count; i++) {
          const carry = i + 1 < count ? (shift[i + 1] >> 7) & 1 : serBit;
          shift[i] = ((shift[i] << 1) | carry) & 0xff;
        }
        clocks++;
        driveOutputs();
        io.mark();
      } else {
        if (!next) commitSer();
        io.mark();
      }
    };

    io.onPin('shld', (level) => {
      commitSer();
      if (level === 0) loadAll(true);
      else io.mark();
    });
    io.onPin('clk', onClockOrInhibit);
    if (hasClkinh) io.onPin('clkinh', onClockOrInhibit);

    for (let i = 0; i < wiredParallel.length; i++) {
      io.onPin(wiredParallel[i].pin, () => {
        if (isLoading()) {
          shift[0] = effectiveByte(0);
          driveOutputs();
        }
        io.mark();
      });
    }

    if (isLoading()) loadAll(false);
    else driveOutputs();

    const state = () => {
      const bytes = Array.from({ length: count }, (_, i) => effectiveByte(i));
      return {
        inputs: bytes[0],
        qh: qhLevel(),
        loading: isLoading(),
        inhibited: isInhibited(),
        count,
        loads,
        clocks,
        bytes,
        shift: [...shift],
      };
    };

    const pubState = () => ({
      inputs: effectiveByte(0),
      qh: qhLevel(),
      loading: isLoading(),
      inhibited: isInhibited(),
    });

    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power(powered) {
        on = powered;
        shift = new Array(count).fill(0);
        if (!powered) {
          io.mark();
          return;
        }
        prevEffClk = effectiveClk();
        trackSer();
        if (isLoading()) loadAll(false);
        else {
          driveOutputs();
          io.mark();
        }
      },
      actions: {
        set(args) {
          if (args.inputs === undefined) return;
          const idx = args.chip ?? 0;
          configured[idx] = args.inputs & 0xff;
          if (isLoading()) {
            shift[idx] = effectiveByte(idx);
            driveOutputs();
          }
          io.mark();
        },
      },
    };
  },
};

export default hc165;
