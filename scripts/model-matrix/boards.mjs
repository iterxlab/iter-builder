/**
 * [INPUT]: 无。
 * [OUTPUT]: BOARDS：矩阵的三块板（UNO / ESP32-C3 / ESP32-S3）的 FQBN、钉死的平台版本与逻辑引脚表；pinsOf(board) 给电路侧引脚名。
 * [POS]: scripts/model-matrix 的板卡数据；与 common/mm_pins.h 的草图侧宏一一对应（同名同脚），改一边必须改另一边。
 * [PROTOCOL]: 变更时更新此头部，然后检查 scripts/AGENTS.md
 */

/* 逻辑引脚 → 各板物理引脚。I2C/SPI 用板子默认总线脚（草图里 Wire.begin()/SPI.begin() 不带参数）。
   G0..G6 是通用 GPIO（同一草图里与 SPI/UART 是否冲突由草图作者负责）；RX1/TX1 是 MCU 视角的第二串口
   （UNO 为 SoftwareSerial，ESP 为 Serial1 显式指定脚）；ADC0/ADC1 是 ADC1 通道（C3 的 GPIO5 是 ADC2，默认 SDK 不许单次采样，避开）。 */
const UNO = {
  SDA: 'A4', SCL: 'A5', MOSI: 'D11', MISO: 'D12', SCK: 'D13', CS: 'D10', DC: 'D9', RST: 'D8', BUSY: 'D7',
  G0: 'D2', G1: 'D3', G2: 'D4', G3: 'D5', G4: 'D6', G5: 'D7', G6: 'D8', ADC0: 'A0', ADC1: 'A1', PWM0: 'D9',
  RX1: 'D7', TX1: 'D6',
};
const C3 = {
  SDA: 'GPIO8', SCL: 'GPIO9', MOSI: 'GPIO6', MISO: 'GPIO5', SCK: 'GPIO4', CS: 'GPIO7', DC: 'GPIO10', RST: 'GPIO3', BUSY: 'GPIO2',
  G0: 'GPIO2', G1: 'GPIO3', G2: 'GPIO10', G3: 'GPIO4', G4: 'GPIO5', G5: 'GPIO6', G6: 'GPIO7', ADC0: 'GPIO0', ADC1: 'GPIO1', PWM0: 'GPIO10',
  RX1: 'GPIO7', TX1: 'GPIO6',
};
const S3 = {
  SDA: 'GPIO8', SCL: 'GPIO9', MOSI: 'GPIO11', MISO: 'GPIO13', SCK: 'GPIO12', CS: 'GPIO10', DC: 'GPIO14', RST: 'GPIO21', BUSY: 'GPIO38',
  G0: 'GPIO4', G1: 'GPIO5', G2: 'GPIO6', G3: 'GPIO7', G4: 'GPIO15', G5: 'GPIO16', G6: 'GPIO17', ADC0: 'GPIO1', ADC1: 'GPIO2', PWM0: 'GPIO14',
  RX1: 'GPIO18', TX1: 'GPIO17',
};

export const BOARDS = {
  uno: { key: 'uno', label: 'UNO', fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', arch: 'avr', pins: UNO },
  c3: { key: 'c3', label: 'ESP32-C3', fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.12', arch: 'esp32', pins: C3 },
  s3: { key: 's3', label: 'ESP32-S3', fqbn: 'esp32:esp32:esp32s3', platformVersion: '3.3.12', arch: 'esp32', pins: S3 },
};
export const BOARD_KEYS = Object.keys(BOARDS);
