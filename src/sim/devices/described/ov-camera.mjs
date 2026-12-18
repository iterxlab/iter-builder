/**
 * [INPUT]: 依赖 ../define 的 address、int、observe；数据手册依据 OmniVision OV2640 Rev 2.2、OV5640 Rev 2.03、OV3660 Rev 1.0 与 GalaxyCore GC2145 Rev 1.1。
 * [OUTPUT]: 对外提供：
 *           1) 纯数据 SCCB/I2C 描述文件 ov2640、ov5640、ov3660、gc2145（供 described/index.mjs 的 DESCRIPTORS 与 simDescriptors()）；
 *           2) 完整摄像头设备定义 ov2640Camera、ov5640Camera、ov3660Camera、gc2145Camera（SCCB 寄存器仿真 + 可选 DVP 并口引脚 + frame 帧注入（遵循 mediaRoots）+ 默认测试帧合成 + camera 端口问答通道，供 S3 LCD_CAM DVP 联合仿真与经典 ESP32 esp_camera_* 替身共用）。
 * [POS]: sim/devices/described 的 DVP/SCCB 摄像头模型家族；纯接 sda/scl（及可选 rst/pwdn）时在所有带 I2C 能力的引擎上作为标准 SCCB 寄存器器件工作，补接 DVP 引脚或配合 ESP32-CAM 替身时无缝出帧。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { address as addressSpec, int, observe } from '../define.mjs';

/* ================================================================== *
 *  1. 纯数据 SCCB 描述文件（JSON 可序列化，与 DESCRIPTORS / simDescriptors 同形）
 * ================================================================== */

export const ov2640 = {
  type: 'ov2640',
  title: 'OmniVision OV2640 camera SCCB control interface (I2C)',
  chips: ['OV2640'],
  datasheet: [{
    name: 'OmniVision OV2640 Color CMOS UXGA CameraChip Datasheet',
    version: 'Rev 2.2',
    sections: ['Table 12 (DSP register list)', 'Table 13 (Sensor register list: PID 0x0A, VER 0x0B, MID 0x1C/0x1D, Bank 0xFF)'],
  }],
  address: { default: 0x30, allowed: [0x30], hint: '0x30 (7-bit SCCB address; write 0x60 / read 0x61)' },
  resetPin: { pin: 'rst', active: 0, pull: 1 },
  pins: { pwdn: { kind: 'digital', pull: 0 } },
  nack: { read: ['pin.pwdn', ['eq', 1]], write: ['pin.pwdn', ['eq', 1]] },
  registers: {
    bank: { reset: 0x01 },
    com7: { reset: 0x00 },
    clkrc: { reset: 0x00 },
    dspCtrl1: { reset: 0x00 },
    dspBypass: { reset: 0x00 },
    dsp0a: { reset: 0x00 },
    dsp0b: { reset: 0x00 },
  },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'none', unmappedRead: 'fill' },
  fill: 0x00,
  map: [
    { at: 0x0a, register: 'dsp0a', bytes: 1, access: 'r', read: ['r.bank', ['and', 1], ['if', 0x26, 'r.dsp0a']] },
    { at: 0x0b, register: 'dsp0b', bytes: 1, access: 'r', read: ['r.bank', ['and', 1], ['if', 0x42, 'r.dsp0b']] },
    { at: 0x11, register: 'clkrc', bytes: 1, access: 'rw' },
    {
      at: 0x12,
      register: 'com7',
      bytes: 1,
      access: 'rw',
      onWrite: [{ if: ['v', ['and', 0x80], ['bool']], then: [{ reset: true }] }],
    },
    { at: 0x1c, register: 'dsp0a', bytes: 1, access: 'r', read: ['r.bank', ['and', 1], ['if', 0x7f, 0x00]] },
    { at: 0x1d, register: 'dsp0b', bytes: 1, access: 'r', read: ['r.bank', ['and', 1], ['if', 0xa2, 0x00]] },
    { at: 0xc2, register: 'dspCtrl1', bytes: 1, access: 'rw' },
    { at: 0xda, register: 'dspBypass', bytes: 1, access: 'rw' },
    { at: 0xff, register: 'bank', bytes: 1, access: 'rw' },
  ],
  state: {
    bank: 'r.bank',
    com7: 'r.com7',
    clkrc: 'r.clkrc',
    resetHeld: 'reset.held',
    awake: ['pin.pwdn', ['ne', 1]],
    reads: 'c.reads',
    writes: 'c.writes',
  },
};

export const ov5640 = {
  type: 'ov5640',
  title: 'OmniVision OV5640 camera SCCB control interface (I2C)',
  chips: ['OV5640'],
  datasheet: [{
    name: 'OmniVision OV5640 5MP Color CMOS QSXGA CameraChip Datasheet',
    version: 'Rev 2.03',
    sections: ['Table 5-1 (System Control Registers: 0x3008, 0x300A CHIP_ID_H, 0x300B CHIP_ID_L, 0x3103, 0x4300)'],
  }],
  address: { default: 0x3c, allowed: [0x3c], hint: '0x3c (7-bit SCCB address; write 0x78 / read 0x79)' },
  resetPin: { pin: 'rst', active: 0, pull: 1 },
  pins: { pwdn: { kind: 'digital', pull: 0 } },
  nack: { read: ['pin.pwdn', ['eq', 1]], write: ['pin.pwdn', ['eq', 1]] },
  registers: {
    sysCtrl0: { reset: 0x02 },
    chipIdH: { reset: 0x56 },
    chipIdL: { reset: 0x40 },
    pllCtrl0: { reset: 0x18 },
    pllCtrl1: { reset: 0x11 },
    pllCtrl2: { reset: 0x69 },
    pllCtrl3: { reset: 0x03 },
    rootDiv: { reset: 0x03 },
    formatCtrl: { reset: 0x30 },
  },
  protocol: 'register',
  pointer: { bytes: 2, increment: 'next', unmappedRead: 'fill' },
  fill: 0x00,
  map: [
    {
      at: 0x3008,
      register: 'sysCtrl0',
      bytes: 1,
      access: 'rw',
      onWrite: [{ if: ['v', ['and', 0x80], ['bool']], then: [{ reset: true }] }],
    },
    { at: 0x300a, register: 'chipIdH', bytes: 1, access: 'r' },
    { at: 0x300b, register: 'chipIdL', bytes: 1, access: 'r' },
    { at: 0x3034, register: 'pllCtrl0', bytes: 1, access: 'rw' },
    { at: 0x3035, register: 'pllCtrl1', bytes: 1, access: 'rw' },
    { at: 0x3036, register: 'pllCtrl2', bytes: 1, access: 'rw' },
    { at: 0x3037, register: 'pllCtrl3', bytes: 1, access: 'rw' },
    { at: 0x3103, register: 'rootDiv', bytes: 1, access: 'rw' },
    { at: 0x4300, register: 'formatCtrl', bytes: 1, access: 'rw' },
  ],
  state: {
    sysCtrl0: 'r.sysCtrl0',
    formatCtrl: 'r.formatCtrl',
    streaming: ['r.sysCtrl0', ['and', 0x40], ['eq', 0]],
    resetHeld: 'reset.held',
    awake: ['pin.pwdn', ['ne', 1]],
    reads: 'c.reads',
    writes: 'c.writes',
  },
};

export const ov3660 = {
  type: 'ov3660',
  title: 'OmniVision OV3660 camera SCCB control interface (I2C)',
  chips: ['OV3660'],
  datasheet: [{
    name: 'OmniVision OV3660 3MP Color CMOS QXGA CameraChip Datasheet',
    version: 'Rev 1.0',
    sections: ['System Control Registers: 0x3008, 0x300A CHIP_ID_H, 0x300B CHIP_ID_L, 0x3103, 0x4300'],
  }],
  address: { default: 0x3c, allowed: [0x3c], hint: '0x3c (7-bit SCCB address; write 0x78 / read 0x79)' },
  resetPin: { pin: 'rst', active: 0, pull: 1 },
  pins: { pwdn: { kind: 'digital', pull: 0 } },
  nack: { read: ['pin.pwdn', ['eq', 1]], write: ['pin.pwdn', ['eq', 1]] },
  registers: {
    sysCtrl0: { reset: 0x02 },
    chipIdH: { reset: 0x36 },
    chipIdL: { reset: 0x60 },
    pllCtrl0: { reset: 0x18 },
    pllCtrl1: { reset: 0x11 },
    pllCtrl2: { reset: 0x69 },
    pllCtrl3: { reset: 0x03 },
    rootDiv: { reset: 0x03 },
    formatCtrl: { reset: 0x30 },
  },
  protocol: 'register',
  pointer: { bytes: 2, increment: 'next', unmappedRead: 'fill' },
  fill: 0x00,
  map: [
    {
      at: 0x3008,
      register: 'sysCtrl0',
      bytes: 1,
      access: 'rw',
      onWrite: [{ if: ['v', ['and', 0x80], ['bool']], then: [{ reset: true }] }],
    },
    { at: 0x300a, register: 'chipIdH', bytes: 1, access: 'r' },
    { at: 0x300b, register: 'chipIdL', bytes: 1, access: 'r' },
    { at: 0x3034, register: 'pllCtrl0', bytes: 1, access: 'rw' },
    { at: 0x3035, register: 'pllCtrl1', bytes: 1, access: 'rw' },
    { at: 0x3036, register: 'pllCtrl2', bytes: 1, access: 'rw' },
    { at: 0x3037, register: 'pllCtrl3', bytes: 1, access: 'rw' },
    { at: 0x3103, register: 'rootDiv', bytes: 1, access: 'rw' },
    { at: 0x4300, register: 'formatCtrl', bytes: 1, access: 'rw' },
  ],
  state: {
    sysCtrl0: 'r.sysCtrl0',
    formatCtrl: 'r.formatCtrl',
    streaming: ['r.sysCtrl0', ['and', 0x40], ['eq', 0]],
    resetHeld: 'reset.held',
    awake: ['pin.pwdn', ['ne', 1]],
    reads: 'c.reads',
    writes: 'c.writes',
  },
};

export const gc2145 = {
  type: 'gc2145',
  title: 'GalaxyCore GC2145 camera SCCB control interface (I2C)',
  chips: ['GC2145'],
  datasheet: [{
    name: 'GalaxyCore GC2145 2MP CMOS Image Sensor Datasheet',
    version: 'Rev 1.1',
    sections: ['Register List: 0xF0 CHIP_ID_H (0x21), 0xF1 CHIP_ID_L (0x45), 0xFE Reset/Page, 0x83 Output Format'],
  }],
  address: { default: 0x3c, allowed: [0x3c], hint: '0x3c (7-bit SCCB address; write 0x78 / read 0x79)' },
  resetPin: { pin: 'rst', active: 0, pull: 1 },
  pins: { pwdn: { kind: 'digital', pull: 0 } },
  nack: { read: ['pin.pwdn', ['eq', 1]], write: ['pin.pwdn', ['eq', 1]] },
  registers: {
    page: { reset: 0x00 },
    chipIdH: { reset: 0x21 },
    chipIdL: { reset: 0x45 },
    outputFmt: { reset: 0x02 },
    blockEn: { reset: 0x00 },
  },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'none', unmappedRead: 'fill' },
  fill: 0x00,
  map: [
    { at: 0x80, register: 'blockEn', bytes: 1, access: 'rw' },
    { at: 0x83, register: 'outputFmt', bytes: 1, access: 'rw' },
    { at: 0xf0, register: 'chipIdH', bytes: 1, access: 'r' },
    { at: 0xf1, register: 'chipIdL', bytes: 1, access: 'r' },
    {
      at: 0xfe,
      register: 'page',
      bytes: 1,
      access: 'rw',
      onWrite: [{ if: ['v', ['and', 0x80], ['bool']], then: [{ reset: true }] }],
    },
  ],
  state: {
    page: 'r.page',
    outputFmt: 'r.outputFmt',
    resetHeld: 'reset.held',
    awake: ['pin.pwdn', ['ne', 1]],
    reads: 'c.reads',
    writes: 'c.writes',
  },
};

/* ================================================================== *
 *  2. 帧注入校验 + 默认测试帧生成（JPEG / RGB565 / YUV422 / GRAYSCALE）
 * ================================================================== */

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?)?$/;
function frameProblem(args) {
  const given = ['data', 'file'].filter((key) => args[key] !== undefined);
  if (given.length !== 1) return `give exactly one of "data" (base64 frame bytes, "" restores default test frame) or "file" (path to an image file), got ${given.length ? 'both' : 'none'}`;
  if (given[0] === 'data') return typeof args.data === 'string' && BASE64.test(args.data) ? null : `"data" must be a base64 string, got ${typeof args.data === 'string' ? 'a string that is not base64' : JSON.stringify(args.data)}`;
  return typeof args.file === 'string' && args.file ? null : `"file" must be a non-empty path string, got ${JSON.stringify(args.file)}`;
}

const FOURCC = Object.freeze({
  jpeg: 0x4745504a,      // 'JPEG'
  rgb565: 0x52424752,    // 'RGBR' (RGB565 LE)
  yuv422: 0x56595559,    // 'YUYV'
  grayscale: 0x59455247, // 'GREY'
});

/* 生成尺寸适中（默认 1024 B，适配 96x96 到 UXGA 全部 esp32-camera JPEG 帧缓冲）且带真实 SOI/APP0/SOF0/EOI 结构的合成 JPEG 测试帧 */
function synthesizeJpeg(width, height, targetBytes = 1024) {
  const w = Math.max(16, Math.min(4096, width || 320));
  const h = Math.max(16, Math.min(4096, height || 240));
  const header = [
    0xff, 0xd8,                                                                               // SOI
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, // APP0 JFIF
    0xff, 0xc0, 0x00, 0x0b, 0x08, (h >> 8) & 0xff, h & 0xff, (w >> 8) & 0xff, w & 0xff, 0x01, 0x01, 0x11, 0x00, // SOF0
  ];
  const total = Math.max(header.length + 8, targetBytes);
  const out = Buffer.alloc(total);
  out.set(header, 0);
  const comAt = header.length;
  const comLen = total - comAt - 4; // 留出 FF FE (2) + FF D9 (2)；COM 长度含自身 2 字节
  out[comAt] = 0xff;
  out[comAt + 1] = 0xfe;
  out[comAt + 2] = (comLen >> 8) & 0xff;
  out[comAt + 3] = comLen & 0xff;
  for (let i = comAt + 4; i < total - 2; i++) out[i] = (i * 31) & 0x7f;
  out[total - 2] = 0xff;
  out[total - 1] = 0xd9; // EOI
  return out;
}

/* 8 色条 RGB565 LE 测试图（白、黄、青、绿、品红、红、蓝、黑） */
const BAR_RGB565 = [0xffff, 0xffe0, 0x07ff, 0x07e0, 0xf81f, 0xf800, 0x001f, 0x0000];
const BAR_YUYV = [
  [0xeb, 0x80, 0x80], [0xd2, 0x10, 0x92], [0xaa, 0xa6, 0x10], [0x91, 0x36, 0x22],
  [0x6a, 0xca, 0xde], [0x51, 0x5a, 0xf0], [0x29, 0xf0, 0x6e], [0x10, 0x80, 0x80],
];

function synthesizeFrame(format, width, height) {
  const w = Math.max(16, Math.min(1600, width || 320));
  const h = Math.max(16, Math.min(1200, height || 240));
  if (format === 'rgb565') {
    const out = Buffer.allocUnsafe(w * h * 2);
    for (let x = 0; x < w; x++) {
      const c = BAR_RGB565[(x * 8 / w) | 0];
      out[x * 2] = c & 0xff;
      out[x * 2 + 1] = (c >> 8) & 0xff;
    }
    const rowBytes = w * 2;
    for (let y = 1; y < h; y++) out.copy(out, y * rowBytes, 0, rowBytes);
    return out;
  }
  if (format === 'yuv422') {
    const out = Buffer.allocUnsafe(w * h * 2);
    for (let x = 0; x < w; x += 2) {
      const [yy, u, v] = BAR_YUYV[(x * 8 / w) | 0];
      out[x * 2] = yy; out[x * 2 + 1] = u;
      if (x + 1 < w) { out[x * 2 + 2] = yy; out[x * 2 + 3] = v; }
    }
    const rowBytes = w * 2;
    for (let y = 1; y < h; y++) out.copy(out, y * rowBytes, 0, rowBytes);
    return out;
  }
  if (format === 'grayscale') {
    const out = Buffer.allocUnsafe(w * h);
    for (let x = 0; x < w; x++) out[x] = ((x * 255) / Math.max(1, w - 1)) | 0;
    for (let y = 1; y < h; y++) out.copy(out, y * w, 0, w);
    return out;
  }
  return synthesizeJpeg(w, h, 1024);
}

/* ================================================================== *
 *  3. 完整摄像头设备定义（SCCB 寄存器全内存影子 + DVP 可选引脚 + frame 激励）
 * ================================================================== */

const DVP_OPTIONAL_PINS = ['rst', 'pwdn', 'xclk', 'pclk', 'vsync', 'href', 'd0', 'd1', 'd2', 'd3', 'd4', 'd5', 'd6', 'd7'];

const SENSOR_SPECS = {
  ov2640: {
    descriptor: ov2640,
    modelEnum: 1, // CAMERA_OV2640
    pid: 0x26, ver: 0x42, midh: 0x7f, midl: 0xa2,
    regBytes: 1,
    initRegs: () => ({ banks: [new Uint8Array(256), new Uint8Array(256)], bank: 1 }),
    resetState: (st) => {
      st.banks[0].fill(0); st.banks[1].fill(0);
      st.banks[1][0x0a] = 0x26; st.banks[1][0x0b] = 0x42;
      st.banks[1][0x1c] = 0x7f; st.banks[1][0x1d] = 0xa2;
      st.bank = 1;
    },
    readReg: (st, addr) => {
      const a = addr & 0xff;
      if (a === 0xff) return st.bank;
      if ((st.bank & 1) === 1) {
        if (a === 0x0a) return 0x26;
        if (a === 0x0b) return 0x42;
        if (a === 0x1c) return 0x7f;
        if (a === 0x1d) return 0xa2;
      }
      return st.banks[st.bank & 1][a];
    },
    writeReg: (st, addr, val, cfg) => {
      const a = addr & 0xff; const v = val & 0xff;
      if (a === 0xff) { st.bank = v; return; }
      const b = st.bank & 1;
      if (b === 1) {
        if (a === 0x0a || a === 0x0b || a === 0x1c || a === 0x1d) return;
        if (a === 0x12 && (v & 0x80)) { SENSOR_SPECS.ov2640.resetState(st); return; }
        st.banks[1][a] = v;
      } else {
        st.banks[0][a] = v;
        if (a === 0xda) {
          if (v & 0x10) cfg.format = 'jpeg';
          else if ((v & 0x0c) === 0x08) cfg.format = 'rgb565';
          else cfg.format = 'yuv422';
        }
        if (a === 0x5a || a === 0x5b || a === 0x5c) {
          const outw = (st.banks[0][0x5a] | ((st.banks[0][0x5c] & 0x03) << 8)) * 4;
          const outh = (st.banks[0][0x5b] | ((st.banks[0][0x5c] & 0x04) << 6)) * 4;
          if (outw >= 64 && outh >= 64) { cfg.width = outw; cfg.height = outh; }
        }
      }
    },
    extraObs: observe({ number: 'bank com7 clkrc' }),
    extraState: (st) => ({ bank: st.bank, com7: st.banks[1][0x12], clkrc: st.banks[1][0x11] }),
  },
  ov5640: {
    descriptor: ov5640,
    modelEnum: 4, // CAMERA_OV5640
    pid: 0x5640, ver: 0x00, midh: 0x7f, midl: 0xa2,
    regBytes: 2,
    initRegs: () => ({ map: new Map() }),
    resetState: (st) => {
      st.map.clear();
      st.map.set(0x3008, 0x02);
      st.map.set(0x300a, 0x56);
      st.map.set(0x300b, 0x40);
      st.map.set(0x3034, 0x18); st.map.set(0x3035, 0x11); st.map.set(0x3036, 0x69); st.map.set(0x3037, 0x03);
      st.map.set(0x3103, 0x03); st.map.set(0x4300, 0x30);
    },
    readReg: (st, addr) => {
      const a = addr & 0xffff;
      if (a === 0x300a) return 0x56;
      if (a === 0x300b) return 0x40;
      return st.map.get(a) ?? 0x00;
    },
    writeReg: (st, addr, val, cfg) => {
      const a = addr & 0xffff; const v = val & 0xff;
      if (a === 0x300a || a === 0x300b) return;
      if (a === 0x3008 && (v & 0x80)) { SENSOR_SPECS.ov5640.resetState(st); return; }
      st.map.set(a, v);
      if (a === 0x3008) cfg.streaming = (v & 0x40) === 0;
      if (a === 0x4300) {
        if ((v & 0xf0) === 0x60) cfg.format = 'rgb565';
        else if ((v & 0xf0) === 0x30 && (st.map.get(0x501f) ?? 0) === 0) cfg.format = 'yuv422';
      }
      if (a === 0x501f && (v & 0x07) === 0x00 && (st.map.get(0x3000) === 0 || (st.map.get(0x4407) ?? 0) > 0)) {
        cfg.format = 'jpeg';
      }
      if (a === 0x4407) cfg.format = 'jpeg';
      if (a >= 0x3808 && a <= 0x380b) {
        const w = ((st.map.get(0x3808) ?? 0) << 8) | (st.map.get(0x3809) ?? 0);
        const h = ((st.map.get(0x380a) ?? 0) << 8) | (st.map.get(0x380b) ?? 0);
        if (w >= 64 && h >= 64) { cfg.width = w; cfg.height = h; }
      }
    },
    extraObs: observe({ number: 'sysCtrl0 formatCtrl' }),
    extraState: (st) => ({ sysCtrl0: st.map.get(0x3008) ?? 0x02, formatCtrl: st.map.get(0x4300) ?? 0x30 }),
  },
  ov3660: {
    descriptor: ov3660,
    modelEnum: 2, // CAMERA_OV3660
    pid: 0x3660, ver: 0x00, midh: 0x7f, midl: 0xa2,
    regBytes: 2,
    initRegs: () => ({ map: new Map() }),
    resetState: (st) => {
      st.map.clear();
      st.map.set(0x3008, 0x02);
      st.map.set(0x300a, 0x36);
      st.map.set(0x300b, 0x60);
      st.map.set(0x3034, 0x18); st.map.set(0x3035, 0x11); st.map.set(0x3036, 0x69); st.map.set(0x3037, 0x03);
      st.map.set(0x3103, 0x03); st.map.set(0x4300, 0x30);
    },
    readReg: (st, addr) => {
      const a = addr & 0xffff;
      if (a === 0x300a) return 0x36;
      if (a === 0x300b) return 0x60;
      return st.map.get(a) ?? 0x00;
    },
    writeReg: (st, addr, val, cfg) => {
      const a = addr & 0xffff; const v = val & 0xff;
      if (a === 0x300a || a === 0x300b) return;
      if (a === 0x3008 && (v & 0x80)) { SENSOR_SPECS.ov3660.resetState(st); return; }
      st.map.set(a, v);
      if (a === 0x3008) cfg.streaming = (v & 0x40) === 0;
      if (a === 0x4300 && (v & 0xf0) === 0x60) cfg.format = 'rgb565';
      if (a === 0x4407) cfg.format = 'jpeg';
      if (a >= 0x3808 && a <= 0x380b) {
        const w = ((st.map.get(0x3808) ?? 0) << 8) | (st.map.get(0x3809) ?? 0);
        const h = ((st.map.get(0x380a) ?? 0) << 8) | (st.map.get(0x380b) ?? 0);
        if (w >= 64 && h >= 64) { cfg.width = w; cfg.height = h; }
      }
    },
    extraObs: observe({ number: 'sysCtrl0 formatCtrl' }),
    extraState: (st) => ({ sysCtrl0: st.map.get(0x3008) ?? 0x02, formatCtrl: st.map.get(0x4300) ?? 0x30 }),
  },
  gc2145: {
    descriptor: gc2145,
    modelEnum: 7, // CAMERA_GC2145
    pid: 0x2145, ver: 0x00, midh: 0x00, midl: 0x00,
    regBytes: 1,
    initRegs: () => ({ pages: [new Uint8Array(256), new Uint8Array(256), new Uint8Array(256), new Uint8Array(256)], page: 0 }),
    resetState: (st) => {
      for (const p of st.pages) p.fill(0);
      st.pages[0][0x83] = 0x02;
      st.page = 0;
    },
    readReg: (st, addr) => {
      const a = addr & 0xff;
      if (a === 0xf0) return 0x21;
      if (a === 0xf1) return 0x45;
      if (a === 0xfe) return st.page;
      return st.pages[st.page & 3][a];
    },
    writeReg: (st, addr, val, cfg) => {
      const a = addr & 0xff; const v = val & 0xff;
      if (a === 0xf0 || a === 0xf1) return;
      if (a === 0xfe) {
        if (v & 0x80) { SENSOR_SPECS.gc2145.resetState(st); return; }
        st.page = v & 3;
        return;
      }
      st.pages[st.page & 3][a] = v;
      if ((st.page & 3) === 0 && a === 0x83) {
        cfg.format = (v & 0x1f) === 0x06 ? 'rgb565' : 'yuv422';
      }
    },
    extraObs: observe({ number: 'page outputFmt' }),
    extraState: (st) => ({ page: st.page, outputFmt: st.pages[0][0x83] }),
  },
};

function makeCameraDevice(key) {
  const spec = SENSOR_SPECS[key];
  const d = spec.descriptor;
  return {
    type: d.type,
    chips: d.chips,
    needs: ['i2c'],
    pins: ['sda', 'scl'],
    optionalPins: DVP_OPTIONAL_PINS,
    params: {
      address: addressSpec(d.address.default, d.address.allowed, d.address.hint),
      fps: int(1, 60, 15),
    },
    actions: ['frame'],
    validate: { frame: frameProblem },
    files: { frame: ['file'] },
    observations: [
      ...spec.extraObs,
      ...observe(
        { boolean: 'streaming resetHeld awake', number: 'reads writes width height frames frameBytes', string: 'format' },
        { frameBytes: 'bytes' },
      ),
    ],
    create(io) {
      const st = spec.initRegs();
      const cfg = {
        width: 320,
        height: 240,
        format: key === 'gc2145' ? 'rgb565' : 'jpeg',
        streaming: key === 'ov5640' || key === 'ov3660',
      };
      let pointer = 0;
      let ptrBytesGot = 0;
      let reads = 0;
      let writes = 0;
      let frames = 0;
      let customFrame = null;
      let lastFrameBytes = 0;
      let resetHeld = false;

      const resetAll = () => {
        spec.resetState(st);
        pointer = 0;
        ptrBytesGot = 0;
        cfg.streaming = key === 'ov5640' || key === 'ov3660' ? ((spec.readReg(st, 0x3008) & 0x40) === 0) : false;
      };
      resetAll();

      if (io.has('rst')) {
        io.wirePull('rst', 1);
        resetHeld = io.level('rst') === 0;
        io.onPin('rst', (level) => {
          resetHeld = level === 0;
          if (resetHeld) resetAll();
          io.mark();
        });
      }
      if (io.has('pwdn')) {
        io.wirePull('pwdn', 0);
        io.onPin('pwdn', () => io.mark());
      }

      const isAwake = () => !(io.has('pwdn') && io.level('pwdn') === 1);
      const isActive = () => !resetHeld && isAwake();

      io.i2c(io.params.address, {
        accept: () => isActive(),
        begin(write) {
          if (write) ptrBytesGot = 0;
        },
        write(byte) {
          if (!isActive()) return false;
          if (ptrBytesGot < spec.regBytes) {
            pointer = spec.regBytes === 2 ? (ptrBytesGot === 0 ? (byte << 8) : (pointer | byte)) : byte;
            ptrBytesGot++;
            return true;
          }
          spec.writeReg(st, pointer, byte, cfg);
          writes++;
          if (spec.regBytes === 2) pointer = (pointer + 1) & 0xffff;
          io.mark();
          return true;
        },
        read() {
          if (!isActive()) return 0xff;
          const v = spec.readReg(st, pointer);
          reads++;
          if (spec.regBytes === 2) pointer = (pointer + 1) & 0xffff;
          io.mark();
          return v;
        },
      });

      const currentFrame = (override) => {
        const format = override?.format ?? cfg.format;
        const width = override?.width ?? cfg.width;
        const height = override?.height ?? cfg.height;
        const data = customFrame && customFrame.length > 0 ? customFrame : synthesizeFrame(format, width, height);
        lastFrameBytes = data.length;
        return { data, width, height, format, fourcc: FOURCC[format] ?? FOURCC.jpeg };
      };

      /* 注册到 McuPort 问答通道：供 esp-emu 联合仿真（S3/P4 硬件 SCCB + DVP）与经典 ESP32 esp_camera_* 替身查询 */
      io.answer('camera', 'sda', (cmd, arg) => {
        if (cmd === 'describe') {
          return {
            id: io.id,
            type: d.type,
            modelEnum: spec.modelEnum,
            pid: spec.pid,
            ver: spec.ver,
            midh: spec.midh,
            midl: spec.midl,
            address: io.params.address,
            fps: io.params.fps,
            pins: { ...io.pins },
          };
        }
        if (cmd === 'awake') return isActive();
        if (cmd === 'configure') {
          if (!isActive()) return { ok: false };
          if (arg?.width) cfg.width = arg.width;
          if (arg?.height) cfg.height = arg.height;
          if (arg?.format) cfg.format = arg.format;
          if (arg?.streaming !== undefined) cfg.streaming = Boolean(arg.streaming);
          io.mark();
          return { ok: true, ...cfg };
        }
        if (cmd === 'sccbRead') {
          if (!isActive()) return null;
          reads++;
          io.mark();
          return spec.readReg(st, arg.reg);
        }
        if (cmd === 'sccbWrite') {
          if (!isActive()) return false;
          spec.writeReg(st, arg.reg, arg.value, cfg);
          writes++;
          io.mark();
          return true;
        }
        if (cmd === 'grab') {
          if (!isActive()) return null;
          const frame = currentFrame(arg);
          frames++;
          cfg.streaming = true;
          io.emit('capture', { bytes: frame.data.length, width: frame.width, height: frame.height, format: frame.format, frames });
          io.mark();
          return frame;
        }
        return null;
      });

      return {
        state: () => ({
          ...spec.extraState(st),
          streaming: Boolean(cfg.streaming),
          resetHeld,
          awake: isAwake(),
          reads,
          writes,
          width: cfg.width,
          height: cfg.height,
          format: cfg.format,
          frames,
          frameBytes: customFrame ? customFrame.length : lastFrameBytes,
        }),
        power(on) {
          if (!on) {
            resetAll();
            cfg.streaming = false;
          }
        },
        actions: {
          frame(args, files) {
            const buf = args.file !== undefined ? files.file : Buffer.from(args.data, 'base64');
            customFrame = buf.length > 0 ? buf : null;
            lastFrameBytes = customFrame ? customFrame.length : 0;
            io.mark();
          },
        },
      };
    },
  };
}

export const ov2640Camera = makeCameraDevice('ov2640');
export const ov5640Camera = makeCameraDevice('ov5640');
export const ov3660Camera = makeCameraDevice('ov3660');
export const gc2145Camera = makeCameraDevice('gc2145');
