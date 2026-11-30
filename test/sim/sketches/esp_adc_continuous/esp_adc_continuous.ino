// IDF continuous ADC (DMA) on ESP32-S3: GPIO4 = ADC1 channel 3, 20 kHz,
// 12 dB attenuation. Prints the mean raw of each read and its calibrated mV.
#include <esp_adc/adc_continuous.h>
#include <esp_adc/adc_cali.h>
#include <esp_adc/adc_cali_scheme.h>

static adc_continuous_handle_t handle = nullptr;
static adc_cali_handle_t cali = nullptr;
static uint8_t buf[256];

void setup() {
  Serial.begin(115200);
  adc_continuous_handle_cfg_t h = {};
  h.max_store_buf_size = sizeof(buf);  // one frame queued: a read returns the latest conversions
  h.conv_frame_size = sizeof(buf);
  Serial.printf("new=%s\n", esp_err_to_name(adc_continuous_new_handle(&h, &handle)));
  adc_digi_pattern_config_t p = {};
  p.atten = ADC_ATTEN_DB_12; p.channel = ADC_CHANNEL_3; p.unit = ADC_UNIT_1; p.bit_width = SOC_ADC_DIGI_MAX_BITWIDTH;
  adc_continuous_config_t c = {};
  c.pattern_num = 1; c.adc_pattern = &p; c.sample_freq_hz = 20000;
  c.conv_mode = ADC_CONV_SINGLE_UNIT_1; c.format = ADC_DIGI_OUTPUT_FORMAT_TYPE2;
  Serial.printf("config=%s\n", esp_err_to_name(adc_continuous_config(handle, &c)));
  adc_cali_curve_fitting_config_t cc = {};
  cc.unit_id = ADC_UNIT_1; cc.chan = ADC_CHANNEL_3; cc.atten = ADC_ATTEN_DB_12; cc.bitwidth = ADC_BITWIDTH_12;
  Serial.printf("cali=%s\n", esp_err_to_name(adc_cali_create_scheme_curve_fitting(&cc, &cali)));
  Serial.printf("start=%s\n", esp_err_to_name(adc_continuous_start(handle)));
}

void loop() {
  uint32_t got = 0;
  const esp_err_t e = adc_continuous_read(handle, buf, sizeof(buf), &got, 100);
  uint32_t sum = 0, n = 0;
  for (uint32_t i = 0; e == ESP_OK && i + SOC_ADC_DIGI_RESULT_BYTES <= got; i += SOC_ADC_DIGI_RESULT_BYTES) {
    const adc_digi_output_data_t *d = (const adc_digi_output_data_t *)&buf[i];
    if (d->type2.channel != ADC_CHANNEL_3) continue;
    sum += d->type2.data; n++;
  }
  int mv = -1;
  if (n && cali) adc_cali_raw_to_voltage(cali, sum / n, &mv);
  Serial.printf("cont t=%lu err=%s n=%lu raw=%lu mv=%d\n", millis(), esp_err_to_name(e), n, n ? sum / n : 0, mv);
  delay(40);
}
