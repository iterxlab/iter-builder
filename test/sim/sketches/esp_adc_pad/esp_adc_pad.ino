// The wired voltage on one ADC1 pad, read first through the IDF oneshot driver
// (with curve-fitting calibration), then through Arduino analogRead /
// analogReadMilliVolts. Arduino keeps its own oneshot unit once it starts, so
// the IDF phase releases its unit before the Arduino phase begins.
#include <esp_adc/adc_oneshot.h>
#include <esp_adc/adc_cali.h>
#include <esp_adc/adc_cali_scheme.h>

#if CONFIG_IDF_TARGET_ESP32C3
static const int PIN = 2;
#else
static const int PIN = 4;
#endif

static adc_oneshot_unit_handle_t unit = nullptr;
static adc_cali_handle_t cali = nullptr;
static adc_unit_t unitId;
static adc_channel_t channel;

void setup() {
  Serial.begin(115200);
  Serial.printf("io=%s\n", esp_err_to_name(adc_oneshot_io_to_channel(PIN, &unitId, &channel)));
  adc_oneshot_unit_init_cfg_t u = {};
  u.unit_id = unitId;
  Serial.printf("unit=%s\n", esp_err_to_name(adc_oneshot_new_unit(&u, &unit)));
  adc_oneshot_chan_cfg_t c = {};
  c.atten = ADC_ATTEN_DB_12;
  c.bitwidth = ADC_BITWIDTH_12;
  Serial.printf("chan=%s\n", esp_err_to_name(adc_oneshot_config_channel(unit, channel, &c)));
  adc_cali_curve_fitting_config_t cc = {};
  cc.unit_id = unitId; cc.chan = channel; cc.atten = ADC_ATTEN_DB_12; cc.bitwidth = ADC_BITWIDTH_12;
  Serial.printf("cali=%s\n", esp_err_to_name(adc_cali_create_scheme_curve_fitting(&cc, &cali)));
}

void loop() {
  const unsigned long t = millis();
  if (t < 300) {
    int raw = -1, mv = -1;
    const esp_err_t e = adc_oneshot_read(unit, channel, &raw);
    if (cali) adc_cali_raw_to_voltage(cali, raw, &mv);
    Serial.printf("idf t=%lu err=%d raw=%d mv=%d\n", t, e, raw, mv);
  } else if (t < 600) {
    if (unit) {
      adc_cali_delete_scheme_curve_fitting(cali); cali = nullptr;
      adc_oneshot_del_unit(unit); unit = nullptr;
    }
    const uint16_t raw = analogRead(PIN);
    const uint32_t mv = analogReadMilliVolts(PIN);
    Serial.printf("arduino t=%lu raw=%u mv=%lu\n", t, raw, mv);
  } else {
    Serial.println("adc-pad-done");
    delay(1000);
  }
  delay(40);
}
