/**
 * [INPUT]: 依赖 ESP-IDF driver/i2s_std.h 的公开类型（Apache-2.0），esp32_shim.cpp 里的 I2S 接管实现（iterb_i2s_* 外部符号）。
 * [OUTPUT]: 对外提供新版 I2S 驱动入口的 __wrap_*（i2s_new_channel、i2s_channel_init_std_mode、i2s_channel_enable、i2s_channel_disable、i2s_del_channel、i2s_channel_write、i2s_channel_read），
 *           由 --wrap 链接参数（../variant.mjs）接上：配置、写、读转给替身主体，使能 / 关闭 / 删除通道对占位通道无事可做。
 * [POS]: sim/esp/firmware 的按需链接单元（build 的 onDemandSources：归档进 <buildDir>/extras/on-demand.a，排在全部目标文件之后），
 *        只在固件引用了新版 I2S 驱动时才被链接器取出——与设备构建里 IDF 的 i2s_common.o 是否被链进来是同一个条件。
 *        为什么不放在替身主体里：旧版驱动（driver/i2s.h，libdriver.a 的 i2s_legacy.c.obj）有一个启动时运行的构造函数 check_i2s_driver_conflict，
 *        用弱引用 i2s_del_channel 判断新版驱动在不在，在就打印 "CONFLICT! The new i2s driver can't work along with the legacy i2s driver" 并 abort()。
 *        --wrap 把这个弱引用也换成 __wrap_i2s_del_channel；它在总是链接的替身主体里时永远有定义，于是只用旧版驱动的固件在 setup() 之前就 abort，
 *        而同一固件的设备构建里新版驱动没被链进来、弱引用为空，照常运行。归档成员不会被弱引用取出，放在这里，弱引用为空与否就与设备构建一致；
 *        固件真的同时用了新旧两版驱动时，这里被强引用取出，冲突检查照样 abort，与实物一致。
 *        已知边界：只引用了 i2s_common.o 里未被接管的入口（拿不到通道句柄，实际固件做不到）时两边不一致。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
#include <driver/i2s_std.h>

extern "C" {
esp_err_t iterb_i2s_new_channel(const i2s_chan_config_t *cfg, i2s_chan_handle_t *tx, i2s_chan_handle_t *rx);
esp_err_t iterb_i2s_channel_init_std_mode(i2s_chan_handle_t handle, const i2s_std_config_t *cfg);
esp_err_t iterb_i2s_channel_enable(i2s_chan_handle_t handle);
esp_err_t iterb_i2s_channel_disable(i2s_chan_handle_t handle);
esp_err_t iterb_i2s_del_channel(i2s_chan_handle_t handle);
esp_err_t iterb_i2s_channel_write(i2s_chan_handle_t handle, const void *src, size_t size, size_t *written, uint32_t timeoutMs);
esp_err_t iterb_i2s_channel_read(i2s_chan_handle_t handle, void *dest, size_t size, size_t *got, uint32_t timeoutMs);

esp_err_t __wrap_i2s_new_channel(const i2s_chan_config_t *cfg, i2s_chan_handle_t *tx, i2s_chan_handle_t *rx) { return iterb_i2s_new_channel(cfg, tx, rx); }
esp_err_t __wrap_i2s_channel_init_std_mode(i2s_chan_handle_t handle, const i2s_std_config_t *cfg) { return iterb_i2s_channel_init_std_mode(handle, cfg); }
esp_err_t __wrap_i2s_channel_enable(i2s_chan_handle_t handle) { return iterb_i2s_channel_enable(handle); }
esp_err_t __wrap_i2s_channel_disable(i2s_chan_handle_t handle) { return iterb_i2s_channel_disable(handle); }
esp_err_t __wrap_i2s_del_channel(i2s_chan_handle_t handle) { return iterb_i2s_del_channel(handle); }
esp_err_t __wrap_i2s_channel_write(i2s_chan_handle_t handle, const void *src, size_t size, size_t *written, uint32_t timeoutMs) { return iterb_i2s_channel_write(handle, src, size, written, timeoutMs); }
esp_err_t __wrap_i2s_channel_read(i2s_chan_handle_t handle, void *dest, size_t size, size_t *got, uint32_t timeoutMs) { return iterb_i2s_channel_read(handle, dest, size, got, timeoutMs); }
}  // extern "C"
