/**
 * [INPUT]: 依赖 ESP32-Camera 公开头文件 esp_camera.h（Apache-2.0，按 __has_include 检测），esp32_shim.cpp 导出的 iterb_cam_call，Arduino/ESP-IDF 的 ps_malloc / psramFound / gettimeofday。
 * [OUTPUT]: 按需提供 esp_camera_init / esp_camera_deinit / esp_camera_fb_get / esp_camera_fb_return / esp_camera_sensor_get / esp_camera_return_all / esp_camera_available_frames 的 __wrap_*：
 *           - 经典 ESP32（CONFIG_IDF_TARGET_ESP32）：esp-emu 1.3.0 未建模经典 ESP32 的 I2S0 并行相机 DMA，经行协议 v 帧直接与主机 ov-camera 设备模型协同，帧缓冲优先落入真实 PSRAM（ps_malloc）；
 *           - ESP32-S3 / S2 等其余芯片：直接穿透调用 __real_esp_camera_*，运行未经修改的 esp32-camera 库与 esp-emu 原生 LCD_CAM DVP + 硬件 SCCB I2C 联合仿真。
 * [POS]: sim/esp/firmware 的按需链接单元（build 的 onDemandSources），只在固件调用 esp_camera_* 时由链接器拉入，零成本不影响非相机固件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
#if __has_include("esp_camera.h")
#include "esp_camera.h"
#include <Arduino.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>

extern "C" {
esp_err_t __real_esp_camera_init(const camera_config_t *config);
esp_err_t __real_esp_camera_deinit(void);
camera_fb_t *__real_esp_camera_fb_get(void);
void __real_esp_camera_fb_return(camera_fb_t *fb);
sensor_t *__real_esp_camera_sensor_get(void);
void __real_esp_camera_return_all(void);
bool __real_esp_camera_available_frames(void);
size_t iterb_cam_call(const uint8_t *req, size_t reqLen, uint8_t *resp, size_t respCap);
}

#if CONFIG_IDF_TARGET_ESP32

namespace {

struct Dim { uint16_t w; uint16_t h; };
static const Dim kFrameDims[] = {
  {96, 96},     // FRAMESIZE_96X96
  {160, 120},   // FRAMESIZE_QQVGA
  {128, 128},   // FRAMESIZE_128X128
  {176, 144},   // FRAMESIZE_QCIF
  {240, 176},   // FRAMESIZE_HQVGA
  {240, 240},   // FRAMESIZE_240X240
  {320, 240},   // FRAMESIZE_QVGA
  {320, 320},   // FRAMESIZE_320X320
  {400, 296},   // FRAMESIZE_CIF
  {480, 320},   // FRAMESIZE_HVGA
  {640, 480},   // FRAMESIZE_VGA
  {800, 600},   // FRAMESIZE_SVGA
  {1024, 768},  // FRAMESIZE_XGA
  {1280, 720},  // FRAMESIZE_HD
  {1280, 1024}, // FRAMESIZE_SXGA
  {1600, 1200}, // FRAMESIZE_UXGA
  {1920, 1080}, // FRAMESIZE_FHD
  {720, 1280},  // FRAMESIZE_P_HD
  {864, 1536},  // FRAMESIZE_P_3MP
  {2048, 1536}, // FRAMESIZE_QXGA
  {2560, 1440}, // FRAMESIZE_QHD
  {2560, 1600}, // FRAMESIZE_WQXGA
  {1080, 1920}, // FRAMESIZE_P_FHD
  {2560, 1920}, // FRAMESIZE_QSXGA
  {2592, 1944}, // FRAMESIZE_5MP
};

static Dim dimsOf(framesize_t fs) {
  size_t idx = static_cast<size_t>(fs);
  if (idx < sizeof(kFrameDims) / sizeof(kFrameDims[0])) return kFrameDims[idx];
  return {320, 240};
}

static bool gInitialized = false;
static camera_fb_location_t gFbLocation = CAMERA_FB_IN_PSRAM;
static sensor_t gSensor = {};
static camera_fb_t gActiveFb = {};
static bool gFbInUse = false;

static void syncConfigToHost() {
  Dim d = dimsOf(gSensor.status.framesize);
  uint8_t req[6] = {
    4,
    static_cast<uint8_t>(gSensor.pixformat),
    static_cast<uint8_t>(d.w & 0xff), static_cast<uint8_t>(d.w >> 8),
    static_cast<uint8_t>(d.h & 0xff), static_cast<uint8_t>(d.h >> 8),
  };
  uint8_t resp[4] = {};
  iterb_cam_call(req, sizeof(req), resp, sizeof(resp));
}

static int simInitStatus(sensor_t *) { return 0; }
static int simReset(sensor_t *) { return 0; }
static int simSetPixformat(sensor_t *s, pixformat_t fmt) { s->pixformat = fmt; syncConfigToHost(); return 0; }
static int simSetFramesize(sensor_t *s, framesize_t fs) { s->status.framesize = fs; syncConfigToHost(); return 0; }
static int simSetQuality(sensor_t *s, int q) { s->status.quality = static_cast<uint8_t>(q); return 0; }
static int simSetContrast(sensor_t *s, int v) { s->status.contrast = static_cast<int8_t>(v); return 0; }
static int simSetBrightness(sensor_t *s, int v) { s->status.brightness = static_cast<int8_t>(v); return 0; }
static int simSetSaturation(sensor_t *s, int v) { s->status.saturation = static_cast<int8_t>(v); return 0; }
static int simSetSharpness(sensor_t *s, int v) { s->status.sharpness = static_cast<int8_t>(v); return 0; }
static int simSetDenoise(sensor_t *s, int v) { s->status.denoise = static_cast<uint8_t>(v); return 0; }
static int simSetGainceiling(sensor_t *s, gainceiling_t v) { s->status.gainceiling = static_cast<uint8_t>(v); return 0; }
static int simSetColorbar(sensor_t *s, int v) { s->status.colorbar = static_cast<uint8_t>(v); return 0; }
static int simSetWhitebal(sensor_t *s, int v) { s->status.awb = static_cast<uint8_t>(v); return 0; }
static int simSetGainCtrl(sensor_t *s, int v) { s->status.agc = static_cast<uint8_t>(v); return 0; }
static int simSetExposureCtrl(sensor_t *s, int v) { s->status.aec = static_cast<uint8_t>(v); return 0; }
static int simSetHmirror(sensor_t *s, int v) { s->status.hmirror = static_cast<uint8_t>(v); return 0; }
static int simSetVflip(sensor_t *s, int v) { s->status.vflip = static_cast<uint8_t>(v); return 0; }
static int simSetAec2(sensor_t *s, int v) { s->status.aec2 = static_cast<uint8_t>(v); return 0; }
static int simSetAwbGain(sensor_t *s, int v) { s->status.awb_gain = static_cast<uint8_t>(v); return 0; }
static int simSetAgcGain(sensor_t *s, int v) { s->status.agc_gain = static_cast<uint8_t>(v); return 0; }
static int simSetAecValue(sensor_t *s, int v) { s->status.aec_value = static_cast<uint16_t>(v); return 0; }
static int simSetSpecialEffect(sensor_t *s, int v) { s->status.special_effect = static_cast<uint8_t>(v); return 0; }
static int simSetWbMode(sensor_t *s, int v) { s->status.wb_mode = static_cast<uint8_t>(v); return 0; }
static int simSetAeLevel(sensor_t *s, int v) { s->status.ae_level = static_cast<int8_t>(v); return 0; }
static int simSetDcw(sensor_t *s, int v) { s->status.dcw = static_cast<uint8_t>(v); return 0; }
static int simSetBpc(sensor_t *s, int v) { s->status.bpc = static_cast<uint8_t>(v); return 0; }
static int simSetWpc(sensor_t *s, int v) { s->status.wpc = static_cast<uint8_t>(v); return 0; }
static int simSetRawGma(sensor_t *s, int v) { s->status.raw_gma = static_cast<uint8_t>(v); return 0; }
static int simSetLenc(sensor_t *s, int v) { s->status.lenc = static_cast<uint8_t>(v); return 0; }
static int simGetReg(sensor_t *, int reg, int mask) {
  uint8_t req[3] = {5, static_cast<uint8_t>(reg & 0xff), static_cast<uint8_t>((reg >> 8) & 0xff)};
  uint8_t resp[2] = {};
  size_t n = iterb_cam_call(req, sizeof(req), resp, sizeof(resp));
  if (n < 2 || !resp[0]) return -1;
  return resp[1] & (mask ? mask : 0xff);
}
static int simSetReg(sensor_t *, int reg, int mask, int value) {
  uint8_t v = static_cast<uint8_t>(value);
  if (mask && mask != 0xff) {
    int cur = simGetReg(nullptr, reg, 0xff);
    if (cur >= 0) v = static_cast<uint8_t>((cur & ~mask) | (value & mask));
  }
  uint8_t req[4] = {6, static_cast<uint8_t>(reg & 0xff), static_cast<uint8_t>((reg >> 8) & 0xff), v};
  uint8_t resp[2] = {};
  size_t n = iterb_cam_call(req, sizeof(req), resp, sizeof(resp));
  return (n >= 1 && resp[0]) ? 0 : -1;
}

static void initSensorTable() {
  memset(&gSensor, 0, sizeof(gSensor));
  gSensor.init_status = simInitStatus;
  gSensor.reset = simReset;
  gSensor.set_pixformat = simSetPixformat;
  gSensor.set_framesize = simSetFramesize;
  gSensor.set_contrast = simSetContrast;
  gSensor.set_brightness = simSetBrightness;
  gSensor.set_saturation = simSetSaturation;
  gSensor.set_sharpness = simSetSharpness;
  gSensor.set_denoise = simSetDenoise;
  gSensor.set_gainceiling = simSetGainceiling;
  gSensor.set_quality = simSetQuality;
  gSensor.set_colorbar = simSetColorbar;
  gSensor.set_whitebal = simSetWhitebal;
  gSensor.set_gain_ctrl = simSetGainCtrl;
  gSensor.set_exposure_ctrl = simSetExposureCtrl;
  gSensor.set_hmirror = simSetHmirror;
  gSensor.set_vflip = simSetVflip;
  gSensor.set_aec2 = simSetAec2;
  gSensor.set_awb_gain = simSetAwbGain;
  gSensor.set_agc_gain = simSetAgcGain;
  gSensor.set_aec_value = simSetAecValue;
  gSensor.set_special_effect = simSetSpecialEffect;
  gSensor.set_wb_mode = simSetWbMode;
  gSensor.set_ae_level = simSetAeLevel;
  gSensor.set_dcw = simSetDcw;
  gSensor.set_bpc = simSetBpc;
  gSensor.set_wpc = simSetWpc;
  gSensor.set_raw_gma = simSetRawGma;
  gSensor.set_lenc = simSetLenc;
  gSensor.get_reg = simGetReg;
  gSensor.set_reg = simSetReg;
}

static void releaseActiveFb() {
  if (gActiveFb.buf) {
    free(gActiveFb.buf);
    gActiveFb.buf = nullptr;
  }
  gActiveFb.len = 0;
  gFbInUse = false;
}

}  // namespace

extern "C" {

esp_err_t __wrap_esp_camera_init(const camera_config_t *config) {
  if (!config) return ESP_ERR_INVALID_ARG;
  if (config->pin_pwdn >= 0) {
    pinMode(config->pin_pwdn, OUTPUT);
    digitalWrite(config->pin_pwdn, LOW);
  }
  if (config->pin_reset >= 0) {
    pinMode(config->pin_reset, OUTPUT);
    digitalWrite(config->pin_reset, HIGH);
  }
  Dim d = dimsOf(config->frame_size);
  uint8_t req[8] = {
    0,
    static_cast<uint8_t>(config->pin_sccb_sda & 0xff),
    static_cast<uint8_t>(config->pin_sccb_scl & 0xff),
    static_cast<uint8_t>(config->pixel_format),
    static_cast<uint8_t>(d.w & 0xff), static_cast<uint8_t>(d.w >> 8),
    static_cast<uint8_t>(d.h & 0xff), static_cast<uint8_t>(d.h >> 8),
  };
  uint8_t resp[16] = {};
  size_t n = iterb_cam_call(req, sizeof(req), resp, sizeof(resp));
  if (n < 12 || resp[0] == 0) return ESP_ERR_CAMERA_NOT_DETECTED;

  initSensorTable();
  gSensor.id.PID = static_cast<uint16_t>(resp[2] | (resp[3] << 8));
  gSensor.id.VER = resp[4];
  gSensor.id.MIDH = resp[5];
  gSensor.id.MIDL = resp[6];
  gSensor.slv_addr = resp[7];
  gSensor.pixformat = config->pixel_format;
  gSensor.xclk_freq_hz = config->xclk_freq_hz;
  gSensor.status.framesize = config->frame_size;
  gSensor.status.quality = static_cast<uint8_t>(config->jpeg_quality);
  gFbLocation = config->fb_location;
  releaseActiveFb();
  gInitialized = true;
  return ESP_OK;
}

esp_err_t __wrap_esp_camera_deinit(void) {
  if (!gInitialized) return ESP_ERR_INVALID_STATE;
  uint8_t req[1] = {3};
  uint8_t resp[2] = {};
  iterb_cam_call(req, sizeof(req), resp, sizeof(resp));
  releaseActiveFb();
  gInitialized = false;
  return ESP_OK;
}

camera_fb_t *__wrap_esp_camera_fb_get(void) {
  if (!gInitialized) return nullptr;
  Dim d = dimsOf(gSensor.status.framesize);
  uint8_t req[6] = {
    1,
    static_cast<uint8_t>(gSensor.pixformat),
    static_cast<uint8_t>(d.w & 0xff), static_cast<uint8_t>(d.w >> 8),
    static_cast<uint8_t>(d.h & 0xff), static_cast<uint8_t>(d.h >> 8),
  };
  uint8_t meta[12] = {};
  size_t mn = iterb_cam_call(req, sizeof(req), meta, sizeof(meta));
  if (mn < 9 || meta[0] == 0) return nullptr;
  uint16_t w = static_cast<uint16_t>(meta[1] | (meta[2] << 8));
  uint16_t h = static_cast<uint16_t>(meta[3] | (meta[4] << 8));
  uint32_t len = static_cast<uint32_t>(meta[5])
    | (static_cast<uint32_t>(meta[6]) << 8)
    | (static_cast<uint32_t>(meta[7]) << 16)
    | (static_cast<uint32_t>(meta[8]) << 24);
  if (len == 0) return nullptr;

  releaseActiveFb();
  uint8_t *buf = nullptr;
  if (gFbLocation == CAMERA_FB_IN_PSRAM && psramFound()) {
    buf = static_cast<uint8_t *>(ps_malloc(len));
  }
  if (!buf) buf = static_cast<uint8_t *>(malloc(len));
  if (!buf) return nullptr;

  uint32_t at = 0;
  while (at < len) {
    uint16_t want = static_cast<uint16_t>((len - at) > 256 ? 256 : (len - at));
    uint8_t creq[7] = {
      2,
      static_cast<uint8_t>(at & 0xff), static_cast<uint8_t>((at >> 8) & 0xff),
      static_cast<uint8_t>((at >> 16) & 0xff), static_cast<uint8_t>((at >> 24) & 0xff),
      static_cast<uint8_t>(want & 0xff), static_cast<uint8_t>(want >> 8),
    };
    size_t got = iterb_cam_call(creq, sizeof(creq), buf + at, want);
    if (got == 0) { free(buf); return nullptr; }
    at += got;
  }

  gActiveFb.buf = buf;
  gActiveFb.len = len;
  gActiveFb.width = w;
  gActiveFb.height = h;
  gActiveFb.format = gSensor.pixformat;
  gettimeofday(&gActiveFb.timestamp, nullptr);
  gFbInUse = true;
  return &gActiveFb;
}

void __wrap_esp_camera_fb_return(camera_fb_t *fb) {
  if (fb == &gActiveFb) releaseActiveFb();
}

sensor_t *__wrap_esp_camera_sensor_get(void) {
  return gInitialized ? &gSensor : nullptr;
}

void __wrap_esp_camera_return_all(void) {
  releaseActiveFb();
}

bool __wrap_esp_camera_available_frames(void) {
  return gInitialized && !gFbInUse;
}

}  // extern "C"

#else  // ESP32-S3 / ESP32-S2: 直通真实 esp32-camera + esp-emu 原生 LCD_CAM DVP 联合仿真

extern "C" {
esp_err_t __wrap_esp_camera_init(const camera_config_t *config) { return __real_esp_camera_init(config); }
esp_err_t __wrap_esp_camera_deinit(void) { return __real_esp_camera_deinit(); }
camera_fb_t *__wrap_esp_camera_fb_get(void) { return __real_esp_camera_fb_get(); }
void __wrap_esp_camera_fb_return(camera_fb_t *fb) { __real_esp_camera_fb_return(fb); }
sensor_t *__wrap_esp_camera_sensor_get(void) { return __real_esp_camera_sensor_get(); }
void __wrap_esp_camera_return_all(void) { __real_esp_camera_return_all(); }
bool __wrap_esp_camera_available_frames(void) { return __real_esp_camera_available_frames(); }
}  // extern "C"

#endif  // CONFIG_IDF_TARGET_ESP32
#endif  // __has_include("esp_camera.h")
