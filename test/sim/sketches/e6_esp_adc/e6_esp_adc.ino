#include <esp_adc/adc_oneshot.h>
#if CONFIG_IDF_TARGET_ESP32
#include <esp_private/adc_share_hw_ctrl.h>
#else
#include <WiFi.h>
#endif

#if CONFIG_IDF_TARGET_ESP32
static constexpr int primaryPin = 32;
static constexpr int secondaryPin = 25;
static constexpr int invalidPin = 23;
static TaskHandle_t loopTaskHandle;
static void holdWifiLock(void *) {
  esp_err_t ret = adc2_wifi_acquire();
  Serial.printf("lock=%s\n", esp_err_to_name(ret));
  xTaskNotifyGive(loopTaskHandle);
  ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
  ret = adc2_wifi_release();
  Serial.printf("unlock=%s\n", esp_err_to_name(ret));
  xTaskNotifyGive(loopTaskHandle);
  vTaskDelete(nullptr);
}
#elif CONFIG_IDF_TARGET_ESP32C3
static constexpr int primaryPin = 2;
static constexpr int secondaryPin = 5;
static constexpr int invalidPin = 10;
#else
static constexpr int primaryPin = 3;
static constexpr int secondaryPin = 15;
static constexpr int invalidPin = 21;
#endif

static void sample(const char *stage) {
  const uint16_t raw1 = analogRead(primaryPin);
  const uint32_t mv1 = analogReadMilliVolts(primaryPin);
  const uint16_t raw2 = analogRead(secondaryPin);
  const uint32_t mv2 = analogReadMilliVolts(secondaryPin);
  // Only analogRead on the non-ADC pin: arduino-esp32 3.3.11's
  // analogReadMilliVolts drops adc_oneshot_io_to_channel's result (err is
  // never assigned), so on such a pin it goes on with an uninitialized unit and
  // channel -- the stale stack on S3, a load access fault on C3.
  const uint16_t invalidRaw = analogRead(invalidPin);
  Serial.printf("%s adc1=%u/%lu adc2=%u/%lu invalid=%u\n",
                stage, raw1, (unsigned long)mv1, raw2, (unsigned long)mv2, invalidRaw);
}

void setup() {
  Serial.begin(115200);
#if CONFIG_IDF_TARGET_ESP32C3
  adc_oneshot_unit_handle_t unit = nullptr;
  adc_oneshot_unit_init_cfg_t cfg = { .unit_id = ADC_UNIT_2 };
  const esp_err_t ret = adc_oneshot_new_unit(&cfg, &unit);
  Serial.printf("adc2-unit=%s\n", esp_err_to_name(ret));
  if (ret == ESP_OK) adc_oneshot_del_unit(unit);
#endif
  sample("idle");
#if CONFIG_IDF_TARGET_ESP32
  loopTaskHandle = xTaskGetCurrentTaskHandle();
  TaskHandle_t lockTask = nullptr;
  if (xTaskCreate(holdWifiLock, "adc2-wifi-lock", 3072, nullptr, 2, &lockTask) != pdPASS) return;
  ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
  sample("busy");
  xTaskNotifyGive(lockTask);
  ulTaskNotifyTake(pdTRUE, portMAX_DELAY);
  sample("released");
#else
  const bool started = WiFi.mode(WIFI_STA);
  Serial.printf("wifi-mode=%d start=%d\n", (int)WiFi.getMode(), (int)started);
  sample("wifi");
#endif
  Serial.println("adc-e6-done");
}
void loop() { delay(100); }
