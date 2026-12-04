// Wave 1 Models-A E2E: MPU9250_WE@1.2.17 (MPU6500_WE subclass for WHO_AM_I 0x12) against icm20602 over UNO I2C.
// Verifies PWR_MGMT_1 reset (0x41) -> wake, WHO_AM_I = 0x12, absent address failure (0x69),
// range switching (±2g/±250dps -> ±8g/±1000dps), and accel/gyro/temp (DS-000176 326.8 LSB/°C @ 25 °C) after sim stimulus.
#include <Wire.h>
#include <MPU6500_WE.h>

class ICM20602_WE : public MPU6500_WE {
  public:
    using MPU6500_WE::MPU6500_WE;
    bool init() { return MPU6500_WE::init(0x12); }
    int16_t rawTemp() { return readMPU9250Register16(0x41); }
    uint8_t readReg(uint8_t r) { return readMPU9250Register8(r); }
};

ICM20602_WE imu(&Wire, 0x68);
ICM20602_WE absent(&Wire, 0x69);

static void dump(const char *tag) {
  xyzFloat aRaw = imu.getAccRawValues();
  xyzFloat aG = imu.getGValues();
  xyzFloat gRaw = imu.getGyrRawValues();
  xyzFloat gDps = imu.getGyrValues();
  int16_t tRaw = imu.rawTemp();
  float tC = (float)tRaw / 326.8f + 25.0f;
  Serial.print(tag); Serial.print(' ');
  Serial.print((int)aRaw.x); Serial.print(' '); Serial.print((int)aRaw.y); Serial.print(' '); Serial.print((int)aRaw.z); Serial.print(' ');
  Serial.print((int)gRaw.x); Serial.print(' '); Serial.print((int)gRaw.y); Serial.print(' '); Serial.print((int)gRaw.z); Serial.print(' ');
  Serial.print(tRaw); Serial.print(' ');
  Serial.print(aG.x, 4); Serial.print(' '); Serial.print(gDps.z, 3); Serial.print(' '); Serial.println(tC, 3);
}

void setup() {
  Serial.begin(115200);
  Wire.begin();
  uint8_t pwrBefore = imu.readReg(0x6B);
  uint8_t cfgBefore = imu.readReg(0x1A);
  bool ok = imu.init();
  bool bad = absent.init();
  Serial.print("begin ");
  Serial.print(ok ? 1 : 0); Serial.print(' ');
  Serial.print(bad ? 1 : 0); Serial.print(' ');
  Serial.print(imu.whoAmI()); Serial.print(' ');
  Serial.print(pwrBefore); Serial.print(' ');
  Serial.println(cfgBefore);

  imu.setGyrDLPF(MPU9250_DLPF_3);
  imu.setSampleRateDivider(9);
  imu.setAccRange(MPU9250_ACC_RANGE_2G);
  imu.setGyrRange(MPU9250_GYRO_RANGE_250);
  delay(25);
  dump("v1");

  imu.setAccRange(MPU9250_ACC_RANGE_8G);
  imu.setGyrRange(MPU9250_GYRO_RANGE_1000);
  Serial.println("ready1");
  delay(25);
  dump("v2");
  Serial.println("WAVE1 done");
}

void loop() {}
