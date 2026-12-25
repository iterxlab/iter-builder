/**
 * [INPUT]: 依赖 ../clocks 的 CLOCKS、设备定义及串口和传感器描述。
 * [OUTPUT]: DEVICE_TYPES（设备 type → 定义的按需懒加载 Map）、describeDevices({descriptor?, uartDescriptor?})（带语义版本的机器可读目录）、deviceSetParams（解析动作规格）。
 * [POS]: sim/devices 的注册表；按 type 查件（loadCircuit / createWorld）只加载电路实际用到的设备模块；全量枚举（describeDevices / simCapabilities）按固定顺序补齐并校验所有设备。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createRequire } from 'node:module';
import { CLOCKS } from '../clocks.mjs';

const req = createRequire(import.meta.url);

/** [moduleSpecifier, exportNames, deviceTypes] — 按需加载单个设备模块，避免电路仿真时一口气解析所有设备文件。 */
const DEVICE_MODULES = [
  ["./audio/amp.mjs", ["audioAmp"], ["audio-amp"]],
  ["./audio/i2s.mjs", ["i2sAmp","i2sMic"], ["i2s-amp","i2s-mic"]],
  ["./audio/speaker.mjs", ["speaker"], ["speaker"]],
  ["./described/engine.mjs", ["i2cSensor","spiSensor"], ["i2c-sensor","spi-sensor"]],
  ["./described/ms5xxx.mjs", ["ms5611Spi","ms5803_01baSpi","ms5803_14baSpi"], ["ms5611-spi","ms5803-01ba-spi","ms5803-14ba-spi"]],
  ["./display/ili9225.mjs", ["ili9225"], ["ili9225"]],
  ["./display/oled-ext.mjs", ["OLED_EXT_DEVICES"], ["ssd1327","ssd1327-spi","ssd1331","ssd1322","ch1115","ch1115-spi"]],
  ["./display/epaper-ext.mjs", ["EPAPER_EXT_DEVICES"], ["uc8151","jd79667"]],
  ["./display/mono-lcd.mjs", ["MONO_LCD_DEVICES"], ["st7920","uc1701"]],
  ["./input/touch.mjs", ["TOUCH_DEVICES"], ["xpt2046","ft6236","gt911"]],
  ["./input/cst816.mjs", ["cst816d"], ["cst816d"]],
  ["./net/enc28j60.mjs", ["enc28j60"], ["enc28j60"]],
  ["./net/w5500.mjs", ["w5500"], ["w5500"]],
  ["./uart/described-engine.mjs", ["uartSensor"], ["uart-sensor"]],
  ["./output/opto-coupler.mjs", ["optoCoupler"], ["opto-coupler"]],
  ["./input/analog-conditioner.mjs", ["analogConditioner"], ["analog-conditioner"]],
  ["./net/can-transceiver.mjs", ["canTransceiver"], ["can-transceiver"]],
  ["./net/sx127x.mjs", ["sx127x"], ["sx127x"]],
  ["./input/tca9548a.mjs", ["tca9548a"], ["tca9548a"]],
  ["./input/hc165.mjs", ["hc165"], ["hc165"]],
  ["./input/mcp3008.mjs", ["mcp3008"], ["mcp3008"]],
  ["./input/pcf8591.mjs", ["pcf8591"], ["pcf8591"]],
  ["./input/hlw8012.mjs", ["hlw8012"], ["hlw8012"]],
  ["./display/ht16k33.mjs", ["ht16k33"], ["ht16k33"]],
  ["./described/ads1118.mjs", ["ads1118"], ["ads1118"]],
  ["./described/ads1256.mjs", ["ads1256"], ["ads1256"]],
  ["./described/adxl362.mjs", ["adxl362"], ["adxl362"]],
  ["./described/bmp580.mjs", ["bmp580Spi"], ["bmp580-spi"]],
  ["./described/ccs811.mjs", ["ccs811"], ["ccs811"]],
  ["./described/l3g4200d.mjs", ["l3g4200dSpi"], ["l3g4200d-spi"]],
  ["./described/lps25h.mjs", ["lps25hSpi"], ["lps25h-spi"]],
  ["./described/max30100.mjs", ["max30100"], ["max30100"]],
  ["./display/dcs.mjs", ["gc9a01","ili9341","ili9488","st7735","st7735s","st7789","st7796s"], ["gc9a01","ili9341","ili9488","st7735","st7735s","st7789","st7796s"]],
  ["./display/hd44780.mjs", ["hd44780","hd44780I2c"], ["hd44780","hd44780-i2c"]],
  ["./display/ht1621b.mjs", ["ht1621b"], ["ht1621b"]],
  ["./display/ili9486.mjs", ["ili9486"], ["ili9486"]],
  ["./display/max7219.mjs", ["max7219"], ["max7219"]],
  ["./display/ssd1306.mjs", ["sh1106","sh1106Spi","ssd1306","ssd1306Spi","ssd1309","ssd1309Spi","ssd1312","ssd1312Spi","ssd1315","ssd1315Spi"], ["sh1106","sh1106-spi","ssd1306","ssd1306-spi","ssd1309","ssd1309-spi","ssd1312","ssd1312-spi","ssd1315","ssd1315-spi"]],
  ["./display/ssd1680.mjs", ["ssd1680"], ["ssd1680"]],
  ["./display/tm1637.mjs", ["tm1637"], ["tm1637"]],
  ["./display/tm1650.mjs", ["tm1650"], ["tm1650"]],
  ["./input/acs712.mjs", ["acs712"], ["acs712"]],
  ["./input/aht.mjs", ["aht"], ["aht"]],
  ["./input/am2320.mjs", ["am2320"], ["am2320"]],
  ["./input/analog.mjs", ["analog"], ["analog"]],
  ["./input/as5600.mjs", ["as5600"], ["as5600"]],
  ["./input/at24cxx.mjs", ["at24cxx"], ["at24cxx"]],
  ["./input/bme680.mjs", ["bme680","bme680Spi","bme688","bme688Spi"], ["bme680","bme680-spi","bme688","bme688-spi"]],
  ["./input/bmp180.mjs", ["bmp180"], ["bmp180"]],
  ["./input/bmp388.mjs", ["bmp388","bmp388Spi"], ["bmp388","bmp388-spi"]],
  ["./input/bmx280.mjs", ["bme280","bme280Spi","bmp280","bmp280Spi"], ["bme280","bme280-spi","bmp280","bmp280-spi"]],
  ["./input/button.mjs", ["button"], ["button"]],
  ["./input/ds18b20.mjs", ["ds18b20"], ["ds18b20"]],
  ["./input/ds3231.mjs", ["ds3231"], ["ds3231"]],
  ["./input/ens160.mjs", ["ens160","ens160Spi"], ["ens160","ens160-spi"]],
  ["./input/encoder.mjs", ["rotaryEncoder"], ["rotary-encoder"]],
  ["./input/pmw3901.mjs", ["pmw3901"], ["pmw3901"]],
  ["./input/tf-luna.mjs", ["tfLuna"], ["tf-luna"]],
  ["./input/ir-tracker.mjs", ["irTrackerAnalog"], ["ir-tracker-analog"]],
  ["./input/quadrature-encoder.mjs", ["quadratureEncoder"], ["quadrature-encoder"]],
  ["./input/gnss.mjs", ["gnss"], ["gnss"]],
  ["./input/hmc5883l.mjs", ["hmc5883l"], ["hmc5883l"]],
  ["./input/hx711.mjs", ["hx710a","hx710b","hx711"], ["hx710a","hx710b","hx711"]],
  ["./input/i2c.mjs", ["i2cMonitor","i2cRegs"], ["i2c-monitor","i2c-regs"]],
  ["./input/ina2xx.mjs", ["ina219","ina226","ina231"], ["ina219","ina226","ina231"]],
  ["./input/keypad.mjs", ["keypad"], ["keypad"]],
  ["./input/lis3dh.mjs", ["lis3dh","sc7a20","lis3dhSpi"], ["lis3dh","sc7a20","lis3dh-spi"]],
  ["./input/lm75.mjs", ["lm75","lm75a","lm75b","tmp75","tmp275"], ["lm75","lm75a","lm75b","tmp75","tmp275"]],
  ["./input/max30102.mjs", ["max30102","max30105"], ["max30102","max30105"]],
  ["./input/max31855.mjs", ["max31855"], ["max31855"]],
  ["./input/max6675.mjs", ["max6675"], ["max6675"]],
  ["./input/ir-receiver.mjs", ["irReceiver"], ["ir-receiver"]],
  ["./input/rf-receiver.mjs", ["rfReceiver"], ["rf-receiver"]],
  ["./output/ook.mjs", ["irTransmitter","rfTransmitter"], ["ir-transmitter","rf-transmitter"]],
  ["./input/ld2410.mjs", ["ld2410"], ["ld2410"]],
  ["./input/ld2450.mjs", ["ld2450"], ["ld2450"]],
  ["./input/mfrc522.mjs", ["mfrc522"], ["mfrc522"]],
  ["./input/paj7620.mjs", ["paj7620"], ["paj7620"]],
  ["./input/pn532.mjs", ["pn532"], ["pn532"]],
  ["./audio/aa-player.mjs", ["jqDyPlayer"], ["jq-dy-player"]],
  ["./audio/dfplayer.mjs", ["dfplayerMini","yx5300"], ["dfplayer-mini","yx5300"]],
  ["./audio/syn6288.mjs", ["syn6288"], ["syn6288"]],
  ["./audio/trigger-player.mjs", ["triggerPlayer"], ["trigger-player"]],
  ["./audio/wm8960.mjs", ["wm8960"], ["wm8960"]],
  ["./input/mhz19.mjs", ["mhz19"], ["mhz19"]],
  ["./input/winsen.mjs", ["winsenGas"], ["winsen-gas"]],
  ["./input/mpu6050.mjs", ["mpu6050","mpu6500","mpu9250","icm20689","mpu6500Spi"], ["mpu6050","mpu6500","mpu9250","icm20689","mpu6500-spi"]],
  ["./input/mt6701.mjs", ["mt6701","mt6701Ssi"], ["mt6701","mt6701-ssi"]],
  ["./input/pmsx003.mjs", ["pms3003","pms5003","pms5003st","pms7003"], ["pms3003","pms5003","pms5003st","pms7003"]],
  ["./input/qmc5883l.mjs", ["qmc5883l"], ["qmc5883l"]],
  ["./input/rtc.mjs", ["ds1307"], ["ds1307"]],
  ["./input/scd30.mjs", ["scd30"], ["scd30"]],
  ["./input/scd4x.mjs", ["scd40","scd41"], ["scd40","scd41"]],
  ["./input/sd-card.mjs", ["sdCard"], ["sd-card"]],
  ["./input/spi.mjs", ["spiMonitor"], ["spi-monitor"]],
  ["./output/bus-gate.mjs", ["busGate"], ["bus-gate"]],
  ["./input/digital-sensor.mjs", ["digitalSensor","pir","touchKey"], ["digital-sensor","pir","touch-key"]],
  ["./input/sensors.mjs", ["dht","hcsr04"], ["dht","hcsr04"]],
  ["./input/rcwl9610.mjs", ["hcsr04Uart","hcsr04I2c"], ["hcsr04-uart","hcsr04-i2c"]],
  ["./input/sgp30.mjs", ["sgp30"], ["sgp30"]],
  ["./input/tcs3200.mjs", ["tcs3200"], ["tcs3200"]],
  ["./input/tcs34725.mjs", ["tcs34725"], ["tcs34725"]],
  ["./input/tsl2561.mjs", ["tsl2561"], ["tsl2561"]],
  ["./input/ap3216c.mjs", ["ap3216c"], ["ap3216c"]],
  ["./input/apds99x0.mjs", ["apds9900","apds9930"], ["apds9900","apds9930"]],
  ["./input/tsl2591.mjs", ["tsl2591"], ["tsl2591"]],
  ["./input/uart-peer.mjs", ["uartPeer"], ["uart-peer"]],
  ["./input/vc0706.mjs", ["vc0706"], ["vc0706"]],
  ["./input/vl53l0x.mjs", ["vl53l0x"], ["vl53l0x"]],
  ["./input/vl53l1x.mjs", ["vl53l1x"], ["vl53l1x"]],
  ["./input/vl6180x.mjs", ["vl6180x"], ["vl6180x"]],
  ["./input/w25qxx.mjs", ["w25qxx"], ["w25qxx"]],
  ["./uart/at-modem.mjs", ["atModem"], ["at-modem"]],
  ["./uart/esp-at.mjs", ["espAt"], ["esp-at"]],
  ["./uart/serial-hmi.mjs", ["serialHmi"], ["serial-hmi"]],
  ["./uart/transceiver.mjs", ["rs232","rs485"], ["rs232","rs485"]],
  ["./uart/fingerprint.mjs", ["fingerprint"], ["fingerprint"]],
  ["./uart/uart-bridge.mjs", ["uartBridge"], ["uart-bridge"]],
  ["./uart/uart-event.mjs", ["uartEvent"], ["uart-event"]],
  ["./net/ble.mjs", ["bleCentral"], ["ble-central"]],
  ["./net/ble-peripheral.mjs", ["blePeripheral"], ["ble-peripheral"]],
  ["./net/mcp2515.mjs", ["mcp2515"], ["mcp2515"]],
  ["./net/nrf24l01.mjs", ["nrf24l01"], ["nrf24l01"]],
  ["./net/wifi.mjs", ["wifiAp"], ["wifi-ap"]],
  ["./net/wifi-client.mjs", ["wifiClient"], ["wifi-client"]],
  ["./output/ad9833.mjs", ["ad9833"], ["ad9833"]],
  ["./output/buffer.mjs", ["buffer"], ["buffer"]],
  ["./output/dc-motor.mjs", ["dcMotor"], ["dc-motor"]],
  ["./output/hc595.mjs", ["hc595"], ["74hc595"]],
  ["./output/led.mjs", ["led","servo"], ["led","servo"]],
  ["./output/low-side-switch.mjs", ["lowSideSwitch"], ["low-side-switch"]],
  ["./output/motor.mjs", ["hBridge"], ["h-bridge"]],
  ["./output/stepper.mjs", ["stepperDriver"], ["stepper-driver"]],
  ["./output/switch-actuator.mjs", ["switchActuator"], ["switch-actuator"]],
  ["./output/timing-relay.mjs", ["timingRelay"], ["timing-relay"]],
  ["./output/uln2003.mjs", ["uln2003Stepper"], ["uln2003-stepper"]],
  ["./output/ws2812.mjs", ["ws2812"], ["ws2812"]],
  ["./phase5-cp3-descriptors.mjs", ["PHASE5_CP3_DEVICES"], ["mlx90614","sgp41","bmi160","qmi8658","pcf8575","pcf8563","sd3078","mcp3421","ads1110","bma250e","sths34pf80","tsl2584","rm3100","si5351","sc7a20h","bmi160-spi","qmi8658-spi","rm3100-spi","mt6826s","mt6835","sc7a20h-spi","tpl0501"]],
  ["./output/manual-dc-driver.mjs", ["manualDcDriver","manualDcReverser"], ["manual-dc-driver","manual-dc-reverser"]],
  ["./display/i80.mjs", ["i80"], ["i80"]],
  ["./output/contact-relay.mjs", ["contactRelay","limitRelay","keyLatchRelay"], ["contact-relay","limit-relay","key-latch-relay"]],
  ["./audio/audio-line.mjs", ["audioLine"], ["audio-line"]],
  ["./uart/hu-servo.mjs", ["huServo"], ["hu-servo"]],
  ["./display/segment-scan.mjs", ["tm1638","hc164Display","parallelSegment"], ["tm1638","hc164-display","parallel-segment"]],
  ["./uart/ydlidar.mjs", ["ydlidar"], ["ydlidar"]],
  ["./uart/serial-servo-board.mjs", ["serialServoBoard"], ["serial-servo-board"]],
  ["./uart/bus-servo.mjs", ["busServo"], ["bus-servo"]],
  ["./display/sh1107.mjs", ["sh1107","sh1107Spi"], ["sh1107","sh1107-spi"]],
  ["./uart/ascii-probe.mjs", ["asciiProbe"], ["ascii-probe"]],
  ["./output/relay-control.mjs", ["serialContactBank","powerTimerRelay"], ["serial-contact-bank","power-timer-relay"]],
  ["./output/linear-actuator.mjs", ["linearActuator"], ["linear-actuator"]],
  ["./output/bldc-3pwm.mjs", ["bldc3pwm"], ["bldc-3pwm"]],
  ["./output/bldc-hall-driver.mjs", ["bldcHallDriver"], ["bldc-hall-driver"]],
  ["./output/pwm-esc.mjs", ["pwmEsc"], ["pwm-esc"]],
  ["./output/pwm-fan.mjs", ["pwmFan"], ["pwm-fan"]],
  ["./output/servo-tester.mjs", ["servoTester"], ["servo-tester"]],
  ["./output/panel-voltmeter.mjs", ["panelVoltmeter"], ["panel-voltmeter"]],
  ["./described/ov-camera.mjs", ["ov2640Camera","ov5640Camera","ov3660Camera","gc2145Camera"], ["ov2640","ov5640","ov3660","gc2145"]],
];

/** [moduleSpecifier, exportName, deviceTypes] — 单个内置描述文件按需编译，避免查一颗传感器一口气加载全部 44 份描述文件。 */
const DESCRIBED_MODULES = [
  ["./described/sht3x.mjs", "default", ["sht3x"]],
  ["./described/bh1750.mjs", "default", ["bh1750"]],
  ["./described/tmp102.mjs", "default", ["tmp102"]],
  ["./described/pcf8574.mjs", "default", ["pcf8574"]],
  ["./described/mcp23017.mjs", "default", ["mcp23017"]],
  ["./described/pca9685.mjs", "default", ["pca9685"]],
  ["./described/mcp4725.mjs", "default", ["mcp4725"]],
  ["./described/sht4x.mjs", "default", ["sht4x"]],
  ["./described/sht2x.mjs", "sht2x", ["sht2x"]],
  ["./described/sht2x.mjs", "htu21d", ["htu21d"]],
  ["./described/hdc1080.mjs", "default", ["hdc1080"]],
  ["./described/ads1x15.mjs", "ads1115", ["ads1115"]],
  ["./described/ads1x15.mjs", "ads1015", ["ads1015"]],
  ["./described/ina3221.mjs", "default", ["ina3221"]],
  ["./described/adxl345.mjs", "default", ["adxl345", "adxl345-spi"]],
  ["./described/sgp40.mjs", "default", ["sgp40"]],
  ["./described/max31865.mjs", "default", ["max31865"]],
  ["./described/mcp9808.mjs", "default", ["mcp9808"]],
  ["./described/shtc3.mjs", "default", ["shtc3"]],
  ["./described/max1704x.mjs", "max17043", ["max17043"]],
  ["./described/max1704x.mjs", "max17044", ["max17044"]],
  ["./described/ms5xxx.mjs", "ms5611", ["ms5611"]],
  ["./described/ms5xxx.mjs", "ms580301ba", ["ms5803-01ba"]],
  ["./described/ms5xxx.mjs", "ms580314ba", ["ms5803-14ba"]],
  ["./described/ms5xxx.mjs", "ms583730ba", ["ms5837-30ba"]],
  ["./described/ms5xxx.mjs", "ms583702ba", ["ms5837-02ba"]],
  ["./described/lsm6ds.mjs", "lsm6ds3", ["lsm6ds3", "lsm6ds3-spi"]],
  ["./described/lsm6ds.mjs", "lsm6dso", ["lsm6dso", "lsm6dso-spi"]],
  ["./described/l3g4200d.mjs", "default", ["l3g4200d"]],
  ["./described/mma845x.mjs", "mma8451", ["mma8451"]],
  ["./described/mma845x.mjs", "mma8452", ["mma8452"]],
  ["./described/veml7700.mjs", "default", ["veml7700"]],
  ["./described/opt300x.mjs", "opt3001", ["opt3001"]],
  ["./described/opt300x.mjs", "opt3002", ["opt3002"]],
  ["./described/max31856.mjs", "default", ["max31856"]],
  ["./described/mcp9600.mjs", "default", ["mcp9600"]],
  ["./described/mpl3115a2.mjs", "default", ["mpl3115a2"]],
  ["./described/bmp580.mjs", "default", ["bmp580"]],
  ["./described/lps25h.mjs", "default", ["lps25h"]],
  ["./described/lps35hw.mjs", "default", ["lps35hw", "lps35hw-spi"]],
  ["./described/xl95x5.mjs", "xl9535", ["xl9535"]],
  ["./described/xl95x5.mjs", "xl9555", ["xl9555"]],
  ["./described/htu31d.mjs", "default", ["htu31d"]],
  ["./described/qmc5883p.mjs", "default", ["qmc5883p"]],
  ["./described/ak09911.mjs", "default", ["ak09911"]],
  ["./described/amg88xx.mjs", "default", ["amg8833"]],
  ["./described/bma400.mjs", "default", ["bma400"]],
  ["./described/itg3205.mjs", "default", ["itg3205"]],
  ["./described/icm20602.mjs", "default", ["icm20602", "icm20602-spi"]],
  ["./described/adxl346.mjs", "default", ["adxl346", "adxl346-spi"]],
  ["./described/lsm303dlhc.mjs", "lsm303dlhcAccel", ["lsm303dlhc-accel"]],
  ["./described/lsm303dlhc.mjs", "lsm303dlhcMag", ["lsm303dlhc-mag"]],
  ["./described/mt6816.mjs", "default", ["mt6816"]],
  ["./described/ad7793.mjs", "default", ["ad7793"]],
  ["./described/nsht30.mjs", "default", ["nsht30"]],
  ["./described/icm20948.mjs", "default", ["icm20948", "icm20948-spi"]],
];

/** [moduleSpecifier, exportName, deviceTypes] — 单个内置 UART 描述文件按需编译。 */
const UART_DESCRIBED_MODULES = [
  ["./uart/described/modbus-meter.mjs", "default", ["modbus-meter"]],
  ["./uart/described/ndir-gas.mjs", "default", ["ndir-gas"]],
  ["./uart/described/mmwave-radar.mjs", "default", ["mmwave-radar"]],
  ["./uart/described/dy-player.mjs", "default", ["dy-player"]],
  ["./uart/described/bl0942.mjs", "default", ["bl0942"]],
];

/** 保持 describeDevices / 全量遍历与原 ALL 声明次序完全一致。 */
const DEVICE_ORDER = ["button","analog","acs712","digital-sensor","touch-key","pir","keypad","rotary-encoder","xpt2046","ft6236","gt911","dht","hcsr04","hx711","hx710a","hx710b","tcs3200","tcs34725","tsl2561","ap3216c","apds9900","apds9930","as5600","at24cxx","mt6701","mt6701-ssi","i2c-regs","i2c-monitor","spi-monitor","i2c-sensor","spi-sensor","sht3x","aht","am2320","ds18b20","lm75","lm75a","lm75b","tmp75","tmp275","tmp102","bmp180","bmp388","bmp280","bme280","bmp280-spi","bme280-spi","bme680","bme680-spi","bme688","bme688-spi","bmp580-spi","lps25h-spi","scd30","scd40","scd41","sgp30","ens160","ccs811","bh1750","tsl2591","vl53l0x","vl53l1x","vl6180x","ina219","ina226","ina231","ds1307","ds3231","max30100","max30102","max30105","lis3dh","sc7a20","mpu6050","mpu6500","mpu9250","icm20689","adxl362","l3g4200d-spi","hmc5883l","qmc5883l","pcf8574","mcp23017","pca9685","mcp4725","sht4x","sht2x","htu21d","hdc1080","ads1115","ads1015","ina3221","adxl345","adxl345-spi","sgp40","max31865","mcp9808","shtc3","max17043","max17044","ms5611","ms5803-01ba","ms5803-14ba","ms5837-30ba","ms5837-02ba","lsm6ds3","lsm6ds3-spi","lsm6dso","lsm6dso-spi","l3g4200d","mma8451","mma8452","veml7700","opt3001","opt3002","max31856","mcp9600","mpl3115a2","bmp580","lps25h","lps35hw","lps35hw-spi","xl9535","xl9555","htu31d","qmc5883p","ak09911","amg8833","bma400","itg3205","icm20602","icm20602-spi","adxl346","adxl346-spi","lsm303dlhc-accel","lsm303dlhc-mag","mt6816","ad7793","nsht30","icm20948","icm20948-spi","bmp388-spi","ens160-spi","lis3dh-spi","mpu6500-spi","ms5611-spi","ads1118","ads1256","vc0706","gnss","mhz19","winsen-gas","pms5003","pms7003","pms3003","pms5003st","ld2410","ld2450","ir-receiver","rf-receiver","uart-peer","mfrc522","pn532","paj7620","max6675","max31855","w25qxx","sd-card","led","servo","ws2812","74hc595","buffer","bus-gate","h-bridge","dc-motor","low-side-switch","stepper-driver","uln2003-stepper","switch-actuator","timing-relay","rf-transmitter","ir-transmitter","ad9833","ssd1306","ssd1306-spi","ssd1312","ssd1312-spi","ssd1315","ssd1315-spi","ssd1309","ssd1309-spi","sh1106","sh1106-spi","st7789","ili9341","st7735","st7735s","gc9a01","ili9486","ili9488","max7219","tm1637","tm1650","ssd1680","hd44780","hd44780-i2c","ht1621b","st7796s","ili9225","ssd1327","ssd1327-spi","ssd1331","ssd1322","ch1115","ch1115-spi","uc8151","jd79667","st7920","uc1701","speaker","i2s-amp","i2s-mic","audio-amp","wm8960","dfplayer-mini","yx5300","jq-dy-player","trigger-player","syn6288","wifi-ap","wifi-client","ble-central","ble-peripheral","mcp2515","nrf24l01","w5500","enc28j60","at-modem","esp-at","serial-hmi","rs485","rs232","uart-bridge","uart-event","fingerprint","uart-sensor","modbus-meter","ndir-gas","mmwave-radar","dy-player","opto-coupler","analog-conditioner","can-transceiver","sx127x","tca9548a","hc165","mcp3008","pcf8591","hlw8012","bl0942","ht16k33","mlx90614","sgp41","bmi160","qmi8658","pcf8575","pcf8563","sd3078","mcp3421","ads1110","bma250e","sths34pf80","tsl2584","rm3100","si5351","sc7a20h","bmi160-spi","qmi8658-spi","rm3100-spi","mt6826s","mt6835","sc7a20h-spi","tpl0501","ms5803-01ba-spi","ms5803-14ba-spi","manual-dc-driver","manual-dc-reverser","i80","contact-relay","limit-relay","audio-line","hu-servo","tm1638","hc164-display","parallel-segment","ydlidar","sh1107","sh1107-spi","ascii-probe","serial-contact-bank","power-timer-relay","key-latch-relay","servo-tester","panel-voltmeter","ov2640","ov5640","ov3660","gc2145","pwm-fan","linear-actuator","pwm-esc","bldc-hall-driver","bldc-3pwm","hcsr04-uart","hcsr04-i2c","quadrature-encoder","ir-tracker-analog","tf-luna","pmw3901","cst816d","serial-servo-board","bus-servo"];

const ENTRY_BY_TYPE = new Map();
for (const entry of DEVICE_MODULES) {
  for (const type of entry[2]) ENTRY_BY_TYPE.set(type, { kind: 'module', entry });
}
for (const entry of DESCRIBED_MODULES) {
  for (const type of entry[2]) ENTRY_BY_TYPE.set(type, { kind: 'described', entry });
}
for (const entry of UART_DESCRIBED_MODULES) {
  for (const type of entry[2]) ENTRY_BY_TYPE.set(type, { kind: 'uart-described', entry });
}

const loadedModules = new Set();
let describedEngine = null;
let uartDescribedEngine = null;
let allLoaded = false;

/* 动作参数合同：set 由 setParams 校验，其余每个动作必须在 validate 里声明参数校验（不读参数的写 noArgs），
   否则坏参数会一路进到设备模型里才出错；缺声明是定义错误，加载即失败 */
function validateDevice(d) {
  for (const action of d.actions ?? []) {
    if (action !== 'set' && typeof d.validate?.[action] !== 'function') {
      throw new Error(`device type ${d.type}: action "${action}" declares no argument check (validate.${action}; use noArgs from define.mjs when it reads none)`);
    }
  }
  for (const action of Object.keys(d.files ?? {})) {
    if (!(d.actions ?? []).includes(action)) {
      throw new Error(`device type ${d.type}: files names action "${action}" that the device does not declare`);
    }
  }
}

class LazyDeviceMap extends Map {
  #loadModule(entry) {
    const [spec, names] = entry;
    if (loadedModules.has(spec)) return;
    loadedModules.add(spec);
    const mod = req(spec);
    for (const name of names) {
      const val = mod[name];
      const list = Array.isArray(val) ? val : [val];
      for (const d of list) {
        validateDevice(d);
        if (!super.has(d.type)) super.set(d.type, d);
      }
    }
  }

  #loadDescribed(entry) {
    const [spec, exportName] = entry;
    const key = `${spec}#${exportName}`;
    if (loadedModules.has(key)) return;
    loadedModules.add(key);
    describedEngine ??= req('./described/engine.mjs');
    const desc = req(spec)[exportName];
    const list = !desc.spi
      ? [describedEngine.describedDevice(desc)]
      : desc.address === undefined
        ? [describedEngine.describedSpiDevice(desc)]
        : [describedEngine.describedDevice(desc), describedEngine.describedSpiDevice(desc)];
    for (const d of list) {
      validateDevice(d);
      if (!super.has(d.type)) super.set(d.type, d);
    }
  }

  #loadUartDescribed(entry) {
    const [spec, exportName] = entry;
    const key = `uart:${spec}#${exportName}`;
    if (loadedModules.has(key)) return;
    loadedModules.add(key);
    uartDescribedEngine ??= req('./uart/described-engine.mjs');
    const desc = req(spec)[exportName];
    const d = uartDescribedEngine.describedUartDevice(desc);
    validateDevice(d);
    if (!super.has(d.type)) super.set(d.type, d);
  }

  #ensureType(type) {
    if (super.has(type) || allLoaded) return;
    const hit = ENTRY_BY_TYPE.get(type);
    if (!hit) return;
    if (hit.kind === 'described') this.#loadDescribed(hit.entry);
    else if (hit.kind === 'uart-described') this.#loadUartDescribed(hit.entry);
    else this.#loadModule(hit.entry);
  }

  #ensureAll() {
    if (allLoaded) return;
    for (const entry of DEVICE_MODULES) this.#loadModule(entry);
    for (const entry of DESCRIBED_MODULES) this.#loadDescribed(entry);
    for (const entry of UART_DESCRIBED_MODULES) this.#loadUartDescribed(entry);
    // Reorder builtin entries to match DEVICE_ORDER while preserving any custom test entries appended via .set()
    const extras = [];
    for (const [k, v] of super.entries()) if (!ENTRY_BY_TYPE.has(k)) extras.push([k, v]);
    const snapshot = new Map(super.entries());
    super.clear();
    for (const type of DEVICE_ORDER) if (snapshot.has(type)) super.set(type, snapshot.get(type));
    for (const [k, v] of extras) super.set(k, v);
    allLoaded = true;
  }

  has(type) { this.#ensureType(type); return super.has(type); }
  get(type) { this.#ensureType(type); return super.get(type); }
  get size() { this.#ensureAll(); return super.size; }
  keys() { this.#ensureAll(); return super.keys(); }
  values() { this.#ensureAll(); return super.values(); }
  entries() { this.#ensureAll(); return super.entries(); }
  forEach(cb, thisArg) { this.#ensureAll(); return super.forEach(cb, thisArg); }
  [Symbol.iterator]() { this.#ensureAll(); return super[Symbol.iterator](); }
}

export const DEVICE_TYPES = new LazyDeviceMap();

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

export const describeDevices = (options) => structuredClone([...DEVICE_TYPES.values()].map((d) => ({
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
