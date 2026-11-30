/**
 * [INPUT]: 无依赖；第几次启动由端口的启动事实给出（boots()，即 port.boot.starts）。
 * [OUTPUT]: 对外提供 DEFAULT_SEED（宿主不给种子时的运行种子）、SEEDED_ENTRIES（替身接管的随机数入口）、bootSeed(runSeed, boot) → 64 位 BigInt（这次启动的种子）、
 *           RandomFacts（port.random）：bootSeedBytes() 回答替身的 r 帧（8 字节小端），report() → {level: 'library', via: 'hal-shim', seed}。
 * [POS]: sim/esp 的随机数事实；ESP32 族固件的硬件随机数（esp_random / esp_fill_random，以及 Wi-Fi MAC 直接读随机数寄存器的 hal_random）由替身换成一个确定性生成器，
 *        状态由这里给的种子决定：同一固件、同一电路与刺激、同一运行种子，固件拿到的随机数逐个相同。每次启动的种子由运行种子与启动序号派生，
 *        所以同一次运行里关电再开电、固件自己重启之后序列不同，整次运行仍可复现。setup() 之前（IDF 启动、全局构造函数）用的是替身里的上电常量，与运行种子无关，同样可复现。
 *        派生用 SplitMix64（Sebastiano Vigna，公有领域 / CC0，https://prng.di.unimi.it/splitmix64.c）：按其公开说明自己写的，
 *        状态每步加黄金分割常数 0x9E3779B97F4A7C15，再经两轮“异或右移 + 乘法”与一次异或右移混合；第 n 次启动的种子是以运行种子为初始状态时的第 n 个输出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/** 不给种子时的运行种子：固定值，所以可复现是默认行为 */
export const DEFAULT_SEED = 0;

/** 替身接管的入口（固件里的符号名）；表外直接读随机数寄存器的代码不受种子控制 */
export const SEEDED_ENTRIES = Object.freeze(['esp_random', 'esp_fill_random', 'hal_random']);

const MASK = (1n << 64n) - 1n;
const GAMMA = 0x9e3779b97f4a7c15n;

function mix(z) {
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
  return z ^ (z >> 31n);
}

/** 第 boot 次启动（从 1 数）的种子：以运行种子为初始状态的 SplitMix64 的第 boot 个输出 */
export function bootSeed(runSeed, boot) {
  return mix((BigInt(runSeed) + BigInt(boot) * GAMMA) & MASK);
}

export class RandomFacts {
  constructor({ seed = DEFAULT_SEED, boots }) {
    this.seed = seed; this.boots = boots;
  }

  /** 替身在 setup() 入口取本次启动的种子（r 帧的回复）：64 位小端 */
  bootSeedBytes() {
    const out = Buffer.alloc(8);
    out.writeBigUInt64LE(bootSeed(this.seed, this.boots()));
    return out;
  }

  report() { return { level: 'library', via: 'hal-shim', seed: this.seed }; }
}
