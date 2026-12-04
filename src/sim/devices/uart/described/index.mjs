/**
 * [INPUT]: 依赖 ../described-engine 的 describedUartDevice、uartSensor，以及本目录 4 份纯数据 UART 描述符。
 * [OUTPUT]: 对外提供 UART_DESCRIPTORS（type → 纯数据描述符）、modbusMeter、ndirGas、mmwaveRadar、dyPlayer、uartSensor 以及汇总数组 PHASE2_UART_DEVICES（供 devices/index.mjs 注册）。
 * [POS]: sim/devices/uart/described 的统一出口；新增声明式 UART 外设 = 新增一份纯数据描述符并在本文件登记。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { describedUartDevice, uartSensor } from '../described-engine.mjs';
import dyPlayerDescriptor from './dy-player.mjs';
import mmwaveRadarDescriptor from './mmwave-radar.mjs';
import modbusMeterDescriptor from './modbus-meter.mjs';
import ndirGasDescriptor from './ndir-gas.mjs';

export const UART_DESCRIPTORS = {
  'modbus-meter': modbusMeterDescriptor,
  'ndir-gas': ndirGasDescriptor,
  'mmwave-radar': mmwaveRadarDescriptor,
  'dy-player': dyPlayerDescriptor,
};

export const modbusMeter = describedUartDevice(modbusMeterDescriptor);
export const ndirGas = describedUartDevice(ndirGasDescriptor);
export const mmwaveRadar = describedUartDevice(mmwaveRadarDescriptor);
export const dyPlayer = describedUartDevice(dyPlayerDescriptor);

export { uartSensor };

export const PHASE2_UART_DEVICES = [
  uartSensor,
  modbusMeter,
  ndirGas,
  mmwaveRadar,
  dyPlayer,
];
