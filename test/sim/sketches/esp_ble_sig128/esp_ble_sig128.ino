// 真实 BLE 库：心率服务 180D 与心率测量特征 2A37 都用 128 位字符串定义（GATT 上也是 128 位），每 200 ms 通知一次递增的计数。
// 第二个可读写的特征用来验证跨 MTU 的读写与完整回读。
#include <BLE2902.h>
#include <BLEDevice.h>
#include <BLEServer.h>

BLECharacteristic *measurement;
volatile bool linked = false;

class Link : public BLEServerCallbacks {
  void onConnect(BLEServer *) override { linked = true; Serial.println("linked"); }
  void onDisconnect(BLEServer *) override { linked = false; }
};

void setup() {
  Serial.begin(115200);
  BLEDevice::init("iterb-hrm");
  BLEServer *server = BLEDevice::createServer();
  server->setCallbacks(new Link());
  BLEService *svc = server->createService("0000180d-0000-1000-8000-00805f9b34fb");
  measurement = svc->createCharacteristic("00002a37-0000-1000-8000-00805f9b34fb", BLECharacteristic::PROPERTY_NOTIFY);
  measurement->addDescriptor(new BLE2902());
  BLECharacteristic *payload = svc->createCharacteristic("de25be4a-0843-4dc8-a7cb-a65195fc33ae", BLECharacteristic::PROPERTY_READ | BLECharacteristic::PROPERTY_WRITE);
  uint8_t initial[260];
  for (unsigned i = 0; i < sizeof(initial); i++) initial[i] = i % 251;
  payload->setValue(initial, sizeof(initial));
  svc->start();
  BLEDevice::startAdvertising();
  Serial.println("adv-started");
}

void loop() {
  static uint8_t beat = 0;
  if (linked) { measurement->setValue(&beat, 1); measurement->notify(); beat++; }
  delay(200);
}
