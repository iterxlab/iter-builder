/**
 * [INPUT]: 场景给出原始起始角和距离。帧格式按 EAI《X2 开发手册》V1.1 §2、§4
 *          （01.13.000101，X2L 仅作系列参考）、《X4PRO 开发手册》V1.0 §4–5、
 *          《T-mini Plus 开发手册》V1.0（01.13.005601，www.ydlidar.cn）§2.2、§3.1。
 * [OUTPUT]: ydlidar 将设值编码为发往主控 RX 的两个等距采样。T-mini Plus 响应开始和停止命令。
 * [POS]: UART 点云片段。1° 是测试场景的弧长，不是扫描精度。无整圈、零位包、
 *        设备身份、干扰、马达控制或实时光学测距，故不合成转频和上一圈 CT 校验字节。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { inputs, int, num, observe, observeInputs, oneOf } from '../define.mjs';

const MINI = 't-mini-plus';
const BAUD = { x2l: 115200, x4pro: 128000, [MINI]: 230400 };
const RANGE = { x2l: { min: 120, max: 8000 }, x4pro: { min: 120, max: 10000 }, [MINI]: { min: 50, max: 12000 } };
const NONE = { min: 0, max: 0 };
const SCAN = [0xa5, 0x5a, 5, 0, 0, 0x40, 0x81];
const SCENE = {
  distance: { ...int(50, 12000, 1000), rangeBy: { param: 'model', values: RANGE } },
  angle: num(0, 360 - 1 / 64, 0),
  intensity: { ...int(0, 255, 0), rangeBy: { param: 'model', values: { x2l: NONE, x4pro: NONE, [MINI]: { min: 0, max: 255 } } } },
};
const SET = inputs(SCENE, {
  distance: ['mm', 'Range of both test samples. No interference flags.'],
  angle: ['deg', 'Raw angle before optical correction. The second test sample is one degree later.'],
  intensity: [null, 'T-mini Plus only: sample intensity in the first byte of each return.'],
});

function packet(angle, distance, intensity) {
  // LSN = 2，CT = 0。角度单位为 1/64°，最低位为 1。距离单位为 1/4 mm。
  const start = Math.round(angle * 64);
  const end = (start + 64) % (360 * 64);
  const word = distance * 4;
  const header = [0x55aa, 0x0200, 2 * start + 1, 2 * end + 1];
  const le = v => [v & 255, v >> 8];
  const point = intensity == null ? le(word) : [intensity, ...le(word)];
  // 三字节采样时光强先补成独立校验字，两点的字长不改变报文头。
  const checkPoint = intensity == null ? word : (word ^ intensity);
  const xor = [...header, checkPoint, checkPoint].reduce((sum, v) => sum ^ v, 0);
  return [...[...header, xor].flatMap(le), ...point, ...point];
}

export const ydlidar = {
  type: 'ydlidar', needs: ['uart'], pins: ['rx'], optionalPins: ['tx'], actions: ['set'],
  params: { model: oneOf(Object.keys(BAUD), 'x2l'), ...SCENE },
  checkParams({ model, distance }) {
    const { min, max } = RANGE[model];
    return distance < min || distance > max ? `distance outside ${min}..${max} mm for ${model}` : null;
  },
  setParams: SET,
  observations: [
    ...observeInputs(SET),
    ...observe({ string: 'model', number: 'baud frames sent unmodeled', boolean: 'scanning' }, { baud: 'baud', sent: 'bytes' }),
  ],
  create(io) {
    const { model } = io.params;
    const baud = BAUD[model];
    const mini = model === MINI;
    if (Boolean(io.has?.('tx')) !== mini) {
      throw fail('SIM_CIRCUIT_INVALID', `ydlidar ${model}: ${mini ? 'wire both MCU rx and tx' : 'only MCU rx is supported'}`, { exit: EXIT.USAGE });
    }
    let { angle, distance, intensity = 0 } = io.params;
    let frames = 0, sent = 0, powered = true, unmodeled = 0;
    let scanning = !mini, prefix = false, first = true;
    function emit() {
      const segment = packet(angle, distance, mini ? intensity : null);
      const bytes = first ? [...SCAN, ...segment] : segment;
      send(bytes);
      first = false;
      frames++;
      sent += bytes.length;
    }
    const send = io.uart(baud, byte => {
      if (!powered || !mini) return;
      if (!prefix) { prefix = byte === 0xa5; return; }
      prefix = byte === 0xa5;
      if (byte === 0x60 && !scanning) {
        scanning = first = true;
        emit();
      } else if (byte === 0x65) scanning = false;
      else {
        unmodeled++;
        io.emit('unmodeled', { reason: 'T-mini Plus supports only scan start and stop in this simulation' });
      }
      io.mark();
    });
    return {
      state: () => ({ model, baud, angle, distance, intensity, frames, sent, unmodeled, scanning }),
      power(on) {
        powered = on;
        prefix = false;
        scanning = on && !mini;
        if (on) { frames = 0; sent = 0; first = true; unmodeled = 0; }
      },
      actions: {
        set(args) {
          if (args.angle === undefined && args.distance === undefined && (!mini || args.intensity === undefined)) return;
          if (args.angle !== undefined) angle = args.angle;
          if (args.distance !== undefined) distance = args.distance;
          if (mini && args.intensity !== undefined) intensity = args.intensity;
          if (powered && scanning) emit();
          io.mark();
        },
      },
    };
  },
};
