/**
 * [INPUT]: frames.mjs 的单色工具。
 * [OUTPUT]: MONO_POINTS：单色 OLED 用例统一画的像素（四角 + 8×4 实心矩形），monoVerify(r) 核对 part 的显存。
 * [POS]: scripts/model-matrix 批次 D 单色屏（ssd1306-spi、sh1106、sh1106-spi）用例共用。
 * [PROTOCOL]: 变更时更新此头部，然后检查 scripts/AGENTS.md
 */
import { monoFrom, monoRect, monoDiff } from './frames.mjs';
export const MONO_POINTS = [[0, 0], [127, 0], [0, 63], [127, 63], ...monoRect(10, 10, 8, 4)];
export const monoVerify = (r) => [{ what: 'frame pixels (corners + 8x4 rect)', ...monoDiff(r.devices?.part?.state?.frame, monoFrom(MONO_POINTS, 128, 64)) }];
