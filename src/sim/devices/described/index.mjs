/**
 * [INPUT]: 依赖 ./engine 的 describedDevice、describedSpiDevice、i2cSensor、spiSensor，以及本目录的描述文件。
 * [OUTPUT]: 对外提供 DESCRIPTORS（type → 内置描述文件）、sht3x、bh1750、tmp102（描述文件变成的设备定义）、MORE_DESCRIBED（其余内置描述文件设备的列表，声明了 spi 的另有 <type>-spi）
 *           与 i2cSensor、spiSensor（电路内联描述文件的通用 I2C / SPI 设备）。
 * [POS]: sim/devices/described 的出口；新增一颗“简单 I2C / SPI 寄存器传感器” = 新增一份描述文件并在 DESCRIPTORS 里登记一行（MORE_DESCRIBED 随之进入注册表）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { ads1015, ads1115 } from './ads1x15.mjs';
import adxl345Descriptor from './adxl345.mjs';
import bh1750Descriptor from './bh1750.mjs';
import { describedDevice, describedSpiDevice, i2cSensor, spiSensor } from './engine.mjs';
import hdc1080Descriptor from './hdc1080.mjs';
import ina3221Descriptor from './ina3221.mjs';
import sgp40Descriptor from './sgp40.mjs';
import { htu21d, sht2x } from './sht2x.mjs';
import sht3xDescriptor from './sht3x.mjs';
import sht4xDescriptor from './sht4x.mjs';
import tmp102Descriptor from './tmp102.mjs';
import pcf8574Descriptor from './pcf8574.mjs';
import mcp23017Descriptor from './mcp23017.mjs';
import pca9685Descriptor from './pca9685.mjs';
import mcp4725Descriptor from './mcp4725.mjs';
import max31865Descriptor from './max31865.mjs';
import mcp9808Descriptor from './mcp9808.mjs';
import shtc3Descriptor from './shtc3.mjs';
import { max17043, max17044 } from './max1704x.mjs';
import { ms5611, ms580301ba, ms580314ba, ms583702ba, ms583730ba } from './ms5xxx.mjs';
import { lsm6ds3, lsm6dso } from './lsm6ds.mjs';
import l3g4200dDescriptor from './l3g4200d.mjs';
import { mma8451, mma8452 } from './mma845x.mjs';
import veml7700Descriptor from './veml7700.mjs';
import { opt3001, opt3002 } from './opt300x.mjs';
import max31856Descriptor from './max31856.mjs';
import mcp9600Descriptor from './mcp9600.mjs';
import mpl3115a2Descriptor from './mpl3115a2.mjs';
import bmp580Descriptor from './bmp580.mjs';
import lps25hDescriptor from './lps25h.mjs';
import lps35hwDescriptor from './lps35hw.mjs';
import { xl9535, xl9555 } from './xl95x5.mjs';
import htu31dDescriptor from './htu31d.mjs';
import qmc5883pDescriptor from './qmc5883p.mjs';
import ak09911Descriptor from './ak09911.mjs';
import amg8833Descriptor from './amg88xx.mjs';
import bma400Descriptor from './bma400.mjs';
import itg3205Descriptor from './itg3205.mjs';
import icm20602Descriptor from './icm20602.mjs';
import adxl346Descriptor from './adxl346.mjs';
import { lsm303dlhcAccel, lsm303dlhcMag } from './lsm303dlhc.mjs';
import mt6816Descriptor from './mt6816.mjs';
import ad7793Descriptor from './ad7793.mjs';
import nsht30Descriptor from './nsht30.mjs';
import icm20948Descriptor from './icm20948.mjs';
import { gc2145 as gc2145Descriptor, ov2640 as ov2640Descriptor, ov3660 as ov3660Descriptor, ov5640 as ov5640Descriptor } from './ov-camera.mjs';

export const DESCRIPTORS = {
  sht3x: sht3xDescriptor, bh1750: bh1750Descriptor, tmp102: tmp102Descriptor,
  pcf8574: pcf8574Descriptor, mcp23017: mcp23017Descriptor, pca9685: pca9685Descriptor, mcp4725: mcp4725Descriptor,
  sht4x: sht4xDescriptor, sht2x, htu21d, hdc1080: hdc1080Descriptor, ads1115, ads1015, ina3221: ina3221Descriptor, adxl345: adxl345Descriptor, sgp40: sgp40Descriptor,
  max31865: max31865Descriptor,
  mcp9808: mcp9808Descriptor,
  shtc3: shtc3Descriptor,
  max17043, max17044,
  ms5611, 'ms5803-01ba': ms580301ba, 'ms5803-14ba': ms580314ba, 'ms5837-30ba': ms583730ba, 'ms5837-02ba': ms583702ba,
  lsm6ds3,
  lsm6dso,
  l3g4200d: l3g4200dDescriptor,
  mma8451, mma8452,
  veml7700: veml7700Descriptor,
  opt3001, opt3002,
  max31856: max31856Descriptor,
  mcp9600: mcp9600Descriptor,
  mpl3115a2: mpl3115a2Descriptor,
  bmp580: bmp580Descriptor,
  lps25h: lps25hDescriptor,
  lps35hw: lps35hwDescriptor,
  xl9535, xl9555,
  htu31d: htu31dDescriptor,
  qmc5883p: qmc5883pDescriptor,
  ak09911: ak09911Descriptor,
  amg8833: amg8833Descriptor,
  bma400: bma400Descriptor,
  itg3205: itg3205Descriptor,
  icm20602: icm20602Descriptor,
  adxl346: adxl346Descriptor,
  'lsm303dlhc-accel': lsm303dlhcAccel,
  'lsm303dlhc-mag': lsm303dlhcMag,
  mt6816: mt6816Descriptor,
  ad7793: ad7793Descriptor,
  nsht30: nsht30Descriptor,
  icm20948: icm20948Descriptor,
  ov2640: ov2640Descriptor,
  ov5640: ov5640Descriptor,
  ov3660: ov3660Descriptor,
  gc2145: gc2145Descriptor,
};
export const sht3x = describedDevice(sht3xDescriptor);
export const bh1750 = describedDevice(bh1750Descriptor);
export const tmp102 = describedDevice(tmp102Descriptor);
/* 注册表里按手写设备之后的顺序排列的其余描述文件设备；声明了 spi 的描述文件紧跟一个 <type>-spi 设备 */
export const MORE_DESCRIBED = Object.entries(DESCRIPTORS).filter(([type]) => !['sht3x', 'bh1750', 'tmp102'].includes(type))
  .flatMap(([, d]) => (!d.spi ? [describedDevice(d)] : d.address === undefined ? [describedSpiDevice(d)] : [describedDevice(d), describedSpiDevice(d)]));
export { i2cSensor, spiSensor };
