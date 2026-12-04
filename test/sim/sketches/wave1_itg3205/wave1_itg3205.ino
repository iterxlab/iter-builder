// Wave 1 Models-A E2E: DFRobot_ITG3200@2.0.0 against the itg3205 descriptor over UNO hardware I2C.
// Verifies WHO_AM_I (0x68), absent address NACK (0x69), SMPLRT_DIV / DLPF_FS / PWR_MGM configuration,
// INT_STATUS RAW_DATA_RDY, raw & calibrated gyro + temperature before and after sim stimulus, and H_RESET.
#include <Wire.h>
#include <DFRobot_ITG3200.h>

DFRobot_ITG3200 gyro(&Wire, 0x68);

static int probeReg(uint8_t addr, uint8_t reg) {
  Wire.beginTransmission(addr);
  Wire.write(reg);
  if (Wire.endTransmission() != 0) return -1;
  if (Wire.requestFrom(addr, (uint8_t)1) != 1) return -1;
  return Wire.read();
}

static void readRawGyro(int16_t *rx, int16_t *ry, int16_t *rz) {
  Wire.beginTransmission(0x68);
  Wire.write((uint8_t)0x1D);
  Wire.endTransmission();
  Wire.requestFrom((uint8_t)0x68, (uint8_t)6);
  uint8_t b[6];
  for (uint8_t i = 0; i < 6; i++) b[i] = Wire.read();
  *rx = (int16_t)((b[0] << 8) | b[1]);
  *ry = (int16_t)((b[2] << 8) | b[3]);
  *rz = (int16_t)((b[4] << 8) | b[5]);
}

static void dump(const char *tag) {
  int16_t rx, ry, rz;
  float gx, gy, gz, temp;
  readRawGyro(&rx, &ry, &rz);
  gyro.readGyro(&gx, &gy, &gz);
  gyro.readTemp(&temp);
  Serial.print(tag); Serial.print(' ');
  Serial.print(rx); Serial.print(' '); Serial.print(ry); Serial.print(' '); Serial.print(rz); Serial.print(' ');
  Serial.print(gx, 3); Serial.print(' '); Serial.print(gy, 3); Serial.print(' '); Serial.print(gz, 3); Serial.print(' ');
  Serial.println(temp, 3);
}

void setup() {
  Serial.begin(115200);
  Wire.begin();
  int id = probeReg(0x68, 0x00);
  int bad = probeReg(0x69, 0x00);
  Serial.print("id "); Serial.print(id); Serial.print(' '); Serial.println(bad);

  gyro.begin(9, RANGE2000, BW042_SR1, PLL_XGYRO_REF, true, true);
  Serial.print("cfg ");
  Serial.print(gyro.getSamplerateDiv()); Serial.print(' ');
  Serial.print(gyro.getFSrange()); Serial.print(' ');
  Serial.print(gyro.getFilterBW()); Serial.print(' ');
  Serial.print(gyro.getClocksource()); Serial.print(' ');
  Serial.println(gyro.isRawdataReady() ? 1 : 0);

  dump("v1");
  Serial.println("ready1");
  delay(25);
  dump("v2");

  gyro.reset();
  Serial.print("reset ");
  Serial.print(gyro.getSamplerateDiv()); Serial.print(' ');
  Serial.println(gyro.getFSrange());
  Serial.println("WAVE1 done");
}

void loop() {}
