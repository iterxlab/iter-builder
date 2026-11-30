/**
 * [INPUT]: 无运行时依赖；数值出处见同目录 PROVENANCE.md（ESP-IDF 头文件 + 对真 esptool 5.3.1 的黑盒实验）。
 * [OUTPUT]: 对外提供 CHIPS（芯片键 → {chipId, flash, freq}）、FLASH_MODES、FLASH_SIZES。
 * [POS]: native 的芯片数据表，被 esp-image（镜像布局与头部）和 esptool-shim（参数合法性）消费；只有数据，没有逻辑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* ------------------------------------------------------------------ *
 *  头部字节编码（esp_app_format.h：esp_image_spi_mode_t / esp_image_flash_size_t）
 * ------------------------------------------------------------------ */
export const FLASH_MODES = Object.freeze({ qio: 0, qout: 1, dio: 2, dout: 3 });

export const FLASH_SIZES = Object.freeze({
  '1MB': 0, '2MB': 1, '4MB': 2, '8MB': 3, '16MB': 4, '32MB': 5, '64MB': 6, '128MB': 7,
});

/* ------------------------------------------------------------------ *
 *  spi_speed 低 4 位 = 时钟分频（esp_image_spi_freq_t：DIV_1=0xF, DIV_2=0, DIV_3=1, DIV_4=2）
 *  频率名 = 源时钟 / 分频；每颗芯片可用的名字由黑盒实验逐一确认（不支持的名字真工具直接报错）
 * ------------------------------------------------------------------ */
const SRC_80M = Object.freeze({ '80m': 0xf, '40m': 0x0, '26m': 0x1, '20m': 0x2 });
const SRC_48M = Object.freeze({ '48m': 0xf, '24m': 0x0, '16m': 0x1, '12m': 0x2 });
const C5_FREQ = Object.freeze({ '80m': 0xf, '40m': 0x0, '20m': 0x2 });
const C6_FREQ = Object.freeze({ '80m': 0x0, '40m': 0x0, '20m': 0x2 });

/* ------------------------------------------------------------------ *
 *  chipId：esp_app_format.h 的 esp_chip_id_t
 *  flash：经 cache/MMU 映射的地址区间 [lo, hi)，落在其中的段按 64 KB 页对齐放置
 *         （soc.h 的 SOC_IROM/DROM_LOW/HIGH；S2、P4 以黑盒边界探测为准，见 PROVENANCE.md）
 * ------------------------------------------------------------------ */
export const CHIPS = Object.freeze({
  esp32: { chipId: 0x0000, freq: SRC_80M, flash: [[0x3f400000, 0x3f800000], [0x400d0000, 0x40400000]] },
  esp32s2: { chipId: 0x0002, freq: SRC_80M, flash: [[0x3f000000, 0x3f3f0000], [0x40080000, 0x40b80000]] },
  esp32s3: { chipId: 0x0009, freq: SRC_80M, flash: [[0x3c000000, 0x3e000000], [0x42000000, 0x44000000]] },
  esp32c3: { chipId: 0x0005, freq: SRC_80M, flash: [[0x3c000000, 0x3c800000], [0x42000000, 0x42800000]] },
  esp32c5: { chipId: 0x0017, freq: C5_FREQ, flash: [[0x42000000, 0x44000000]] },
  esp32c6: { chipId: 0x000d, freq: C6_FREQ, flash: [[0x42000000, 0x43000000]] },
  esp32h2: { chipId: 0x0010, freq: SRC_48M, flash: [[0x42000000, 0x43000000]] },
  esp32p4: { chipId: 0x0012, freq: SRC_80M, flash: [[0x40000000, 0x4c000000]] },
});
