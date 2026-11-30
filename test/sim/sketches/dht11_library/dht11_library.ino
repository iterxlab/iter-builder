// DHT11 integer bytes distinguish its wire format from the DHT22 format.
#include <DHT.h>

DHT sensor(4, DHT11);

void setup() {
  Serial.begin(115200);
  sensor.begin();
  const float temperature = sensor.readTemperature();
  const float humidity = sensor.readHumidity();
  Serial.print("temperature=");
  Serial.print(temperature, 1);
  Serial.print(" humidity=");
  Serial.println(humidity, 1);
}

void loop() { delay(10); }
