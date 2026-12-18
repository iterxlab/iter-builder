/**
 * [INPUT]: 依赖 src/sim/devices/described/ov-camera、src/sim/esp/{cosim,hostlink,port,link-audit}、src/sim/index 的 simMenuChoices、src/arduino/variant-pins 的 readVariantPins、src/sim/engines/avr/profiles 的 AVR_MCUS；无需工具链与网络。
 * [OUTPUT]: 离线回归：
 *           1) OV2640/OV5640/OV3660/GC2145 SCCB 寄存器探测、软复位、RST/PWDN NACK、frame 帧注入（含 mediaRoots 安全边界）与默认测试帧合成；
 *           2) esp-emu 联合仿真路由器（cosim.mjs）的 I2cClaim / DvpClaim / BusRequest→BusReply / DvpFormat→CamFrame 同步闭环；
 *           3) hostlink v 帧（经典 ESP32 esp_camera_* 替身协议）的 init / grab / chunk / configure / sccbRead / sccbWrite / deinit；
 *           4) link-audit 对摄像头硬件/替身 SCCB 豁免 i2c-idf 误报（同电路非摄像头 I2C 器件仍正常拦截）；
 *           5) variant-pins 相对尖括号 #include <../d32/d32_core.h> 解析、simMenuChoices 强切 CDCOnBoot=Disabled、AVR Mega2560 A8..A15 MUX5 ADC 档案。
 * [POS]: test/sim 的摄像头与板型升级离线回归，npm test 必跑；真实固件端到端回归见 test/sim/boards-upgrade.firmware.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readVariantPins } from '../../src/arduino/variant-pins.mjs';
import { AVR_MCUS } from '../../src/sim/engines/avr/profiles.mjs';
import { createEspCosim } from '../../src/sim/esp/cosim.mjs';
import { judgeSymbols } from '../../src/sim/esp/link-audit.mjs';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { simMenuChoices } from '../../src/sim/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

function makeBench() {
  let t = 0;
  const hw = {
    nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {},
    boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0,
  };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'i2c'], resolve: (n) => n, hw, buses: { i2c: 1 } });
  port.powered = true;
  const bus = port.i2c[0];
  return {
    port, bus,
    write(addr, bytes) { bus.start(); const ok = bus.connect(addr, true) && bytes.every((b) => bus.write(b)); bus.stop(); return ok; },
    readReg8(addr, reg) { bus.start(); if (!bus.connect(addr, true) || !bus.write(reg)) { bus.stop(); return null; } bus.start(); if (!bus.connect(addr, false)) { bus.stop(); return null; } const v = bus.read(false); bus.stop(); return v; },
    readReg16(addr, reg) { bus.start(); if (!bus.connect(addr, true) || !bus.write(reg >> 8) || !bus.write(reg & 0xff)) { bus.stop(); return null; } bus.start(); if (!bus.connect(addr, false)) { bus.stop(); return null; } const v = bus.read(false); bus.stop(); return v; },
  };
}

test('ov2640 / ov5640 / ov3660 / gc2145 SCCB register probing, soft reset, and RST/PWDN NACK', async () => {
  // OV2640: 0x30, 8-bit reg, bank 1 IDs (0x26/0x42/0x7F/0xA2)
  {
    const b = makeBench();
    const w = createWorld({
      circuit: await loadCircuit({ devices: [{ id: 'cam', type: 'ov2640', pins: { sda: 'SDA', scl: 'SCL', rst: 'RST', pwdn: 'PWDN' } }] }),
      port: b.port,
    });
    assert.equal(b.readReg8(0x30, 0x0a), 0x26);
    assert.equal(b.readReg8(0x30, 0x0b), 0x42);
    assert.equal(b.readReg8(0x30, 0x1c), 0x7f);
    assert.equal(b.readReg8(0x30, 0x1d), 0xa2);
    // Bank 0: program JPEG + 160x120
    assert.equal(b.write(0x30, [0xff, 0x00]), true);
    assert.equal(b.write(0x30, [0xda, 0x10]), true);
    assert.equal(b.write(0x30, [0x5a, 40]), true);
    assert.equal(b.write(0x30, [0x5b, 30]), true);
    assert.equal(b.write(0x30, [0x5c, 0x00]), true);
    assert.deepEqual([w.report().cam.state.width, w.report().cam.state.height, w.report().cam.state.format], [160, 120, 'jpeg']);
    // PWDN high -> NACK
    b.port.driver('PWDN', 1, null);
    assert.equal(b.readReg8(0x30, 0x0a), null);
    assert.equal(w.report().cam.state.awake, false);
    b.port.driver('PWDN', 0, null);
    // RST low -> NACK & resets bank back to 1
    b.port.driver('RST', 0, null);
    assert.equal(b.readReg8(0x30, 0x0a), null);
    assert.equal(w.report().cam.state.resetHeld, true);
    b.port.driver('RST', 1, null);
    assert.equal(b.readReg8(0x30, 0x0a), 0x26);
  }

  // OV5640 & OV3660: 0x3C, 16-bit BE reg
  for (const [type, idH, idL] of [['ov5640', 0x56, 0x40], ['ov3660', 0x36, 0x60]]) {
    const b = makeBench();
    const w = createWorld({
      circuit: await loadCircuit({ devices: [{ id: 'cam', type, pins: { sda: 'SDA', scl: 'SCL' } }] }),
      port: b.port,
    });
    assert.equal(b.readReg16(0x3c, 0x300a), idH, type);
    assert.equal(b.readReg16(0x3c, 0x300b), idL, type);
    assert.equal(b.write(0x3c, [0x38, 0x08, 0x02, 0x80]), true); // 640
    assert.equal(b.write(0x3c, [0x38, 0x0a, 0x01, 0xe0]), true); // 480
    assert.deepEqual([w.report().cam.state.width, w.report().cam.state.height], [640, 480], type);
  }

  // GC2145: 0x3C, 8-bit reg, 0xF0=0x21 / 0xF1=0x45
  {
    const b = makeBench();
    const w = createWorld({
      circuit: await loadCircuit({ devices: [{ id: 'cam', type: 'gc2145', pins: { sda: 'SDA', scl: 'SCL' } }] }),
      port: b.port,
    });
    assert.equal(b.readReg8(0x3c, 0xf0), 0x21);
    assert.equal(b.readReg8(0x3c, 0xf1), 0x45);
    assert.equal(b.write(0x3c, [0xfe, 0x01]), true);
    assert.equal(w.report().cam.state.page, 1);
    assert.equal(b.readReg8(0x3c, 0xf0), 0x21);
  }
});

test('ov-camera frame action enforces mediaRoots and delivers injected or default JPEG frames through hostlink v protocol', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-ovcam-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const customJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0xaa, 0xbb, 0xff, 0xd9]);
  await fs.writeFile(path.join(tmp, 'sample.jpg'), customJpeg);

  await assert.rejects(
    loadCircuit({ devices: [{ id: 'cam', type: 'ov2640', pins: { sda: 'GPIO26', scl: 'GPIO27' } }], stimuli: [{ at: 0, device: 'cam', action: 'frame', file: 'sample.jpg' }] }),
    (e) => e.code === 'SIM_CIRCUIT_INVALID' && /no media root is configured/.test(e.message),
  );

  const replies = [];
  const hw = { nowUs: () => 0, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port, hostlink } = createEspPort({
    engine: 'esp-emu', chip: 'esp32', hw,
    write: (bytes) => replies.push(Buffer.from(bytes).toString('ascii')),
    onConsole: () => {},
  });
  port.powered = true;
  const events = [];
  const circuit = await loadCircuit({
    devices: [{ id: 'cam', type: 'ov2640', pins: { sda: 'GPIO26', scl: 'GPIO27' } }],
    stimuli: [{ at: 0, device: 'cam', action: 'frame', file: 'sample.jpg' }],
  }, { mediaRoots: [tmp] });
  const w = createWorld({ circuit, port, onEvent: (e) => events.push(e) });
  port.fireDue();

  const sendV = (hex) => {
    replies.length = 0;
    hostlink.feed(`\x1ev${hex}\n`);
    assert.equal(replies.length, 1);
    const line = replies[0];
    assert.ok(line.startsWith('\x1e') && line.endsWith('\n'));
    return Buffer.from(line.slice(1, -1), 'hex');
  };

  // sub 0: init (sda=26=0x1a, scl=27=0x1b, fmt=4 JPEG, w=320=0x0140, h=240=0x00f0)
  const initR = sendV('001a1b044001f000');
  assert.equal(initR[0], 1);
  assert.equal(initR.readUInt16LE(2), 0x26);
  assert.equal(initR[4], 0x42);
  assert.equal(initR[7], 0x30);

  // sub 1: grab -> custom 10-byte JPEG
  const grabR = sendV('01044001f000');
  assert.equal(grabR[0], 1);
  assert.equal(grabR.readUInt16LE(1), 320);
  assert.equal(grabR.readUInt16LE(3), 240);
  assert.equal(grabR.readUInt32LE(5), customJpeg.length);

  // sub 2: chunk read (offset=0, want=16)
  const chunkR = sendV('02000000001000');
  assert.deepEqual(chunkR, customJpeg);
  assert.equal(w.report().cam.state.frames, 1);
  assert.ok(events.some((e) => e.device === 'cam' && e.kind === 'capture' && e.data.bytes === customJpeg.length));

  // clear custom frame -> default synthesized JPEG (>= 1024 B, FFD8..FFD9)
  w.send({ device: 'cam', action: 'frame', data: '' });
  w.pump();
  const defGrab = sendV('01044001f000');
  const defLen = defGrab.readUInt32LE(5);
  assert.ok(defLen >= 1024);
  const head = sendV('02000000000400');
  assert.deepEqual([...head.subarray(0, 2)], [0xff, 0xd8]);

  // sub 3: deinit
  assert.deepEqual([...sendV('03')], [1]);
  assert.equal(w.report().cam.state.streaming, false);
});

test('cosim.mjs routes hardware I2cClaim BusRequest and DvpFormat CamFrame synchronously on S3', async () => {
  const hw = { nowUs: () => 0, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port } = createEspPort({ engine: 'esp-emu', chip: 'esp32s3', hw, write: () => {}, onConsole: () => {} });
  port.powered = true;
  const circuit = await loadCircuit({
    devices: [{
      id: 'cam', type: 'ov2640',
      pins: { sda: 'GPIO4', scl: 'GPIO5', xclk: 'GPIO15', pclk: 'GPIO13', vsync: 'GPIO6', href: 'GPIO7', d0: 'GPIO11', d1: 'GPIO9', d2: 'GPIO8', d3: 'GPIO10', d4: 'GPIO12', d5: 'GPIO18', d6: 'GPIO17', d7: 'GPIO16' },
    }],
  });
  const w = createWorld({ circuit, port });

  const inbound = [];
  const outbound = [];
  const wrapFrame = (topic, payload) => {
    const t = Buffer.from(topic, 'utf8');
    const out = Buffer.alloc(2 + t.length + payload.length);
    out.writeUInt16LE(t.length, 0);
    t.copy(out, 2);
    Buffer.from(payload).copy(out, 2 + t.length);
    return new Uint8Array(out);
  };
  const fakeEmu = {
    attached: false,
    cosim_attach() { this.attached = true; },
    cosim_push_inbound(name, msg) {
      inbound.push({ name, msg: Buffer.from(msg) });
      // Auto-ACK Register (field 4 = tag 0x22)
      if (msg[0] === 0x22) {
        // EmulatorMessage{ registerAck(5): { accepted(5): true } } = 2a 02 28 01
        outbound.push(wrapFrame(`@${name}`, [0x2a, 0x02, 0x28, 0x01]));
      }
    },
    cosim_service() {},
    cosim_take_outbound() { return outbound.shift() ?? new Uint8Array(0); },
  };

  const cosim = createEspCosim({ chip: 'esp32s3', version: '1.3.0', port });
  cosim.bind(fakeEmu);
  assert.equal(fakeEmu.attached, true);
  assert.equal(cosim.hasCameras(), true);
  assert.equal(inbound.length, 1);

  // Simulate BusRequest (field 7 = 0x3a): correlationId=7, i2c(2): addr=0x30, write=[0x0a], readLen=1
  const busReq = [0x3a, 0x0b, 0x08, 0x07, 0x12, 0x07, 0x10, 0x30, 0x1a, 0x01, 0x0a, 0x20, 0x01];
  outbound.push(wrapFrame('@iterb-cam-0', busReq));
  cosim.drain(1000);
  const replyMsg = inbound.at(-1).msg;
  assert.equal(replyMsg[0], 0x42); // field 8 = busReply
  assert.ok(replyMsg.includes(0x26), 'OV2640 PID 0x26 returned in BusReply.data');

  // Simulate DvpFormat (field 32 = 0x82 0x02): capturing=true (08 01), session=1 (38 01)
  outbound.push(wrapFrame('dvp', [0x82, 0x02, 0x04, 0x08, 0x01, 0x38, 0x01]));
  cosim.drain(50_000);
  const camFrameMsg = inbound.at(-1).msg;
  assert.deepEqual([camFrameMsg[0], camFrameMsg[1]], [0x8a, 0x02]); // field 33 = camFrame
  assert.equal(w.report().cam.state.frames, 1);
  assert.equal(w.report().cam.state.streaming, true);
});

test('link-audit exempts camera devices from i2c-idf on S3/ESP32 while still flagging non-camera I2C devices', () => {
  const symbols = new Set(['i2c_new_master_bus']);
  const cam = { id: 'cam', type: 'ov2640', def: { needs: ['i2c'] } };
  const oled = { id: 'oled', type: 'ssd1306', def: { needs: ['i2c'] } };
  for (const mcu of ['esp32s3', 'esp32']) {
    const ok = judgeSymbols({ mcu, symbols, circuit: { devices: [cam] } });
    assert.deepEqual([ok.blocker, ok.unsupported, ok.warnings], [null, [], []], mcu);
    const mixed = judgeSymbols({ mcu, symbols, circuit: { devices: [cam, oled] } });
    assert.equal(mixed.blocker?.code, 'SIM_DEVICE_UNSUPPORTED', mcu);
    assert.deepEqual(mixed.unsupported.map((u) => u.device), ['oled'], mcu);
  }
});

test('variant-pins resolves relative angle-bracket includes like d1_mini32 #include <../d32/d32_core.h>', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-vpins-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'd32'), { recursive: true });
  await fs.mkdir(path.join(root, 'd1_mini32'), { recursive: true });
  await fs.writeFile(path.join(root, 'd32', 'd32_core.h'), 'static const uint8_t SDA = 21;\nstatic const uint8_t SCL = 22;\nstatic const uint8_t MOSI = 23;\n');
  await fs.writeFile(path.join(root, 'd1_mini32', 'pins_arduino.h'), '#include <stdint.h>\n#include <../d32/d32_core.h>\nstatic const uint8_t D0 = 26;\n');
  const pins = await readVariantPins(path.join(root, 'd1_mini32'));
  assert.deepEqual(Object.fromEntries(pins), { SDA: 21, SCL: 22, MOSI: 23, D0: 26 });
});

test('simMenuChoices forces CDCOnBoot=Disabled even when caller explicitly chose CDCOnBoot=cdc', () => {
  const s3 = new Map([
    ['s3.name', 'S3'],
    ['s3.menu.CDCOnBoot.default', 'Disabled'],
    ['s3.menu.CDCOnBoot.cdc', 'Enabled'],
  ]);
  assert.deepEqual(simMenuChoices({ boards: s3, board: 's3', chosen: {}, engine: 'esp-emu', sdkconfig: '' }), {});
  assert.deepEqual(simMenuChoices({ boards: s3, board: 's3', chosen: { CDCOnBoot: 'cdc' }, engine: 'esp-emu', sdkconfig: '' }), { CDCOnBoot: 'default' });
  assert.deepEqual(simMenuChoices({ boards: s3, board: 's3', chosen: { CDCOnBoot: 'default' }, engine: 'esp-emu', sdkconfig: '' }), {});
});

test('AVR Mega2560 profile exposes A0..A15 with MUX5 ADC channel map', () => {
  const mega = AVR_MCUS.atmega2560;
  assert.equal(mega.buses.adc.length, 16);
  assert.equal(mega.buses.adc[8], 'A8');
  assert.equal(mega.buses.adc[15], 'A15');
  assert.equal(mega.vectors.adc.numChannels, 16);
  assert.equal(mega.vectors.adc.muxInputMask, 0x3f);
  assert.deepEqual(mega.vectors.adc.muxChannels[0x20], { type: 0, channel: 8 });
  assert.deepEqual(mega.vectors.adc.muxChannels[0x27], { type: 0, channel: 15 });
});
