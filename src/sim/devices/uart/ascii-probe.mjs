/**
 * [INPUT]: 串口成品板的同版命令表、场景输入与世界时钟，复用 replyPort 处理收发时序。
 * [OUTPUT]: asciiProbe。按 CRLF 解析温湿度、RGB 或测温命令，并从当前场景量生成 ASCII 应答。
 * [POS]: 仅描述模块外部协议。板内裸芯片、参考电阻、白平衡和报警触点不参与推断。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { chipsByParam, inputs, int, num, observe, observeInputs, oneOf, orModel } from '../define.mjs';
import { replyPort } from '../reply.mjs';

// --- 同一层串口协议，分别保存型号适用的量和单位 ---
// 92693 供方详情 02/03（a76ede1、01c1ab2）：三位整数和一位小数，负值的符号位置无示例。
// 79459 详情 04（00dc1a67）：XCOM 9600/8N1，AT 收四字节，AT+COLOR 示例收 31 字节。
// 79466、79467 说明 04/05（8fd6e3d7、a2e51fe6）：AT+T 收 14 字节，示例 +T=24.62 后另行 OK。
const MODELS = {
  sht30: { chips: ['SHT30-UART'], fields: ['temperature', 'humidity'] },
  tcs230: { chips: ['TCS230-UART'], fields: ['red', 'green', 'blue'] },
  max31865: { chips: ['MAX31865-UART'], fields: ['temperature'] },
};
const SCENE = {
  temperature: { ...num(-200, 650, 25), rangeBy: { param: 'model', values: { sht30: { min: 0, max: 125 }, max31865: { min: -200, max: 650 } } } },
  humidity: num(0, 100, 50),
  red: int(0, 255, 0),
  green: int(0, 255, 0),
  blue: int(0, 255, 0),
};
const INPUTS = inputs(SCENE, {
  temperature: ['°C', 'Reported temperature (SHT30 nonnegative format or MAX31865 UART board).'],
  humidity: ['%RH', 'Reported relative humidity (SHT30 UART board).'],
  red: [null, 'Reported red component (TCS230 UART board).'],
  green: [null, 'Reported green component (TCS230 UART board).'],
  blue: [null, 'Reported blue component (TCS230 UART board).'],
});
const fieldsFor = (model) => MODELS[model]?.fields ?? Object.keys(SCENE);
const select = (model, source) => Object.fromEntries(fieldsFor(model).map((k) => [k, source[k]]));
const ok = 'OK\r\n';
const fixed = (value) => value.toFixed(1).padStart(5, '0');

export const asciiProbe = {
  type: 'ascii-probe', ...chipsByParam('model', MODELS), needs: ['uart'], pins: ['tx', 'rx'], actions: ['set'],
  params: {
    model: oneOf(Object.keys(MODELS)),
    baud: int(9600, 9600),
    ...Object.fromEntries(Object.entries(SCENE).map(([k, v]) => [k, orModel(v, v.hint + '; optional for the selected board')])),
  },
  checkParams(params) {
    for (const k of Object.keys(SCENE)) {
      if (params[k] != null && !fieldsFor(params.model).includes(k)) return k + ' is unavailable on ' + params.model;
    }
    return null;
  },
  setParams: (params) => select(params?.model, INPUTS),
  observations: [
    ...observe({ string: 'model', number: 'baud frames unmodeled', boolean: 'automatic' }, { baud: 'baud' }),
    ...observeInputs(INPUTS),
  ],
  create(io) {
    const { model, baud } = io.params;
    const q = select(model, io.params);
    for (const k of Object.keys(q)) q[k] ??= SCENE[k].default;
    const wire = replyPort(io, baud, receive, (us, callback) => io.after(us, callback));
    let automatic = false;
    let timer = null;
    let frames = 0;
    let unmodeled = 0;
    let line = '';
    let damaged = false;

    function transmit(data) {
      wire([...Buffer.from(data, 'ascii')]);
      frames++;
      io.mark();
    }
    const reading = () => 'R:' + fixed(q.humidity) + 'RH ' + fixed(q.temperature) + 'C\r\n';
    function setAutomatic(on) {
      timer?.();
      timer = null;
      automatic = on;
      if (on) {
        const tick = () => {
          transmit(reading());
          timer = io.after(1_000_000, tick);
        };
        timer = io.after(1_000_000, tick);
      }
      io.mark();
    }

    function command(text) {
      if (model === 'sht30') {
        if (text === 'Auto' || text === 'Hand') {
          setAutomatic(text === 'Auto');
          return ok;
        }
        if (text === 'Read' && !automatic) return reading();
      } else if (text === 'AT') {
        return ok;
      } else if (model === 'tcs230' && text === 'AT+COLOR') {
        return '+COLOR= R:' + q.red + ' G:' + q.green + ' B:' + q.blue + '\r\n' + ok;
      } else if (model === 'max31865' && text === 'AT+T') {
        return '+T=' + q.temperature.toFixed(2) + '\r\n' + ok;
      }
      return null;
    }

    // 不截取坏帧尾部充当下一条命令。只保留最长已识别指令及 CR 的空间。
    function receive(byte) {
      if (byte !== 10) {
        if (byte > 127 || line.length >= 9) damaged = true;
        else if (!damaged) line += String.fromCharCode(byte);
        return;
      }
      const response = !damaged && line.endsWith('\r') ? command(line.slice(0, -1)) : null;
      damaged = false;
      line = '';
      if (response !== null) wire.whenQuiet(() => transmit(response));
      else {
        unmodeled++;
        io.emit('unmodeled', { reason: 'Unsupported ASCII command, frame ending or reporting mode' });
        io.mark();
      }
    }

    if (model === 'sht30') setAutomatic(true);
    return {
      state: () => ({ ...q, model, baud, automatic, frames, unmodeled }),
      power(on) {
        wire.cancel();
        line = '';
        damaged = false;
        setAutomatic(on && model === 'sht30');
      },
      actions: {
        set(args) {
          for (const k of Object.keys(q)) if (args[k] !== undefined) q[k] = args[k];
          io.mark();
        },
      },
    };
  },
};
