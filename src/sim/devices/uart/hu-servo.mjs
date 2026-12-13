/**
 * [INPUT]: McuPort 的 GPIO 边沿、单线驱动方向与仿真时钟。HU-M35 手册第 3 节和配套 HU-IDE 的位置刻度。
 * [OUTPUT]: huServo 暴露独立单线设备，报告位置、相对轴转角、动力保持、模式和寻址，按位回送查询。
 * [POS]: HU-M35S/D 共用同一执行器。模拟指令轨迹，不推断转矩、负载、温度、电压或连续电机动力学。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, observe } from '../define.mjs';

// 原厂 https://hxfbai.com/newsinfo/7497006.html 与 https://hxfbai.com/newsinfo/7447319.html
// 优信 89734/89735 协议图 2c38f4392f6f537b。不同于纯 UART 的两根线，这里应答前须确认 MCU 已释放同一引脚。
const MID = 1500;
const FRAME_BITS = 10;
const BAUD_RATES = [9600, 19200, 38400, 57600, 115200, 128000, 256000, 1000000];
const pad = (n, width) => String(n).padStart(width, '0');

function halfDuplex(io, receive) {
  const baud = io.params.baud;
  let generation = 0;
  let sampling = false;
  let sending = false;
  let message = '';
  const driving = () => io.mcu('signal').out !== null;
  function release() {
    sending = false;
    io.drive('signal', null);
  }
  function reply(text) {
    const slot = ++generation;
    const us = 1e6 / baud;
    const bits = [];
    for (const byte of Buffer.from(text, 'ascii')) {
      bits.push(0);
      for (let i = 0; i < 8; i++) bits.push((byte >> i) & 1);
      bits.push(1);
    }
    // 沿用 replyPort 的一字符静默期。主机占线或新起始位会作废旧应答。
    const start = io.nowUs() + FRAME_BITS * us;
    let i = 0;
    const next = () => {
      if (slot !== generation) return;
      if (i === bits.length || driving()) { release(); return; }
      sending = true;
      io.drive('signal', bits[i++]);
      io.at(start + i * us, next);
    };
    io.at(start, next);
  }
  function byteIn(byte) {
    const c = String.fromCharCode(byte);
    if (c === '#') message = c;
    else if (message) {
      if (c === '!') {
        const frame = message;
        message = '';
        receive(frame, reply);
      } else if (message.length > 13 || !/[0-9A-Z]/.test(c)) message = '';
      else message += c;
    }
  }
  io.onMcu('signal', () => {
    if (sending && driving()) { generation++; release(); }
  });
  io.onPin('signal', (v, now) => {
    if (v !== 0 || !driving() || sampling || sending) return;
    const token = ++generation;
    const start = now ?? io.nowUs();
    const us = 1e6 / baud;
    sampling = true;
    let byte = 0;
    let i = 0;
    function sample() {
      if (generation !== token) return;
      const level = io.level('signal');
      if (level === null || (!i && level !== 0) || (i === 9 && level !== 1)) {
        sampling = false;
        message = '';
        return;
      }
      if (i === 9) {
        sampling = false;
        byteIn(byte);
        return;
      }
      if (i && level === 1) byte |= 1 << (i - 1);
      i++;
      io.at(start + (i + 0.5) * us, sample);
    }
    io.at(start + 0.5 * us, sample);
  });
  return {
    clear() {
      generation++;
      sampling = false;
      message = '';
      release();
    },
  };
}

export const huServo = {
  type: 'hu-servo',
  pins: ['signal'],
  needs: ['gpio-in', 'gpio-out', 'edges'],
  params: {
    baud: { ...int(9600, 1000000, 115200), check: v => BAUD_RATES.includes(v), hint: BAUD_RATES.join(' | ') },
    servoId: int(0, 254, 0),
    mode: int(1, 4, 1),
  },
  observations: observe({
    boolean: 'attached moving paused torque motorMode',
    number: 'angle axisDegrees position id mode baud commands',
  }, { angle: '°', axisDegrees: '°', baud: 'baud' }),
  create(io) {
    let { servoId: id, mode } = io.params;
    let from = MID, target = MID, started = 0, duration = 0;
    let attached = false, torque = true, paused = false, commands = 0;
    let last = '';
    // 中位对应机壳零姿态；角度按命令范围线性插值，T0000 在指令层立即到达。
    const elapsed = () => paused ? 0 : Math.min(duration, Math.max(0, io.nowUs() - started));
    const at = () => duration === 0 ? target : from + (target - from) * elapsed() / duration;
    function stop() {
      from = target = at();
      duration = 0;
      paused = false;
    }
    function receive(frame, reply) {
      const m = /^#(\d{3})P(.+)$/.exec(frame);
      if (!m) return;
      const address = Number(m[1]);
      const broadcast = address === 255;
      if (!broadcast && address !== id) return;
      const data = m[2];
      const answer = (suffix, global = false) => {
        if (!broadcast || global) reply('#' + pad(id, 3) + 'P' + suffix + '!');
      };
      const command = /^(\d{4})T(\d{4})$/.exec(data);
      if (command) {
        const position = Number(command[1]);
        if (!torque || mode > 4 || position < 500 || position > 2500) return;
        from = at();
        target = position;
        started = io.nowUs();
        duration = Number(command[2]) * 1000;
        paused = false;
        attached = true;
      } else if (/^ID(\d{3})?$/.test(data)) {
        if (data !== 'ID') {
          const next = Number(data.slice(2));
          if (next > 254) return;
          id = next;
        }
        answer('', true);
      } else if (/^MOD[1-8]?$/.test(data)) {
        if (data !== 'MOD') {
          stop();
          mode = Number(data[3]);
          if (mode > 4) attached = false;
        }
        answer('MOD' + mode);
      } else if (data === 'RAD') {
        if (mode > 4) return;
        answer(pad(Math.round(at()), 4));
      } else {
        switch (data) {
          case 'DPT':
            if (!paused && elapsed() < duration) {
              from = at();
              duration -= elapsed();
              paused = true;
            }
            break;
          case 'DCT':
            if (paused) { started = io.nowUs(); paused = false; }
            break;
          case 'DST': stop(); break;
          case 'ULK': stop(); attached = false; torque = false; break;
          case 'ULR': torque = true; attached = mode <= 4; break;
          default: return;
        }
        if (!broadcast) reply('#OK!');
      }
      commands++;
      io.mark();
    }
    const wire = halfDuplex(io, receive);
    function state() {
      const position = Math.round(at());
      const span = mode <= 2 ? 270 : 180;
      const motorMode = mode > 4;
      const angle = +(span * (position - 500) / 2000).toFixed(3);
      return {
        attached, moving: !paused && elapsed() < duration && from !== target, paused, torque,
        motorMode, id, mode, commands, baud: io.params.baud,
        position: motorMode ? null : position, angle: motorMode ? null : angle,
        axisDegrees: motorMode ? null : +((angle - span / 2) * (mode % 2 ? -1 : 1)).toFixed(3),
      };
    }
    return {
      state,
      publish() {
        const data = state();
        if (data.moving) io.mark();
        const key = JSON.stringify(data);
        if (key === last) return null;
        last = key;
        return { kind: 'position', data };
      },
      power(on) {
        wire.clear();
        stop();
        attached = false;
        torque = on;
        if (on) from = target = MID;
      },
    };
  },
};
