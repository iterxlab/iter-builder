// Classic Bluetooth (BR/EDR) SPP through the Arduino BluetoothSerial library. The virtual controller is LE-only,
// so the result must say classic Bluetooth is linked and has no virtual peer, instead of the firmware silently waiting.
#include <BluetoothSerial.h>

BluetoothSerial SerialBT;

void setup() {
  Serial.begin(115200);
  bool ok = SerialBT.begin("iterb-spp");
  Serial.printf("bt-begin=%d\n", ok ? 1 : 0);
}

void loop() {
  static bool announced = false;
  if (SerialBT.hasClient() && !announced) { announced = true; Serial.println("spp-client"); }
  while (SerialBT.available()) Serial.write(SerialBT.read());
  delay(100);
}
