/**
 * [INPUT]: 依赖 node:url 定位随包的 ESP8266 仿真替身。
 * [OUTPUT]: 对外提供 ESP8266_WRAPPED、esp8266SimVariant(arch) → {extraSources, properties}。
 * [POS]: sim/esp8266 的构建变体；仅在 ESP8266/ESP8285 接电路仿真时经 extraSources 与 --wrap 编入，普通设备构建不受影响。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fileURLToPath } from 'node:url';

export const ESP8266_WRAPPED = Object.freeze([
  'setup',
  'os_random', 'os_get_random',
  'system_adc_read',
  'twi_init', 'twi_setClock', 'twi_status', 'twi_writeTo', 'twi_readFrom',
  'esp2glue_netif_update', 'glue2esp_linkoutput', 'glue2esp_ifupdown',
  'wifi_set_event_handler_cb',
  'wifi_set_opmode', 'wifi_set_opmode_current', 'wifi_get_opmode', 'wifi_get_opmode_default',
  'wifi_station_set_config', 'wifi_station_set_config_current', 'wifi_station_get_config', 'wifi_station_get_config_default',
  'wifi_station_connect', 'wifi_station_disconnect', 'wifi_station_get_connect_status', 'wifi_station_get_rssi',
  'wifi_station_dhcpc_start', 'wifi_station_dhcpc_stop', 'wifi_station_dhcpc_status',
  'wifi_softap_set_config', 'wifi_softap_set_config_current', 'wifi_softap_get_config', 'wifi_softap_get_config_default',
  'wifi_softap_dhcps_start', 'wifi_softap_dhcps_stop', 'wifi_softap_dhcps_status',
  'wifi_softap_get_station_num', 'wifi_softap_get_station_info', 'wifi_softap_free_station_info',
  'wifi_get_ip_info', 'wifi_set_ip_info', 'wifi_get_macaddr', 'wifi_set_macaddr',
]);

/** 仅 esp8266 架构接电路时注入替身；其余架构返回空对象。 */
export function esp8266SimVariant(arch) {
  if (arch !== 'esp8266') return {};
  return {
    extraSources: [fileURLToPath(new URL('./firmware/esp8266_shim.cpp', import.meta.url))],
    properties: [`compiler.c.elf.extra_flags=${ESP8266_WRAPPED.map((name) => `-Wl,--wrap=${name}`).join(' ')}`],
  };
}
