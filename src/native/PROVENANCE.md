# src/native 来源记录（PROVENANCE）

> L2 附录 | 父级: ./AGENTS.md

`esp-chips.mjs`、`esp-image.mjs`、`esptool-shim.mjs` 是 Apache-2.0 净室实现，用来替代 esptool 5.3.1 的
`elf2image` 与 `merge-bin`（raw 格式，flash 参数 keep）。依据只有三类：ESP-IDF 公开源码（Apache-2.0）、
ELF 格式规范、对真 esptool 二进制的黑盒实验。

## 声明

- 没有打开、下载、搜索、反编译或解包 esptool 的任何源码：GitHub espressif/esptool、PyPI 包、
  `bin_image.py`/`cmds.py`/`targets/*.py`、PyInstaller 二进制（没跑 strings、没反汇编、没解包）。
- 没有访问 esptool 文档站（docs.espressif.com/projects/esptool）。
- 没有查看本仓库 `src/native/` 的 git 历史与旧提交信息（没跑 `git log -p` / `git show` / 旧提交 `git diff`），
  只使用当前工作区。
- 没有读取任何外部会话记录或旧实现临时文件；ESP-IDF 头文件与全部黑盒实验脚本、产物均在独立新建的空白临时目录中完成。
- 用过的 esptool 信息只有：二进制的 `--help` 文本（选项名与取值列表）、它对输入给出的输出字节和错误信息。

## 查阅过的来源

| 来源 | 许可 | 用途 |
| --- | --- | --- |
| https://raw.githubusercontent.com/espressif/esp-idf/v5.5/components/bootloader_support/include/esp_app_format.h | Apache-2.0 | `esp_image_header_t` 24 字节布局、magic 0xE9、`esp_chip_id_t` 取值、spi_mode / spi_speed（DIV_1=0xF, DIV_2=0, DIV_3=1, DIV_4=2）/ flash_size 枚举、段头 `{load_addr, data_len}`、最多 16 段、wp_pin 0xEE |
| https://raw.githubusercontent.com/espressif/esp-idf/v5.5/components/esp_app_format/include/esp_app_desc.h | Apache-2.0 | `esp_app_desc_t`（256 字节）；`app_elf_sha256` 在偏移 0x90 → 镜像偏移 0x18+0x08+0x90 = 0xB0；`mmu_page_size` 字段 |
| https://raw.githubusercontent.com/espressif/esp-idf/v5.5/components/bootloader_support/src/esp_image_format.c | Apache-2.0 | 校验和初值 0xEF、对段数据异或；“未补齐长度 + 1 再向上对齐到 16，末字节是校验和”；`hash_appended` 时其后是整幅镜像的 SHA256；映射段必须满足“数据偏移 ≡ 加载地址 (mod MMU 页)”；地址 < 0x10000000 的段不装载（填充段用地址 0） |
| https://raw.githubusercontent.com/espressif/esp-idf/v5.5/components/bootloader_support/bootloader_flash/src/bootloader_flash_config_{esp32,esp32s2,esp32s3,esp32c3,esp32c5,esp32c6,esp32h2}.c（esp32p4 该路径 404） | Apache-2.0 | 头部 spi_speed 的含义：DIV_1/2/3/4 对应 80/40/26.7/20 MHz（H2 为 64/32/21.3/16 MHz） |
| https://raw.githubusercontent.com/espressif/esp-idf/v5.5/components/esptool_py/Kconfig.projbuild | Apache-2.0（ESP-IDF 仓库） | 频率名与头部编码的对应注释：H2 的 `48m` → 0xF、`24m` → 0x0、`12m` → 0x2 |
| https://raw.githubusercontent.com/espressif/esp-idf/v5.5/components/soc/{esp32,esp32s2,esp32s3,esp32c3,esp32c5,esp32c6,esp32h2,esp32p4}/include/soc/soc.h | Apache-2.0 | `SOC_IROM_LOW/HIGH`、`SOC_DROM_LOW/HIGH`：哪些地址经 cache/MMU 映射（C6/H2 的 HIGH = 0x42000000 + (64 KB << 8) = 0x43000000） |
| https://raw.githubusercontent.com/espressif/esp-idf/v5.5/components/soc/{esp32s2,esp32s3,esp32c3,esp32c5,esp32c6,esp32h2,esp32p4}/include/soc/ext_mem_defs.h | Apache-2.0 | S2 的 IRAM0/IRAM1/DROM0 cache 区间；P4 的 flash（0x40000000–0x44000000）与 PSRAM（0x48000000–0x4C000000）区间 |
| System V gABI ELF32 格式（公开规范） | — | ELF 头、节头表字段偏移、`e_shstrndx`、节类型编号 |
| 本仓库 `test/native.test.mjs` | Apache-2.0 | 黑盒黄金哈希、job 形状、拒绝用例 |
| 本仓库 `src/native/index.mjs`、`src/build/outputs.mjs`、`src/core/fsx.mjs` | Apache-2.0 | 替身的调用方式、代码风格、`writeFileAtomic` |
| `~/.iterb/packages/esp32/hardware/esp32/3.3.11/{platform.txt,boards.txt}` | LGPL-2.1（只读配方行，未复制代码） | 配方实际传给 esptool 的参数形态、各板默认 flash 参数 |
| `~/.iterb/packages/esp32/tools/esp32*-libs/3.3.11/bin/bootloader_*.elf`、Blink 草图的构建产物 | — | 实验输入（真实 ELF） |
| `~/.iterb/packages/esp32/tools/esptool_py/5.3.1/esptool`（黑盒） | GPL-2.0（只运行，不读内部） | `--help` 文本与全部行为实验 |

## 行为与依据（每条非显然行为对应的实验）

实验方法：用自写脚本按 JSON 规格合成 ELF32（只有节头表、没有程序头），交给真 esptool
`--chip <c> elf2image --flash-mode dio --flash-freq 80m --flash-size 4MB`，再解析输出镜像的段表；
共 421 次合成实验，外加 8 颗芯片 Blink 应用 ELF、32 个 bootloader ELF 的真实产物。

1. **取哪些节**：节类型为 1/14/15/16（PROGBITS/INIT_ARRAY/FINI_ARRAY/PREINIT_ARRAY）、地址非 0、长度非 0。
   依据：类型 2/6/7/9/0x70000003 的同址节不出现在镜像里，14/15/16 出现；调试节（地址 0）、NOBITS 节缺席；
   `sh_flags` 不参与判断（标志全 0 的测试夹具照样出段）。用的是节而不是程序头。
2. **合并**：节按地址排序，每节先补零到 4 字节，补齐后的结尾正好等于下一节起址才合并。
   依据：首节长 0x100/0x101/0x102/0x103、间隙 0–8 的 28 组实验，只有 `addr+len+pad4 == next` 时变成一段
   （例：长 0x101、间隙 3 合并成 0x144；间隙 0 反而不合并）。
3. **映射与否看地址区间**：起址落在芯片的 IROM/DROM 区间才按 64 KB 页对齐。依据：每颗芯片区间两端
   ±0x1000 的探测与 soc.h 一致；两处以探测为准——S2 的 DROM 上界是 0x3F3F0000（0x3F3EFF00 映射、0x3F3F0000 不映射），
   IROM 上界是 0x40B80000；P4 是 0x40000000–0x4C000000（0x44001000、0x4BFF1000 映射，0x4C001000 不映射，
   与 ext_mem_defs.h 的 flash+PSRAM 区间一致）。
4. **段顺序**：映射段与 RAM 段各自按地址排序；首节名为 `.flash.appdesc` 的映射段提到最前，
   首节名为 `.dram0.bootdesc` 的 RAM 段提到最前。依据：C6 合成 ELF 中 `.flash.text`（低址）与 `.flash.rodata` 不提前，
   改名为 `.flash.appdesc` 即提前；appdesc 不是段首节时不提前；C6 bootloader 中 `.dram0.bootdesc` 段排在低址 IRAM 段前，
   改成别的名字就回到地址序；节标志（AX/WA）调换不影响顺序。
5. **对齐空隙的填法**（核心）：设当前写到偏移 `pos`，下一映射段地址 `a`；当 `(pos+8) mod 64K ≠ a mod 64K` 时，
   可用空间 `room = 64K − ((pos+8) mod 64K) + (a mod 64K)`（总是瞄准“下一个”页内目标，不取模缩小）。
   RAM 队首段整段放得下（8+len ≤ room）就整段放入；放不下就切出 `room−8` 字节，余下部分留在队首；
   RAM 用完则放地址 0、长 `room−8` 的全零段。最后剩余的 RAM 段依次追加。
   依据：首映射段放在 0x28+P（P=0xD8…0x8000）时零段长度恒为 0x10000+P；空隙 0/4/8/…/0x60 搭配 0/1/2 个 RAM 段的 26 组实验；
   切片长度 0x10–0x600 的 11 组实验（room 足够时切，不足时整段放进下一页）；真实 ELF 中 ESP32 的 `.dram0.data`
   被切成 0x24E8 + 0x1CEC、C3 的 IRAM 被切成 0xDBC8 + 0x418、C6 末尾补 0x36C 零段，全部与公式一致。
6. **app desc 里的 MMU 页大小不影响对齐**：把 `mmu_page_size` 写成 0x0F/0x0D，6 颗芯片的布局都不变，该字节原样保留。
7. **ELF SHA256**：给了 `--elf-sha256-offset` 就写到该镜像偏移；没给但存在 `.flash.appdesc` 节时也写到 0xB0；
   目标 32 字节原值必须全 0，否则真工具报 “Refusing to overwrite”；`.flash.appdesc` 短于 256 字节时真工具崩溃
   （struct.error）。依据：F0–F8 实验与测试夹具（夹具不带该选项，黄金镜像 0xB0 处正是 ELF 的 sha256）。
   写入发生在校验和之前（校验和覆盖写入后的字节）。
8. **头部固定字段**：wp_pin 0xEE、spi_pin_drv 0、min_chip_rev 0、min_chip_rev_full 0、max_chip_rev_full 0xFFFF、
   hash_appended 1——8 颗芯片的应用与 bootloader 镜像全部如此。
9. **频率/容量/模式编码**：8 芯片 × 11 种频率 × 12 种容量 × 4 种模式共 216 次实验。模式 qio/qout/dio/dout = 0/1/2/3；
   容量 1MB…128MB = 0…7（256KB、512KB、*-c1 在这些芯片上被拒）；频率：ESP32/S2/S3/C3/P4 为 80m/40m/26m/20m →
   0xF/0/1/2，C5 为 80m/40m/20m → 0xF/0/2，C6 为 80m/40m/20m → 0/0/2（80m 也编码为 0，实测如此），
   H2 为 48m/24m/16m/12m → 0xF/0/1/2；其余组合真工具报错，替身对它们返回 null。
10. **merge-bin（raw、keep）**：输出从偏移 0 开始（首个地址 0x1000 时前 4 KB 是 0xFF）；输入按地址排序（乱序结果相同）；
    空隙与 `--pad-to-size` 之前的尾部填 0xFF；内容超过 pad 尺寸时不截断；有重叠时真工具在参数阶段报 “Detected overlap”；
    keep 模式下 bootloader 镜像原样拷贝。

不能确定的情形一律抛出 `ESP_IMAGE_UNSUPPORTED`，替身随即把同一组参数交给真 esptool：空隙不足 8 字节、
切片长度非 4 倍数、超过 16 段、非 ELF32 小端、重叠的 merge-bin 输入。

## 验证

- `node --test`：两个合成夹具（esp32、esp32c6）与真 esptool 5.3.1 的黄金 sha256 一致。
- 421 次合成实验回放：真工具成功的 326 次全部逐字节一致，真工具报错的 95 次本实现也拒绝。
- 8 颗芯片（esp32/s2/s3/c3/c5/c6/h2/p4）Blink 构建，`SOURCE_DATE_EPOCH=1700000000`、同一 `--build-dir`、两次都 `--clean`：
  `.ino.bin`、`.bootloader.bin`、`.merged.bin`、`.partitions.bin` 的 sha256 与 `ITERB_NATIVE_ESPTOOL=0` 构建完全相同；
  32 个平台自带 bootloader ELF 的镜像同样一致。

## cmd-shell.mjs 与 partitions-memo.mjs

- `cmd-shell.mjs` 不含任何第三方代码：语义依据是 cmd.exe 的黑盒行为，`test/cmd-shell.test.mjs` 在 Windows 上把
  ESP32 3.3.x 的每种钩子形态与真 cmd.exe 对同一初始状态逐字节比对（含修改时间）。命令行拼接规则是 Node/libuv 在 Windows
  上的公开行为（含空白的参数加双引号）。
- `partitions-memo.mjs` 不实现 gen_esp32part，只记忆真工具的产物。为确定输入集合阅读了平台自带的
  `tools/gen_esp32part.py`（ESP-IDF，Apache-2.0）：输出只取决于参数与输入文件，CSV 每行经 `os.path.expandvars`
  展开环境变量——所以含 `$`/`%` 的输入不记忆。
- 验证：ESP32-S3/C3/经典 ESP32 同一构建目录分别以真工具（`ITERB_NATIVE_ESPTOOL=0 ITERB_NATIVE_CMD=0 ITERB_NATIVE_MEMO=0`）、
  进程内（记忆未命中）、进程内（记忆命中）构建，构建目录顶层全部文件（elf/bin/bootloader/partitions/merged/flash_args/
  sdkconfig/partitions.csv/build_opt.h/file_opts/boot_app0.bin/map）sha256 完全相同。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
