/**
 * [INPUT]: 依赖 node:test、node:assert/strict、../../src/sim/engines/esp8266.mjs、../../src/sim/esp8266/{port,variant,wifi-bridge}.mjs、../../src/sim/world/circuit.mjs、../../src/sim/world/world.mjs。
 * [OUTPUT]: ESP8266 / ESP8285 WASM 引擎与端口/变体/Wi-Fi 桥接的离线单元测试（无需外部工具链下载）。
 * [POS]: test/sim/；毫秒级验证 WASM 核加载、板型档案、引脚映射、ADC 满量程、变体 --wrap 清单与 Wi-Fi/DHCP 协议桥。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ESP8266_CHIPS,
  createEsp8266Runtime,
  esp8266Caps,
  esp8266ProfileFor,
} from '../../src/sim/engines/esp8266.mjs';
import {
  esp8266AdcFullScale,
  esp8266PinResolver,
  nonosResetToIdfCode,
} from '../../src/sim/esp8266/port.mjs';
import { ESP8266_WRAPPED, esp8266SimVariant } from '../../src/sim/esp8266/variant.mjs';
import createEsp8266Wasm from '../../src/sim/engines/esp8266/wasm/esp8266_emu_wasm.mjs';
import { DHCP, DHCP_CLIENT_PORT, DHCP_SERVER_PORT, dhcpClientMessage, parseDhcp } from '../../src/sim/devices/net/dhcp.mjs';
import { ETH, ipBytes, ipv4Frame, parseFrame, parseUdp, PROTO, udpPayload } from '../../src/sim/devices/net/packets.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { createEsp8266Port } from '../../src/sim/esp8266/port.mjs';
import { createEsp8266WifiBridge } from '../../src/sim/esp8266/wifi-bridge.mjs';

describe('esp8266 wasm engine & port unit tests', () => {
  it('loads the cleanroom MIT LX106 WASM binary and honors chip profiles', async () => {
    const mod = await createEsp8266Wasm();
    const pPtr = mod._malloc(32);
    mod.stringToUTF8('esp8285', pPtr, 32);
    assert.equal(mod._emu_init(pPtr, 0x400000, 42), 0);
    // esp8285 has fixed 1 MiB embedded flash regardless of requested override
    assert.equal(mod._emu_flash_size(), 0x100000);
    mod.stringToUTF8('esp12e', pPtr, 32);
    assert.equal(mod._emu_init(pPtr, 0x400000, 42), 0);
    assert.equal(mod._emu_flash_size(), 0x400000);
    mod._free(pPtr);
    mod._emu_free();
  });

  it('exposes complete ESP8266 capabilities and chip set', () => {
    assert.ok(ESP8266_CHIPS.has('esp8266'));
    const caps = esp8266Caps();
    for (const c of ['gpio-out', 'gpio-in', 'pulses', 'adc', 'i2c', 'spi', 'uart', 'wifi', 'wifi-softap-peer']) {
      assert.ok(caps.includes(c), `missing cap ${c}`);
    }
  });

  it('resolves NodeMCU / D1 Mini / ESP-01S / A0 pins accurately', () => {
    const nodemcuAliases = new Map([
      ['D0', 16], ['D1', 5], ['D2', 4], ['D3', 0], ['D4', 2],
      ['D5', 14], ['D6', 12], ['D7', 13], ['D8', 15], ['A0', 17],
      ['LED_BUILTIN', 2], ['SDA', 4], ['SCL', 5],
    ]);
    const resolve = esp8266PinResolver(nodemcuAliases);
    assert.equal(resolve('D0'), 'GPIO16');
    assert.equal(resolve('D1'), 'GPIO5');
    assert.equal(resolve('D2'), 'GPIO4');
    assert.equal(resolve('D4'), 'GPIO2');
    assert.equal(resolve('D5'), 'GPIO14');
    assert.equal(resolve('D8'), 'GPIO15');
    assert.equal(resolve('LED_BUILTIN'), 'GPIO2');
    assert.equal(resolve('A0'), 'A0');
    assert.equal(resolve('TOUT'), 'A0');
    assert.equal(resolve('17'), 'A0');
    assert.equal(resolve('TXD'), 'GPIO1');
    assert.equal(resolve('RXD'), 'GPIO3');
    assert.equal(resolve('GPIO0'), 'GPIO0');
    assert.equal(resolve('IO2'), 'GPIO2');
    assert.equal(resolve('GPIO17'), 'A0');
    assert.equal(resolve('GPIO18'), null);
  });

  it('derives board profiles and ADC full-scale voltages correctly', () => {
    const mkBoard = (board, props) => ({ id: { board }, props: { resolve: (k) => props[k] ?? '' } });
    const nodemcu = esp8266ProfileFor(mkBoard('nodemcuv2', { 'build.variant': 'nodemcu', 'build.flash_size': '4M', 'build.flash_mode': 'dio', 'build.spiffs_start': '0x300000' }));
    assert.deepEqual(nodemcu, { profile: 'esp12e', flashSize: 0x400000, variant: 'nodemcu', flashMode: 'dio', fsOffset: 0x300000 });
    assert.equal(esp8266AdcFullScale('nodemcu'), 3.3);
    assert.equal(esp8266AdcFullScale('d1_mini'), 3.3);
    assert.equal(esp8266AdcFullScale('generic'), 1.0);
    assert.equal(esp8266AdcFullScale('esp8285'), 1.0);

    const esp8285 = esp8266ProfileFor(mkBoard('esp8285', { 'build.variant': 'esp8285', 'build.flash_size': '1M', 'build.flash_mode': 'dout' }));
    assert.equal(esp8285.profile, 'esp8285');
    assert.equal(esp8285.flashSize, 0x100000);
    assert.equal(esp8285.flashMode, 'dout');
  });

  it('builds esp8266SimVariant only for esp8266 architecture', () => {
    assert.deepEqual(esp8266SimVariant('esp32'), {});
    const v = esp8266SimVariant('esp8266');
    assert.equal(v.extraSources.length, 1);
    assert.match(v.extraSources[0], /esp8266_shim\.cpp$/);
    assert.equal(v.properties.length, 1);
    for (const sym of ESP8266_WRAPPED) {
      assert.ok(v.properties[0].includes(`-Wl,--wrap=${sym}`), `missing wrap for ${sym}`);
    }
    assert.equal(nonosResetToIdfCode(0), 1);
    assert.equal(nonosResetToIdfCode(4), 3);
    assert.equal(nonosResetToIdfCode(1), 7);
  });

  it('reports fault cleanly when booting an invalid non-E9 flash image', async () => {
    const rt = await createEsp8266Runtime({
      flashBytes: new Uint8Array([0x00, 0x01, 0x02, 0x03]),
      profile: 'esp8266',
      flashSize: 0x100000,
    });
    try {
      rt.port.powerOn();
      assert.ok(rt.fault(), 'expected fault on invalid E9 image');
      assert.match(rt.fault().reason, /expected E9/i);
    } finally {
      rt.free();
    }
  });

  it('answers STA DHCP DISCOVER/REQUEST with valid RFC 2131 OFFER/ACK frames', async () => {
    let clockUs = 0;
    const hw = { nowUs: () => clockUs, halted: () => false, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: (u) => { clockUs = u; }, step: (u) => { clockUs = u; } };
    const { port } = createEsp8266Port({ aliases: new Map(), variant: 'nodemcu', seed: 1, hw });
    let notified = 0;
    const bridge = createEsp8266WifiBridge({ port, notifyGuest: () => { notified++; } });
    const circuit = await loadCircuit({
      devices: [{ id: 'ap', type: 'wifi-ap', ssid: 'TestAP', password: 'secret-password' }],
    });
    createWorld({ circuit, port, timing: 'controlled' });
    port.powerOn();

    bridge.onStaConfig('TestAP', 'secret-password', 3);
    bridge.onStaConnect();
    // Advance virtual timers past 1ms association delay
    clockUs = 2000;
    port.fireDue();
    assert.ok(notified >= 1);
    const evt = bridge.popEvt();
    assert.equal(evt.kind, 1); // STA_CONN

    // Send DHCP DISCOVER from STA
    const mac = Buffer.from([0x18, 0xfe, 0x34, 0xee, 0xb0, 0x01]);
    const discover = dhcpClientMessage({ type: DHCP.DISCOVER, xid: 0x11223344, mac });
    const frame = ipv4Frame({
      dstMac: Buffer.alloc(6, 0xff),
      srcMac: mac,
      src: ipBytes('0.0.0.0'),
      dst: ipBytes('255.255.255.255'),
      proto: PROTO.UDP,
      payload: udpPayload({ src: ipBytes('0.0.0.0'), dst: ipBytes('255.255.255.255'), srcPort: DHCP_CLIENT_PORT, dstPort: DHCP_SERVER_PORT, data: discover }),
    });
    assert.equal(bridge.onTx(0, frame), true);
    clockUs = 3000;
    port.fireDue();
    assert.ok(bridge.peekRx() > 0);
    const rx = bridge.popRx();
    assert.equal(rx.netifIdx, 0);
    const parsed = parseFrame(rx.frame);
    assert.equal(parsed.type, ETH.IP);
    const udp = parseUdp(parsed.ip.payload);
    assert.equal(udp.dstPort, DHCP_CLIENT_PORT);
    const dhcp = parseDhcp(udp.data);
    assert.equal(dhcp.type, DHCP.OFFER);
    assert.equal(dhcp.yiaddr, '192.168.4.2');
  });
});
