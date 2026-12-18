/**
 * [INPUT]: 依赖 src/index 的 build/createContext，src/arduino/platform 的 resolveBoard，src/arduino/variant-pins 的 readBoardPins，
 *          src/sim/engines/esp8266 的 runEsp8266/runEsp8266Port/esp8266ProfileFor，src/sim/esp8266/variant 的 esp8266SimVariant，
 *          src/sim/world/{circuit,world}。需已安装 esp8266:esp8266@3.1.2 核心（设置 ITERB_E2E=1 运行）。
 * [OUTPUT]: ESP8266 / ESP8285 真实 Arduino 固件全链路编译与仿真端到端验收：
 *           1. NodeMCU (esp8266:esp8266:nodemcuv2): Serial、D0..D8 GPIO/LED/Button、analogWrite PWM、analogRead(A0) ADC、Wire I2C (bmp280)、HSPI (bme280-spi + spi-monitor)、EEPROM + LittleFS + 确定性 seed；
 *           2. NodeMCU Wi-Fi STA (wifi-ap DHCP + DNS + HTTP GET，以及口令错误拒绝)；
 *           3. NodeMCU Wi-Fi SoftAP (WiFi.softAP + ESP8266WebServer + wifi-client 虚拟手机 DHCP + HTTP GET)；
 *           4. ESP-01S (esp8266:esp8266:generic:eesz=1M64, 1MB Flash): GPIO0/GPIO2 + TXD/RXD 串口回显 + Wi-Fi STA HTTP；
 *           5. ESP-01 ESP8285 (esp8266:esp8266:generic:eesz=1M64,FlashMode=dout, esp8285 1MB DOUT): DOUT 镜像引导 + GPIO0/GPIO2 + Wire I2C；
 *           6. D1 Mini (esp8266:esp8266:d1_mini): Serial + LED_BUILTIN(D4) + Wire I2C (bmp280) + ADC(A0)。
 * [POS]: test/sim/；验证 ESP8266/ESP8285 WASM 引擎与替身独立闭环（阶段 B 接入 src/sim/index.mjs 后可直接切换到 simulate()）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build, createContext } from '../../src/index.mjs';
import { resolveBoard } from '../../src/arduino/context.mjs';
import { readBoardPins } from '../../src/arduino/variant-pins.mjs';
import { esp8266ProfileFor, runEsp8266, runEsp8266Port } from '../../src/sim/engines/esp8266.mjs';
import { esp8266SimVariant } from '../../src/sim/esp8266/variant.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const enabled = process.env.ITERB_E2E === '1';

async function runSketch({ tmpRoot, name, code, fqbn, circuitObj, durationMs = 1500, profileOverride = null, seed = 42 }) {
  const sketchDir = path.join(tmpRoot, name);
  const buildDir = path.join(tmpRoot, `build-${name}`);
  await fs.mkdir(sketchDir, { recursive: true });
  await fs.writeFile(path.join(sketchDir, `${name}.ino`), code);

  const ctx = await createContext({ quiet: true, env: process.env });
  const variant = esp8266SimVariant('esp8266');
  const r = await build(ctx, {
    sketch: sketchDir,
    fqbn,
    buildDir,
    extraSources: variant.extraSources,
    properties: variant.properties,
  });

  const binPath = r.artifacts.find((a) => a.name.endsWith('.bin'))?.path;
  assert.ok(binPath, `${name}: expected .bin artifact`);
  const board = await resolveBoard(ctx, r.fqbn, { buildPath: r.buildDir, version: r.platform.version });
  const aliases = await readBoardPins(board);
  const prof = esp8266ProfileFor(board);
  if (profileOverride) Object.assign(prof, profileOverride);

  const circuit = await loadCircuit(circuitObj);
  let world = null;
  const ac = new AbortController();
  const out = await runEsp8266Port({
    ctx,
    flashImage: binPath,
    profile: prof.profile,
    flashSize: prof.flashSize,
    variant: prof.variant,
    durationMs,
    signal: ac.signal,
    aliases,
    seed,
    attach: (port) => {
      world = createWorld({ circuit, port, timing: 'controlled', onStop: () => ac.abort() });
      return world;
    },
  });
  world.finish();
  return {
    ...out,
    devices: world.report(),
    checks: world.checks(),
    boot: world.port.boot.report(),
    radio: world.port.radio.report(),
    random: world.port.random.report(),
  };
}

let tmpRoot = null;

test.before(async () => {
  if (!enabled) return;
  const baseTmp = process.env.TEMP || process.env.TMP || os.tmpdir();
  await fs.mkdir(baseTmp, { recursive: true });
  tmpRoot = await fs.mkdtemp(path.join(baseTmp, 'iterb-esp8266-fw-'));
});

test.after(async () => {
  if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('NodeMCU (nodemcuv2): GPIO, PWM, ADC, I2C(BMP280), HSPI(BME280+monitor), EEPROM, LittleFS, deterministic seed', { skip: !enabled }, async () => {
  const code = `
#include <Arduino.h>
#include <Wire.h>
#include <SPI.h>
#include <EEPROM.h>
#include <LittleFS.h>

void setup() {
  Serial.begin(115200);
  pinMode(D4, OUTPUT);
  digitalWrite(D4, LOW);  // active-low onboard LED ON
  pinMode(D0, OUTPUT);
  digitalWrite(D0, HIGH); // GPIO16 output HIGH
  pinMode(D3, INPUT_PULLUP);
  int btn0 = digitalRead(D3);

  // PWM on D1 (GPIO5) — wait, keep D1/D2 for I2C; put PWM on D0 or GPIO16? Use D0 for GPIO16 and test PWM on D4 after LED check, OR use D8/D4!
  // Let's use D4 (GPIO2) for LED, D0 (GPIO16) for PWM! Wait: D0=GPIO16 supports analogWrite on ESP8266. Let's put LED on D4, PWM on D0!
  analogWriteFreq(1000);
  analogWrite(D0, 128);

  // ADC on A0 (NodeMCU 3.3V divider: 1.65V -> ~512)
  int adc0 = analogRead(A0);

  // I2C on D2(GPIO4)=SDA, D1(GPIO5)=SCL -> BMP280 @ 0x76 reg 0xD0 = 0x58
  Wire.begin(D2, D1);
  Wire.beginTransmission(0x76);
  Wire.write(0xD0);
  uint8_t i2cErr = Wire.endTransmission(false);
  uint8_t i2cGot = Wire.requestFrom((uint8_t)0x76, (uint8_t)1);
  uint8_t bmpId = Wire.available() ? Wire.read() : 0x00;

  // HSPI on D5(SCK=14), D6(MISO=12), D7(MOSI=13), D8(CS=15) -> BME280-SPI reg 0xD0 = 0x60
  pinMode(D8, OUTPUT);
  digitalWrite(D8, HIGH);
  SPI.begin();
  SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE0));
  digitalWrite(D8, LOW);
  SPI.transfer(0xD0 | 0x80);
  uint8_t bmeId = SPI.transfer(0x00);
  digitalWrite(D8, HIGH);
  SPI.endTransaction();

  // EEPROM write & readback
  EEPROM.begin(64);
  EEPROM.write(4, 0x3C);
  EEPROM.commit();
  uint8_t eepVal = EEPROM.read(4);

  // LittleFS format/mount + write + readback
  bool fsOk = LittleFS.begin();
  if (!fsOk) {
    LittleFS.format();
    fsOk = LittleFS.begin();
  }
  String fsText = "FAIL";
  if (fsOk) {
    File wf = LittleFS.open("/cfg.txt", "w");
    if (wf) { wf.print("ITERB_8266_FS"); wf.close(); }
    File rf = LittleFS.open("/cfg.txt", "r");
    if (rf) { fsText = rf.readString(); rf.close(); }
  }

  uint32_t rnd = ESP.random();
  delay(80);
  int btn1 = digitalRead(D3);
  int adc1 = analogRead(A0);

  Serial.printf("NODEMCU btn=%d,%d adc=%d,%d i2c=%u,%u,%02X spi=%02X eep=%02X fs=%s rnd=%08X\\n",
    btn0, btn1, adc0, adc1, i2cErr, i2cGot, bmpId, bmeId, eepVal, fsText.c_str(), rnd);
}

void loop() { delay(50); }
`;

  const circuitObj = {
    devices: [
      { id: 'led', type: 'led', pins: { pin: 'D4' }, activeLow: true },
      { id: 'pwm', type: 'led', pins: { pin: 'D0' } },
      { id: 'btn', type: 'button', pins: { pin: 'D3' }, to: 'gnd' },
      { id: 'pot', type: 'analog', pins: { pin: 'A0' }, volts: 1.65 },
      { id: 'bmp', type: 'bmp280', pins: { sda: 'D2', scl: 'D1' }, address: '0x76', temperature: 25.5, pressure: 1013.25 },
      { id: 'bme', type: 'bme280-spi', pins: { sck: 'D5', miso: 'D6', mosi: 'D7', cs: 'D8' }, temperature: 24.0 },
      { id: 'spimon', type: 'spi-monitor', pins: { sck: 'D5', miso: 'D6', mosi: 'D7', cs: 'D8' }, mode: 0 },
    ],
    stimuli: [
      { at: '150ms', device: 'btn', action: 'press' },
      { at: '150ms', device: 'pot', action: 'set', volts: 2.64 },
    ],
  };

  const r1 = await runSketch({ tmpRoot, name: 'nodemcu_periph', code, fqbn: 'esp8266:esp8266:nodemcuv2', circuitObj, durationMs: 450, seed: 777 });
  assert.equal(r1.fault, undefined, `unexpected fault: ${JSON.stringify(r1.fault)}`);
  assert.equal(r1.boot.setup, true);
  assert.match(r1.serial, /NODEMCU btn=1,0 adc=(51[0-4]|509),(81[6-9]|820) i2c=0,1,58 spi=60 eep=3C fs=ITERB_8266_FS rnd=([0-9A-F]{8})/);
  assert.equal(r1.devices.led.state.on, true, `expected LED on D4 lit, got ${JSON.stringify(r1.devices.led.state)}`);
  assert.ok(r1.devices.pwm.state.dutyPct > 35 && r1.devices.pwm.state.dutyPct < 65, `expected ~50% PWM duty on D0, got ${JSON.stringify(r1.devices.pwm.state)}`);
  assert.ok(r1.devices.spimon.state.transactions >= 1, `expected SPI monitor transaction, got ${JSON.stringify(r1.devices.spimon.state)}`);

  // Verify determinism with identical seed (reuse buildDir so zero redundant compile)
  const rnd1 = /rnd=([0-9A-F]{8})/.exec(r1.serial)?.[1];
  const r2 = await runSketch({ tmpRoot, name: 'nodemcu_periph', code, fqbn: 'esp8266:esp8266:nodemcuv2', circuitObj, durationMs: 450, seed: 777 });
  const rnd2 = /rnd=([0-9A-F]{8})/.exec(r2.serial)?.[1];
  assert.equal(rnd1, rnd2, 'same seed must yield identical ESP.random()');
});

test('NodeMCU (nodemcuv2): Wi-Fi STA DHCP + DNS + HTTP GET & wrong-password rejection', { skip: !enabled }, async () => {
  const code = `
#include <Arduino.h>
#include <ESP8266WiFi.h>

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_STA);
  WiFi.begin("LabNet", "pass1234");
  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 800) {
    delay(20);
  }
  Serial.printf("STA status=%d ip=%s\\n", (int)WiFi.status(), WiFi.localIP().toString().c_str());
  if (WiFi.status() == WL_CONNECTED) {
    WiFiClient client;
    if (client.connect("api.iterb.test", 80)) {
      client.print("GET /ping HTTP/1.1\\r\\nHost: api.iterb.test\\r\\nConnection: close\\r\\n\\r\\n");
      unsigned long tw = millis();
      String resp;
      while ((client.connected() || client.available()) && millis() - tw < 500) {
        while (client.available()) resp += (char)client.read();
        delay(5);
      }
      client.stop();
      int idx = resp.indexOf("\\r\\n\\r\\n");
      String body = idx >= 0 ? resp.substring(idx + 4) : resp;
      Serial.printf("HTTP_BODY=%s\\n", body.c_str());
    } else {
      Serial.println("HTTP_CONNECT_FAIL");
    }
  }
}

void loop() { delay(50); }
`;

  const okCircuit = {
    devices: [
      {
        id: 'ap',
        type: 'wifi-ap',
        ssid: 'LabNet',
        password: 'pass1234',
        dns: { 'api.iterb.test': '198.51.100.10' },
        http: { 'GET /ping': 'PONG_8266' },
      },
    ],
  };

  const res = await runSketch({ tmpRoot, name: 'nodemcu_sta', code, fqbn: 'esp8266:esp8266:nodemcuv2', circuitObj: okCircuit, durationMs: 1200 });
  assert.equal(res.fault, undefined, `unexpected fault: ${JSON.stringify(res.fault)}`);
  assert.match(res.serial, /STA status=3 ip=192\.168\.4\.2/);
  assert.match(res.serial, /HTTP_BODY=PONG_8266/);
  assert.equal(res.devices.ap.state.station?.ip, '192.168.4.2');
  assert.ok(res.devices.ap.state.dns.some((d) => d.name === 'api.iterb.test' && d.answer === '198.51.100.10'), `expected DNS answer, got ${JSON.stringify(res.devices.ap.state.dns)}`);
  assert.ok(res.devices.ap.state.http.some((h) => h.path === '/ping' && h.status === 200), `expected HTTP 200, got ${JSON.stringify(res.devices.ap.state.http)}`);

  // Negative check: wrong AP password must fail association
  const badCircuit = {
    devices: [
      { id: 'ap', type: 'wifi-ap', ssid: 'LabNet', password: 'wrong-password' },
    ],
  };
  const bad = await runSketch({ tmpRoot, name: 'nodemcu_sta', code, fqbn: 'esp8266:esp8266:nodemcuv2', circuitObj: badCircuit, durationMs: 1100 });
  assert.doesNotMatch(bad.serial, /STA status=3/);
  assert.ok(bad.radio.station.attempts.some((a) => a.ok === false && a.reason === 'AUTH_FAIL'), `expected AUTH_FAIL, got ${JSON.stringify(bad.radio.station)}`);
});

test('NodeMCU (nodemcuv2): Wi-Fi SoftAP + ESP8266WebServer + wifi-client virtual phone DHCP & HTTP', { skip: !enabled }, async () => {
  const code = `
#include <Arduino.h>
#include <ESP8266WiFi.h>
#include <ESP8266WebServer.h>

ESP8266WebServer server(80);
int hits = 0;

void setup() {
  Serial.begin(115200);
  WiFi.mode(WIFI_AP);
  bool ok = WiFi.softAP("ESP8266_AP", "ap-secret-99");
  server.on("/status", []() {
    hits++;
    server.send(200, "text/plain", "AP_OK_8266");
  });
  server.begin();
  Serial.printf("SOFTAP ok=%d ip=%s\\n", ok ? 1 : 0, WiFi.softAPIP().toString().c_str());
}

void loop() {
  server.handleClient();
  delay(2);
}
`;

  const circuitObj = {
    devices: [
      { id: 'phone', type: 'wifi-client', ssid: 'ESP8266_AP', password: 'ap-secret-99' },
    ],
    stimuli: [
      { at: '600ms', device: 'phone', action: 'request', method: 'GET', path: '/status' },
    ],
  };

  const res = await runSketch({ tmpRoot, name: 'nodemcu_softap', code, fqbn: 'esp8266:esp8266:nodemcuv2', circuitObj, durationMs: 1400 });
  assert.equal(res.fault, undefined, `unexpected fault: ${JSON.stringify(res.fault)}`);
  assert.match(res.serial, /SOFTAP ok=1 ip=192\.168\.4\.1/);
  assert.equal(res.devices.phone.state.associated, true, `phone not associated: ${JSON.stringify(res.devices.phone)}`);
  assert.ok(res.devices.phone.state.lease?.ip, `phone got no DHCP lease: ${JSON.stringify(res.devices.phone)}`);
  assert.ok(
    res.devices.phone.state.requests.some((r) => r.status === 200 && r.body === 'AP_OK_8266'),
    `expected 200 AP_OK_8266 from SoftAP WebServer, got ${JSON.stringify(res.devices.phone.state.requests)}`,
  );
});

test('ESP-01S (generic 1MB): GPIO0/GPIO2 + TXD/RXD console echo + Wi-Fi STA HTTP', { skip: !enabled }, async () => {
  const code = `
#include <Arduino.h>
#include <ESP8266WiFi.h>

void setup() {
  Serial.begin(115200);
  pinMode(0, INPUT_PULLUP);
  pinMode(2, OUTPUT);
  digitalWrite(2, LOW); // ESP-01S blue LED ON (active-low)
  WiFi.mode(WIFI_STA);
  WiFi.begin("HomeAP", "home1234");
  unsigned long t0 = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - t0 < 800) delay(20);
  Serial.printf("ESP01S flash=%u g0=%d wifi=%d ip=%s\\n",
    ESP.getFlashChipSize(), digitalRead(0), (int)WiFi.status(), WiFi.localIP().toString().c_str());
}

void loop() {
  if (Serial.available()) {
    String line = Serial.readStringUntil('\\n');
    line.trim();
    if (line.length()) Serial.printf("ECHO:%s\\n", line.c_str());
  }
  delay(10);
}
`;

  const circuitObj = {
    devices: [
      { id: 'led', type: 'led', pins: { pin: 'GPIO2' }, activeLow: true },
      { id: 'btn', type: 'button', pins: { pin: 'GPIO0' }, to: 'gnd' },
      { id: 'ap', type: 'wifi-ap', ssid: 'HomeAP', password: 'home1234' },
    ],
    stimuli: [
      { at: '300ms', console: 'AT_PING\n' },
    ],
  };

  const res = await runSketch({ tmpRoot, name: 'esp01s_1m', code, fqbn: 'esp8266:esp8266:generic:eesz=1M64', circuitObj, durationMs: 900 });
  assert.equal(res.fault, undefined, `unexpected fault: ${JSON.stringify(res.fault)}`);
  assert.match(res.serial, /ESP01S flash=1048576 g0=1 wifi=3 ip=192\.168\.4\.2/);
  assert.match(res.serial, /ECHO:AT_PING/);
  assert.equal(res.devices.led.state.on, true, `expected ESP-01S GPIO2 LED on, got ${JSON.stringify(res.devices.led.state)}`);
});

test('ESP-01 ESP8285 (generic 1MB FlashMode=dout): DOUT image boot + GPIO0/GPIO2 I2C sensor', { skip: !enabled }, async () => {
  const code = `
#include <Arduino.h>
#include <Wire.h>

void setup() {
  Serial.begin(115200);
  Wire.begin(0, 2); // ESP-01 SDA=GPIO0, SCL=GPIO2
  Wire.beginTransmission(0x76);
  Wire.write(0xD0);
  uint8_t err = Wire.endTransmission(false);
  Wire.requestFrom((uint8_t)0x76, (uint8_t)1);
  uint8_t id = Wire.available() ? Wire.read() : 0;
  Serial.printf("ESP8285 flash=%u mode=%u i2c=%u id=%02X\\n",
    ESP.getFlashChipSize(), (unsigned)ESP.getFlashChipMode(), err, id);
}

void loop() { delay(50); }
`;

  const circuitObj = {
    devices: [
      { id: 'bmp', type: 'bmp280', pins: { sda: 'GPIO0', scl: 'GPIO2' }, address: '0x76' },
    ],
  };

  const res = await runSketch({
    tmpRoot,
    name: 'esp8285_dout',
    code,
    fqbn: 'esp8266:esp8266:generic:eesz=1M64,FlashMode=dout',
    profileOverride: { profile: 'esp8285', flashSize: 0x100000 },
    circuitObj,
    durationMs: 400,
  });
  assert.equal(res.fault, undefined, `unexpected fault: ${JSON.stringify(res.fault)}`);
  assert.match(res.serial, /ESP8285 flash=1048576 mode=3 i2c=0 id=58/);
});

test('D1 Mini (d1_mini): Serial + LED_BUILTIN(D4) + Wire I2C(D2/D1) + ADC(A0)', { skip: !enabled }, async () => {
  const code = `
#include <Arduino.h>
#include <Wire.h>

void setup() {
  Serial.begin(115200);
  pinMode(LED_BUILTIN, OUTPUT);
  digitalWrite(LED_BUILTIN, LOW);
  Wire.begin(); // defaults to D2(GPIO4)/D1(GPIO5)
  Wire.beginTransmission(0x76);
  Wire.write(0xD0);
  Wire.endTransmission(false);
  Wire.requestFrom((uint8_t)0x76, (uint8_t)1);
  uint8_t id = Wire.available() ? Wire.read() : 0;
  int raw = analogRead(A0);
  Serial.printf("D1MINI id=%02X adc=%d\\n", id, raw);
}

void loop() { delay(50); }
`;

  const circuitObj = {
    devices: [
      { id: 'led', type: 'led', pins: { pin: 'D4' }, activeLow: true },
      { id: 'bmp', type: 'bmp280', pins: { sda: 'D2', scl: 'D1' }, address: '0x76' },
      { id: 'adc', type: 'analog', pins: { pin: 'A0' }, volts: 1.65 },
    ],
  };

  const res = await runSketch({ tmpRoot, name: 'd1_mini', code, fqbn: 'esp8266:esp8266:d1_mini', circuitObj, durationMs: 400 });
  assert.equal(res.fault, undefined, `unexpected fault: ${JSON.stringify(res.fault)}`);
  assert.match(res.serial, /D1MINI id=58 adc=(51[0-4]|509)/);
  assert.equal(res.devices.led.state.on, true, `expected D1 Mini LED_BUILTIN on, got ${JSON.stringify(res.devices.led.state)}`);
});

test('NodeMCU (nodemcuv2): headless runEsp8266 without shim boots unmodified real .bin and records GPIO timeline', { skip: !enabled }, async () => {
  const sketchDir = path.join(tmpRoot, 'nodemcu_headless');
  const buildDir = path.join(tmpRoot, 'build-nodemcu_headless');
  await fs.mkdir(sketchDir, { recursive: true });
  await fs.writeFile(path.join(sketchDir, 'nodemcu_headless.ino'), `
#include <Arduino.h>
void setup() {
  Serial.begin(115200);
  pinMode(D4, OUTPUT);
  digitalWrite(D4, LOW);
  delay(20);
  digitalWrite(D4, HIGH);
  Serial.println("HEADLESS_OK_8266");
}
void loop() { delay(50); }
`);
  const ctx = await createContext({ quiet: true, env: process.env });
  const r = await build(ctx, { sketch: sketchDir, fqbn: 'esp8266:esp8266:nodemcuv2', buildDir });
  const binPath = r.artifacts.find((a) => a.name.endsWith('.bin'))?.path;
  assert.ok(binPath);
  const out = await runEsp8266({ ctx, flashImage: binPath, profile: 'esp12e', flashSize: 0x400000, durationMs: 300, seed: 123 });
  assert.equal(out.fault, undefined, `unexpected headless fault: ${JSON.stringify(out.fault)}`);
  assert.match(out.serial, /HEADLESS_OK_8266/);
  const d4Edges = out.pins.filter((p) => p.pin === 'GPIO2');
  assert.ok(d4Edges.some((p) => p.level === 0) && d4Edges.some((p) => p.level === 1), `expected GPIO2 low & high edges, got ${JSON.stringify(d4Edges)}`);
});
