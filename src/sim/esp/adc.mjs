/**
 * [INPUT]: Chip-level GPIO/ADC mapping from the pinned Espressif IDF 5.5.5.
 *          https://github.com/espressif/esp-idf/tree/b774170ff46/components/soc
 *          Each chip's include/soc/adc_channel.h lists ADC units and channels.
 * [OUTPUT]: createEspAdc: wired(pin) judges a voltage on an esp-emu pad statically; rejected/millivolts
 *           answer the classic ESP32 (QEMU) shim's read-time frames.
 *           espAdcUnit(chip, canonicalGpio), returning the physical ADC unit
 *           number (1 or 2). This does not declare board exposure or SDK support.
 * [POS]: ESP simulator physical ADC input mapping; adc-pins.json is the data
 *        source for host simulation and downstream chip profile generation.
 * [PROTOCOL]: Update esp/AGENTS.md when the mapping changes.
 */
import { readFileSync } from 'node:fs';

const pins = JSON.parse(readFileSync(new URL('./adc-pins.json', import.meta.url), 'utf8'));
const units = new Map(Object.entries(pins).map(([chip, { channels }]) => [
  chip, new Map(channels.flatMap((gpios, index) => gpios.map((gpio) => [`GPIO${gpio}`, index + 1]))),
]));

export const espAdcUnit = (chip, gpio) => units.get(chip)?.get(gpio);


/* 读不到接线电压的原因，同一组代码两种来源：
 *   经典 ESP32（QEMU）：替身接管 analogRead，按固定 SDK 的门控在读的那一刻拒绝（A 帧带原因码）；零读数是另一种协议结果，不能冒充 ADC 被禁或被占。
 *   esp-emu 芯片：analogRead 与 IDF 驱动原样运行、读模拟器焊盘上的电压（pad-analog），没有读时帧；主机在电压接上焊盘时按芯片与固定 SDK 静态判断（wired）。
 *   无 ADC 通道的脚在接线时已由 McuPort.analog 以 SIM_PIN_NOT_ANALOG 拒绝；固件去读一只没接线、也没有 ADC 的脚，实物同样读到 0，esp-emu 上不再有警告。 */
const REJECTION = {
  1: ['SIM_PIN_NOT_ANALOG', (pin, chip) => `${pin} has no physical ADC channel on ${chip}`],
  2: ['SIM_ADC_ONESHOT_UNSUPPORTED', (pin) => `${pin} ADC oneshot is disabled by this SDK`],
  3: ['SIM_ADC2_BUSY', (pin) => `${pin} ADC2 SDK software lock was busy`],
};
/* 固定 SDK（arduino-esp32 3.3.x，IDF 5.5.5 默认 sdkconfig）关掉 oneshot 的 ADC 单元：C3 的 ADC2（CONFIG_ADC_ONESHOT_FORCE_USE_ADC2_ON_C3 未开，adc_oneshot_new_unit 回 ESP_ERR_INVALID_ARG） */
const oneshotDisabled = new Map(Object.entries(pins).map(([chip, { defaultOneshotDisabledUnits = [] }]) => [chip, new Set(defaultOneshotDisabledUnits)]));

export function createEspAdc(chip) {
  const warnings = new Map();
  const unit = (pin) => espAdcUnit(chip, pin);
  const warn = (pin, code, text) => {
    const key = `${pin}:${code}`;
    if (!warnings.has(key)) warnings.set(key, { driver: 'adc', symbols: [], message: `${code}: ${text}` });
  };
  const rejected = (pin, reason) => {
    const entry = REJECTION[reason];
    if (!entry) throw new Error(`invalid ADC rejection reason ${reason}`);
    const [code, message] = entry;
    warn(pin, code, message(pin, chip));
  };
  return {
    accepts: (pin) => unit(pin) !== undefined,
    rejected,
    /* esp-emu：电压接到焊盘上时的静态判断（固件 SDK 读不到它，或读到的值缺了实物上的仲裁） */
    wired(pin) {
      const adcUnit = unit(pin);
      if (oneshotDisabled.get(chip)?.has(adcUnit)) rejected(pin, 2);
      if (chip === 'esp32s3' && adcUnit === 2) {
        warn(pin, 'SIM_ADC2_ARBITRATION_UNMODELED', `${pin} uses the injected voltage; ESP32-S3 Wi-Fi/PWDET arbitration is not modeled`);
      }
    },
    /* 经典 ESP32（QEMU）：替身读的那一刻要的毫伏 */
    millivolts(pin, voltage) {
      if (unit(pin) === undefined) { rejected(pin, 1); return 0; }
      return Math.round(voltage * 1000);
    },
    warnings: () => [...warnings.values()],
  };
}
