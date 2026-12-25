/**
 * [INPUT]: 公开的 simulate 接口与 input_serial_devices 草图；需要 arduino:avr 1.8.8。
 * [OUTPUT]: 真实 AVR 固件（Mega 2560，只用 Arduino 自带 API）读到 cst816d、tf-luna、hcsr04-i2c、hcsr04-uart、pmw3901、ir-tracker-analog、quadrature-encoder、bus-servo、serial-servo-board 的场景值；serial-servo-board 另有只接主控 TX 的两块（硬件串口与 SoftwareSerial 各一），照样收到指令，它们的“OK”到不了主控。
 *           期望的字节来自各器件离线测试引用的手册。ydlidar GS2 固定 921600 波特，16 MHz 的 AVR 串口配不出来，这里不测。
 *           编码器用轮询读：AVR 引擎没有给 Mega 2560 的外部中断建模（avr8js 的端口表里只有 328P 的 INT0 / INT1），attachInterrupt 不会触发。
 * [POS]: 端到端回归，ITERB_E2E=1 才跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';

test('Mega 2560: real firmware reads the input and serial devices over I2C, SPI, UART, ADC and GPIO', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const i2c = { sda: 'D20', scl: 'D21' };
  const result = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/input_serial_devices/', import.meta.url)), fqbn: 'arduino:avr:mega', platformVersion: '1.8.8',
    duration: '5s', until: 'input done',
    circuit: {
      devices: [
        { id: 'touch', type: 'cst816d', pins: i2c, width: 466, height: 466 },
        { id: 'luna', type: 'tf-luna', pins: i2c, distance: 123 },
        { id: 'sonar', type: 'hcsr04-i2c', pins: i2c, cm: 45 },
        { id: 'sonar2', type: 'hcsr04-uart', pins: { tx: 'D14', rx: 'D15' }, cm: 100 },
        { id: 'flow', type: 'pmw3901', pins: { mosi: 'D51', miso: 'D50', sck: 'D52', cs: 'D53' } },
        { id: 'line', type: 'ir-tracker-analog', pins: { ao1: 'A0', ao2: 'A1' }, ch1: 4, ch2: 1 },
        { id: 'wheel', type: 'quadrature-encoder', pins: { a: 'D2', b: 'D3' }, ppr: 75, rpm: 60 },
        { id: 'servo', type: 'bus-servo', pins: { tx: 'D18', rx: 'D19' }, baud: 115200, initialPosition: 1304 },
        { id: 'board', type: 'serial-servo-board', pins: { tx: 'D16', rx: 'D17', out1: 'net:PWM1' } },
        /* 只接主控 TX：一块与 board 同在 Serial2 的 D16 上，一块在 SoftwareSerial 的 D11 上 */
        { id: 'hardTxOnly', type: 'serial-servo-board', pins: { tx: 'D16' } },
        { id: 'softTxOnly', type: 'serial-servo-board', pins: { tx: 'D11' } },
        { id: 'arm', type: 'servo', pins: { signal: 'net:PWM1' }, minUs: 500, maxUs: 2500 },
      ],
      stimuli: [{ at: '200ms', device: 'touch', action: 'touch', x: 300, y: 400 }],
    },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  const lines = result.serial.trim().split(/\r?\n/);
  assert.deepEqual(lines.slice(0, 9), ['touch 1 300 400', 'luna 123', 'sonar 450', 'flow 49 B6', 'line ok', 'servo FF FF 1 2 0 FC', 'move FF FF 1 2 0 FC', 'board 4F 4B', 'sonar-uart F 42 40']);
  /* 60 RPM × 75 线，每线 4 个状态 = 每秒 300 步，正转；草图数半秒 */
  const steps = Number(lines[9].match(/^wheel (-?\d+)$/)?.[1]);
  assert.ok(Math.abs(steps - 150) <= 1, lines[9]);
  const { servo, board, arm } = result.devices;
  assert.equal(servo.state.goalPosition, 2048);
  assert.deepEqual(board.state.pulses, { 1: 2000 });
  assert.deepEqual(result.devices.hardTxOnly.state.pulses, { 1: 2000 });
  assert.deepEqual(result.devices.softTxOnly.state.pulses, { 2: 1700 });
  assert.ok(Math.abs(arm.state.pulseUs - 2000) < 1, `${arm.state.pulseUs}`);
  for (const [id, { state }] of Object.entries(result.devices)) assert.equal(state.unmodeled ?? 0, 0, id);
});
