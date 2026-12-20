// Firmware as BLE central through the Arduino BLE library: scan for 2 s, print every device found (name, RSSI, manufacturer data),
// connect to "iterb-tag", read the battery level (180F / 2A19), subscribe to it, and write a command to a 128-bit characteristic.
// The virtual ble-peripheral is the other end; the test pushes a notification from the scenario and checks what the peripheral recorded.
// Arduino-ESP32 4.x uses the new <BLE.h> API (value handles, explicit service discovery); 3.x keeps the old BLEDevice API. Same output on both.
#include <Arduino.h>
#if ESP_ARDUINO_VERSION_MAJOR >= 4
#include <BLE.h>

static const BLEUUID BATTERY("180f");
static const BLEUUID LEVEL("2a19");
static const BLEUUID CONTROL("4fafc201-1fb5-459e-8fcc-c5c9c331914b");
static const BLEUUID COMMAND("beb5483e-36e1-4688-b7f5-ea07361b26a8");
static BLEClient client;

static void onLevel(BLERemoteCharacteristic &, const uint8_t *data, size_t length, BLESubscription kind) {
  Serial.printf("notify=%u len=%u kind=%s\n", length ? data[0] : 0, (unsigned)length, kind == BLESubscription::Indicate ? "indication" : "notification");
}

static String hex(const String &bytes) {
  String out;
  for (size_t i = 0; i < bytes.length(); i++) { char b[3]; snprintf(b, sizeof b, "%02x", (uint8_t)bytes[i]); out += b; }
  return out;
}

void setup() {
  Serial.begin(115200);
  BLE.begin("iterb-central");
  BLEScan scan = BLE.getScan();
  scan.setActiveScan(true);
  scan.setInterval(100);
  scan.setWindow(99);
  BLEScan::Results found = scan.startBlocking(2000);
  bool haveTarget = false;
  BLEAdvertisedDevice target;
  for (const BLEAdvertisedDevice &d : found) {
    Serial.printf("found name=%s rssi=%d addr=%s mfg=%s\n", d.getName().c_str(), d.getRSSI(), d.getAddress().toString().c_str(), hex(d.getManufacturerDataString()).c_str());
    if (d.getName() == "iterb-tag") { target = d; haveTarget = true; }
  }
  Serial.printf("scan-done count=%d\n", (int)found.size());
  if (!haveTarget) { Serial.println("no-target"); return; }
  client = BLE.createClient();
  if (!client || !client.connect(target)) { Serial.println("connect-failed"); return; }
  Serial.println("connected");
  client.discoverServices();
  BLERemoteService battery = client.getService(BATTERY);
  BLERemoteCharacteristic level = battery ? battery.getCharacteristic(LEVEL) : BLERemoteCharacteristic();
  if (!level) { Serial.println("no-level"); return; }
  String v = level.readValue();
  Serial.printf("level=%u\n", v.length() ? (uint8_t)v[0] : 0);
  level.subscribe(BLESubscription::Notify, onLevel);
  Serial.println("subscribed");
  BLERemoteService control = client.getService(CONTROL);
  BLERemoteCharacteristic command = control ? control.getCharacteristic(COMMAND) : BLERemoteCharacteristic();
  if (!command) { Serial.println("no-command"); return; }
  Serial.printf("wrote=%d\n", command.writeValue(String("hello-peripheral"), true) ? 1 : 0);
}

void loop() { delay(100); }
#else
#include <BLEClient.h>
#include <BLEDevice.h>
#include <BLEScan.h>

static BLEUUID BATTERY("180f");
static BLEUUID LEVEL("2a19");
static BLEUUID CONTROL("4fafc201-1fb5-459e-8fcc-c5c9c331914b");
static BLEUUID COMMAND("beb5483e-36e1-4688-b7f5-ea07361b26a8");

static void onLevel(BLERemoteCharacteristic *, uint8_t *data, size_t length, bool isNotify) {
  Serial.printf("notify=%u len=%u kind=%s\n", length ? data[0] : 0, (unsigned)length, isNotify ? "notification" : "indication");
}

static String hex(const String &bytes) {
  String out;
  for (size_t i = 0; i < bytes.length(); i++) { char b[3]; snprintf(b, sizeof b, "%02x", (uint8_t)bytes[i]); out += b; }
  return out;
}

void setup() {
  Serial.begin(115200);
  BLEDevice::init("iterb-central");
  BLEScan *scan = BLEDevice::getScan();
  scan->setActiveScan(true);
  scan->setInterval(100);
  scan->setWindow(99);
  BLEScanResults *found = scan->start(2, false);
  BLEAdvertisedDevice *target = nullptr;
  for (int i = 0; i < found->getCount(); i++) {
    BLEAdvertisedDevice d = found->getDevice(i);
    Serial.printf("found name=%s rssi=%d addr=%s mfg=%s\n", d.getName().c_str(), d.getRSSI(), d.getAddress().toString().c_str(), hex(d.getManufacturerData()).c_str());
    if (d.getName() == "iterb-tag") target = new BLEAdvertisedDevice(d);
  }
  Serial.printf("scan-done count=%d\n", found->getCount());
  if (!target) { Serial.println("no-target"); return; }
  BLEClient *client = BLEDevice::createClient();
  if (!client->connect(target)) { Serial.println("connect-failed"); return; }
  Serial.println("connected");
  BLERemoteService *battery = client->getService(BATTERY);
  BLERemoteCharacteristic *level = battery ? battery->getCharacteristic(LEVEL) : nullptr;
  if (!level) { Serial.println("no-level"); return; }
  String v = level->readValue();
  Serial.printf("level=%u\n", v.length() ? (uint8_t)v[0] : 0);
  level->registerForNotify(onLevel);
  Serial.println("subscribed");
  BLERemoteService *control = client->getService(CONTROL);
  BLERemoteCharacteristic *command = control ? control->getCharacteristic(COMMAND) : nullptr;
  if (!command) { Serial.println("no-command"); return; }
  Serial.printf("wrote=%d\n", command->writeValue(String("hello-peripheral"), true) ? 1 : 0);
}

void loop() { delay(100); }
#endif
