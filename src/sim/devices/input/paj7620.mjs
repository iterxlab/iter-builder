/**
 * [INPUT]: 依赖 core/errors 的 fail、EXIT，../define 的 address、oneOf、observe。
 * [OUTPUT]: 对外提供 paj7620（PixArt PAJ7620U2 手势识别传感器，I2C 0x73）设备定义与 PAJ7620_GESTURES（手势 → 标志位）。
 * [POS]: sim/devices/input 的手势传感器；依据 PixArt《PAJ7620U2 Product Datasheet》Version 1.5（05 Jan 2022，41002EN）实现：
 *        地址（§5.1.1）：0x13、0x1B、0x23、0x2B、0x5B、0x63、0x6B、0x73，默认 0x73；单字节寄存器地址，写为“地址、数据”，读从地址起递增（图 12–14）。
 *        唤醒（§6.1.2、§8.1）：上电后至少 T1 = 700 µs 才能唤醒（更早的访问不应答、不唤醒）；写自己的从机地址或任一 I2C 读即发起唤醒，这次访问不应答
 *        （“no-ack before wake-up process is ready”），之后的访问应答；手册要求主机唤醒后等 T2 > 400 µs 再写设定、没给芯片在 T2 内的行为，T2 内的访问照常服务并计 unmodeled。
 *        挂起（§6.1.3.4、§7.15）后同样要重新唤醒，寄存器保留。
 *        寄存器（§7）：0xEF 选 bank 0/1（bank 1 的 0x7F 是只读镜像）；bank 0：PartID 0x00/0x01 = 0x20/0x76、VersionID 0x02 = 0x01；
 *        0x40 R_MCU_IntFlagGClr（位 1，复位 1：读出后自动清标志）与 R_MCU_IntFlagInv（位 4，复位 0：INT 低有效）；0x41 R_Int_1_En、0x42 R_Int_2_En（复位 0xFF）；
 *        0x43 IntFlag_1（§7.4：位 0 上、1 下、2 左、3 右、4 前、5 后、6 顺时针、7 逆时针）、0x44 IntFlag_2（位 0 挥手）；bank 1 的 0x72 R_TG_EnH 位 0 使能传感器（§6.1.2 最后一步）。
 *        初始化序列（§8.1）与其余寄存器（AE/AG、光斑、时序……）照收照读，手势识别算法本身不建模：手势是注入的动作 gesture。
 *        注入的手势在下一个手势更新周期（§6.1.3.1 Normal Mode 120 Hz）结束时出现：传感器已唤醒、0x72 位 0 为 1、对应的 R_Int_En 位为 1 时置 IntFlag 位，
 *        INT（可选 int 脚，开漏，§1.4）在有标志时按 IntFlagInv 的极性有效，标志读清（自动清除开时）后撤销。
 *        手册自相矛盾、这里按寄存器表执行并报告的：§6.1.1 的 0x43 位表（位 0 左、1 右、2 下、3 上）与 §7.4 不同——§6.1.1 说模组旋转时要重新映射，取 §7.4；
 *        挂起写值 §6.1.3.4 写 0x01、§6.2.2 与 §7.15（SW_Suspend_EnL，0 = 挂起）写 0x00——取 0x00 挂起，写其它值计 unmodeled。
 *        手册没有写、这里不编造的（计 unmodeled 并发事件）：T2 内的访问（唤醒前被 NACK 的访问只计数 state.nacked）；0xEE 的 bank/DSP 复位位写 0、手势在未使能或挂起时注入、
 *        接近（PS）模式与光标模式的输出、挥手计数 WaveCount（0xB7）、Fast Mode 240 Hz 的切换条件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { address, observe } from '../define.mjs';

export const PAJ7620_GESTURES = {
  up: [0x43, 0x01], down: [0x43, 0x02], left: [0x43, 0x04], right: [0x43, 0x08],
  forward: [0x43, 0x10], backward: [0x43, 0x20], clockwise: [0x43, 0x40], counterclockwise: [0x43, 0x80], wave: [0x44, 0x01],
};
const ADDRESSES = [0x13, 0x1b, 0x23, 0x2b, 0x5b, 0x63, 0x6b, 0x73];
const T1_US = 700; const T2_US = 400; const UPDATE_US = 1e6 / 120;
const BANK_SEL = 0xef;

export const paj7620 = {
  type: 'paj7620', chips: ['PAJ7620U2'], needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['int'], actions: ['gesture'],
  validate: { gesture: (a) => (typeof a.name === 'string' && Object.hasOwn(PAJ7620_GESTURES, a.name) ? null : `gesture name must be one of ${Object.keys(PAJ7620_GESTURES).join(', ')}`) },
  observations: observe({
    string: 'state lastGesture', number: 'bank flags1 flags2 gestures nacked unmodeled', boolean: 'enabled interrupt',
  }),
  params: { address: { ...address(0x73), check: (v) => ADDRESSES.includes(v), hint: ADDRESSES.map((a) => '0x' + a.toString(16)).join(' | ') } },
  create(io) {
    const banks = [new Uint8Array(256), new Uint8Array(256)];
    const hasInt = io.has('int');
    let bank = 0; let pointer = 0; let got = false; let phase = 'sleep'; let readyAt = 0; let poweredAt = io.nowUs();
    let gestures = 0; let nacked = 0; let unmodeled = 0; let lastGesture = null; const pending = new Set(); let driven;
    const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };
    const b0 = banks[0]; const b1 = banks[1];

    const enabled = () => Boolean(b1[0x72] & 1);
    const active = () => Boolean(b0[0x43] || b0[0x44]);
    const updateInt = () => {
      if (!hasInt) return;
      const highActive = Boolean(b0[0x40] & 0x10);
      const level = active() === highActive ? 1 : 0;
      const next = level === 1 ? null : 0; // open drain: high is released to the pull-up
      if (next !== driven) { driven = next; io.drive('int', next); }
    };
    const clearPending = () => { for (const cancel of pending) cancel(); pending.clear(); };
    const reset = () => {
      b0.fill(0); b1.fill(0);
      b0[0x00] = 0x20; b0[0x01] = 0x76; b0[0x02] = 0x01; b0[0x40] = 0x02; b0[0x41] = 0xff; b0[0x42] = 0xff; b0[0x03] = 0x01;
      bank = 0; pointer = 0; phase = 'sleep'; poweredAt = io.nowUs(); clearPending(); updateInt();
    };
    /* 唤醒：睡眠或挂起时第一次被寻址发起唤醒（这次不应答），T2 之后才应答 */
    const accept = () => {
      if (phase === 'awake') return true;
      const now = io.nowUs();
      if (phase === 'waking') {
        /* 手册只要求主机在唤醒后等 T2 > 400 µs 再写设定，没给芯片在 T2 内的行为：照常应答，计 unmodeled */
        phase = 'awake';
        if (now < readyAt) report('access within T2 (400 us) after the wake-up command: the datasheet requires the host to wait and does not define the chip behaviour', { afterUs: now - (readyAt - T2_US) });
        return true;
      }
      if ((phase === 'sleep' && now - poweredAt >= T1_US) || phase === 'suspended') { phase = 'waking'; readyAt = now + T2_US; }
      nacked++;
      return false;
    };
    const writeRegister = (a, v) => {
      if (a === BANK_SEL) { bank = v & 1; b0[BANK_SEL] = v; b1[BANK_SEL] = v; b1[0x7f] = bank; return; }
      if (bank === 0 && (a <= 0x02 || a === 0x43 || a === 0x44)) return; // read-only
      if (bank === 1 && a === 0x7f) return;
      if (bank === 0 && a === 0x03) {
        if (v === 0x00) { phase = 'suspended'; io.mark(); }
        else report('suspend register written with a value other than 0x00 (the datasheet sections disagree: §6.1.3.4 0x01, §7.15 0 = suspend)', { value: v });
        b0[a] = v; return;
      }
      if (bank === 0 && a === 0xee && (v & 0x07) !== 0x07) report('bank / DSP reset bits in 0xEE are not modelled', { value: v });
      banks[bank][a] = v;
      if (bank === 0 && a === 0x40) updateInt();
      io.mark();
    };
    const readRegister = (a) => {
      const v = banks[bank][a];
      if (v !== 0 && bank === 0 && (a === 0x43 || a === 0x44) && (b0[0x40] & 0x02)) { b0[a] = 0; updateInt(); }
      return v;
    };

    io.i2c(io.params.address, {
      accept,
      begin: (write) => { got = !write; },
      write(byte) {
        if (phase !== 'awake') return false;
        if (!got) { got = true; pointer = byte; return true; }
        writeRegister(pointer, byte); pointer = (pointer + 1) & 0xff; return true;
      },
      read: () => { const v = readRegister(pointer); pointer = (pointer + 1) & 0xff; return v; },
    });
    if (hasInt) io.wirePull('int', 1); // INT_N pull-up (§4.3 "I2C, INT_N Pin Pull-up")
    reset();

    return {
      state: () => ({
        state: phase, bank, enabled: enabled(), flags1: b0[0x43], flags2: b0[0x44], interrupt: active(), lastGesture, gestures, nacked, unmodeled,
      }),
      power: (on) => { clearPending(); if (on) reset(); else { driven = undefined; phase = 'off'; } },
      actions: {
        gesture: ({ name }) => {
          lastGesture = name;
          const [reg, bit] = PAJ7620_GESTURES[name];
          const cancel = io.after(UPDATE_US, () => {
            pending.delete(cancel);
            if (phase !== 'awake' || !enabled()) { report('gesture while the sensor is not awake and enabled (bank 1, 0x72)', { gesture: name, state: phase }); return; }
            if (!(b0[reg === 0x43 ? 0x41 : 0x42] & bit)) return;
            b0[reg] |= bit; gestures++;
            io.emit('gesture', { name, register: reg, bit });
            updateInt(); io.mark();
          });
          pending.add(cancel);
        },
      },
    };
  },
};
