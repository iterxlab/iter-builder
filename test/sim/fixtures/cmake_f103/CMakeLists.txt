# 最小 CMake 工程：裸机 F103，只验证 iterb 的 CMake 路线（受管工具链 + 编译 + 按芯片仿真），不依赖 HAL
cmake_minimum_required(VERSION 3.22)
project(blink_uart C ASM)

add_executable(blink_uart src/main.c src/startup.s)
target_compile_options(blink_uart PRIVATE -mcpu=cortex-m3 -mthumb -Wall)
target_compile_definitions(blink_uart PRIVATE GREETING="${GREETING}")
target_link_options(blink_uart PRIVATE -mcpu=cortex-m3 -mthumb -nostartfiles -specs=nano.specs -specs=nosys.specs -T${CMAKE_SOURCE_DIR}/link.ld)
