/**
 * [INPUT]: 依赖 Arduino-ESP8266 3.1.2 核心公开头文件（Arduino.h、user_interface.h、twi.h）与 lwIP2 公开胶水接口（glue.h 声明的 esp2glue_* / glue2esp_* 符号）、SplitMix64 公有领域算法（Sebastiano Vigna）。
 * [OUTPUT]: 对外提供一组 __wrap_* 符号，经专用同步虚拟桥 MMIO（0x3FF40000，不占用 UART0）接入 iter-builder ESP8266 WASM 引擎：
 *           - 启动与确定性随机：setup 上报复位原因并向主机取本次启动种子，接管 os_random / os_get_random 替换为确定性 SplitMix64；
 *           - 模拟输入：system_adc_read 读主机 A0 电压；
 *           - I2C（Wire）：twi_init / twi_setClock / twi_writeTo / twi_readFrom / twi_status 接入主机 I2cBus（支持任意引脚对、重复起始、NACK）；
 *           - Wi-Fi STA + SoftAP（ESP8266WiFi + 真实 lwIP2 TCP/IP 栈）：接管 NonOS SDK Wi-Fi 控制入口与 glue2esp_linkoutput / glue2esp_ifupdown，经 0x3FF40020 调度回调在 ets_run_loop 安全边界注入 RX 以太网帧与 Wi-Fi 事件。
 * [POS]: sim/esp8266/firmware 的 ESP8266 族仿真替身；只在带电路的仿真构建中通过 extraSources 与 --wrap 链接，普通设备构建不受影响。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
#include <Arduino.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>

/* 规避 xtensa-lx106-elf-gcc 10.3 + ld 在 -mtext-section-literals 下对尾调用 jx 的符号地址松弛缺陷 */
#pragma GCC optimize ("no-optimize-sibling-calls")
#define SHIM_WRAP __attribute__((noinline))

extern "C" {
#include <user_interface.h>
#include <twi.h>
}

/* ------------------------------------------------------------------ *
 *  iter-builder 专用同步主机桥 MMIO（0x3FF40000..0x3FF400FF）
 *  完全独立于 UART0，不干扰用户 Serial 文本或二进制流
 * ------------------------------------------------------------------ */
static volatile uint32_t *const ITERB_MMIO = reinterpret_cast<volatile uint32_t *>(0x3FF40000u);
static constexpr uint32_t ITERB_MAGIC = 0x49544552u; /* 'ITER' */

enum IterbOp : uint32_t {
  OP_BOOT_SETUP       = 1,
  OP_SEED_GET         = 2,
  OP_ADC_READ         = 3,
  OP_I2C_INIT         = 10,
  OP_I2C_WRITE        = 11,
  OP_I2C_READ         = 12,
  OP_WIFI_STA_CONFIG  = 20,
  OP_WIFI_STA_CONNECT = 21,
  OP_WIFI_STA_DISCONN = 22,
  OP_WIFI_STA_GOT_IP  = 23,
  OP_WIFI_AP_CONFIG   = 24,
  OP_WIFI_AP_START    = 25,
  OP_WIFI_AP_STOP     = 26,
  OP_NET_TX           = 27,
  OP_NET_RX_PEEK      = 28,
  OP_NET_RX_POP       = 29,
  OP_WIFI_EVT_POP     = 30,
};

enum HostWifiEvt : uint32_t {
  HOST_EVT_NONE        = 0,
  HOST_EVT_STA_CONN    = 1,
  HOST_EVT_STA_DISCONN = 2,
  HOST_EVT_AP_JOINED   = 3,
  HOST_EVT_AP_LEFT     = 4,
};

static inline bool bridgePresent() {
  return ITERB_MMIO[4] == ITERB_MAGIC;
}

static inline uint32_t bridgeCall(uint32_t op, uint32_t a0 = 0, uint32_t a1 = 0, uint32_t a2 = 0, uint32_t a3 = 0) {
  ITERB_MMIO[0] = a0;
  ITERB_MMIO[1] = a1;
  ITERB_MMIO[2] = a2;
  ITERB_MMIO[3] = a3;
  ITERB_MMIO[4] = op;
  return ITERB_MMIO[5];
}

/* ------------------------------------------------------------------ *
 *  确定性随机数（SplitMix64，公有领域 / CC0）
 * ------------------------------------------------------------------ */
static uint64_t rngState = 0x9e3779b97f4a7c15ULL;

static uint32_t nextRand32() {
  uint64_t z = (rngState += 0x9e3779b97f4a7c15ULL);
  z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
  z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
  z ^= (z >> 31);
  return static_cast<uint32_t>(z);
}

extern "C" uint32_t __real_os_random(void);
extern "C" uint32_t __wrap_os_random(void) {
  if (!bridgePresent()) return __real_os_random();
  return nextRand32();
}

extern "C" int __real_os_get_random(unsigned char *buf, size_t len);
extern "C" int __wrap_os_get_random(unsigned char *buf, size_t len) {
  if (!bridgePresent()) return __real_os_get_random(buf, len);
  size_t i = 0;
  while (i < len) {
    uint32_t r = nextRand32();
    for (int b = 0; b < 4 && i < len; b++) {
      buf[i++] = static_cast<unsigned char>((r >> (b * 8)) & 0xFFu);
    }
  }
  return 0;
}

/* ------------------------------------------------------------------ *
 *  ADC（analogRead(A0) -> system_adc_read）
 * ------------------------------------------------------------------ */
extern "C" uint16 __real_system_adc_read(void);
extern "C" uint16 __wrap_system_adc_read(void) {
  if (!bridgePresent()) return __real_system_adc_read();
  uint32_t raw = bridgeCall(OP_ADC_READ);
  return static_cast<uint16>(raw > 1024u ? 1024u : raw);
}

/* ------------------------------------------------------------------ *
 *  I2C（Wire：twi_init / twi_setClock / twi_writeTo / twi_readFrom）
 * ------------------------------------------------------------------ */
static uint8_t i2cSda = 4;
static uint8_t i2cScl = 5;
static uint32_t i2cClockHz = 100000;

extern "C" void __real_twi_init(unsigned char sda, unsigned char scl);
extern "C" void __wrap_twi_init(unsigned char sda, unsigned char scl) {
  i2cSda = sda;
  i2cScl = scl;
  if (!bridgePresent()) { __real_twi_init(sda, scl); return; }
  bridgeCall(OP_I2C_INIT, sda, scl);
}

extern "C" void __real_twi_setClock(unsigned int freq);
extern "C" void __wrap_twi_setClock(unsigned int freq) {
  if (freq) i2cClockHz = freq;
  if (!bridgePresent()) { __real_twi_setClock(freq); return; }
}

extern "C" uint8_t __real_twi_status(void);
extern "C" uint8_t __wrap_twi_status(void) {
  if (!bridgePresent()) return __real_twi_status();
  return I2C_OK;
}

extern "C" uint8_t __real_twi_writeTo(unsigned char address, unsigned char *buf, unsigned int len, unsigned char sendStop);
extern "C" uint8_t __wrap_twi_writeTo(unsigned char address, unsigned char *buf, unsigned int len, unsigned char sendStop) {
  if (!bridgePresent()) return __real_twi_writeTo(address, buf, len, sendStop);
  uint32_t a0 = static_cast<uint32_t>(address & 0x7Fu) | (static_cast<uint32_t>(sendStop ? 1u : 0u) << 8);
  return static_cast<uint8_t>(bridgeCall(OP_I2C_WRITE, a0, reinterpret_cast<uintptr_t>(buf), len));
}

extern "C" uint8_t __real_twi_readFrom(unsigned char address, unsigned char *buf, unsigned int len, unsigned char sendStop);
extern "C" uint8_t __wrap_twi_readFrom(unsigned char address, unsigned char *buf, unsigned int len, unsigned char sendStop) {
  if (!bridgePresent()) return __real_twi_readFrom(address, buf, len, sendStop);
  uint32_t a0 = static_cast<uint32_t>(address & 0x7Fu) | (static_cast<uint32_t>(sendStop ? 1u : 0u) << 8);
  return static_cast<uint8_t>(bridgeCall(OP_I2C_READ, a0, reinterpret_cast<uintptr_t>(buf), len));
}

/* ------------------------------------------------------------------ *
 *  Wi-Fi STA + SoftAP（基于 Arduino-ESP8266 lwIP2 胶水接口）
 *  真实 lwIP2 TCP/IP / DHCP 客户端 / DHCP 服务器 / DNS / HTTP / MQTT 原样执行，
 *  仅在 L2 以太网帧与 NonOS SDK 关联控制边界接入主机 wifi-ap / wifi-client
 * ------------------------------------------------------------------ */
/* glue.h 已随 user_interface.h 间接引入，声明了全部 esp2glue_* / glue2esp_* 入口；仅需补充 NonOS DHCP server 弱声明 */
extern "C" {
  void dhcps_start(struct ip_info *info, void *netif) __attribute__((weak));
  void dhcps_stop(void) __attribute__((weak));
}

static uint8_t g_opmode = STATION_MODE;
static wifi_event_handler_cb_t g_wifi_cb = nullptr;

static struct station_config g_sta_cfg;
static bool g_sta_cfg_set = false;
static station_status_t g_sta_status = STATION_IDLE;
static bool g_sta_connected = false;
static bool g_sta_dhcp_en = true;
static bool g_sta_dhcp_running = false;
static struct ip_info g_sta_ip;
static struct ip_info g_sta_static_ip;
static uint8_t g_sta_mac[6] = { 0x18, 0xFE, 0x34, 0xEE, 0xB0, 0x01 };
static uint8_t g_sta_bssid[6] = { 0x02, 0x69, 0x74, 0x65, 0x72, 0x62 };

static struct softap_config g_ap_cfg;
static bool g_ap_cfg_set = false;
static bool g_ap_active = false;
static bool g_ap_dhcps_running = false;
static struct ip_info g_ap_ip;
static bool g_ap_ip_init = false;
static uint8_t g_ap_mac[6] = { 0x1A, 0xFE, 0x34, 0xEE, 0xB0, 0x01 };

struct ApPeerSlot {
  bool used;
  uint8_t mac[6];
  uint8_t aid;
  struct station_info info;
};
static ApPeerSlot g_ap_peers[4];

static bool g_shim_netif_updating = false;
static bool g_poll_registered = false;

static constexpr size_t TX_RELEASE_CAP = 32;
static void *g_tx_releases[TX_RELEASE_CAP];
static size_t g_tx_rel_head = 0;
static size_t g_tx_rel_count = 0;

static void ensureApIpDefault() {
  if (g_ap_ip_init) return;
  g_ap_ip_init = true;
  /* 192.168.4.1 / 255.255.255.0 / 192.168.4.1 (little-endian IPv4) */
  g_ap_ip.ip.addr      = 0x0104A8C0u;
  g_ap_ip.gw.addr      = 0x0104A8C0u;
  g_ap_ip.netmask.addr = 0x00FFFFFFu;
}

static size_t boundedStrlen(const uint8_t *s, size_t maxLen) {
  size_t n = 0;
  while (n < maxLen && s[n] != 0) n++;
  return n;
}

static void dispatchWifiEvent(System_Event_t *ev) {
  if (g_wifi_cb) g_wifi_cb(ev);
}

extern "C" void __real_esp2glue_netif_update(int netif_idx, uint32_t ip, uint32_t mask, uint32_t gw, size_t hwlen, const uint8_t *hwaddr, uint16_t mtu);

static void shimNetifUpdate(int idx, uint32_t ip, uint32_t mask, uint32_t gw, const uint8_t *mac) {
  g_shim_netif_updating = true;
  __real_esp2glue_netif_update(idx, ip, mask, gw, 6, mac, 1500);
  g_shim_netif_updating = false;
}

static void staBringDown(uint8_t reason) {
  bool wasConnected = g_sta_connected;
  g_sta_connected = false;
  if (g_sta_dhcp_running) {
    esp2glue_dhcp_stop(STATION_IF);
    g_sta_dhcp_running = false;
  }
  g_sta_ip.ip.addr = 0;
  g_sta_ip.netmask.addr = 0;
  g_sta_ip.gw.addr = 0;
  shimNetifUpdate(STATION_IF, 0, 0, 0, g_sta_mac);
  esp2glue_netif_set_up1down0(STATION_IF, 0);
  if (wasConnected || reason != 0) {
    System_Event_t ev;
    memset(&ev, 0, sizeof ev);
    ev.event = EVENT_STAMODE_DISCONNECTED;
    size_t slen = boundedStrlen(g_sta_cfg.ssid, 32);
    memcpy(ev.event_info.disconnected.ssid, g_sta_cfg.ssid, slen);
    ev.event_info.disconnected.ssid_len = static_cast<uint8>(slen);
    memcpy(ev.event_info.disconnected.bssid, g_sta_bssid, 6);
    ev.event_info.disconnected.reason = reason ? reason : REASON_ASSOC_LEAVE;
    dispatchWifiEvent(&ev);
  }
}

static void staBringUp(const uint8_t *bssid, uint8_t channel) {
  if (bssid) memcpy(g_sta_bssid, bssid, 6);
  g_sta_connected = true;
  {
    System_Event_t ev;
    memset(&ev, 0, sizeof ev);
    ev.event = EVENT_STAMODE_CONNECTED;
    size_t slen = boundedStrlen(g_sta_cfg.ssid, 32);
    memcpy(ev.event_info.connected.ssid, g_sta_cfg.ssid, slen);
    ev.event_info.connected.ssid_len = static_cast<uint8>(slen);
    memcpy(ev.event_info.connected.bssid, g_sta_bssid, 6);
    ev.event_info.connected.channel = channel ? channel : 1;
    dispatchWifiEvent(&ev);
  }
  if (g_sta_dhcp_running) {
    esp2glue_dhcp_stop(STATION_IF);
    g_sta_dhcp_running = false;
  }
  uint32_t ip = g_sta_dhcp_en ? 0u : g_sta_static_ip.ip.addr;
  uint32_t mask = g_sta_dhcp_en ? 0u : g_sta_static_ip.netmask.addr;
  uint32_t gw = g_sta_dhcp_en ? 0u : g_sta_static_ip.gw.addr;
  shimNetifUpdate(STATION_IF, ip, mask, gw, g_sta_mac);
  if (!(g_opmode & SOFTAP_MODE)) {
    esp2glue_netif_set_up1down0(SOFTAP_IF, 0);
  }
  esp2glue_netif_set_up1down0(STATION_IF, 1);
  esp2glue_netif_set_default(STATION_IF);
  if (g_sta_dhcp_en) {
    err_glue_t rc = esp2glue_dhcp_start(STATION_IF);
    g_sta_dhcp_running = (rc == GLUE_ERR_OK);
  } else if (ip != 0u) {
    g_sta_ip = g_sta_static_ip;
    g_sta_status = STATION_GOT_IP;
    bridgeCall(OP_WIFI_STA_GOT_IP, ip, mask, gw);
    System_Event_t ev;
    memset(&ev, 0, sizeof ev);
    ev.event = EVENT_STAMODE_GOT_IP;
    ev.event_info.got_ip.ip.addr = ip;
    ev.event_info.got_ip.mask.addr = mask;
    ev.event_info.got_ip.gw.addr = gw;
    dispatchWifiEvent(&ev);
  }
}

static void apPeerAdd(const uint8_t *mac, uint8_t aid) {
  for (auto &s : g_ap_peers) {
    if (s.used && memcmp(s.mac, mac, 6) == 0) return;
  }
  for (auto &s : g_ap_peers) {
    if (!s.used) {
      s.used = true;
      memcpy(s.mac, mac, 6);
      s.aid = aid ? aid : 1;
      memset(&s.info, 0, sizeof s.info);
      memcpy(s.info.bssid, mac, 6);
      System_Event_t ev;
      memset(&ev, 0, sizeof ev);
      ev.event = EVENT_SOFTAPMODE_STACONNECTED;
      memcpy(ev.event_info.sta_connected.mac, mac, 6);
      ev.event_info.sta_connected.aid = s.aid;
      dispatchWifiEvent(&ev);
      return;
    }
  }
}

static void apPeerRemove(const uint8_t *mac) {
  for (auto &s : g_ap_peers) {
    if (s.used && memcmp(s.mac, mac, 6) == 0) {
      uint8_t aid = s.aid;
      s.used = false;
      System_Event_t ev;
      memset(&ev, 0, sizeof ev);
      ev.event = EVENT_SOFTAPMODE_STADISCONNECTED;
      memcpy(ev.event_info.sta_disconnected.mac, mac, 6);
      ev.event_info.sta_disconnected.aid = aid;
      dispatchWifiEvent(&ev);
      return;
    }
  }
}

/* 在 NonOS SDK 安全调度点（ets_run_loop）被 WASM 引擎调用：
 * 1) 释放已消费的 TX pbuf 引用；
 * 2) 投递主机排队的 Wi-Fi 状态事件；
 * 3) 把主机排队的 RX 以太网帧交给真实 lwIP2（STA=0 / SoftAP=1）。 */
extern "C" void iterb_net_poll(void) {
  if (!bridgePresent()) return;

  size_t rels = g_tx_rel_count;
  while (rels-- && g_tx_rel_count > 0) {
    void *ref = g_tx_releases[g_tx_rel_head];
    g_tx_rel_head = (g_tx_rel_head + 1) % TX_RELEASE_CAP;
    g_tx_rel_count--;
    esp2glue_pbuf_freed(ref);
  }

  uint8_t evtBuf[48];
  for (int i = 0; i < 8; i++) {
    uint32_t kind = bridgeCall(OP_WIFI_EVT_POP, reinterpret_cast<uintptr_t>(evtBuf), sizeof evtBuf);
    if (kind == HOST_EVT_NONE) break;
    if (kind == HOST_EVT_STA_CONN) {
      staBringUp(evtBuf, evtBuf[6]);
    } else if (kind == HOST_EVT_STA_DISCONN) {
      uint8_t status = evtBuf[0];
      uint8_t reason = evtBuf[1];
      g_sta_status = static_cast<station_status_t>(status);
      staBringDown(reason);
    } else if (kind == HOST_EVT_AP_JOINED) {
      apPeerAdd(evtBuf, evtBuf[6]);
    } else if (kind == HOST_EVT_AP_LEFT) {
      apPeerRemove(evtBuf);
    }
  }

  for (int i = 0; i < 8; i++) {
    uint32_t peek = bridgeCall(OP_NET_RX_PEEK);
    if (peek == 0) break;
    int netifIdx = static_cast<int>((peek >> 16) & 0xFFFFu);
    size_t len = static_cast<size_t>(peek & 0xFFFFu);
    void *pbuf = nullptr;
    void *data = nullptr;
    esp2glue_alloc_for_recv(len, &pbuf, &data);
    if (!pbuf || !data) break;
    bridgeCall(OP_NET_RX_POP, reinterpret_cast<uintptr_t>(data), len);
    esp2glue_ethernet_input(netifIdx, pbuf);
  }
}

static void registerNetPoll() {
  if (!g_poll_registered && bridgePresent()) {
    g_poll_registered = true;
    ITERB_MMIO[8] = static_cast<uint32_t>(reinterpret_cast<uintptr_t>(&iterb_net_poll));
  }
}

extern "C" SHIM_WRAP void __wrap_esp2glue_netif_update(int netif_idx, uint32_t ip, uint32_t mask, uint32_t gw, size_t hwlen, const uint8_t *hwaddr, uint16_t mtu) {
  if (!bridgePresent()) {
    __real_esp2glue_netif_update(netif_idx, ip, mask, gw, hwlen, hwaddr, mtu);
    asm volatile("" ::: "memory");
    return;
  }
  /* 阻止闭源 SDK 在我们已接管该 netif 后用空地址覆写 */
  if (!g_shim_netif_updating && ((netif_idx == STATION_IF && g_sta_connected) || (netif_idx == SOFTAP_IF && g_ap_active))) {
    return;
  }
  __real_esp2glue_netif_update(netif_idx, ip, mask, gw, hwlen, hwaddr, mtu);
  asm volatile("" ::: "memory");
}

extern "C" err_glue_t __real_glue2esp_linkoutput(int netif_idx, void *ref2save, void *data, size_t size);
extern "C" err_glue_t __wrap_glue2esp_linkoutput(int netif_idx, void *ref2save, void *data, size_t size) {
  if (!bridgePresent()) return __real_glue2esp_linkoutput(netif_idx, ref2save, data, size);
  registerNetPoll();
  if (size < 14 || size > 1518 || !data || g_tx_rel_count >= TX_RELEASE_CAP) return GLUE_ERR_IF;
  if (netif_idx == STATION_IF && !g_sta_connected) return GLUE_ERR_IF;
  if (netif_idx == SOFTAP_IF && !g_ap_active) return GLUE_ERR_IF;
  uint32_t ok = bridgeCall(OP_NET_TX, static_cast<uint32_t>(netif_idx), reinterpret_cast<uintptr_t>(data), static_cast<uint32_t>(size));
  if (!ok) return GLUE_ERR_MEM;
  g_tx_releases[(g_tx_rel_head + g_tx_rel_count++) % TX_RELEASE_CAP] = ref2save;
  return GLUE_ERR_OK;
}

extern "C" void __real_glue2esp_ifupdown(int netif_idx, uint32_t ip, uint32_t mask, uint32_t gw);
extern "C" void __wrap_glue2esp_ifupdown(int netif_idx, uint32_t ip, uint32_t mask, uint32_t gw) {
  if (!bridgePresent()) { __real_glue2esp_ifupdown(netif_idx, ip, mask, gw); return; }
  if (netif_idx != STATION_IF) return;
  bool changed = (ip != 0u) && (ip != g_sta_ip.ip.addr || mask != g_sta_ip.netmask.addr || gw != g_sta_ip.gw.addr);
  g_sta_ip.ip.addr = ip;
  g_sta_ip.netmask.addr = mask;
  g_sta_ip.gw.addr = gw;
  if (changed && g_sta_connected) {
    g_sta_status = STATION_GOT_IP;
    bridgeCall(OP_WIFI_STA_GOT_IP, ip, mask, gw);
    System_Event_t ev;
    memset(&ev, 0, sizeof ev);
    ev.event = EVENT_STAMODE_GOT_IP;
    ev.event_info.got_ip.ip.addr = ip;
    ev.event_info.got_ip.mask.addr = mask;
    ev.event_info.got_ip.gw.addr = gw;
    dispatchWifiEvent(&ev);
  }
}

extern "C" void __real_wifi_set_event_handler_cb(wifi_event_handler_cb_t cb);
extern "C" void __wrap_wifi_set_event_handler_cb(wifi_event_handler_cb_t cb) {
  g_wifi_cb = cb;
  registerNetPoll();
  __real_wifi_set_event_handler_cb(cb);
}

static bool setOpmodeImpl(uint8 opmode) {
  uint8 old = g_opmode;
  g_opmode = opmode;
  registerNetPoll();
  if (!(opmode & STATION_MODE) && g_sta_connected) {
    g_sta_status = STATION_IDLE;
    staBringDown(REASON_ASSOC_LEAVE);
    bridgeCall(OP_WIFI_STA_DISCONN);
  }
  if (!(opmode & SOFTAP_MODE)) {
    esp2glue_netif_set_up1down0(SOFTAP_IF, 0);
    if (g_ap_active) {
      g_ap_active = false;
      if (g_ap_dhcps_running && dhcps_stop) { dhcps_stop(); g_ap_dhcps_running = false; }
      bridgeCall(OP_WIFI_AP_STOP);
    }
  }
  if (old != opmode) {
    System_Event_t ev;
    memset(&ev, 0, sizeof ev);
    ev.event = EVENT_OPMODE_CHANGED;
    ev.event_info.opmode_changed.old_opmode = old;
    ev.event_info.opmode_changed.new_opmode = opmode;
    dispatchWifiEvent(&ev);
  }
  return true;
}

extern "C" bool __real_wifi_set_opmode(uint8 opmode);
extern "C" bool __wrap_wifi_set_opmode(uint8 opmode) {
  if (!bridgePresent()) return __real_wifi_set_opmode(opmode);
  return setOpmodeImpl(opmode);
}

extern "C" bool __real_wifi_set_opmode_current(uint8 opmode);
extern "C" bool __wrap_wifi_set_opmode_current(uint8 opmode) {
  if (!bridgePresent()) return __real_wifi_set_opmode_current(opmode);
  return setOpmodeImpl(opmode);
}

extern "C" uint8 __real_wifi_get_opmode(void);
extern "C" uint8 __wrap_wifi_get_opmode(void) {
  if (!bridgePresent()) return __real_wifi_get_opmode();
  return g_opmode;
}

extern "C" uint8 __real_wifi_get_opmode_default(void);
extern "C" uint8 __wrap_wifi_get_opmode_default(void) {
  if (!bridgePresent()) return __real_wifi_get_opmode_default();
  return g_opmode;
}

static bool setStaConfigImpl(struct station_config *config) {
  if (!config) return false;
  g_sta_cfg = *config;
  g_sta_cfg_set = true;
  registerNetPoll();
  size_t slen = boundedStrlen(config->ssid, 32);
  size_t plen = boundedStrlen(config->password, 64);
  uint32_t auth = static_cast<uint32_t>(config->threshold.authmode) & 0xFFu;
  bridgeCall(OP_WIFI_STA_CONFIG,
             reinterpret_cast<uintptr_t>(config->ssid), static_cast<uint32_t>(slen),
             reinterpret_cast<uintptr_t>(config->password), static_cast<uint32_t>(plen) | (auth << 8));
  return true;
}

extern "C" bool __real_wifi_station_set_config(struct station_config *config);
extern "C" bool __wrap_wifi_station_set_config(struct station_config *config) {
  if (!bridgePresent()) return __real_wifi_station_set_config(config);
  return setStaConfigImpl(config);
}

extern "C" bool __real_wifi_station_set_config_current(struct station_config *config);
extern "C" bool __wrap_wifi_station_set_config_current(struct station_config *config) {
  if (!bridgePresent()) return __real_wifi_station_set_config_current(config);
  return setStaConfigImpl(config);
}

extern "C" bool __real_wifi_station_get_config(struct station_config *config);
extern "C" bool __wrap_wifi_station_get_config(struct station_config *config) {
  if (!bridgePresent()) return __real_wifi_station_get_config(config);
  if (!config) return false;
  if (g_sta_cfg_set) *config = g_sta_cfg; else memset(config, 0, sizeof *config);
  return true;
}

extern "C" bool __real_wifi_station_get_config_default(struct station_config *config);
extern "C" bool __wrap_wifi_station_get_config_default(struct station_config *config) {
  if (!bridgePresent()) return __real_wifi_station_get_config_default(config);
  if (!config) return false;
  if (g_sta_cfg_set) *config = g_sta_cfg; else memset(config, 0, sizeof *config);
  return true;
}

extern "C" bool __real_wifi_station_connect(void);
extern "C" bool __wrap_wifi_station_connect(void) {
  if (!bridgePresent()) return __real_wifi_station_connect();
  registerNetPoll();
  if (!(g_opmode & STATION_MODE)) return false;
  g_sta_status = STATION_CONNECTING;
  bridgeCall(OP_WIFI_STA_CONNECT);
  return true;
}

extern "C" bool __real_wifi_station_disconnect(void);
extern "C" bool __wrap_wifi_station_disconnect(void) {
  if (!bridgePresent()) return __real_wifi_station_disconnect();
  g_sta_status = STATION_IDLE;
  staBringDown(REASON_ASSOC_LEAVE);
  bridgeCall(OP_WIFI_STA_DISCONN);
  return true;
}

extern "C" station_status_t __real_wifi_station_get_connect_status(void);
extern "C" station_status_t __wrap_wifi_station_get_connect_status(void) {
  if (!bridgePresent()) return __real_wifi_station_get_connect_status();
  return g_sta_status;
}

extern "C" sint8 __real_wifi_station_get_rssi(void);
extern "C" sint8 __wrap_wifi_station_get_rssi(void) {
  if (!bridgePresent()) return __real_wifi_station_get_rssi();
  return g_sta_connected ? -45 : 31;
}

extern "C" bool __real_wifi_station_dhcpc_start(void);
extern "C" bool __wrap_wifi_station_dhcpc_start(void) {
  if (!bridgePresent()) return __real_wifi_station_dhcpc_start();
  g_sta_dhcp_en = true;
  if (g_sta_connected && !g_sta_dhcp_running) {
    g_sta_dhcp_running = (esp2glue_dhcp_start(STATION_IF) == GLUE_ERR_OK);
  }
  return true;
}

extern "C" bool __real_wifi_station_dhcpc_stop(void);
extern "C" bool __wrap_wifi_station_dhcpc_stop(void) {
  if (!bridgePresent()) return __real_wifi_station_dhcpc_stop();
  g_sta_dhcp_en = false;
  if (g_sta_dhcp_running) {
    esp2glue_dhcp_stop(STATION_IF);
    g_sta_dhcp_running = false;
  }
  return true;
}

extern "C" enum dhcp_status __real_wifi_station_dhcpc_status(void);
extern "C" enum dhcp_status __wrap_wifi_station_dhcpc_status(void) {
  if (!bridgePresent()) return __real_wifi_station_dhcpc_status();
  return g_sta_dhcp_en ? DHCP_STARTED : DHCP_STOPPED;
}

static bool setApConfigImpl(struct softap_config *config) {
  if (!config) return false;
  g_ap_cfg = *config;
  g_ap_cfg_set = true;
  registerNetPoll();
  ensureApIpDefault();
  size_t slen = config->ssid_len ? config->ssid_len : boundedStrlen(config->ssid, 32);
  if (slen > 32) slen = 32;
  size_t plen = boundedStrlen(config->password, 64);
  uint32_t auth = static_cast<uint32_t>(config->authmode) & 0xFFu;
  bridgeCall(OP_WIFI_AP_CONFIG,
             reinterpret_cast<uintptr_t>(config->ssid), static_cast<uint32_t>(slen),
             reinterpret_cast<uintptr_t>(config->password), static_cast<uint32_t>(plen) | (auth << 8));
  if (slen == 0 && g_ap_active) {
    g_ap_active = false;
    bridgeCall(OP_WIFI_AP_STOP);
  }
  return true;
}

extern "C" bool __real_wifi_softap_set_config(struct softap_config *config);
extern "C" bool __wrap_wifi_softap_set_config(struct softap_config *config) {
  if (!bridgePresent()) return __real_wifi_softap_set_config(config);
  return setApConfigImpl(config);
}

extern "C" bool __real_wifi_softap_set_config_current(struct softap_config *config);
extern "C" bool __wrap_wifi_softap_set_config_current(struct softap_config *config) {
  if (!bridgePresent()) return __real_wifi_softap_set_config_current(config);
  return setApConfigImpl(config);
}

extern "C" bool __real_wifi_softap_get_config(struct softap_config *config);
extern "C" bool __wrap_wifi_softap_get_config(struct softap_config *config) {
  if (!bridgePresent()) return __real_wifi_softap_get_config(config);
  if (!config) return false;
  if (g_ap_cfg_set) *config = g_ap_cfg; else memset(config, 0, sizeof *config);
  return true;
}

extern "C" bool __real_wifi_softap_get_config_default(struct softap_config *config);
extern "C" bool __wrap_wifi_softap_get_config_default(struct softap_config *config) {
  if (!bridgePresent()) return __real_wifi_softap_get_config_default(config);
  if (!config) return false;
  if (g_ap_cfg_set) *config = g_ap_cfg; else memset(config, 0, sizeof *config);
  return true;
}

extern "C" bool __real_wifi_softap_dhcps_start(void);
extern "C" bool __wrap_wifi_softap_dhcps_start(void) {
  if (!bridgePresent()) return __real_wifi_softap_dhcps_start();
  registerNetPoll();
  ensureApIpDefault();
  g_ap_active = true;
  shimNetifUpdate(SOFTAP_IF, g_ap_ip.ip.addr, g_ap_ip.netmask.addr, g_ap_ip.gw.addr, g_ap_mac);
  esp2glue_netif_set_up1down0(SOFTAP_IF, 1);
  if (!(g_opmode & STATION_MODE)) {
    esp2glue_netif_set_default(SOFTAP_IF);
  }
  esp2glue_dhcps_start(&g_ap_ip);
  g_ap_dhcps_running = true;
  bridgeCall(OP_WIFI_AP_START, g_ap_ip.ip.addr, g_ap_ip.netmask.addr, g_ap_ip.gw.addr);
  return true;
}

extern "C" bool __real_wifi_softap_dhcps_stop(void);
extern "C" bool __wrap_wifi_softap_dhcps_stop(void) {
  if (!bridgePresent()) return __real_wifi_softap_dhcps_stop();
  if (g_ap_dhcps_running && dhcps_stop) dhcps_stop();
  g_ap_dhcps_running = false;
  return true;
}

extern "C" enum dhcp_status __real_wifi_softap_dhcps_status(void);
extern "C" enum dhcp_status __wrap_wifi_softap_dhcps_status(void) {
  if (!bridgePresent()) return __real_wifi_softap_dhcps_status();
  return g_ap_dhcps_running ? DHCP_STARTED : DHCP_STOPPED;
}

extern "C" uint8 __real_wifi_softap_get_station_num(void);
extern "C" uint8 __wrap_wifi_softap_get_station_num(void) {
  if (!bridgePresent()) return __real_wifi_softap_get_station_num();
  uint8 n = 0;
  for (const auto &s : g_ap_peers) if (s.used) n++;
  return n;
}

extern "C" struct station_info *__real_wifi_softap_get_station_info(void);
extern "C" struct station_info *__wrap_wifi_softap_get_station_info(void) {
  if (!bridgePresent()) return __real_wifi_softap_get_station_info();
  struct station_info *head = nullptr;
  struct station_info **tail = &head;
  for (auto &s : g_ap_peers) {
    if (!s.used) continue;
    s.info.next.stqe_next = nullptr;
    *tail = &s.info;
    tail = &s.info.next.stqe_next;
  }
  return head;
}

extern "C" void __real_wifi_softap_free_station_info(void);
extern "C" void __wrap_wifi_softap_free_station_info(void) {
  if (!bridgePresent()) __real_wifi_softap_free_station_info();
}

extern "C" bool __real_wifi_get_ip_info(uint8 if_index, struct ip_info *info);
extern "C" bool __wrap_wifi_get_ip_info(uint8 if_index, struct ip_info *info) {
  if (!bridgePresent()) return __real_wifi_get_ip_info(if_index, info);
  if (!info) return false;
  if (if_index == STATION_IF) { *info = g_sta_ip; return true; }
  if (if_index == SOFTAP_IF) { ensureApIpDefault(); *info = g_ap_ip; return true; }
  return false;
}

extern "C" bool __real_wifi_set_ip_info(uint8 if_index, struct ip_info *info);
extern "C" bool __wrap_wifi_set_ip_info(uint8 if_index, struct ip_info *info) {
  if (!bridgePresent()) return __real_wifi_set_ip_info(if_index, info);
  if (!info) return false;
  if (if_index == STATION_IF) {
    g_sta_static_ip = *info;
    if (!g_sta_dhcp_en) {
      g_sta_ip = *info;
      if (g_sta_connected) {
        shimNetifUpdate(STATION_IF, info->ip.addr, info->netmask.addr, info->gw.addr, g_sta_mac);
        bridgeCall(OP_WIFI_STA_GOT_IP, info->ip.addr, info->netmask.addr, info->gw.addr);
      }
    }
    return true;
  }
  if (if_index == SOFTAP_IF) {
    g_ap_ip_init = true;
    g_ap_ip = *info;
    if (g_ap_active) {
      shimNetifUpdate(SOFTAP_IF, g_ap_ip.ip.addr, g_ap_ip.netmask.addr, g_ap_ip.gw.addr, g_ap_mac);
    }
    return true;
  }
  return false;
}

extern "C" bool __real_wifi_get_macaddr(uint8 if_index, uint8 *macaddr);
extern "C" bool __wrap_wifi_get_macaddr(uint8 if_index, uint8 *macaddr) {
  if (!bridgePresent()) return __real_wifi_get_macaddr(if_index, macaddr);
  if (!macaddr) return false;
  memcpy(macaddr, if_index == SOFTAP_IF ? g_ap_mac : g_sta_mac, 6);
  return true;
}

extern "C" bool __real_wifi_set_macaddr(uint8 if_index, uint8 *macaddr);
extern "C" bool __wrap_wifi_set_macaddr(uint8 if_index, uint8 *macaddr) {
  if (!bridgePresent()) return __real_wifi_set_macaddr(if_index, macaddr);
  if (!macaddr) return false;
  memcpy(if_index == SOFTAP_IF ? g_ap_mac : g_sta_mac, macaddr, 6);
  return true;
}

/* ------------------------------------------------------------------ *
 *  启动事实（setup() 入口，ESP8266 Arduino.h 声明为 extern "C" void setup(void)）
 * ------------------------------------------------------------------ */
extern "C" void __real_setup(void);
extern "C" void __wrap_setup(void) {
  if (bridgePresent()) {
    registerNetPoll();
    struct rst_info *ri = system_get_rst_info();
    uint32_t reason = ri ? ri->reason : 0u;
    bridgeCall(OP_BOOT_SETUP, reason);
    uint64_t seed = 0;
    bridgeCall(OP_SEED_GET, reinterpret_cast<uintptr_t>(&seed), sizeof seed);
    if (seed) rngState = seed;
  }
  __real_setup();
}
