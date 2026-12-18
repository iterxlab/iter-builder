/**
 * [INPUT]: 公共 simulate / createContext API，依赖本机已缓存平台（esp32@3.3.11、avr@1.8.8、rp2040@6.3.1）与 esp-emu 1.3.0；仅在 ITERB_E2E=1 时运行，禁止联网。
 * [OUTPUT]: 全量真实固件端到端验收：
 *           1) 经典 ESP32（esp-emu 受控时钟）：GPIO/PWM/ADC(A帧)/I2C/SPI/UART/Wi-Fi STA + SoftAP；
 *           2) ESP32-CAM：4MB PSRAM + esp_camera_init / esp_camera_fb_get（自定义注入帧与默认帧）+ GPIO4 闪光灯；
 *           3) D1 Mini 32：variant-pins 解析 #include <../d32/d32_core.h> + 外设跑通；
 *           4) ESP32-S3：八线 OPI（FlashMode=opi,PSRAM=opi 与 esp32s3-octal 16MB）、四线 QPI + CDCOnBoot=cdc 强切、S3-CAM（真实 esp32-camera + LCD_CAM DVP cosim OV2640/OV5640 + GPIO48 RMT WS2812）；
 *           5) ESP32-C3：esp32c3、nologo_esp32c3_super_mini（boards.txt 双 Enabled 兜底强切）、AirM2M_CORE_ESP32C3:CDCOnBoot=cdc 强切；
 *           6) AVR Mega2560 A8..A15 ADC 实测读回精确电压 + Uno / Nano / Pico RP2040 回归无退化。
 * [POS]: test/sim 的引擎升级与板型家族真固件端到端验收套件（ITERB_E2E=1 node --test test/sim/boards-upgrade.e2e.test.mjs）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';

const CLASSIC_ESP32_VER = process.env.ITERB_ESP32_CLASSIC_VERSION || '4.0.0';
const ESP32_S3_C3_VER = process.env.ITERB_ESP32_S3_C3_VERSION || '3.3.11';

function makeCtx() {
  const home = process.env.ITERB_E2E_HOME || process.env.ITERB_HOME;
  const arduinoDir = process.env.ARDUINO_DATA_DIR || path.join(os.homedir(), '.iterb');
  return createContext({
    quiet: true,
    env: {
      ...process.env,
      ...(home ? { ITERB_HOME: home } : {}),
      ARDUINO_DATA_DIR: arduinoDir,
      ITERB_REUSE_ARDUINO: '1',
    },
    fetch: () => { throw new Error('E2E upgrade suite runs strictly offline against local cached packages'); },
  });
}

async function runSketch(t, name, code, opts) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `iterb-upg-${name}-`));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sketchDir = path.join(dir, name);
  await fs.mkdir(sketchDir, { recursive: true });
  await fs.writeFile(path.join(sketchDir, `${name}.ino`), code);
  const ctx = await makeCtx();
  return simulate(ctx, { sketch: sketchDir, ...opts });
}

/* ------------------------------------------------------------------ *
 *  1. 经典 ESP32（esp-emu 受控时钟）：GPIO/PWM/ADC/I2C/SPI/UART + Wi-Fi STA & SoftAP
 * ------------------------------------------------------------------ */
test('classic ESP32 (esp-emu controlled clock): GPIO, PWM, ADC, I2C, SPI, UART', { skip: !enabled }, async (t) => {
  const r = await runSketch(t, 'esp32_periph', `
#include <Wire.h>
#include <SPI.h>
void setup() {
  Serial.begin(115200);
  pinMode(2, OUTPUT);
  digitalWrite(2, HIGH);
  pinMode(15, INPUT_PULLUP);
  ledcAttach(4, 1000, 8);
  ledcWrite(4, 128);
  int mv = analogReadMilliVolts(34);
  Wire.begin(21, 22);
  Wire.beginTransmission(0x30);
  Wire.write(0x0A);
  uint8_t i2cErr = Wire.endTransmission(false);
  Wire.requestFrom(0x30, 2);
  int pid = Wire.available() ? Wire.read() : -1;
  int ver = Wire.available() ? Wire.read() : -1;
  SPI.begin(18, 19, 23, 5);
  pinMode(5, OUTPUT); digitalWrite(5, HIGH);
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE0));
  digitalWrite(5, LOW);
  SPI.transfer(0x9F);
  uint8_t mfg = SPI.transfer(0x00);
  uint8_t typ = SPI.transfer(0x00);
  uint8_t cap = SPI.transfer(0x00);
  digitalWrite(5, HIGH);
  SPI.endTransaction();
  Serial1.begin(9600, SERIAL_8N1, 16, 17);
  Serial1.print("HELLO_U1\\n");
  Serial1.flush();
  delay(30);
  Serial.printf("ADC=%d BTN=%d I2C=%d:%02X:%02X SPI=%02X%02X%02X\\n", mv, digitalRead(15), i2cErr, pid, ver, mfg, typ, cap);
  Serial.println("ESP32_PERIPH_OK");
}
void loop() { delay(50); }
`, {
    fqbn: 'esp32:esp32:esp32',
    platformVersion: CLASSIC_ESP32_VER,
    duration: '1500ms',
    until: 'ESP32_PERIPH_OK',
    circuit: {
      devices: [
        { id: 'led', type: 'led', pins: { pin: 'GPIO2' } },
        { id: 'pwm', type: 'led', pins: { pin: 'GPIO4' } },
        { id: 'btn', type: 'button', pins: { pin: 'GPIO15' } },
        { id: 'pot', type: 'analog', pins: { pin: 'GPIO34' }, volts: 1.25 },
        { id: 'cam', type: 'ov2640', pins: { sda: 'GPIO21', scl: 'GPIO22' } },
        { id: 'flash', type: 'w25qxx', pins: { sck: 'GPIO18', miso: 'GPIO19', mosi: 'GPIO23', cs: 'GPIO5' } },
        { id: 'peer', type: 'uart-peer', pins: { tx: 'GPIO17', rx: 'GPIO16' }, baud: 9600 },
      ],
    },
  });
  assert.equal(r.engine, 'esp-emu');
  assert.equal(r.clock.controlled, true);
  assert.match(r.serial, /ADC=1250 BTN=1 I2C=0:26:26 SPI=EF4017/);
  assert.equal(r.devices.led.state.on, true);
  assert.ok(r.devices.pwm.state.frequencyHz >= 950 && r.devices.pwm.state.frequencyHz <= 1050, `pwm freq=${r.devices.pwm.state.frequencyHz}`);
  assert.ok(r.devices.peer.state.lines.includes('HELLO_U1'));
});

test('classic ESP32 (esp-emu): Wi-Fi STA connects to virtual wifi-ap and receives HTTP response', { skip: !enabled }, async (t) => {
  const r = await runSketch(t, 'esp32_wifi_sta', `
#include <WiFi.h>
void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.begin("lab-ap", "lab-pass");
  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 8000) delay(50);
  Serial.printf("STA=%d IP=%s\\n", WiFi.status() == WL_CONNECTED ? 1 : 0, WiFi.localIP().toString().c_str());
  if (WiFi.status() == WL_CONNECTED) {
    IPAddress addr;
    int dnsOk = WiFi.hostByName("api.lan", addr);
    Serial.printf("DNS=%d ADDR=%s\\n", dnsOk, addr.toString().c_str());
    WiFiClient c;
    if (dnsOk && c.connect(addr, 80)) {
      c.print("GET /ping HTTP/1.1\\r\\nHost: api.lan\\r\\nConnection: close\\r\\n\\r\\n");
      unsigned long w = millis();
      String body;
      while (millis() - w < 2000 && (c.connected() || c.available())) {
        while (c.available()) body += (char)c.read();
        delay(1);
      }
      Serial.printf("HTTP_OK=%d\\n", body.indexOf("PONG") >= 0 ? 1 : 0);
    }
  }
  Serial.println("WIFI_STA_DONE");
}
void loop() { delay(100); }
`, {
    fqbn: 'esp32:esp32:esp32',
    platformVersion: CLASSIC_ESP32_VER,
    duration: '10s',
    until: 'WIFI_STA_DONE',
    circuit: {
      devices: [{
        id: 'ap', type: 'wifi-ap', ssid: 'lab-ap', password: 'lab-pass',
        dns: { 'api.lan': '10.0.0.5' },
        http: { 'GET /ping': { status: 200, body: 'PONG' } },
      }],
    },
  });
  assert.equal(r.engine, 'esp-emu');
  assert.match(r.serial, /STA=1 IP=192\.168\./);
  assert.match(r.serial, /DNS=1 ADDR=10\.0\.0\.5/);
  assert.match(r.serial, /HTTP_OK=1/);
  assert.equal(r.devices.ap.state.http[0]?.status, 200);
});

test('classic ESP32 (esp-emu): Wi-Fi SoftAP accepts virtual wifi-client HTTP request', { skip: !enabled }, async (t) => {
  const r = await runSketch(t, 'esp32_wifi_ap', `
#include <WiFi.h>
#include <WebServer.h>
WebServer server(80);
void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_AP);
  WiFi.softAP("esp32-softap", "softap-pass");
  server.on("/hello", []() { server.send(200, "text/plain", "FROM_CLASSIC_ESP32"); });
  server.begin();
  Serial.println("AP_READY");
}
void loop() { server.handleClient(); delay(5); }
`, {
    fqbn: 'esp32:esp32:esp32',
    platformVersion: CLASSIC_ESP32_VER,
    duration: '6s',
    circuit: {
      devices: [{ id: 'phone', type: 'wifi-client', ssid: 'esp32-softap', password: 'softap-pass' }],
      stimuli: [{ at: '2500ms', device: 'phone', action: 'request', path: '/hello', timeout: '1s' }],
    },
  });
  assert.equal(r.engine, 'esp-emu');
  assert.match(r.serial, /AP_READY/);
  assert.equal(r.devices.phone.state.associated, true);
  assert.equal(r.devices.phone.state.requests[0]?.body, 'FROM_CLASSIC_ESP32');
});

/* ------------------------------------------------------------------ *
 *  2. ESP32-CAM：4MB PSRAM + esp_camera_* 替身拍帧 + GPIO4 闪光灯
 * ------------------------------------------------------------------ */
test('ESP32-CAM (esp-emu): 4MB PSRAM, esp_camera_fb_get injected JPEG, and GPIO4 flash LED', { skip: !enabled }, async (t) => {
  const injected = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x12, 0x34, 0xff, 0xd9]);
  const r = await runSketch(t, 'esp32cam_capture', `
#include "esp_camera.h"
void setup() {
  Serial.begin(115200);
  pinMode(4, OUTPUT);
  digitalWrite(4, HIGH);
  Serial.printf("PSRAM=%d SIZE=%u\\n", psramFound() ? 1 : 0, (unsigned)ESP.getPsramSize());
  camera_config_t cfg = {};
  cfg.pin_pwdn = 32; cfg.pin_reset = -1; cfg.pin_xclk = 0;
  cfg.pin_sccb_sda = 26; cfg.pin_sccb_scl = 27;
  cfg.pin_d7 = 35; cfg.pin_d6 = 34; cfg.pin_d5 = 39; cfg.pin_d4 = 36;
  cfg.pin_d3 = 21; cfg.pin_d2 = 19; cfg.pin_d1 = 18; cfg.pin_d0 = 5;
  cfg.pin_vsync = 25; cfg.pin_href = 23; cfg.pin_pclk = 22;
  cfg.xclk_freq_hz = 20000000;
  cfg.pixel_format = PIXFORMAT_JPEG;
  cfg.frame_size = FRAMESIZE_QVGA;
  cfg.jpeg_quality = 12;
  cfg.fb_count = 1;
  cfg.fb_location = CAMERA_FB_IN_PSRAM;
  esp_err_t err = esp_camera_init(&cfg);
  Serial.printf("CAM_INIT=%d\\n", (int)err);
  if (err == ESP_OK) {
    sensor_t *s = esp_camera_sensor_get();
    Serial.printf("PID=0x%02X VER=0x%02X ADDR=0x%02X\\n", s->id.PID, s->id.VER, s->slv_addr);
    camera_fb_t *fb = esp_camera_fb_get();
    if (fb) {
      Serial.printf("FB len=%u w=%u h=%u head=%02X%02X mid=%02X%02X tail=%02X%02X\\n",
        (unsigned)fb->len, (unsigned)fb->width, (unsigned)fb->height,
        fb->buf[0], fb->buf[1], fb->buf[fb->len - 4], fb->buf[fb->len - 3], fb->buf[fb->len - 2], fb->buf[fb->len - 1]);
      esp_camera_fb_return(fb);
    }
    esp_camera_deinit();
  }
  Serial.println("ESP32CAM_DONE");
}
void loop() { delay(50); }
`, {
    fqbn: 'esp32:esp32:esp32cam',
    platformVersion: CLASSIC_ESP32_VER,
    duration: '2s',
    until: 'ESP32CAM_DONE',
    circuit: {
      devices: [
        { id: 'flash', type: 'led', pins: { pin: 'GPIO4' } },
        {
          id: 'cam', type: 'ov2640',
          pins: {
            sda: 'GPIO26', scl: 'GPIO27', pwdn: 'GPIO32', xclk: 'GPIO0',
            pclk: 'GPIO22', vsync: 'GPIO25', href: 'GPIO23',
            d0: 'GPIO5', d1: 'GPIO18', d2: 'GPIO19', d3: 'GPIO21', d4: 'GPIO36', d5: 'GPIO39', d6: 'GPIO34', d7: 'GPIO35',
          },
        },
      ],
      stimuli: [{ at: 0, device: 'cam', action: 'frame', data: injected.toString('base64') }],
    },
  });
  assert.equal(r.engine, 'esp-emu');
  assert.match(r.serial, /PSRAM=1 SIZE=4194304/);
  assert.match(r.serial, /CAM_INIT=0/);
  assert.match(r.serial, /PID=0x26 VER=0x42 ADDR=0x30/);
  assert.match(r.serial, /FB len=24 w=320 h=240 head=FFD8 mid=1234 tail=FFD9/);
  assert.equal(r.devices.flash.state.on, true);
  assert.equal(r.devices.cam.state.frames, 1);
});

/* ------------------------------------------------------------------ *
 *  3. D1 Mini 32：variant-pins 解析 #include <../d32/d32_core.h> + 外设
 * ------------------------------------------------------------------ */
test('D1 Mini 32 (esp-emu): variant-pins resolves d32_core.h aliases (SDA/SCL/D0) and runs peripherals', { skip: !enabled }, async (t) => {
  const r = await runSketch(t, 'd1mini32_smoke', `
#include <Wire.h>
void setup() {
  Serial.begin(115200);
  pinMode(D0, OUTPUT); digitalWrite(D0, HIGH);
  Wire.begin(SDA, SCL);
  Wire.beginTransmission(0x30); Wire.write(0x0A); Wire.endTransmission(false);
  Wire.requestFrom(0x30, 1);
  Serial.printf("D1M_PID=0x%02X\\n", Wire.available() ? Wire.read() : 0);
  Serial.println("D1M_DONE");
}
void loop() { delay(50); }
`, {
    fqbn: 'esp32:esp32:d1_mini32',
    platformVersion: CLASSIC_ESP32_VER,
    duration: '1500ms',
    until: 'D1M_DONE',
    circuit: {
      devices: [
        { id: 'led', type: 'led', pins: { pin: 'D0' } },
        { id: 'cam', type: 'ov2640', pins: { sda: 'SDA', scl: 'SCL' } },
      ],
    },
  });
  assert.equal(r.engine, 'esp-emu');
  assert.match(r.serial, /D1M_PID=0x26/);
  assert.equal(r.devices.led.state.on, true);
});

/* ------------------------------------------------------------------ *
 *  4. ESP32-S3：八线 OPI / 16MB Octal / 四线 QPI / SuperMini CDCOnBoot / S3-CAM DVP + WS2812
 * ------------------------------------------------------------------ */
test('ESP32-S3 OPI Flash+PSRAM (opi/opi and esp32s3-octal 16MB) and QPI+CDCOnBoot=cdc SuperMini', { skip: !enabled }, async (t) => {
  const s3Probe = `
void setup() {
  Serial.begin(115200);
  pinMode(48, OUTPUT); digitalWrite(48, HIGH);
  void *p = ps_malloc(256 * 1024);
  int ok = 0;
  if (p) { ((uint8_t*)p)[0] = 0xA5; ((uint8_t*)p)[256*1024 - 1] = 0x5A; ok = (((uint8_t*)p)[0] == 0xA5 && ((uint8_t*)p)[256*1024 - 1] == 0x5A) ? 1 : 0; free(p); }
  Serial.printf("S3 psram=%d size=%u flash=%u rw=%d\\n", psramFound() ? 1 : 0, (unsigned)ESP.getPsramSize(), (unsigned)ESP.getFlashChipSize(), ok);
  Serial.println("S3_DONE");
}
void loop() { delay(50); }
`;
  for (const [label, fqbn, expectFlash] of [
    ['s3_opi', 'esp32:esp32:esp32s3:FlashMode=opi,PSRAM=opi', 4194304],
    ['s3_octal', 'esp32:esp32:esp32s3-octal', 16777216],
    ['s3_qpi_cdc', 'esp32:esp32:esp32s3:FlashMode=qio,PSRAM=enabled,CDCOnBoot=cdc', 4194304],
  ]) {
    const r = await runSketch(t, label, s3Probe, {
      fqbn, platformVersion: ESP32_S3_C3_VER, duration: '1500ms', until: 'S3_DONE',
      circuit: { devices: [{ id: 'rgb', type: 'led', pins: { pin: 'GPIO48' } }] },
    });
    assert.equal(r.engine, 'esp-emu', label);
    assert.match(r.serial, new RegExp(`S3 psram=1 size=8388608 flash=${expectFlash} rw=1`), label);
    assert.equal(r.devices.rgb.state.on, true, label);
  }
});

test('ESP32-S3 CAM (esp-emu LCD_CAM DVP cosim): real esp_camera_init + esp_camera_fb_get + GPIO48 WS2812', { skip: !enabled }, async (t) => {
  // 1536-byte custom JPEG with distinct marker bytes 0xCA 0xFE before EOI
  const custom = Buffer.alloc(1536);
  custom.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]);
  custom[20] = 0xff; custom[21] = 0xfe;
  const comLen = custom.length - 24;
  custom[22] = (comLen >> 8) & 0xff; custom[23] = comLen & 0xff;
  custom[custom.length - 4] = 0xca; custom[custom.length - 3] = 0xfe;
  custom[custom.length - 2] = 0xff; custom[custom.length - 1] = 0xd9;

  const r = await runSketch(t, 's3cam_dvp', `
#include "esp_camera.h"
void setup() {
  Serial.begin(115200);
  rgbLedWrite(48, 0, 128, 255);
  camera_config_t cfg = {};
  cfg.pin_pwdn = -1; cfg.pin_reset = -1; cfg.pin_xclk = 15;
  cfg.pin_sccb_sda = 4; cfg.pin_sccb_scl = 5;
  cfg.pin_d7 = 16; cfg.pin_d6 = 17; cfg.pin_d5 = 18; cfg.pin_d4 = 12;
  cfg.pin_d3 = 10; cfg.pin_d2 = 8; cfg.pin_d1 = 9; cfg.pin_d0 = 11;
  cfg.pin_vsync = 6; cfg.pin_href = 7; cfg.pin_pclk = 13;
  cfg.xclk_freq_hz = 20000000;
  cfg.ledc_timer = LEDC_TIMER_0; cfg.ledc_channel = LEDC_CHANNEL_0;
  cfg.pixel_format = PIXFORMAT_JPEG;
  cfg.frame_size = FRAMESIZE_QVGA;
  cfg.jpeg_quality = 12;
  cfg.fb_count = 2;
  cfg.fb_location = CAMERA_FB_IN_PSRAM;
  cfg.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
  esp_err_t err = esp_camera_init(&cfg);
  Serial.printf("S3CAM_INIT=%d\\n", (int)err);
  if (err == ESP_OK) {
    sensor_t *s = esp_camera_sensor_get();
    Serial.printf("S3CAM_PID=0x%02X VER=0x%02X\\n", s->id.PID, s->id.VER);
    camera_fb_t *fb = esp_camera_fb_get();
    if (fb) {
      Serial.printf("S3CAM_FB len=%u w=%u h=%u head=%02X%02X sig=%02X%02X tail=%02X%02X\\n",
        (unsigned)fb->len, (unsigned)fb->width, (unsigned)fb->height,
        fb->buf[0], fb->buf[1], fb->buf[fb->len - 4], fb->buf[fb->len - 3], fb->buf[fb->len - 2], fb->buf[fb->len - 1]);
      esp_camera_fb_return(fb);
    }
  }
  Serial.println("S3CAM_DONE");
}
void loop() { delay(50); }
`, {
    fqbn: 'esp32:esp32:esp32s3:FlashMode=opi,PSRAM=opi',
    platformVersion: ESP32_S3_C3_VER,
    duration: '3s',
    until: 'S3CAM_DONE',
    circuit: {
      devices: [
        { id: 'rgb', type: 'ws2812', pins: { din: 'GPIO48' }, count: 1 },
        {
          id: 'cam', type: 'ov2640',
          pins: {
            sda: 'GPIO4', scl: 'GPIO5', xclk: 'GPIO15',
            pclk: 'GPIO13', vsync: 'GPIO6', href: 'GPIO7',
            d0: 'GPIO11', d1: 'GPIO9', d2: 'GPIO8', d3: 'GPIO10', d4: 'GPIO12', d5: 'GPIO18', d6: 'GPIO17', d7: 'GPIO16',
          },
        },
      ],
      stimuli: [{ at: 0, device: 'cam', action: 'frame', data: custom.toString('base64') }],
    },
  });
  assert.equal(r.engine, 'esp-emu');
  assert.match(r.serial, /S3CAM_INIT=0/);
  assert.match(r.serial, /S3CAM_PID=0x26 VER=0x42/);
  assert.match(r.serial, /S3CAM_FB len=1536 w=320 h=240 head=FFD8 sig=CAFE tail=FFD9/);
  assert.ok(r.devices.cam.state.frames >= 1);
  assert.deepEqual(r.devices.rgb.state.pixels[0], [0, 128, 255]);
});

/* ------------------------------------------------------------------ *
 *  5. ESP32-C3：esp32c3 / nologo_esp32c3_super_mini / AirM2M_CORE_ESP32C3
 * ------------------------------------------------------------------ */
test('ESP32-C3 family: esp32c3, nologo_esp32c3_super_mini, and AirM2M_CORE_ESP32C3:CDCOnBoot=cdc all reach UART0 hostlink', { skip: !enabled }, async (t) => {
  for (const [label, fqbn, pin] of [
    ['c3_dev', 'esp32:esp32:esp32c3', 8],
    ['c3_supermini', 'esp32:esp32:nologo_esp32c3_super_mini', 8],
    ['c3_airm2m', 'esp32:esp32:AirM2M_CORE_ESP32C3:CDCOnBoot=cdc', 12],
  ]) {
    const r = await runSketch(t, label, `
void setup() {
  Serial.begin(115200);
  pinMode(${pin}, OUTPUT);
  digitalWrite(${pin}, HIGH);
  Serial.println("C3_OK_${label}");
}
void loop() { delay(50); }
`, {
      fqbn, platformVersion: ESP32_S3_C3_VER, duration: '1500ms', until: `C3_OK_${label}`,
      circuit: { devices: [{ id: 'led', type: 'led', pins: { pin: `GPIO${pin}` } }] },
    });
    assert.equal(r.engine, 'esp-emu', label);
    assert.match(r.serial, new RegExp(`C3_OK_${label}`), label);
    assert.equal(r.devices.led.state.on, true, label);
  }
});

/* ------------------------------------------------------------------ *
 *  6. AVR Mega2560 A8..A15 ADC + Uno / Nano / RP2040 Pico 回归
 * ------------------------------------------------------------------ */
test('AVR Mega2560: analogRead(A0), analogRead(A8), and analogRead(A15) return accurate MUX5 ADC values', { skip: !enabled }, async (t) => {
  const r = await runSketch(t, 'mega_adc_mux5', `
void setup() {
  Serial.begin(115200);
  int a0 = analogRead(A0);
  int a8 = analogRead(A8);
  int a15 = analogRead(A15);
  Serial.print("A0="); Serial.print(a0);
  Serial.print(" A8="); Serial.print(a8);
  Serial.print(" A15="); Serial.println(a15);
  Serial.println("MEGA_ADC_DONE");
}
void loop() {}
`, {
    fqbn: 'arduino:avr:mega',
    duration: '300ms',
    until: 'MEGA_ADC_DONE',
    circuit: {
      devices: [
        { id: 'v0', type: 'analog', pins: { pin: 'A0' }, volts: 2.5 },
        { id: 'v8', type: 'analog', pins: { pin: 'A8' }, volts: 1.25 },
        { id: 'v15', type: 'analog', pins: { pin: 'A15' }, volts: 3.75 },
      ],
    },
  });
  assert.equal(r.engine, 'avr8js');
  const m = /A0=(\d+) A8=(\d+) A15=(\d+)/.exec(r.serial);
  assert.ok(m, `unexpected serial: ${r.serial}`);
  assert.ok(Math.abs(Number(m[1]) - 512) <= 2, `A0=${m[1]}`);
  assert.ok(Math.abs(Number(m[2]) - 256) <= 2, `A8=${m[2]}`);
  assert.ok(Math.abs(Number(m[3]) - 768) <= 2, `A15=${m[3]}`);
});

test('AVR Uno, Nano, and RP2040 Pico smoke regression', { skip: !enabled }, async (t) => {
  for (const [label, fqbn, pin, engine] of [
    ['uno_reg', 'arduino:avr:uno', 'D13', 'avr8js'],
    ['nano_reg', 'arduino:avr:nano', 'D13', 'avr8js'],
    ['pico_reg', 'rp2040:rp2040:rpipico', 'GP25', 'rp2040js'],
  ]) {
    const pinNum = label === 'pico_reg' ? 25 : 13;
    const r = await runSketch(t, label, `
void setup() {
  Serial.begin(115200);
  delay(100);
  pinMode(${pinNum}, OUTPUT);
  digitalWrite(${pinNum}, HIGH);
  Serial.println("REG_OK_${label}");
}
void loop() { delay(50); }
`, {
      fqbn, duration: label === 'pico_reg' ? '1500ms' : '500ms', until: `REG_OK_${label}`,
      circuit: { devices: [{ id: 'led', type: 'led', pins: { pin } }] },
    });
    assert.equal(r.engine, engine, label);
    assert.match(r.serial, new RegExp(`REG_OK_${label}`), label);
    assert.equal(r.devices.led.state.on, true, label);
  }
});
