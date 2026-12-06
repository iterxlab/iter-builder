/**
 * [INPUT]: 依赖 ./input/bmp388、./input/ens160、./input/lis3dh、./input/mpu6050、./described/ms5xxx 与 ./described/index。
 * [OUTPUT]: 对外提供 PHASE2_SPI_COMPANIONS（5 颗手写 I2C→SPI 伴生设备数组：bmp388-spi、ens160-spi、lis3dh-spi、mpu6500-spi、ms5611-spi）、各单设备具名导出与 spiSensor（type 'spi-sensor' 内联 SPI 设备）。
 * [POS]: sim/devices 的 Phase 2B 伴生 SPI 汇总出口；协调器只需在 src/sim/devices/index.mjs 展开 spiSensor 与 ...PHASE2_SPI_COMPANIONS 即可完成全部注册（nsht30、icm20948、icm20948-spi 已通过 DESCRIPTORS → MORE_DESCRIBED 自动注册）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spiSensor } from './described/engine.mjs';
import { ms5611Spi } from './described/ms5xxx.mjs';
import { bmp388Spi } from './input/bmp388.mjs';
import { ens160Spi } from './input/ens160.mjs';
import { lis3dhSpi } from './input/lis3dh.mjs';
import { mpu6500Spi } from './input/mpu6050.mjs';

export const PHASE2_SPI_COMPANIONS = [
  bmp388Spi,
  ens160Spi,
  lis3dhSpi,
  mpu6500Spi,
  ms5611Spi,
];

export {
  bmp388Spi,
  ens160Spi,
  lis3dhSpi,
  mpu6500Spi,
  ms5611Spi,
  spiSensor,
};
