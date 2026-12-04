/**
 * [INPUT]: 依赖各设备定义（手写模型、./described 描述文件设备、./phase2-spi-companions、./display/phase2-displays、./input/touch、./net/{w5500,enc28j60,phase3-net}、./uart/described、./phase3-physical 与 ./phase3-ic-pack）。
 * [OUTPUT]: DEVICE_TYPES（260 种 type → 定义）、describeDevices({descriptor?, uartDescriptor?})（带语义版本的机器可读目录）、deviceSetParams（解析动作规格）。
 * [POS]: sim/devices 的注册表；设备增删只改这张表，世界层与 CLI 不感知具体类型。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { CLOCKS } from '../clocks.mjs';
import { audioAmp } from './audio/amp.mjs';
import { i2sAmp, i2sMic } from './audio/i2s.mjs';
import { speaker } from './audio/speaker.mjs';
import { MORE_DESCRIBED, bh1750, i2cSensor, sht3x, tmp102 } from './described/index.mjs';
import { PHASE2_SPI_COMPANIONS, spiSensor } from './phase2-spi-companions.mjs';
import { PHASE2_DISPLAYS } from './display/phase2-displays.mjs';
import { TOUCH_DEVICES } from './input/touch.mjs';
import { enc28j60 } from './net/enc28j60.mjs';
import { w5500 } from './net/w5500.mjs';
import { PHASE2_UART_DEVICES } from './uart/described/index.mjs';
import { PHASE3_PHYSICAL_DEVICES } from './phase3-physical.mjs';
import { PHASE3_NET_DEVICES } from './net/phase3-net.mjs';
import { PHASE3_IC_PACK_DEVICES } from './phase3-ic-pack.mjs';
import { ads1118 } from './described/ads1118.mjs';
import { ads1256 } from './described/ads1256.mjs';
import { adxl362 } from './described/adxl362.mjs';
import { bmp580Spi } from './described/bmp580.mjs';
import { ccs811 } from './described/ccs811.mjs';
import { l3g4200dSpi } from './described/l3g4200d.mjs';
import { lps25hSpi } from './described/lps25h.mjs';
import { max30100 } from './described/max30100.mjs';
import { gc9a01, ili9341, ili9488, st7735, st7735s, st7789 } from './display/dcs.mjs';
import { hd44780, hd44780I2c } from './display/hd44780.mjs';
import { ht1621b } from './display/ht1621b.mjs';
import { ili9486 } from './display/ili9486.mjs';
import { max7219 } from './display/max7219.mjs';
import { sh1106, sh1106Spi, ssd1306, ssd1306Spi, ssd1309, ssd1309Spi, ssd1315, ssd1315Spi } from './display/ssd1306.mjs';
import { ssd1680 } from './display/ssd1680.mjs';
import { tm1637 } from './display/tm1637.mjs';
import { tm1650 } from './display/tm1650.mjs';
import { aht } from './input/aht.mjs';
import { am2320 } from './input/am2320.mjs';
import { analog } from './input/analog.mjs';
import { as5600 } from './input/as5600.mjs';
import { at24cxx } from './input/at24cxx.mjs';
import { bme680, bme680Spi, bme688, bme688Spi } from './input/bme680.mjs';
import { bmp180 } from './input/bmp180.mjs';
import { bmp388 } from './input/bmp388.mjs';
import { bme280, bme280Spi, bmp280, bmp280Spi } from './input/bmx280.mjs';
import { button } from './input/button.mjs';
import { ds18b20 } from './input/ds18b20.mjs';
import { ds3231 } from './input/ds3231.mjs';
import { ens160 } from './input/ens160.mjs';
import { rotaryEncoder } from './input/encoder.mjs';
import { gnss } from './input/gnss.mjs';
import { hmc5883l } from './input/hmc5883l.mjs';
import { hx710a, hx710b, hx711 } from './input/hx711.mjs';
import { i2cMonitor, i2cRegs } from './input/i2c.mjs';
import { ina219, ina226, ina231 } from './input/ina2xx.mjs';
import { keypad } from './input/keypad.mjs';
import { lis3dh, sc7a20 } from './input/lis3dh.mjs';
import { lm75, lm75a, lm75b, tmp75, tmp275 } from './input/lm75.mjs';
import { max30102, max30105 } from './input/max30102.mjs';
import { max31855 } from './input/max31855.mjs';
import { max6675 } from './input/max6675.mjs';
import { irReceiver } from './input/ir-receiver.mjs';
import { rfReceiver } from './input/rf-receiver.mjs';
import { irTransmitter, rfTransmitter } from './output/ook.mjs';
import { ld2410 } from './input/ld2410.mjs';
import { ld2450 } from './input/ld2450.mjs';
import { mfrc522 } from './input/mfrc522.mjs';
import { paj7620 } from './input/paj7620.mjs';
import { pn532 } from './input/pn532.mjs';
import { jqDyPlayer } from './audio/aa-player.mjs';
import { dfplayerMini, yx5300 } from './audio/dfplayer.mjs';
import { syn6288 } from './audio/syn6288.mjs';
import { triggerPlayer } from './audio/trigger-player.mjs';
import { wm8960 } from './audio/wm8960.mjs';
import { mhz19 } from './input/mhz19.mjs';
import { winsenGas } from './input/winsen.mjs';
import { mpu6050, mpu6500, mpu9250, icm20689 } from './input/mpu6050.mjs';
import { mt6701, mt6701Ssi } from './input/mt6701.mjs';
import { pms3003, pms5003, pms5003st, pms7003 } from './input/pmsx003.mjs';
import { qmc5883l } from './input/qmc5883l.mjs';
import { ds1307 } from './input/rtc.mjs';
import { scd30 } from './input/scd30.mjs';
import { scd40, scd41 } from './input/scd4x.mjs';
import { sdCard } from './input/sd-card.mjs';
import { spiMonitor } from './input/spi.mjs';
import { busGate } from './output/bus-gate.mjs';
import { digitalSensor, pir, touchKey } from './input/digital-sensor.mjs';
import { dht, hcsr04 } from './input/sensors.mjs';
import { sgp30 } from './input/sgp30.mjs';
import { tcs3200 } from './input/tcs3200.mjs';
import { tcs34725 } from './input/tcs34725.mjs';
import { tsl2561 } from './input/tsl2561.mjs';
import { ap3216c } from './input/ap3216c.mjs';
import { apds9900, apds9930 } from './input/apds99x0.mjs';
import { tsl2591 } from './input/tsl2591.mjs';
import { uartPeer } from './input/uart-peer.mjs';
import { vc0706 } from './input/vc0706.mjs';
import { vl53l0x } from './input/vl53l0x.mjs';
import { vl53l1x } from './input/vl53l1x.mjs';
import { vl6180x } from './input/vl6180x.mjs';
import { w25qxx } from './input/w25qxx.mjs';
import { atModem } from './uart/at-modem.mjs';
import { espAt } from './uart/esp-at.mjs';
import { serialHmi } from './uart/serial-hmi.mjs';
import { rs232, rs485 } from './uart/transceiver.mjs';
import { fingerprint } from './uart/fingerprint.mjs';
import { uartBridge } from './uart/uart-bridge.mjs';
import { uartEvent } from './uart/uart-event.mjs';
import { bleCentral } from './net/ble.mjs';
import { blePeripheral } from './net/ble-peripheral.mjs';
import { mcp2515 } from './net/mcp2515.mjs';
import { nrf24l01 } from './net/nrf24l01.mjs';
import { wifiAp } from './net/wifi.mjs';
import { wifiClient } from './net/wifi-client.mjs';
import { ad9833 } from './output/ad9833.mjs';
import { buffer } from './output/buffer.mjs';
import { dcMotor } from './output/dc-motor.mjs';
import { hc595 } from './output/hc595.mjs';
import { led, servo } from './output/led.mjs';
import { lowSideSwitch } from './output/low-side-switch.mjs';
import { hBridge } from './output/motor.mjs';
import { stepperDriver } from './output/stepper.mjs';
import { switchActuator } from './output/switch-actuator.mjs';
import { timingRelay } from './output/timing-relay.mjs';
import { uln2003Stepper } from './output/uln2003.mjs';
import { ws2812 } from './output/ws2812.mjs';

const ALL = [
  button, analog, digitalSensor, touchKey, pir, keypad, rotaryEncoder, ...TOUCH_DEVICES, dht, hcsr04, hx711, hx710a, hx710b, tcs3200, tcs34725, tsl2561, ap3216c, apds9900, apds9930, as5600, at24cxx, mt6701, mt6701Ssi, i2cRegs, i2cMonitor, spiMonitor, i2cSensor, spiSensor,
  sht3x, aht, am2320, ds18b20, lm75, lm75a, lm75b, tmp75, tmp275, tmp102, bmp180, bmp388, bmp280, bme280, bmp280Spi, bme280Spi, bme680, bme680Spi, bme688, bme688Spi, bmp580Spi, lps25hSpi,
  scd30, scd40, scd41, sgp30, ens160, ccs811, bh1750, tsl2591, vl53l0x, vl53l1x, vl6180x, ina219, ina226, ina231, ds1307, ds3231, max30100, max30102, max30105,
  lis3dh, sc7a20, mpu6050, mpu6500, mpu9250, icm20689, adxl362, l3g4200dSpi, hmc5883l, qmc5883l,
  ...MORE_DESCRIBED,
  ...PHASE2_SPI_COMPANIONS,
  ads1118, ads1256, vc0706, gnss, mhz19, winsenGas, pms5003, pms7003, pms3003, pms5003st, ld2410, ld2450, irReceiver, rfReceiver, uartPeer, mfrc522, pn532, paj7620, max6675, max31855, w25qxx, sdCard,
  led, servo, ws2812, hc595, buffer, busGate, hBridge, dcMotor, lowSideSwitch, stepperDriver, uln2003Stepper, switchActuator, timingRelay, rfTransmitter, irTransmitter, ad9833,
  ssd1306, ssd1306Spi, ssd1315, ssd1315Spi, ssd1309, ssd1309Spi, sh1106, sh1106Spi, st7789, ili9341, st7735, st7735s, gc9a01, ili9486, ili9488, max7219, tm1637, tm1650, ssd1680, hd44780, hd44780I2c, ht1621b,
  ...PHASE2_DISPLAYS,
  speaker, i2sAmp, i2sMic, audioAmp, wm8960, dfplayerMini, yx5300, jqDyPlayer, triggerPlayer, syn6288,
  wifiAp, wifiClient, bleCentral, blePeripheral, mcp2515, nrf24l01, w5500, enc28j60,
  atModem, espAt, serialHmi, rs485, rs232, uartBridge, uartEvent, fingerprint, ...PHASE2_UART_DEVICES,
  ...PHASE3_PHYSICAL_DEVICES, ...PHASE3_NET_DEVICES, ...PHASE3_IC_PACK_DEVICES,
];

/* 动作参数合同：set 由 setParams 校验，其余每个动作必须在 validate 里声明参数校验（不读参数的写 noArgs），
   否则坏参数会一路进到设备模型里才出错；缺声明是定义错误，加载即失败 */
for (const d of ALL) {
  for (const action of d.actions ?? []) {
    if (action !== 'set' && typeof d.validate?.[action] !== 'function') throw new Error(`device type ${d.type}: action "${action}" declares no argument check (validate.${action}; use noArgs from define.mjs when it reads none)`);
  }
  for (const action of Object.keys(d.files ?? {})) {
    if (!(d.actions ?? []).includes(action)) throw new Error(`device type ${d.type}: files names action "${action}" that the device does not declare`);
  }
}

export const DEVICE_TYPES = new Map(ALL.map((d) => [d.type, d]));

const describeParam = (spec) => ({
  ...(spec.required ? { required: true } : { default: spec.default }),
  ...(spec.hint ? { hint: spec.hint } : {}),
  ...(spec.unit ? { unit: spec.unit } : {}),
  ...(spec.rangeBy ? { rangeBy: spec.rangeBy } : {}),
});
const describeSet = ([name, { parse, check, hint, required, default: initial, ...metadata }]) => ({
  name,
  ...metadata,
  ...(initial !== undefined ? { default: initial } : {}),
  ...(required ? { required: true } : {}),
});

export const deviceSetParams = (definition, params) =>
  (typeof definition.setParams === 'function' ? definition.setParams(params) : definition.setParams) ?? {};

const BUS_CAPABILITIES = new Set(['i2c', 'spi', 'i2s', 'uart']);
const timing = Object.fromEntries(Object.entries(CLOCKS).map(([engine, clock]) => [engine, clock.controlled ? 'controlled' : 'wall']));

function describeActionArgs(definition) {
  const entries = Object.entries(definition.validate ?? {})
    .filter(([, validate]) => validate.argumentSchema)
    .map(([action, validate]) => [action, validate.argumentSchema]);
  return entries.length ? { actionArgs: Object.fromEntries(entries) } : {};
}

export const describeDevices = (options) => structuredClone(ALL.map((d) => ({
  schema: 'iterb.device-description/1',
  type: d.type,
  chips: d.chips ?? [],
  ...(d.chipsBy ? { chipsBy: d.chipsBy } : {}),
  needs: d.needs,
  buses: d.needs.filter((need) => BUS_CAPABILITIES.has(need)),
  pins: d.pins,
  optionalPins: d.optionalPins ?? [],
  actions: d.actions ?? [],
  ...describeActionArgs(d),
  levelCeiling: d.level ?? 'device',
  ...(d.level ? { level: d.level } : {}),
  ...(d.variants ? { variants: d.variants } : {}),
  timing,
  ...(d.events ? { events: d.events } : {}),
  observations: typeof d.observations === 'function' ? d.observations(options) : d.observations ?? [],
  setParams: Object.entries(deviceSetParams(d, options)).map(describeSet),
  ...(d.setParamsFrom ? { setParamsFrom: d.setParamsFrom } : {}),
  params: Object.fromEntries(Object.entries(d.params ?? {}).map(([k, v]) => [k, describeParam(v)])),
})));
