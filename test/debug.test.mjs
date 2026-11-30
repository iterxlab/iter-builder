/**
 * [INPUT]: 依赖 src/device/debug.mjs 的 debugProps/customConfig/openocdArgs，src/arduino/properties.mjs 的 PropertyMap。
 * [OUTPUT]: 真板调试配置语义的回归：debug.additional_config 芯片段并入 debug.*、cortex-debug 数组键展开、OpenOCD 参数形状。
 * [POS]: test 的调试测试；数据取自 esp32 3.3.11 platform.txt 的真实写法（与 arduino-cli debug -I 实测一致）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { PropertyMap } from '../src/arduino/properties.mjs';
import { customConfig, debugProps, openocdArgs } from '../src/device/debug.mjs';

test('debug.additional_config merges the chip section into debug.*; cortex-debug arrays keep their order', () => {
  const p = debugProps(new PropertyMap([
    ['build.mcu', 'esp32s3'], ['debug.additional_config', 'debug_config.{build.mcu}'],
    ['debug.cortex-debug.custom.request', 'attach'],
    ['debug_config.esp32s3.cortex-debug.custom.name', 'Arduino on ESP32-S3'],
    ['debug_config.esp32s3.cortex-debug.custom.overrideAttachCommands.1', 'monitor reset halt'],
    ['debug_config.esp32s3.cortex-debug.custom.overrideAttachCommands.0', 'set remote hardware-watchpoint-limit 2'],
    ['debug_config.esp32c3.cortex-debug.custom.name', 'Arduino on ESP32-C3'],
  ]));
  assert.deepEqual(customConfig(p), {
    request: 'attach', name: 'Arduino on ESP32-S3',
    overrideAttachCommands: ['set remote hardware-watchpoint-limit 2', 'monitor reset halt'],
  });
});

test('OpenOCD args: scripts dir, every script with -f, gdb port, no telnet/tcl listeners', () => {
  const info = { serverConfiguration: { scriptsDir: '/o/share/openocd/scripts/', scripts: ['board/esp32s3-builtin.cfg'] } };
  assert.deepEqual(openocdArgs(info, 3333), ['-s', '/o/share/openocd/scripts/', '-f', 'board/esp32s3-builtin.cfg', '-c', 'gdb_port 3333', '-c', 'telnet_port disabled', '-c', 'tcl_port disabled']);
});
