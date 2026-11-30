/**
 * [INPUT]: 依赖 ./nvs 的 nvsPartition，build/data 的 parsePartitionTable，core/errors；电路规范化结果（wifi-ap 的 ssid/password/auth/provisioned）。
 *          键名与取值形状取自 arduino-esp32 3.3.12（ESP-IDF 5.5）Wi-Fi 驱动自己写下的 NVS 内容（真实固件 WiFi.begin(ssid, pass) 后用 nvs_entry_find / nvs_get_blob 读出）：
 *          命名空间 nvs.net80211；sta.ssid = blob 36 字节（u32 小端长度 + 32 字节 SSID）；sta.pswd = blob 65 字节（64 字节口令 + NUL）；sta.minauth = u8（认证门槛，WPA2_PSK = 3）。
 * [OUTPUT]: 对外提供 provisionedStation(circuit) → {device, ssid, password, auth}|null、wifiStationNvs(seed) → NVS 命名空间表、seedNvs({partitions, seed}) → {offset, image, label}。
 * [POS]: sim/esp 的“已配网设备”：固件启动前把电路里 wifi-ap 的凭据写进 Wi-Fi 驱动持久化它们的地方（nvs 分区），等同于真机配过网再上电；
 *        WiFi.begin() 不带参数、WiFiManager.autoConnect() 这类读存储凭据的固件不用改就能连上虚拟热点。固件自己传字面量凭据时照常以固件为准。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../core/errors.mjs';
import { parsePartitionTable } from '../../build/data.mjs';
import { nvsPartition } from './nvs.mjs';

const WIFI_NAMESPACE = 'nvs.net80211';
const SSID_BYTES = 32;
const PASSWORD_BYTES = 64;
/* wifi_auth_mode_t：门槛 OPEN = 0、WPA2_PSK = 3（Arduino WiFi.begin(ssid, pass) 存下的就是 3；门槛是“最低接受”，WPA2/WPA3 热点都连得上） */
const MIN_AUTH = { open: 0, 'wpa2-psk': 3, 'wpa2-wpa3': 3, 'wpa3-sae': 3 };
/* ESP-IDF 的 NVS 分区：type data（1）、subtype nvs（2）；nvs_flash_init 用的默认分区名是 "nvs"（NVS_DEFAULT_PART_NAME） */
const NVS_PARTITION = { type: 1, subtype: 2, label: 'nvs' };

const invalid = (message, fix) => fail('SIM_CIRCUIT_INVALID', message, { exit: EXIT.USAGE, fix });

/** 电路里要写进存储的那台热点（provisioned 为真的 wifi-ap）；驱动只存一套 STA 凭据，所以最多一台。 */
export function provisionedStation(circuit) {
  const aps = circuit.devices.filter((d) => d.type === 'wifi-ap' && d.params.provisioned);
  if (aps.length > 1) throw invalid(`wifi-ap ${aps.map((d) => `"${d.id}"`).join(', ')} are all provisioned, but the Wi-Fi driver stores one set of station credentials`, 'set provisioned: false on all but one wifi-ap');
  if (!aps.length) return null;
  const { ssid, password, auth } = aps[0].params;
  if (Buffer.byteLength(ssid) > SSID_BYTES) throw invalid(`wifi-ap "${aps[0].id}": ssid is longer than ${SSID_BYTES} bytes, the driver cannot store it`);
  if (Buffer.byteLength(password) > PASSWORD_BYTES) throw invalid(`wifi-ap "${aps[0].id}": password is longer than ${PASSWORD_BYTES} bytes, the driver cannot store it`);
  return { device: aps[0].id, ssid, password: auth === 'open' ? '' : password, auth };
}

/** Wi-Fi 驱动自己的存储形状（见文件头）。 */
export function wifiStationNvs({ ssid, password, auth }) {
  const ssidBlob = Buffer.alloc(4 + SSID_BYTES, 0);
  ssidBlob.writeUInt32LE(Buffer.byteLength(ssid), 0); ssidBlob.write(ssid, 4, 'utf8');
  const passwordBlob = Buffer.alloc(PASSWORD_BYTES + 1, 0); passwordBlob.write(password, 0, 'utf8');
  return { [WIFI_NAMESPACE]: { 'sta.ssid': { type: 'blob', value: ssidBlob }, 'sta.pswd': { type: 'blob', value: passwordBlob }, 'sta.minauth': { type: 'u8', value: MIN_AUTH[auth] } } };
}

/** 本次构建的分区表里找 nvs 分区，生成整块分区镜像；没有 nvs 分区时如实失败（驱动无处可存）。 */
export function seedNvs({ partitions, seed }) {
  const part = parsePartitionTable(partitions).find((p) => p.type === NVS_PARTITION.type && p.subtype === NVS_PARTITION.subtype && p.label === NVS_PARTITION.label);
  if (!part) {
    throw fail('SIM_WIFI_PROVISION_UNSUPPORTED', `wifi-ap "${seed.device}" is provisioned, but this build's partition table has no "${NVS_PARTITION.label}" NVS partition for the Wi-Fi driver to store credentials in`, {
      exit: EXIT.ENV, fix: 'use a partition scheme with an "nvs" partition, or set provisioned: false on the wifi-ap', details: { device: seed.device },
    });
  }
  return { label: part.label, offset: part.offset, image: nvsPartition(part.size, wifiStationNvs(seed)) };
}
