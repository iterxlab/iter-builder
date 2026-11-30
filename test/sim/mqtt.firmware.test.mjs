/**
 * [INPUT]: 真实 PubSubClient 2.8.0 固件（sketches/esp_mqtt_iot）、simulate；ITERB_E2E=1 时使用已安装的 ESP32 工具链，首次联网安装库。
 * [OUTPUT]: ESP32-C3 上固件经虚拟局域网的 broker 完成 MQTT 3.1.1 往返的证据：按域名解析、用户名口令、遗嘱与保留消息、定时遥测、保活 PINGREQ、
 *           场景注入的命令驱动 GPIO5，注入断链后固件重新订阅并继续响应；口令不对时固件拿到 CONNACK 4。broker 在主机侧、与芯片无关，S3 的 Wi-Fi/TCP 路径由 firmware.test.mjs 的 S3 联网用例覆盖，不再换 S3 重跑。
 * [POS]: test/sim 的虚拟 MQTT broker 固件回归（npm run test:sim）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';
const sketch = fileURLToPath(new URL('sketches/esp_mqtt_iot', import.meta.url));
const lockedLibraries = ['PubSubClient@2.8.0'];
const ap = (users = { esp: 'esp-pass' }) => ({ id: 'net', type: 'wifi-ap', ssid: 'lab-net', password: 'secret-pass', mqtt: { users } });

/* 跟着固件进度注入：订阅成功后发 "on"，固件的遥测里 relay 变成 1 之后发 "off"；不写死联网要多久 */
async function relayRun(fqbn) {
  const control = {}; let output = ''; let step = 0;
  const script = [
    [/subscribed\r?\n/, { device: 'net', action: 'mqtt-publish', topic: 'lab/esp/cmd', payload: 'on', qos: 1 }],
    [/cmd=on\r?\n[\s\S]*"relay":1,"ms":\d+\}\r?\n/, { device: 'net', action: 'mqtt-publish', topic: 'lab/esp/cmd', payload: 'off' }],
  ];
  const r = await simulate(await createContext({ quiet: true }), {
    sketch, fqbn, lockedLibraries, duration: '14s', control,
    onSerial: (chunk) => {
      output += chunk;
      while (step < script.length && script[step][0].test(output)) control.send(script[step++][1]);
    },
    circuit: {
      devices: [ap()],
      expect: [
        { pin: 'GPIO5', path: 'level', from: 0, to: '14s', mode: 'ever', equals: 1 },
        { pin: 'GPIO5', path: 'level', equals: 0 },
        { device: 'net', path: 'mqtt.topics.lab/esp/telemetry.count', min: 4 },
        { device: 'net', path: 'mqtt.retained.lab/esp/relay.payload', equals: '0' },
        { device: 'net', path: 'mqtt.retained.lab/esp/status.payload', equals: 'online' },
      ],
    },
  });
  assert.equal(step, script.length, r.serial);
  return r;
}

function checkRelay(r) {
  assert.match(r.serial, /mqtt=connected/);
  assert.match(r.serial, /cmd=on[\s\S]*cmd=off/);
  for (const c of r.checks) assert.equal(c.ok, true, JSON.stringify(c));
  const net = r.devices.net.state;
  /* broker.emqx.io 经虚拟 DNS 解析到 broker 地址，连接由 broker 应答 */
  assert.deepEqual(net.dns.filter((d) => d.name === 'broker.emqx.io').map((d) => d.answer).slice(0, 1), [net.mqtt.address]);
  const mqttConns = net.connections.filter((c) => c.to === `${net.mqtt.address}:1883`);
  assert.ok(mqttConns.length >= 1 && mqttConns.every((c) => c.outcome === 'mqtt'), JSON.stringify(net.connections));
  assert.equal(mqttConns[0].name, 'broker.emqx.io');
  const m = net.mqtt;
  assert.deepEqual(m.connects.map((c) => [c.clientId, c.user, c.protocol, c.returnCode]), [['esp-relay-01', 'esp', 'mqtt-3.1.1', 0]]);
  assert.deepEqual(m.clients.map((c) => [c.clientId, c.connected, c.keepAlive, c.will]), [['esp-relay-01', true, 2, { topic: 'lab/esp/status', qos: 1, retain: true }]]);
  /* 保活 2 s：固件只发不收时 PubSubClient 按 lastInActivity 发 PINGREQ，broker 回 PINGRESP，连接一直不断（connects 只有一次） */
  assert.ok(m.clients[0].pings >= 2, JSON.stringify(m.clients[0]));
  assert.deepEqual(m.subscriptions, [{ clientId: 'esp-relay-01', filter: 'lab/esp/cmd', qos: 1 }]);
  /* 遥测：真实固件按 1 s 节拍发出、负载是它自己拼的 JSON，计数连续；命令之后回报的 relay 跟着变 */
  const telemetry = m.published.filter((p) => p.topic === 'lab/esp/telemetry');
  assert.deepEqual(telemetry.map((p) => JSON.parse(p.payload).n), telemetry.map((_, i) => i + 1));
  assert.ok(telemetry.every((p) => p.clientId === 'esp-relay-01' && p.qos === 0 && !p.retain));
  /* 节拍是固件自己的 millis()（负载里的 ms：发出那一刻的 millis）：相邻两条至少隔 1000 ms，主循环 delay(10) 只会让它晚一点；
     broker 收到的时刻是“发出 + 经 lwIP / Wi-Fi 到达”的时刻，这段时延逐条略有不同（微秒级），所以到达间隔不按 ≥ 1000 ms 判：它与固件自己的间隔之差不超过 millis() 的 1 ms 分辨率加上不到 1 ms 的到达时延差 */
  const firmwareGaps = telemetry.slice(1).map((p, i) => JSON.parse(p.payload).ms - JSON.parse(telemetry[i].payload).ms);
  assert.ok(firmwareGaps.every((ms) => ms >= 1000 && ms < 1100), JSON.stringify(firmwareGaps));
  const gaps = telemetry.slice(1).map((p, i) => (p.at - telemetry[i].at) / 1000);
  assert.ok(gaps.every((ms, i) => Math.abs(ms - firmwareGaps[i]) < 2), JSON.stringify({ gaps, firmwareGaps }));
  assert.ok(telemetry.some((p) => JSON.parse(p.payload).relay === 1), 'telemetry reflects the command');
  /* 命令：场景发布 → broker 交给固件（QoS 1 由 PubSubClient 回 PUBACK）→ 固件回报 relay 主题 */
  assert.deepEqual(m.delivered.map((d) => [d.topic, d.payload, d.qos, d.acked ?? null]), [['lab/esp/cmd', 'on', 1, true], ['lab/esp/cmd', 'off', 0, null]]);
  const relay = m.published.filter((p) => p.topic === 'lab/esp/relay').map((p) => [p.payload, p.retain]);
  assert.deepEqual(relay, [['1', true], ['0', true]]);
  const cmdAt = m.delivered[0].at; const reportAt = m.published.find((p) => p.topic === 'lab/esp/relay').at;
  assert.ok(reportAt > cmdAt, 'the firmware reacted after the command arrived');
  assert.deepEqual(m.violations, []);
  assert.deepEqual(m.dropped, { published: 0, delivered: 0, connects: 0, violations: 0, queued: 0 });
}

test('ESP32-C3: PubSubClient connects to the virtual broker by name, publishes telemetry, and a scenario command toggles GPIO5', { skip: !enabled }, async () => {
  checkRelay(await relayRun('esp32:esp32:esp32c3'));
});

test('ESP32-C3: a wrong broker password is refused with CONNACK 4 and the firmware sees it', { skip: !enabled }, async () => {
  const r = await simulate(await createContext({ quiet: true }), {
    sketch, fqbn: 'esp32:esp32:esp32c3', lockedLibraries, duration: '5s', until: 'fail state=4',
    circuit: { devices: [ap({ esp: 'other-pass' })] },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  const m = r.devices.net.state.mqtt;
  assert.deepEqual([m.connects[0].clientId, m.connects[0].returnCode, m.connects[0].accepted], ['esp-relay-01', 4, false]);
  assert.deepEqual(m.published, []);
});

test('ESP32-C3: PubSubClient reconnects after an injected broker reset and receives a command on the new socket', { skip: !enabled }, async () => {
  const r = await simulate(await createContext({ quiet: true }), {
    sketch, fqbn: 'esp32:esp32:esp32c3', lockedLibraries, duration: '12s',
    circuit: {
      devices: [ap()],
      stimuli: [
        { at: '4s', device: 'net', action: 'mqtt-disconnect', clientId: 'esp-relay-01' },
        { at: '8s', device: 'net', action: 'mqtt-publish', topic: 'lab/esp/cmd', payload: 'on', qos: 1 },
      ],
      expect: [{ pin: 'GPIO5', path: 'level', equals: 1 }],
    },
  });
  const m = r.devices.net.state.mqtt;
  assert.deepEqual(m.connects.map((entry) => [entry.clientId, entry.accepted]), [['esp-relay-01', true], ['esp-relay-01', true]], r.serial);
  assert.deepEqual(m.published.filter((p) => p.topic === 'lab/esp/status').map((p) => [p.via, p.payload]), [['client', 'online'], ['will', 'offline'], ['client', 'online']]);
  assert.deepEqual(m.delivered.map((p) => [p.topic, p.payload, p.acked]), [['lab/esp/cmd', 'on', true]]);
  assert.equal(m.retained['lab/esp/relay'].payload, '1');
  assert.equal(r.checks[0].ok, true, JSON.stringify(r.checks[0]));
});
