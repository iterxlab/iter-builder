/**
 * [INPUT] MAX30100lib 1.2.1, a MAX30100 at 0x57 and a serial host acknowledgement.
 * [OUTPUT] Sensor part ID, IR/red samples before and after the host stimulus, and die temperature.
 * [POS] Arduino Uno firmware for w2m-max30100.test.mjs.
 * [PROTOCOL] Maxim Integrated, "MAX30100 Pulse Oximeter and Heart-Rate Sensor IC for Wearable Health",
 * 19-7065 Rev 0 (9/14), Register Map, FIFO, Mode/SpO2/LED Configuration and Temperature Data (pp. 10–18).
 */
#include <Wire.h>
#include <MAX30100.h>

MAX30100 sensor;

void setup() {
  Serial.begin(115200);
  if (!sensor.begin()) {
    Serial.println("begin failed");
    return;
  }
  Serial.print("pid ");
  Serial.println(sensor.getPartId());
  sensor.setMode(MAX30100_MODE_SPO2_HR);
  sensor.setSamplingRate(MAX30100_SAMPRATE_100HZ);
  sensor.setLedsPulseWidth(MAX30100_SPC_PW_1600US_16BITS);
  sensor.setLedsCurrent(MAX30100_LED_CURR_24MA, MAX30100_LED_CURR_24MA);

  uint16_t ir, red;
  delay(25);
  sensor.update();
  if (!sensor.getRawValues(&ir, &red)) return;
  Serial.print("v1 ");
  Serial.print(ir);
  Serial.print(' ');
  Serial.println(red);
  // Drain the library's software buffer before resetting the chip's FIFO.
  while (sensor.getRawValues(&ir, &red)) {}
  Serial.println("ready1");
  while (!Serial.available()) {}
  Serial.read();

  sensor.resetFifo();
  delay(25);
  sensor.update();
  if (!sensor.getRawValues(&ir, &red)) return;
  sensor.startTemperatureSampling();
  while (!sensor.isTemperatureReady()) delay(1);
  Serial.print("v2 ");
  Serial.print(ir);
  Serial.print(' ');
  Serial.print(red);
  Serial.print(' ');
  Serial.println(sensor.retrieveTemperature(), 2);
  Serial.println("W2M done");
}

void loop() {}
