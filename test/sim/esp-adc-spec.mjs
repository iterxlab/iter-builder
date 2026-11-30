/**
 * [INPUT]: Espressif chip datasheets, "ADC Calibration Results" table (downloaded 2026-11-25 from
 *          https://www.espressif.com/sites/default/files/documentation/<chip>_datasheet_en.pdf):
 *          ESP32-C3 v2.5 Table 5-6, ESP32-S3 v2.2, ESP32-C5 v1.5, ESP32-C6 v1.6, ESP32-H2 v1.3, ESP32-P4 v0.13.
 * [OUTPUT]: ADC_12DB[chip] = {rangeMv, errorMv}: with ATTEN3 (ADC_ATTEN_DB_12, the Arduino default and what the ADC sketches use)
 *           the effective measurement range is 0..rangeMv and the calibrated result (hardware + IDF software calibration)
 *           is within +-errorMv of the input; adcReadingOk(chip, inputMv, readMv) applies it, and above the range only requires
 *           a reading that has reached the top of the range (the datasheet guarantees nothing there; the ADC clips).
 * [POS]: test/sim shared expectation for ESP ADC readings on esp-emu, so a reading is judged against the chip spec,
 *        not against whatever the emulator returned when the test was written.
 * [PROTOCOL]: Update test/AGENTS.md when the table changes.
 */
export const ADC_12DB = {
  esp32c3: { rangeMv: 2500, errorMv: 35 },
  esp32s3: { rangeMv: 2900, errorMv: 50 },
  esp32c5: { rangeMv: 3300, errorMv: 15 },
  esp32c6: { rangeMv: 3300, errorMv: 40 },
  esp32h2: { rangeMv: 3300, errorMv: 23 },
  esp32p4: { rangeMv: 3300, errorMv: 15 },
};

/** Within the effective range: |read - input| <= total error. Above it: at least the range top minus the error, and not above the input. */
export function adcReadingOk(chip, inputMv, readMv) {
  const { rangeMv, errorMv } = ADC_12DB[chip];
  if (inputMv <= rangeMv) return Math.abs(readMv - inputMv) <= errorMv;
  return readMv >= rangeMv - errorMv && readMv <= inputMv;
}

export const adcSpecText = (chip, inputMv) => {
  const { rangeMv, errorMv } = ADC_12DB[chip];
  return inputMv <= rangeMv ? `${chip} 12 dB: ${inputMv} +-${errorMv} mV (datasheet, range 0-${rangeMv} mV)` : `${chip} 12 dB: ${inputMv} mV is above the 0-${rangeMv} mV range, expect a clipped reading >= ${rangeMv - errorMv} mV`;
};
