/**
 * [INPUT]: 同版舵机测试板的手动脉宽、周期及受控时钟，按虚拟接线带动下游舵机。
 * [OUTPUT]: servoTester 每周期一对高低边沿，公布发出脉宽和配置状态。周期未核时等显式输入。
 * [POS]: 一个独立旋钮对应一个实例。共用给定的三个座同步输出，不能反推实际短接。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { flag, inputs, int, publisher, publishes } from '../define.mjs';

const outputs = publishes('servo-tester', {
  configured: ['boolean', 'Whether an explicit frame period is available for pulse generation.'],
  pulseUs: ['number', 'Duration of the active high interval at the last output frame, in microseconds.'],
  frameUs: ['number', 'Active frame period in microseconds. Zero means that the output is not driven.'],
});
const duration = { ...int(500, 2500, 1500), rangeBy: { param: 'narrow', values: { true: { min: 1000, max: 2000 } } } };
const frame = { ...int(3000, 100000), required: false };
const fields = inputs({ pulseUs: duration, frameUs: frame }, {
  pulseUs: ['µs', 'Manual pulse duration. Use 1500 for center; hardware angle and travel are not calibrated.'],
  frameUs: ['µs', 'Simulation frame period only for boards without a documented fixed period.'],
});

const outputPins = ['out', 'out2', 'out3'];

export const servoTester = {
  type: 'servo-tester',
  needs: ['gpio-in'],
  pins: [],
  optionalPins: outputPins,
  actions: ['set'],
  params: { narrow: flag(false), frameUs: frame, pulseUs: duration },
  checkParams: ({ pulseUs, narrow }) => narrow && (pulseUs < 1000 || pulseUs > 2000) ? 'tester expects 1000..2000 microseconds' : null,
  setParams(params) {
    const pulseUs = params?.narrow ? { ...fields.pulseUs, ...int(1000, 2000, 1500) } : fields.pulseUs;
    return params?.frameUs ? { pulseUs } : { pulseUs, frameUs: fields.frameUs };
  },
  observations: outputs,
  create(io) {
    const pins = outputPins.filter((p) => io.has(p));
    let powered = true;
    let width = io.params.pulseUs;
    let period = io.params.frameUs;
    let frameUs = 0;
    let pulseUs = 0;
    let cancelFall;
    let cancelFrame;
    const drive = (level) => {
      for (const p of pins) io.drive(p, level, io.nowUs());
    };
    function start() {
      if (!powered || !period || cancelFrame) return;
      pulseUs = width;
      frameUs = period;
      drive(1);
      io.mark();
      cancelFall = io.after(pulseUs, () => drive(0));
      cancelFrame = io.after(frameUs, () => {
        cancelFrame = undefined;
        start();
      });
    }
    const state = () => ({ pulseUs, frameUs, configured: frameUs > 0 });
    start();
    return {
      state,
      publish: publisher(outputs, state),
      power(on) {
        powered = on;
        if (on) start();
        else {
          cancelFall?.();
          cancelFrame?.();
          cancelFrame = undefined;
          pulseUs = frameUs = 0;
          drive(null);
          io.mark();
        }
      },
      actions: {
        set(args) {
          width = args.pulseUs ?? width;
          period = args.frameUs ?? period;
          start();
        },
      },
    };
  },
};
