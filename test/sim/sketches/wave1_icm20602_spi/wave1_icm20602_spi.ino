// Wave 1 Models-A E2E: MPU9250_WE@1.2.17 (SPI_MODE0) against icm20602-spi over UNO hardware SPI.
// Verifies WHO_AM_I = 0x12, PWR_MGMT_1 wake, ±4g / ±500 dps scaling, and 6-axis + temp response to sim stimulus.
#include <SPI.h>
#include <MPU6500_WE.h>

class ICM20602_SPI : public MPU6500_WE {
  public:
    using MPU6500_WE::MPU6500_WE;
    bool init() { return MPU6500_WE::init(0x12); }
    int16_t rawTemp() { return readMPU9250Register16(0x41); }
};

ICM20602_SPI imu(&SPI, 10, true);

static void dump(const char *tag) {
  xyzFloat aRaw = imu.getAccRawValues();
  xyzFloat gRaw = imu.getGyrRawValues();
  int16_t tRaw = imu.rawTemp();
  Serial.print(tag); Serial.print(' ');
  Serial.print((int)aRaw.x); Serial.print(' '); Serial.print((int)aRaw.y); Serial.print(' '); Serial.print((int)aRaw.z); Serial.print(' ');
  Serial.print((int)gRaw.x); Serial.print(' '); Serial.print((int)gRaw.y); Serial.print(' '); Serial.print((int)gRaw.z); Serial.print(' ');
  Serial.println(tRaw);
}

void setup() {
  Serial.begin(115200);
  bool ok = imu.init();
  Serial.print("begin "); Serial.print(ok ? 1 : 0); Serial.print(' '); Serial.println(imu.whoAmI());
  imu.setGyrDLPF(MPU9250_DLPF_3);
  imu.setSampleRateDivider(9);
  imu.setAccRange(MPU9250_ACC_RANGE_4G);
  imu.setGyrRange(MPU9250_GYRO_RANGE_500);
  delay(25);
  dump("v1");
  Serial.println("ready1");
  delay(25);
  dump("v2");
  Serial.println("WAVE1 done");
}

void loop() {}
