/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT，../define 的 oneOf。
 * [OUTPUT]: 对外提供 buffer 设备定义（四路三态缓冲 / 电平转换，74AHCT125、74HCT125、74HC125；oe: 'high' 时为 74xx126）。
 * [POS]: sim/devices/output 的逻辑缓冲；依据 TI SN74AHCT125（SCLS264）与 Nexperia 74HC125/74HCT125 数据手册的功能表：
 *        每路 nOE 低（126 为高）时 nY = nA，nOE 无效时 nY 高阻。只建逻辑电平：输入阈值、输出摆幅（3.3 V → 5 V 电平转换的意义）
 *        与 ns 级传播延迟都不建模——仿真世界的电平只有 0/1/高阻，传播延迟比任何引擎的边沿分辨率都小；边沿按上游波形的理想时刻转发，
 *        所以 WS2812 这类按脉宽解码的器件接在 Y 后面照样解码。悬空的 A（CMOS 输入）没有确定输出，Y 记 null；未接的 OE 视为接在有效电平
 *        （常见模块把 OE 直接接地），接了但悬空的 OE 不算有效。断电时全部 Y 高阻。Y 通常接虚拟网 net:<名字>，再接下游器件。
 *        不建模：多个驱动源抢同一条网的冲突、输出电流与总线保持、施密特滞回。只看引脚电平：各引擎硬件 SPI 外设的字节事务不产生引脚边沿，过不了这里。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { oneOf, observe } from '../define.mjs';

const CHANNELS = [1, 2, 3, 4];

export const buffer = {
  type: 'buffer', needs: ['gpio-out'], pins: ['a1', 'y1'],
  observations: observe({array: 'channels', number: 'edges'}),
  optionalPins: ['oe1', ...CHANNELS.slice(1).flatMap((n) => [`a${n}`, `y${n}`, `oe${n}`])],
  params: { oe: oneOf(['low', 'high'], 'low') },
  create(io) {
    const active = io.params.oe === 'high' ? 1 : 0;
    const used = CHANNELS.filter((n) => io.has(`a${n}`) || io.has(`y${n}`));
    for (const n of used) {
      if (!io.has(`a${n}`) || !io.has(`y${n}`)) {
        throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (buffer): channel ${n} needs both a${n} and y${n}`, { exit: EXIT.USAGE });
      }
    }
    for (const n of CHANNELS) {
      if (io.has(`oe${n}`) && !used.includes(n)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (buffer): oe${n} is wired but channel ${n} has no a${n}/y${n}`, { exit: EXIT.USAGE });
    }
    let on = true; let edges = 0;
    const items = used.map((n) => {
      const oePin = `oe${n}`;
      return { n, aPin: `a${n}`, yPin: `y${n}`, oePin, hasOe: io.has(oePin), out: null };
    });
    const enabled = (ch) => (ch.hasOe ? io.level(ch.oePin) === active : true);
    const update = (ch, us) => {
      const y = on && (ch.hasOe ? io.level(ch.oePin) === active : true) ? io.level(ch.aPin) : null;
      if (y === ch.out) return;
      ch.out = y;
      edges++;
      io.drive(ch.yPin, y, us);
      io.mark();
    };
    for (let i = 0; i < items.length; i++) {
      const ch = items[i];
      const onEdge = (_level, us) => update(ch, us);
      io.onPin(ch.aPin, onEdge);
      if (ch.hasOe) io.onPin(ch.oePin, onEdge);
      update(ch, io.nowUs());
    }
    let published = null;
    const channels = () => items.map((ch) => ({ channel: ch.n, enabled: on && enabled(ch), a: io.level(ch.aPin), y: ch.out }));
    return {
      state: () => ({ channels: channels(), edges }),
      publish() {
        const chs = channels();
        const now = chs.map((c) => `${c.enabled ? 1 : 0}${c.y ?? 'z'}`).join(',');
        if (now === published) return null;
        published = now;
        return { kind: 'outputs', data: { channels: chs } };
      },
      power: (power) => {
        on = power;
        if (!power) { for (let i = 0; i < items.length; i++) items[i].out = null; return; }
        const now = io.nowUs();
        for (let i = 0; i < items.length; i++) update(items[i], now);
      },
    };
  },
};
