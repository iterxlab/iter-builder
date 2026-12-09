/**
 * [INPUT]: 无依赖；McuPort 只以 after 定时器形式参与 UartLink 的字节节拍。
 * [OUTPUT]: 对外提供 I2cBus（attach 返回该端点的改址函数，同一地址允许多个端点；connect 按此刻应答者判定，多于一个按开漏线与处理并经 onCollision 报告）、SpiBus（按 SCK 归属；transfer(mosi, {mode, duplex, mosi 引脚}) → miso；外设 heard/byte/seen，select 交给位流解码）、UartLink（fromMcu(byte, startUs?)：引擎在字节停止位结束时上报，带起始位时刻；send(bytes, frameUs?)：按帧时长排期后到达，txQueued() 与 onTxStart 供引擎给出发送标志；mcuSending()；write：外设 → MCU）。
 * [POS]: sim/world 的总线事务层；引擎把硬件外设事件翻成这里的事务，设备只认事务，不认芯片；I2C 地址冲突是事务时刻的事实（此刻有电且应答的同址器件多于一个），不是注册期的事实；UART 用摊还常数时间队列保留字节节拍与背压，两个方向都按波特率走（send：只知道“写了哪些字节”的引擎由这里排期）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* I2C：一次事务 = start → connect(addr, rw) → write/read* → stop。总线是开漏的线与（wired-AND）：
   同一地址可以挂多个器件（出厂地址相同的多颗 ToF 靠 XSHUT 逐颗改址是标准做法），注册不判冲突，地址只是器件自己的寄存器；
   地址头时刻才看谁应答：有电（alive）且接受本次地址头（accept(write)；如测量未完成的读头）的同址器件都会拉低 ACK。
   无人应答即 NACK，读回 0xFF（总线上拉）；一个应答者是普通事务；多于一个是真实总线上的地址冲突——
   写字节所有应答者都收到、任一拉低即 ACK，读字节是各应答者输出的线与（固件读到的是混合值），同时向 onCollision 的监听者报告冲突事实。 */
export class I2cBus {
  endpoints = [];
  taps = new Set();
  collisions = new Set();
  targets = [];
  txn = null;

  /* 返回该端点的改址函数：只改这个端点自己的地址（器件写了自己的地址寄存器），与总线上别的器件无关，已开始的事务不中断 */
  attach(address, device) {
    const endpoint = { address, device };
    this.endpoints.push(endpoint);
    return (next) => { endpoint.address = next; };
  }

  tap(listener) { this.taps.add(listener); }

  /* 冲突监听：listener({address, write, devices})，devices 是应答者的 id（端点没给 id 为 null），地址头每冲突一次报一次 */
  onCollision(listener) { this.collisions.add(listener); }

  start() { this.flush(); this.targets.length = 0; }
  /* An isolated downstream segment does not receive a STOP, even if the controller sends one. */
  disconnect(device) { this.targets = this.targets.filter((target) => target !== device); }

  connect(address, write) {
    const targets = this.targets;
    targets.length = 0;
    const endpoints = this.endpoints;
    for (let i = 0; i < endpoints.length; i++) {
      const e = endpoints[i];
      if (e.address === address && (e.device.alive?.() ?? true) && (e.device.accept?.(write) ?? true)) {
        targets.push(e.device);
      }
    }
    const ack = targets.length > 0;
    this.txn = this.taps.size > 0
      ? { address, write, ack, bytes: [], ...(targets.length > 1 ? { responders: targets.length } : {}) }
      : null;
    if (targets.length > 1 && this.collisions.size > 0) {
      const fact = { address, write, devices: targets.map((d) => d.id ?? null) };
      for (const listener of this.collisions) listener(fact);
    }
    for (let i = 0; i < targets.length; i++) targets[i].begin?.(write);
    return ack;
  }

  write(byte) {
    if (this.txn) this.txn.bytes.push(byte);
    let ack = false;
    const targets = this.targets;
    for (let i = 0; i < targets.length; i++) ack = (targets[i].write?.(byte) ?? false) || ack;
    return ack;
  }

  read(ack) {
    let byte = 0xff;
    const targets = this.targets;
    for (let i = 0; i < targets.length; i++) byte &= targets[i].read?.(ack) ?? 0xff;
    if (this.txn) this.txn.bytes.push(byte);
    return byte;
  }

  stop() {
    this.flush();
    const targets = this.targets;
    for (let i = 0; i < targets.length; i++) targets[i].end?.();
    targets.length = 0;
  }

  flush() {
    if (!this.txn) return;
    for (const listener of this.taps) listener(this.txn);
    this.txn = null;
  }
}

/* SPI：一条总线 = 一根时钟线 SCK；片选决定谁听，MOSI 不参与总线归属（只读器件没有 MOSI 脚）。
   同一字节并行送给所有被选中的外设，MISO 取最后一个应答者，没人应答是空闲高电平 0xFF。
   字节一律是线上顺序（先出线的位在最高位）：LSB 先行由引擎换算，设备与监视器不区分。
   帧事实由引擎给出：mode 是 MCU 外设此刻的 SPI 模式（0..3，引擎不知道时 null），
   duplex 表示这次传输的 MISO 结果确实交回固件（只写流、位翻转 SPI、没有回读通道的引擎为 false），
   mosi 是 MCU 这次驱动 MOSI 的引脚（引脚随固件配置变化的引擎给出；固件没有 MOSI 时 null；引脚固定的引擎不给，接入时已核对）。
   每个外设经 heard(字节, mosi 引脚) 得到它自己的 MOSI 脚上的字节：没接 MOSI 是 null，接在别的线上是那条线的静态电平。
   MISO 定下之后，被选中外设的 seen(mosi|null, miso|null, mode) 看到这次传输的完整事实（监视器用）。
   位翻转 SPI 由接线层（wires.mjs）按外设逐个解码，select 把片选变化交给它（字节对齐、位级 MISO 驱动）。 */
export class SpiBus {
  peers = [];
  bitstream = null;

  attach(peer) { this.peers.push(peer); }

  transfer(value, opts) {
    const mode = opts?.mode ?? null;
    const duplex = opts?.duplex ?? false;
    const mosi = opts?.mosi;
    const peers = this.peers;
    const len = peers.length;
    if (len === 1) {
      const peer = peers[0];
      if (!peer.selected()) return 0xff;
      const heard = peer.heard(value, mosi);
      const miso = peer.byte(heard, mode) ?? 0xff;
      peer.seen?.(heard, duplex ? miso : null, mode);
      return miso;
    }
    let firstPeer = null;
    let firstHeard = null;
    let multi = null;
    for (let i = 0; i < len; i++) {
      const peer = peers[i];
      if (!peer.selected()) continue;
      const heard = peer.heard(value, mosi);
      if (firstPeer === null) { firstPeer = peer; firstHeard = heard; }
      else {
        if (multi === null) multi = [[firstPeer, firstHeard]];
        multi.push([peer, heard]);
      }
    }
    if (firstPeer === null) return 0xff;
    if (multi === null) {
      const miso = firstPeer.byte(firstHeard, mode) ?? 0xff;
      firstPeer.seen?.(firstHeard, duplex ? miso : null, mode);
      return miso;
    }
    let miso = 0xff;
    for (let i = 0; i < multi.length; i++) miso = multi[i][0].byte(multi[i][1], mode) ?? miso;
    const seenMiso = duplex ? miso : null;
    for (let i = 0; i < multi.length; i++) multi[i][0].seen?.(multi[i][1], seenMiso, mode);
    return miso;
  }

  /* 外设的片选变化：位流解码按外设重新对齐到字节边界，位级输出的外设在这里开始或停止驱动 MISO */
  select(peer, on) { this.bitstream?.select(peer, on); }
}

/* UART：MCU → 外设逐字节广播；外设 → MCU 按字节时间节拍喂入，MCU 暂时收不下就下个节拍重试。
 * MCU 侧两种来路：引擎自己按帧时序发送的（AVR：./engines/avr/usart-tx 的双缓冲发送器，在停止位结束时；位级采样的软串口（./wires.mjs），同样在停止位结束时），调 fromMcu 并给出起始位时刻；
 * 引擎只给出“固件写了这些字节”的（ESP 替身一次交来整段、rp2040js 的 PL011 写 DR 即上报、Renode 桥按批交来），调 send：字节排进发送队列，
 * 在线上一个接一个走完各自的帧时长，到达时刻才广播。onTxStart（可选）在 FIFO 有字节开始上线或线变空时回调，引擎据此更新自己的发送标志 */
export class UartLink {
  listeners = [];
  queue = [];
  head = 0;
  pumping = false;
  tx = [];
  txFrames = [];
  txHead = 0;
  txEndUs = 0;
  txCancel = null;
  byteUs = 1e7 / 115200;
  feed = () => false;

  /* after：外设 → MCU 的字节节拍；clock {nowUs, at}：线上的绝对时刻（send 的字节，以及 atStop 的接收），只用 fromMcu 与 after 的引擎可以不给。
   * 外设 → MCU 的 feed 有两种接收端：
   *   缺省：feed 在字节开始上线时调用——接收端自己走完这个字节的时间（位级采样的软串口、avr8js 的 USART 自带接收时序）；
   *   atStop {maxLagUs}：feed 在字节的停止位结束时调用——接收端拿到字节就算收到（ESP 替身的接收缓冲）。线空闲时从写出的时刻起算，
   *     线忙时紧接上一个字节；墙钟引擎的定时器迟到时按绝对时刻补上，最多补 maxLagUs，绝不早于字节写出的时刻 */
  constructor(after, clock = null, { atStop = null } = {}) { this.after = after; this.clock = clock; this.atStop = atStop; this.rxCancel = null; }

  onByte(listener) { this.listeners.push(listener); }

  /* 控制台只看没接设备的串口：接了设备的线上跑的是设备协议，不是用户输出 */
  onConsole(listener) { this.consoleListener = listener; }

  /* startUs：这个字节的起始位在线上开始的时刻（知道它的来路给出：位级采样的软串口取起始位下降沿，AVR 发送器取到达减一帧，send 排期取上线时刻）；
   * 外设据此判断一个字节发送期间别的引脚（RS-485 的 DE）有没有变过；每条来路都在停止位结束时调用，到达时刻 = startUs + 一帧 */
  fromMcu(byte, startUs) {
    const listeners = this.listeners;
    if (!listeners.length) { this.consoleListener?.(byte); return; }
    for (let i = 0; i < listeners.length; i++) listeners[i](byte, startUs);
  }

  setBaud(baud) { this.byteUs = 1e7 / baud; }

  /* MCU 正在往外设发一个还没到达的字节（send 排期的字节在线上）；位级采样的软串口另行给出（起始位下降沿到停止位结束）。到达时刻在字节结束、开始时刻看不到的引擎恒为 false */
  mcuSending() { return this.txCancel !== null; }

  /* 固件写进发送 FIFO 的字节：线空闲时从此刻起发，线忙时排在正在发的字节后面；每个字节在它的停止位结束时到达外设。
   * frameUs：这些字节每一帧的时长（引擎知道固件的波特率与帧格式时给出，如 RP2040 的 PL011）；不给取本线的 byteUs（8N1） */
  send(bytes, frameUs = this.byteUs) {
    for (let i = 0; i < bytes.length; i++) {
      this.tx.push(bytes[i]);
      this.txFrames.push(frameUs);
    }
    if (!this.txCancel && this.txHead < this.tx.length) this.transmitNext(this.clock.nowUs());
  }

  /* 还在发送 FIFO 里、没开始上线的字节数（线上正在发的那个不算） */
  txQueued() { return this.tx.length - this.txHead; }

  /* startUs：空闲的线从写入时刻起发；忙的线紧接着上一个字节的停止位（与回调何时被执行无关：墙钟引擎的定时器会迟到） */
  transmitNext(startUs) {
    const idx = this.txHead++;
    const byte = this.tx[idx];
    const frameUs = this.txFrames[idx];
    if (this.txHead === this.tx.length) {
      this.tx.length = 0; this.txFrames.length = 0; this.txHead = 0;
    } else if (this.txHead >= 4096 && this.txHead * 2 >= this.tx.length) {
      this.tx = this.tx.slice(this.txHead);
      this.txFrames = this.txFrames.slice(this.txHead);
      this.txHead = 0;
    }
    this.txEndUs = startUs + frameUs;
    this.onTxStart?.();
    this.txCancel = this.clock.at(this.txEndUs, () => {
      this.txCancel = null;
      this.fromMcu(byte, startUs);
      if (this.txHead < this.tx.length) this.transmitNext(this.txEndUs);
      else this.onTxStart?.();
    });
  }

  write(bytes) {
    for (const byte of bytes) this.queue.push(byte);
    if (this.atStop) this.receiveNext(this.clock.nowUs()); else this.pump();
  }

  /* 取走已交给 MCU 的字节：队列摊还常数时间 */
  advance() {
    this.head++;
    if (this.head === this.queue.length) { this.queue.length = 0; this.head = 0; }
    else if (this.head >= 4096 && this.head * 2 >= this.queue.length) { this.queue = this.queue.slice(this.head); this.head = 0; }
  }

  /* atStop：下一个字节从 startUs 开始上线，停止位结束时交给 MCU；收不下就在下一个字节时间再试 */
  receiveNext(startUs) {
    if (this.pumping || this.head === this.queue.length) return;
    this.pumping = true;
    const endUs = startUs + this.byteUs;
    this.rxCancel = this.clock.at(endUs, () => {
      this.pumping = false; this.rxCancel = null;
      if (this.feed(this.queue[this.head])) this.advance();
      this.receiveNext(Math.max(endUs, this.clock.nowUs() - this.atStop.maxLagUs));
    });
  }

  pump() {
    if (this.pumping || this.head === this.queue.length) return;
    if (this.feed(this.queue[this.head])) this.advance();
    this.pumping = true;
    this.after(this.byteUs, () => { this.pumping = false; this.pump(); });
  }

  /* 关电、固件复位：两个方向的 FIFO 都清空，线上正在发的字节被切断 */
  reset() {
    this.queue.length = 0; this.head = 0;
    if (this.rxCancel) { this.rxCancel(); this.rxCancel = null; this.pumping = false; }
    this.txCancel?.(); this.txCancel = null; this.tx.length = 0; this.txFrames.length = 0; this.txHead = 0;
  }
}
