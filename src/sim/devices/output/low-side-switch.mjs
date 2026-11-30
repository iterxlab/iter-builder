/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT，../../world/frame 的 EdgeMeter，../define 的 oneOf/observe。
 * [OUTPUT]: 对外提供 lowSideSwitch（low-side-switch 设备定义：N 沟道 MOS 管 / NPN 三极管做的低侧开关，源极（发射极）接地，漏极（集电极）接负载）。
 * [POS]: sim/devices/output 的分立开关管；它的 drain 接虚拟网 net:<名字>，再接负载（典型是一端接电源、一端接这里的 dc-motor，tied 声明电源端）。
 *        逻辑：gate 为高 = 导通，drain 拉到 0；gate 为低 = 关断，drain 高阻（null，负载那一端悬空、没有电流）。
 *        N-MOS 的 Vgs 超过阈值才导通、NPN 的基极经电阻有电流才导通——高电平导通是这两类低侧开关的物理事实，不是可配的“有效电平”；
 *        P 沟道 / PNP 只能做高侧开关，不是这个器件。
 *        gatePull 必填：'down' = 栅极（基极）有对地下拉电阻，主控不驱动（上电复位、引脚是输入）时开关可靠关断；
 *        'none' = 没有下拉，主控不驱动时栅极悬空，真实器件的导通与否不确定，这里报 conducting null、drain 不驱动（不论有无续流二极管），不猜成关断。
 *        freewheel 必填：负载上有没有续流二极管（阳极接 drain、阴极接负载的电源端）。它决定关断时电机电流有没有回路：
 *        'diode' = 关断时电机电流经二极管续流、电机两端被钳在一起，drain 记 1（与电源端同电平，dc-motor 判为 brake，按 tauMs 衰减）；
 *        'none' = 关断时没有电流回路，drain 高阻（dc-motor 判为 coast，按 coastTauMs 衰减；真实电路里这时漏极有感性尖峰，属于电路检查）。
 *        drain 的电平在这里表示“电流回路”，不是漏极电压：关断时漏极电压其实经电机绕组接近电源，回路有没有电流才决定电机受不受力。
 *        PWM：栅极的每个边沿都在同一时刻改变 drain；kHz PWM 加续流二极管时电机电流连续，平均电压 = 占空比 × 电源，
 *        dc-motor 的驱动与 brake 同一时间常数，于是稳态转速 = 占空比 × 空载转速，与连续导通的实物一致；没有二极管时关断段按滑行衰减，平均转速高于占空比比例。
 *        电机的电气时间常数（L/R）不建模：关断很久（远长于 L/R）后续流电流其实已断、电机改为滑行，这里仍按 brake 衰减，比实物停得快。
 *        conducting 的占空比与频率由边沿计量。
 *        **只建逻辑电平**：栅极阈值与主控高电平够不够把管子完全打开（非逻辑电平 MOS 在 3.3 V 栅压下没有完全导通）、导通电阻、
 *        开关时间、续流二极管（关断瞬间电机电流经二极管续流）、漏极电流与发热都不建模——这些属于选型与电路检查，不在仿真世界里。
 *        断电（设备供电关）时 drain 高阻。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EdgeMeter } from '../../world/frame.mjs';
import { oneOf, observe } from '../define.mjs';

export const lowSideSwitch = {
  type: 'low-side-switch', needs: ['gpio-out'], pins: ['gate', 'drain'],
  observations: observe({ boolean: 'conducting', number: 'dutyPct frequencyHz' }, { dutyPct: '%', frequencyHz: 'Hz' }),
  params: {
    gatePull: oneOf(['down', 'none']),
    freewheel: oneOf(['diode', 'none']),
  },
  create(io) {
    const meter = new EdgeMeter();
    let on = true; let conducting = false; let published = null;
    if (io.params.gatePull === 'down') io.wirePull('gate', 0);
    /* 关断（及栅极不确定）时 drain 的电流回路：有续流二极管时与电源端钳在一起，否则高阻 */
    const offLevel = io.params.freewheel === 'diode' ? 1 : null;

    /* gate 高 = 导通；低 = 关断；悬空（只有 gatePull none 时可能）= 不确定 */
    const conductionOf = () => {
      const gate = io.level('gate');
      return gate === null ? null : gate === 1;
    };
    const update = (us) => {
      const next = on ? conductionOf() : false;
      if (next === conducting) return;
      if ((next === true) !== (conducting === true)) meter.edge(next === true ? 1 : 0, us);
      conducting = next;
      io.drive('drain', next === true ? 0 : next === false ? offLevel : null, us);
      io.mark();
    };
    io.onPin('gate', (_level, us) => update(us));
    /* 起始态记为“未定”，第一次 update 必然落定并驱动 drain（关断即显式写高阻） */
    conducting = null;
    update(io.nowUs());

    const state = () => {
      const now = io.nowUs();
      const active = meter.active(now);
      return {
        conducting,
        dutyPct: active ? meter.dutyPct(now) : conducting === true ? 100 : conducting === false ? 0 : null,
        frequencyHz: active ? meter.frequencyHz(now) : 0,
      };
    };
    return {
      state,
      publish() {
        const s = state();
        const key = `${s.conducting}|${Math.round(s.dutyPct ?? -1)}|${Math.round(s.frequencyHz)}`;
        if (key === published) return null;
        published = key;
        return { kind: 'low-side-switch', data: s };
      },
      power(power) {
        on = power;
        if (!power) meter.reset();
        update(io.nowUs());
      },
    };
  },
};
