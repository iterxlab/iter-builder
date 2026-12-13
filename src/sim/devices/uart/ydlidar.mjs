/**
 * [INPUT]: 场景给出原始起始角和距离。帧格式按 EAI《X2 开发手册》V1.1 §2、§4
 *          （01.13.000101，X2L 仅作系列参考）及《X4PRO 开发手册》V1.0 §4–5。
 * [OUTPUT]: ydlidar 将每次设值编码为发往主控 RX 的两个等距采样，重启后首段带扫描描述。
 * [POS]: UART 单向点云片段。1° 是测试场景的弧长，不是扫描精度。无整圈、零位包、
 *        设备身份、干扰、马达控制或实时光学测距，故不合成转频和上一圈 CT 校验字节。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { inputs, int, num, observe, observeInputs, oneOf } from '../define.mjs';

const BAUD = { x2l: 115200, x4pro: 128000 };
const MAX_MM = { x2l: 8000, x4pro: 10000 };
const SCAN = [0xa5, 0x5a, 5, 0, 0, 0x40, 0x81];
const SCENE = { distance: int(120, MAX_MM.x4pro, 1000), angle: num(0, 360 - 1 / 64, 0) };
const SET = inputs(SCENE, {
  distance: ['mm', 'Range of both test samples. No interference flags.', { maxBy: { param: 'model', values: MAX_MM } }],
  angle: ['deg', 'Raw angle before optical correction. The second test sample is one degree later.'],
});

function packet(angle, distance) {
  // LSN = 2，CT = 0。角度单位为 1/64°，最低位为 1。距离单位为 1/4 mm。
  const start = Math.round(angle * 64);
  const end = (start + 64) % (360 * 64);
  const word = distance * 4;
  const header = [0x55aa, 0x0200, 2 * start + 1, 2 * end + 1];
  const samples = [word, word];
  const xor = [...header, ...samples].reduce((sum, v) => sum ^ v, 0);
  return [...header, xor, ...samples].flatMap(v => [v & 255, v >> 8]);
}

export const ydlidar = {
  type: 'ydlidar', needs: ['uart'], pins: ['rx'], actions: ['set'],
  params: { model: oneOf(Object.keys(BAUD), 'x2l'), ...SCENE },
  checkParams({ model, distance }) {
    return distance > MAX_MM[model] ? `distance exceeds ${MAX_MM[model]} mm for ${model}` : null;
  },
  setParams: SET,
  observations: [
    ...observeInputs(SET),
    ...observe({ string: 'model', number: 'baud frames sent' }, { baud: 'baud', sent: 'bytes' }),
  ],
  create(io) {
    const { model } = io.params;
    const baud = BAUD[model];
    const send = io.uart(baud, () => {});
    let { angle, distance } = io.params;
    let frames = 0, sent = 0, powered = true;
    return {
      state: () => ({ model, baud, angle, distance, frames, sent }),
      power(on) {
        powered = on;
        if (on) { frames = 0; sent = 0; }
      },
      actions: {
        set(args) {
          if (args.angle === undefined && args.distance === undefined) return;
          if (args.angle !== undefined) angle = args.angle;
          if (args.distance !== undefined) distance = args.distance;
          if (powered) {
            const segment = packet(angle, distance);
            const bytes = frames ? segment : [...SCAN, ...segment];
            send(bytes);
            frames++;
            sent += bytes.length;
          }
          io.mark();
        },
      },
    };
  },
};
