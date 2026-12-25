/**
 * [INPUT]: 场景给出原始起始角和距离。帧格式按 EAI《X2 开发手册》V1.1 §2、§4
 *          （01.13.000101，X2L 仅作系列参考）、《X4PRO 开发手册》V1.0 §4–5、
 *          《T-mini Plus 开发手册》V1.0（01.13.005601，www.ydlidar.cn）§2.2、§3.1。GS2 的协议在 ./ydlidar-gs2.mjs。
 * [OUTPUT]: ydlidar 将设值编码为发往主控 RX 的两个等距采样。T-mini Plus 响应开始和停止命令。GS2 按命令应答并连续发整帧。
 * [POS]: UART 点云片段。1° 是测试场景的弧长，不是扫描精度。旋转式型号无整圈、零位包、
 *        设备身份、干扰、马达控制或实时光学测距，故不合成转频和上一圈 CT 校验字节。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { any, inputs, int, num, observe, observeInputs, oneOf, orModel } from '../define.mjs';
import { createGs2, gs2Problem } from './ydlidar-gs2.mjs';

const MINI = 't-mini-plus';
const GS2 = 'gs2';
const MODELS = ['x2l', 'x4pro', MINI, GS2];
const COMMANDED = new Set([MINI, GS2]); // 要接 MCU TX 才能工作的型号
const BAUD = { x2l: 115200, x4pro: 128000, [MINI]: 230400 };
const RANGE = { x2l: { min: 120, max: 8000 }, x4pro: { min: 120, max: 10000 }, [MINI]: { min: 50, max: 12000 }, [GS2]: { min: 25, max: 300 } };
const FULL_TURN = { min: 0, max: 360 - 1 / 64 };
const defaultDistance = (model) => (model === GS2 ? 150 : 1000);
const NONE = { min: 0, max: 0 };
const SCAN = [0xa5, 0x5a, 5, 0, 0, 0x40, 0x81];
const SCENE = {
  distance: { ...int(25, 12000, 1000), rangeBy: { param: 'model', values: RANGE } },
  angle: { ...num(FULL_TURN.min, FULL_TURN.max, 0), rangeBy: { param: 'model', values: { x2l: FULL_TURN, x4pro: FULL_TURN, [MINI]: FULL_TURN, [GS2]: NONE } } },
  intensity: { ...int(0, 255, 0), rangeBy: { param: 'model', values: { x2l: NONE, x4pro: NONE, [MINI]: { min: 0, max: 255 }, [GS2]: { min: 0, max: 127 } } } },
};
const SET = inputs(SCENE, {
  distance: ['mm', 'Range of both test samples, or of all 160 GS2 points before angle compensation. No interference flags.'],
  angle: ['deg', 'Raw angle before optical correction. The second test sample is one degree later. GS2 has a fixed field of view and accepts only 0.'],
  intensity: [null, 'T-mini Plus (0..255, first byte of each return) and GS2 (0..127, upper seven bits of each point) sample intensity.'],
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
  params: {
    model: oneOf(MODELS, 'x2l'), ...SCENE, distance: orModel(SCENE.distance, 'default 150 mm for gs2, 1000 mm for x2l/x4pro/t-mini-plus'),
    compensation: { ...any(), required: false, hint: 'gs2: [K0, B0, K1, B1, Bias] raw integers read from a real unit' },
    identity: { ...any(), required: false, hint: 'gs2: 3 version bytes and 16 serial number bytes read from a real unit' },
  },
  checkParams({ model, distance, compensation, identity }) {
    const { min, max } = RANGE[model];
    if (model === GS2) { const problem = gs2Problem({ compensation, identity }); if (problem) return problem; }
    return distance !== null && (distance < min || distance > max) ? `distance outside ${min}..${max} mm for ${model}` : null;
  },
  setParams: SET,
  observations: [
    ...observeInputs(SET),
    ...observe({ string: 'model', number: 'baud frames sent unmodeled', boolean: 'scanning' }, { baud: 'baud', sent: 'bytes' }),
  ],
  create(io) {
    const { model } = io.params;
    const mini = model === MINI;
    const commanded = COMMANDED.has(model);
    if (Boolean(io.has?.('tx')) !== commanded) {
      throw fail('SIM_CIRCUIT_INVALID', `ydlidar ${model}: ${commanded ? 'wire both MCU rx and tx' : 'only MCU rx is supported'}`, { exit: EXIT.USAGE });
    }
    if (model === GS2) {
      const scene = { angle: 0, distance: io.params.distance ?? defaultDistance(model), intensity: io.params.intensity };
      return { ...createGs2(io, scene), actions: { set(args) { for (const key of Object.keys(scene)) scene[key] = args[key] ?? scene[key]; io.mark(); } } };
    }
    const baud = BAUD[model];
    let { angle, intensity = 0 } = io.params;
    let distance = io.params.distance ?? defaultDistance(model);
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
