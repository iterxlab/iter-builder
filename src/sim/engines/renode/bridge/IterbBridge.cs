// [INPUT]: 依赖 Renode 1.17 的外设接口（IGPIOReceiver、II2CPeripheral、ISPIPeripheral、IUART、IMachine.ScheduleAction）；由 Renode 运行时编译。
// [OUTPUT]: 对外提供 IterbLink（连主机的同步通道）、IterbGpio、IterbSpi、IterbDwt，以及 Renode 缺失的 IterbF1Rcc、IterbF1Adc，
//           和替换 Renode STM32F1_I2C 的 IterbStm32I2c（按总线接主机，地址头与写数据由设备模型应答，NACK 置 AF），都可写进平台描述。
// [POS]: sim/engines/renode 的固件侧桥；芯片行为全部归 Renode 模型，这里只把外设事实转给主机的 McuPort。固件不用改、不用链接任何东西。
//        通信是行文本：大写消息同步（虚拟时间停住，直到主机回 K），小写消息异步。主机的回复只在同步等待期间处理，所以不需要锁，也没有竞争。
// [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
//
// Third-party license notice:
// The IterbStm32I2c class in this file is adapted from Renode 1.17.0 STM32F1_I2C
// (renode-infrastructure commit 066a7f13, https://github.com/renode/renode-infrastructure),
// licensed under the MIT License:
//
// Copyright (c) 2010-2026 Antmicro
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net.Sockets;
using System.Text;
using Antmicro.Renode.Core;
using Antmicro.Renode.Core.Structure;
using Antmicro.Renode.Core.Structure.Registers;
using Antmicro.Renode.Logging;
using Antmicro.Renode.Utilities;
using Antmicro.Renode.Peripherals;
using Antmicro.Renode.Peripherals.Analog;
using Antmicro.Renode.Peripherals.Bus;
using Antmicro.Renode.Peripherals.CPU;
using Antmicro.Renode.Peripherals.I2C;
using Antmicro.Renode.Peripherals.SPI;
using Antmicro.Renode.Peripherals.UART;
using Antmicro.Renode.Time;

namespace Antmicro.Renode.Peripherals.Miscellaneous
{
    public class IterbLink : IPeripheral
    {
        public static IterbLink Instance;

        // uarts、gpio、adc 是逗号分隔的外设名；hooks 是要监听写入的寄存器地址（十六进制）
        public IterbLink(IMachine machine, int port, string uarts, string gpio, string hooks, string adc = "", string dma = "", string uartDma = "", string channelDma = "")
        {
            Instance = this;
            this.machine = machine;
            client = new TcpClient("127.0.0.1", port) { NoDelay = true };
            stream = client.GetStream();
            reader = new StreamReader(stream, Encoding.ASCII);
            machine.ScheduleAction(TimeInterval.Empty, _ => Start(uarts, gpio, hooks, adc, dma, uartDma, channelDma));
        }

        public void Reset() {}

        private void Start(string uarts, string gpio, string hooks, string adc, string dma, string uartDma, string channelDma)
        {
            foreach(var entry in Split(dma)) WatchDmaEnable(entry);
            foreach(var entry in Split(uartDma)) WatchUartDma(entry);
            foreach(var entry in Split(channelDma)) WatchChannelFlags(entry);
            foreach(var name in Split(gpio))
            {
                ports.Add((IGPIOReceiver)machine["sysbus." + name]);
                watched.Add(0);
            }
            foreach(var name in Split(uarts))
            {
                var index = this.uarts.Count;
                var uart = (IUART)machine["sysbus." + name];
                this.uarts.Add(uart);
                uart.CharReceived += value => Serial(index, value);
            }
            foreach(var name in Split(adc)) adcs.Add(SampleInput(machine["sysbus." + name]));
            foreach(var hook in Split(hooks)) Watch(hook);
            Call("H " + Now());
        }

        // 监听项是 地址 或 地址:伴随寄存器；写入时把伴随寄存器的当前值一起报给主机。F 命令可设过滤掩码，没碰到掩码位的写入不打断固件
        private void Watch(string hook)
        {
            var parts = hook.Split(':');
            var address = Convert.ToUInt64(parts[0], 16);
            var companion = parts.Length > 1 ? Convert.ToUInt64(parts[1], 16) : 0UL;
            filters[address] = uint.MaxValue;
            machine.SystemBus.AddWatchpointHook(address, SysbusAccessWidth.DoubleWord, Access.Write, (_, addr, __, value) =>
            {
                if((value & filters[address]) == 0) return;
                var extra = companion == 0 ? "" : " " + machine.SystemBus.ReadDoubleWord(companion).ToString("x");
                Call("P " + Now() + " " + addr.ToString("x") + " " + value.ToString("x") + extra);
            });
        }

        // Renode 1.17 的 STM32DMA 只在传满时清内部偏移：中途中止再启用（串口空闲中断的标准用法）后，数据会接着写到旧偏移，
        // 而真实芯片每次启用都从 M0AR 重新开始。版本是钉死的，这里用反射在写 EN 时清零；字段改名会在启动时明确失败。
        private void WatchDmaEnable(string entry)
        {
            var parts = entry.Split('=');
            var controller = machine["sysbus." + parts[0]];
            var flags = System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance;
            var streams = (Array)controller.GetType().GetField("streams", flags).GetValue(controller);
            var baseAddress = Convert.ToUInt64(parts[1], 16);
            for(var i = 0; i < streams.Length; i++)
            {
                var stream = streams.GetValue(i);
                var offset = stream.GetType().GetField("dataOffset", flags);
                machine.SystemBus.AddWatchpointHook(baseAddress + DmaStreamConfig + (ulong)i * DmaStreamStep, SysbusAccessWidth.DoubleWord, Access.Write, (_, __, ___, value) => { if((value & 1) != 0) offset.SetValue(stream, 0UL); });
            }
        }

        // Renode 的内存到外设 DMA 在写 EN 时一次传完，真实芯片要等 CR3.DMAT。HAL 的顺序是 EN → 清 TC → 置 DMAT，模型里这一清就把 TC 清丢了，
        // 之后等 TC 的发送完成中断永远不来（从中断里连发第二段时必现）。置 DMAT 时数据已经发完，这里把 TC 补上。
        private void WatchUartDma(string entry)
        {
            var parts = entry.Split('=');
            var uart = machine["sysbus." + parts[0]];
            var flags = System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance;
            var complete = (IFlagRegisterField)uart.GetType().GetField("transmissionComplete", flags).GetValue(uart);
            var update = uart.GetType().GetMethod("Update", flags);
            machine.SystemBus.AddWatchpointHook(Convert.ToUInt64(parts[1], 16), SysbusAccessWidth.DoubleWord, Access.Write, (_, __, ___, value) =>
            {
                if((value & UartDmaTransmit) == 0) return;
                complete.Value = true;
                update.Invoke(uart, null);
            });
        }

        // Renode 1.17 的 STM32G0DMA（F103 也用它）清半传输标志时把传输完成标志一起清掉。内存到外设一次传完，两个标志同时置位，
        // HAL 先处理半传输，完成中断就丢了。监听 IFCR：只清半传输而通道已经传完（NDT 为 0）时，1 微秒后把完成标志补回去（写入此时已经生效）。
        private void WatchChannelFlags(string entry)
        {
            var parts = entry.Split('=');
            var controller = machine["sysbus." + parts[0]];
            var flags = System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance;
            var channels = (Array)controller.GetType().GetField("channels", flags).GetValue(controller);
            var channelType = channels.GetType().GetElementType();
            var complete = channelType.GetProperty("TransferComplete");
            var remaining = channelType.GetField("dataCount", flags);
            var update = controller.GetType().GetMethod("Update", flags);
            machine.SystemBus.AddWatchpointHook(Convert.ToUInt64(parts[1], 16) + DmaFlagClear, SysbusAccessWidth.DoubleWord, Access.Write, (_, __, ___, value) =>
            {
                for(var i = 0; i < channels.Length; i++)
                {
                    var channel = channels.GetValue(i);
                    if((value >> (i * 4) & 0xF) != ClearHalfTransfer || ((IValueRegisterField)remaining.GetValue(channel)).Value != 0) continue;
                    machine.ScheduleAction(TimeInterval.FromMicroseconds(1), ____ => { complete.SetValue(channel, true); update.Invoke(controller, null); });
                }
            });
        }

        private static Action<uint, uint> SampleInput(IPeripheral adc)
        {
            if(adc is IterbF1Adc own) return own.Feed;
            return (channel, sample) => ((STM32_ADC)adc).FeedSample(sample, channel, -1);
        }

        public double Stamp() => machine.ElapsedVirtualTime.TimeElapsed.TotalMicroseconds;

        private string Now() => Stamp().ToString("F3", CultureInfo.InvariantCulture);

        private static IEnumerable<string> Split(string list) => list.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries);

        // 主机自己刚驱动的电平不再回传：它已经知道，回传还会造成同步嵌套
        public void Edge(int port, int pin, bool value)
        {
            if(applying) return;
            var line = " " + Now() + " " + port + " " + pin + " " + (value ? 1 : 0);
            if(port < watched.Count && (watched[port] >> pin & 1) != 0) Call("E" + line); else Send("e" + line);
        }

        // 地址头与每个写字节都同步问主机，回 1 = ACK、0 = NACK（设备模型的应答）
        public bool I2cConnect(int bus, int address, bool write) => Call("I " + Now() + " " + bus + " " + address + " A " + (write ? "W" : "R")) == "1";

        public bool I2cWriteByte(int bus, int address, byte value) => Call("I " + Now() + " " + bus + " " + address + " W " + value.ToString("x2")) == "1";

        public byte[] I2cRead(int bus, int address, int count) => FromHex(Call("I " + Now() + " " + bus + " " + address + " R " + count));

        public void I2cFinish(int bus, int address) => Call("I " + Now() + " " + bus + " " + address + " F -");

        // SPI 传输：接了 MISO 的总线（syncSpi 位为 1）走同步 S 帧回传真实 MISO；纯只写总线（如 SPI 屏）合并成批 s 帧，避免刷屏逐字节同步
        public byte SpiTransfer(int bus, byte value, int mode = -1)
        {
            if((syncSpi >> bus & 1) != 0)
            {
                var suffix = mode >= 0 ? " " + mode : "";
                var reply = Call("S " + Now() + " " + bus + " " + value.ToString("x2") + suffix);
                return string.IsNullOrEmpty(reply) ? (byte)0xFF : Convert.ToByte(reply, 16);
            }
            SpiByte(bus, value, mode);
            return 0xFF;
        }

        public void SpiByte(int bus, byte value, int mode = -1)
        {
            if(spiBus != bus || spiMode != mode) FlushSpi();
            spiBus = bus;
            spiMode = mode;
            spiBytes.Append(value.ToString("x2"));
            if(spiBytes.Length >= SpiBatchChars) FlushSpi();
        }

        private void FlushSpi()
        {
            if(spiBytes.Length == 0) return;
            var suffix = spiMode >= 0 ? " " + spiMode : "";
            var line = "s " + Now() + " " + spiBus + " " + spiBytes + suffix;
            spiBytes.Clear();
            Write(line);
        }

        private void Serial(int index, byte value)
        {
            var line = " " + Now() + " " + index + " " + value.ToString("x2");
            if((syncUarts >> index & 1) != 0) Call("U" + line); else Send("u" + line);
        }

        private void Send(string line)
        {
            FlushSpi();
            Write(line);
        }

        private void Write(string line)
        {
            var bytes = Encoding.ASCII.GetBytes(line + "\n");
            stream.Write(bytes, 0, bytes.Length);
        }

        private string Call(string line)
        {
            Send(line);
            return Pump();
        }

        // 同步等待期间执行主机命令；K 结束本次同步
        // 定时（A）在 K 之后才排：Renode 可能在排程的当下就执行到点的动作，T 的同步调用若在本次等待里发生，会读走本次的 D 与 K
        // （I2C 地址头的应答因此丢失、被当成 NACK）；同步调用不得嵌套
        private string Pump()
        {
            string reply = null;
            ulong? alarm = null;
            applying = true;
            while(true)
            {
                var line = reader.ReadLine();
                if(line == null) Environment.Exit(0);
                if(line == "K") break;
                var parts = line.Split(' ');
                if(parts[0] == "D") reply = parts.Length > 1 ? parts[1] : "";
                else if(parts[0] == "A") alarm = ulong.Parse(parts[1]);
                else Command(parts);
            }
            applying = false;
            if(alarm.HasValue) Arm(alarm.Value);
            return reply;
        }

        private void Command(string[] p)
        {
            switch(p[0])
            {
                case "G": ports[int.Parse(p[1])].OnGPIO(int.Parse(p[2]), p[3] == "1"); break;
                case "M": watched[int.Parse(p[1])] = Convert.ToUInt32(p[2], 16); break;
                case "Y": syncUarts = Convert.ToUInt32(p[1], 16); break;
                case "X": syncSpi = Convert.ToUInt32(p[1], 16); break;
                case "W": foreach(var b in FromHex(p[2])) uarts[int.Parse(p[1])].WriteChar(b); break;
                case "A": Arm(ulong.Parse(p[1])); break;
                case "C": adcs[int.Parse(p[1])](uint.Parse(p[2]), uint.Parse(p[3])); break;
                case "F": filters[Convert.ToUInt64(p[1], 16)] = Convert.ToUInt32(p[2], 16); break;
                case "Q": Write("v " + p[1] + " " + SymbolValue(p[1])); break;
                case "R": Write("v " + p[1] + " " + machine.SystemBus.ReadDoubleWord(Convert.ToUInt64(p[1], 16)).ToString("x")); break;
            }
        }

        private string SymbolValue(string name)
        {
            if(!machine.SystemBus.TryGetAllSymbolAddresses(name, out var addresses)) return "none";
            foreach(var address in addresses) return machine.SystemBus.ReadDoubleWord(address).ToString("x");
            return "none";
        }

        // 只有最后一次 Arm 算数：调度不能取消，用代数让旧的失效
        private void Arm(ulong dueUs)
        {
            var generation = ++alarmGeneration;
            var nowUs = (ulong)Stamp();
            var delay = dueUs > nowUs ? dueUs - nowUs : 0;
            machine.ScheduleAction(TimeInterval.FromMicroseconds(delay), _ => { if(generation == alarmGeneration) Call("T " + Now()); });
        }

        private static string Hex(byte[] data) => BitConverter.ToString(data).Replace("-", "").ToLowerInvariant();

        private static byte[] FromHex(string text)
        {
            var bytes = new byte[(text ?? "").Length / 2];
            for(var i = 0; i < bytes.Length; i++) bytes[i] = Convert.ToByte(text.Substring(i * 2, 2), 16);
            return bytes;
        }

        private const int SpiBatchChars = 512;
        private const ulong DmaStreamConfig = 0x10;
        private const ulong DmaStreamStep = 0x18;
        private const uint UartDmaTransmit = 1u << 7;
        private const ulong DmaFlagClear = 0x04;
        private const uint ClearHalfTransfer = 1u << 2;
        private readonly IMachine machine;
        private readonly TcpClient client;
        private readonly NetworkStream stream;
        private readonly StreamReader reader;
        private readonly List<IGPIOReceiver> ports = new List<IGPIOReceiver>();
        private readonly List<uint> watched = new List<uint>();
        private readonly List<IUART> uarts = new List<IUART>();
        private readonly List<Action<uint, uint>> adcs = new List<Action<uint, uint>>();
        private readonly Dictionary<ulong, uint> filters = new Dictionary<ulong, uint>();
        private readonly StringBuilder spiBytes = new StringBuilder();
        private int spiBus;
        private int spiMode = -1;
        private uint syncUarts;
        private uint syncSpi;
        private ulong alarmGeneration;
        private bool applying;
    }

    public class IterbGpio : IGPIOReceiver
    {
        public IterbGpio(int port) { this.port = port; }
        public void OnGPIO(int number, bool value) => IterbLink.Instance.Edge(port, number, value);
        public void Reset() {}
        private readonly int port;
    }

    // 访问主机总线上的目标地址。每个地址头调用 Connect，由设备模型在当时决定是否应答。
    public class IterbI2c : II2CPeripheral
    {
        public IterbI2c(int bus, int address) { this.bus = bus; this.address = address; }
        public bool Connect(bool write) => IterbLink.Instance.I2cConnect(bus, address, write);
        public bool WriteByte(byte value) => IterbLink.Instance.I2cWriteByte(bus, address, value);
        public void Write(byte[] data) { foreach(var b in data) WriteByte(b); }
        public byte[] Read(int count = 1) => IterbLink.Instance.I2cRead(bus, address, count);
        public void FinishTransmission() => IterbLink.Instance.I2cFinish(bus, address);
        public void Reset() {}
        private readonly int bus;
        private readonly int address;
    }

    // 双向 SPI 桥：读取 SPI_CR1 的 CPOL/CPHA/LSBFIRST（STM32 v1 偏移 0x00），把字节交给主机的 SpiBus 并回传真实 MISO（纯只写总线走异步批量）
    public class IterbSpi : ISPIPeripheral
    {
        public IterbSpi(IMachine machine, int bus, ulong cr1Base = 0)
        {
            this.machine = machine;
            this.bus = bus;
            this.cr1Base = cr1Base;
        }
        public byte Transmit(byte data)
        {
            var mode = -1;
            var lsbFirst = false;
            if(cr1Base != 0)
            {
                var cr1 = machine.SystemBus.ReadDoubleWord(cr1Base);
                mode = (int)(cr1 & 0x3);
                lsbFirst = (cr1 & 0x80) != 0;
            }
            var onWire = lsbFirst ? ReverseBits(data) : data;
            var miso = IterbLink.Instance.SpiTransfer(bus, onWire, mode);
            return lsbFirst ? ReverseBits(miso) : miso;
        }
        public void FinishTransmission() {}
        public void Reset() {}
        private static byte ReverseBits(byte b)
        {
            byte r = 0;
            for(var i = 0; i < 8; i++) { r = (byte)((r << 1) | (b & 1)); b >>= 1; }
            return r;
        }
        private readonly IMachine machine;
        private readonly int bus;
        private readonly ulong cr1Base;
    }

    // Renode 的 STM32 平台没有 DWT，而 STM32duino 的 delayMicroseconds 靠它计数；读数来自虚拟时间，与核心频率一致
    public class IterbDwt : IDoubleWordPeripheral, IKnownSize
    {
        public IterbDwt(IMachine machine, int coreHz) { this.machine = machine; this.coreHz = coreHz; }
        public long Size => 0x1000;
        public uint ReadDoubleWord(long offset) => offset == CycleCounter ? (uint)(machine.ElapsedVirtualTime.TimeElapsed.TotalMicroseconds * (ulong)coreHz / 1000000) : control;
        public void WriteDoubleWord(long offset, uint value) { if(offset == 0) control = value; }
        public void Reset() { control = 0; }
        private const long CycleCounter = 4;
        private readonly IMachine machine;
        private readonly int coreHz;
        private uint control;
    }

    // Renode 的 F103 描述没有 RCC，HAL 等不到就绪位就会卡在时钟配置：开关位写下去，对应就绪位随即就绪，SWS 跟随 SW（RM0008 §7.3）
    public class IterbF1Rcc : IDoubleWordPeripheral, IKnownSize
    {
        public IterbF1Rcc() { Reset(); }
        public long Size => 0x400;
        public uint ReadDoubleWord(long offset) => offset < Size ? registers[offset / 4] : 0;
        public void WriteDoubleWord(long offset, uint value)
        {
            if(offset == Cfgr) value = (value & ~SwitchStatus) | ((value & SwitchRequest) << 2);
            else if(enableBits.TryGetValue(offset, out var enables)) value = (value & ~(enables << 1)) | ((value & enables) << 1);
            registers[offset / 4] = value;
        }
        public void Reset()
        {
            Array.Clear(registers, 0, registers.Length);
            registers[0] = 0x83;
            registers[AhbEnable / 4] = 0x14;
        }
        private const long Cfgr = 0x04;
        private const long AhbEnable = 0x14;
        private const uint SwitchRequest = 0x3;
        private const uint SwitchStatus = 0xC;
        // CR 的 HSION/HSEON/PLLON、BDCR 的 LSEON、CSR 的 LSION，就绪位都紧挨在开关位上一位
        private readonly Dictionary<long, uint> enableBits = new Dictionary<long, uint> { { 0x00, 0x01010001 }, { 0x20, 0x1 }, { 0x24, 0x1 } };
        private readonly uint[] registers = new uint[0x100];
    }

    // Renode 的 STM32_ADC 是 F4 布局，F1 的寄存器不同（RM0008 §11.12）：软件触发时按 SQR3 取通道，转换立即完成，校准同样立即结束
    public class IterbF1Adc : IDoubleWordPeripheral, IKnownSize
    {
        public long Size => 0x400;
        public void Feed(uint channel, uint sample) { samples[channel] = sample; }
        public uint ReadDoubleWord(long offset)
        {
            if(offset == Data) registers[Status / 4] &= ~EndOfConversion;
            return offset < 0x50 ? registers[offset / 4] : 0;
        }
        public void WriteDoubleWord(long offset, uint value)
        {
            if(offset >= 0x50) return;
            if(offset == Status) { registers[Status / 4] &= value; return; }
            registers[offset / 4] = offset == Control2 ? value & ~SelfClearing : value;
            if(offset == Control2 && (value & SoftwareStart) != 0 && (value & Enable) != 0) Convert();
        }
        public void Reset() { Array.Clear(registers, 0, registers.Length); }
        private void Convert()
        {
            registers[Data / 4] = samples[registers[Sequence3 / 4] & 0x1F];
            registers[Status / 4] |= EndOfConversion | Started;
        }
        private const long Status = 0x00;
        private const long Control2 = 0x08;
        private const long Sequence3 = 0x34;
        private const long Data = 0x4C;
        private const uint EndOfConversion = 1u << 1;
        private const uint Started = 1u << 4;
        private const uint Enable = 1u << 0;
        private const uint SoftwareStart = 1u << 22;
        private const uint SelfClearing = SoftwareStart | (1u << 2) | (1u << 3);
        private readonly uint[] registers = new uint[0x14];
        private readonly uint[] samples = new uint[32];
    }

    // STM32F1/F4 I2C (v1) 控制器：改编自 Renode 1.17.0 的 STM32F1_I2C（renode-infrastructure 066a7f13），
    // 完整 MIT 许可声明与版权归属（Copyright (c) 2010-2026 Antmicro）见本文件顶部及仓库根目录 THIRD_PARTY_NOTICES.md。
    // 改动（标 iterb）：地址头交给设备模型应答、写数据逐字节交给设备模型并按其应答置 AF（被 NACK 的字节没有 TxE/BTF）、NACK 结束后 STOP 只释放总线、SR1.AF 按手册是 rc_w0（读不清除）。
    // 原版把写数据攒到 STOP 才交给外设，外设无法 NACK 数据字节；地址头只要挂了外设就应答，设备模型的 NACK（忙、睡眠、无数据）到不了固件。
    //
    // Copyright (c) 2010-2026 Antmicro — MIT License (full text at top of file and in THIRD_PARTY_NOTICES.md).
    public class IterbStm32I2c : SimpleContainer<II2CPeripheral>, IDoubleWordPeripheral, IWordPeripheral, IProvidesRegisterCollection<DoubleWordRegisterCollection>, IKnownSize
    {
        public IterbStm32I2c(IMachine machine) : base(machine)
        {
            RegistersCollection = new DoubleWordRegisterCollection(this);
            DefineRegisters();
            machine.ClockSource.AddClockEntry(new ClockEntry(
                period: 1,
                frequency: Frequency,
                handler: ExecuteScheduledAction,
                owner: this,
                localName: "transaction-delay",
                enabled: false,
                workMode: WorkMode.OneShot
            ));
        }

        public override void Reset()
        {
            child = null;
            address = null;
            addressStatusRead = false;
            firstReadByte = false;
            dataState = DataState.Idle;
            data.Clear();
            RegistersCollection.Reset();
            UpdateSchedule(enable: false);
        }

        public ushort ReadWord(long offset)
        {
            return (ushort)RegistersCollection.Read(offset);
        }

        public void WriteWord(long offset, ushort value)
        {
            RegistersCollection.Write(offset, value);
        }

        public uint ReadDoubleWord(long offset)
        {
            return RegistersCollection.Read(offset);
        }

        public void WriteDoubleWord(long offset, uint value)
        {
            RegistersCollection.Write(offset, value);
        }

        public DoubleWordRegisterCollection RegistersCollection { get; }

        public long Size => 0x40;

        public int I2CReadCount { get; set; } = 1;

        public int HostBus { get; set; } = -1;

        public GPIO EventInterrupt { get; } = new GPIO();

        public GPIO ErrorInterrupt { get; } = new GPIO();

        public GPIO RxDMARequest { get; } = new GPIO();

        public GPIO TxDMARequest { get; } = new GPIO();

        private void DefineRegisters()
        {
            Registers.Control1.Define(this)
                .WithFlag(0, out peripheralEnable,
                    changeCallback: (_, __) => UpdateIdle(),
                    name: "PE"
                )
                .WithFlag(1,
                    valueProviderCallback: _ => false,
                    writeCallback: (_, value) =>
                    {
                        if(value)
                        {
                            this.WarningLog("SMBus mode is not implemented, ignoring write to SMBUS");
                        }
                    },
                    name: "SMBUS"
                )
                .WithReservedBits(2, 1)
                .WithTaggedFlag("SMBTYPE", 3)
                .WithTaggedFlag("ENARP", 4)
                .WithTaggedFlag("ENPEC", 5)
                .WithTaggedFlag("ENGC", 6)
                .WithTaggedFlag("NOSTRETCH", 7)
                .WithFlag(8, out start, name: "START")
                .WithFlag(9, out stop, name: "STOP")
                .WithFlag(10, out acknowledgeNext, name: "ACK")
                .WithFlag(11, out acknowledgePosition, name: "POS")
                .WithTaggedFlag("PEC", 12)
                .WithTaggedFlag("ALERT", 13)
                .WithReservedBits(14, 1)
                .WithTaggedFlag("SWRST", 15)
                .WithReservedBits(16, 16)
                .WithWriteCallback((_, __) =>
                {
                    lock(updateLock)
                    {
                        var updateInterrupts = start.Value || stop.Value;
                        var restart = start.Value && dataState != DataState.Idle && dataState != DataState.WriteAddress;
                        if(stop.Value)
                        {
                            if(HandleStop()) return;
                        }
                        else if(restart)
                        {
                            HandleRestart();
                        }

                        if(start.Value)
                        {
                            HandleStart(restart);
                        }
                        if(updateInterrupts)
                        {
                            UpdateInterrupts();
                        }
                    }

                    bool HandleStop()
                    {
                        // iterb: a NACK already ended the transfer (dataState Idle); STOP only releases the bus
                        if(dataState == DataState.Idle)
                        {
                            stop.Value = false;
                            mode.Value = Mode.Slave;
                            UpdateIdle();
                            return true;
                        }
                        if(dataDirection.Value == Direction.Transmit)
                        {
                            if(data.Count > 0)
                            {
                                this.DebugLog("Writing to 0x{0:X}: {1}", address, Misc.PrettyPrintCollectionHex(data));
                                child?.Write(data.DequeueAll());
                            }
                            this.DebugLog("Stopping transmission");
                            child?.FinishTransmission();
                            data.Clear();
                            byteTransferFinished.Value = false;
                            txDataEmpty.Value = false;
                            stop.Value = false;
                            dataState = DataState.Idle;
                            UpdateIdle();
                        }
                        else
                        {
                            dataState = DataState.LastRead;
                            // RM0008 EV6_1 / EV6_3: a one-byte read requests STOP with ACK=POS=0 before reading DR.
                            // The scheduled receive callback may have already raised a speculative BTF for that byte.
                            if(firstReadByte && !acknowledgeNext.Value && !acknowledgePosition.Value)
                                byteTransferFinished.Value = false;
                            ClearReadStopWhenReady();
                        }
                        mode.Value = Mode.Slave;
                        return false;
                    }

                    void HandleRestart()
                    {
                        this.DebugLog("Restarting transmission");
                        if(dataDirection.Value == Direction.Transmit && data.Count > 0)
                        {
                            this.DebugLog("Writing to 0x{0:X}: {1}", address, Misc.PrettyPrintCollectionHex(data));
                            child?.Write(data.DequeueAll());
                        }
                        data.Clear();
                        byteTransferFinished.Value = false;
                        txDataEmpty.Value = false;
                    }

                    void HandleStart(bool isRestart)
                    {
                        if(!isRestart)
                        {
                            this.DebugLog("Starting transmission");
                        }

                        mode.Value = Mode.Master;
                        startBit.Value = true;
                        byteTransferFinished.Value = false;
                        txDataEmpty.Value = false;
                        dataDirection.Value = Direction.Default;
                        dataState = DataState.WriteAddress;
                        addressStatusRead = false;
                        start.Value = false;
                    }
                })
            ;

            Registers.Control2.Define(this, 0x4)
                .WithValueField(0, 6, out frequency,
                    changeCallback: (oldVal, newVal) =>
                    {
                        if(newVal < MinimalFrequency || newVal > MaximalFrequency)
                        {
                            this.WarningLog("Attempted write to FREQ field with a not allowed value (0x{0:X}), ignoring", newVal);
                            frequency.Value = oldVal;
                        }
                        else
                        {
                            lock(updateLock)
                            {
                                UpdateSchedule();
                            }
                        }
                    },
                    name: "FREQ"
                )
                .WithReservedBits(6, 2)
                .WithFlag(8, out errorInterruptEnabled, name: "ITERREN")
                .WithFlag(9, out eventInterruptEnable, name: "ITEVTEN")
                .WithFlag(10, out bufferInterruptEnable, name: "ITBUFFEN")
                .WithTaggedFlag("DMAEN", 11)
                .WithTaggedFlag("LAST", 12)
                .WithReservedBits(13, 19)
                .WithWriteCallback((_, __) => UpdateInterrupts())
            ;

            Registers.OwnAddress1.Define(this)
                .WithTaggedFlag("ADD0", 0)
                .WithTag("ADD[7:1]", 1, 7)
                .WithTag("ADD[9:8]", 8, 2)
                .WithReservedBits(10, 4)
                .WithFlag(14,
                    valueProviderCallback: _ => false,
                    writeCallback: (_, value) =>
                    {
                        if(!value)
                        {
                            this.WarningLog("I2C_OAR1[14] should always be set to 1 by the software, but was set to 0");
                        }
                    },
                    name: "ONE"
                )
                .WithFlag(15,
                    valueProviderCallback: _ => false,
                    writeCallback: (_, value) =>
                    {
                        if(value)
                        {
                            this.WarningLog("10-bit slave addressing is not implemented, addressing mode not changed");
                        }
                    },
                    name: "ADDMODE"
                )
                .WithReservedBits(16, 16)
            ;

            Registers.OwnAddress2.Define(this)
                .WithTaggedFlag("ENDUAL", 0)
                .WithTag("ADD2[7:1]", 1, 7)
                .WithReservedBits(8, 24)
            ;

            Registers.Data.Define(this)
                .WithValueField(0, 8,
                    valueProviderCallback: _ => HandleDataRead(),
                    writeCallback: (_, value) => HandleDataWrite((byte)value),
                    name: "DR"
                )
                .WithReservedBits(8, 24)
            ;

            Registers.Status1.Define(this)
                .WithFlag(0, out startBit, FieldMode.Read, name: "SB")
                .WithFlag(1, out addressSent, FieldMode.Read, name: "ADDR")
                .WithFlag(2, out byteTransferFinished, FieldMode.Read, name: "BTF")
                .WithTaggedFlag("ADD10", 3)
                .WithTaggedFlag("STOPF", 4)
                .WithReservedBits(5, 1)
                .WithFlag(6, out rxDataNotEmpty, FieldMode.Read, name: "RxNE")
                .WithFlag(7, out txDataEmpty, FieldMode.Read, name: "TxE")
                .WithTaggedFlag("BERR", 8)
                .WithTaggedFlag("ARLO", 9)
                // iterb: AF is rc_w0 (RM0008 / RM0090 I2C_SR1): reading SR1 does not clear it, only writing 0 does; the HAL event handler reads SR1 before the error handler runs
                .WithFlag(10, out acknowledgeFailure, FieldMode.Read | FieldMode.WriteZeroToClear, name: "AF")
                .WithTaggedFlag("OVR", 11)
                .WithTaggedFlag("PECERR", 12)
                .WithReservedBits(13, 1)
                .WithTaggedFlag("TIMEOUT", 14)
                .WithTaggedFlag("SMBALERT", 15)
                .WithReservedBits(16, 16)
                .WithReadCallback((_, __) => addressStatusRead = addressSent.Value)
            ;

            Registers.Status2.Define(this)
                .WithEnumField(0, 1, out mode, FieldMode.Read, name: "MSL")
                .WithFlag(1, FieldMode.Read, valueProviderCallback: _ => dataState != DataState.Idle && dataState != DataState.LastRead, name: "BUSY")
                .WithEnumField(2, 1, out dataDirection, FieldMode.Read, name: "TRA")
                .WithReservedBits(3, 1)
                .WithTaggedFlag("GENCALL", 4)
                .WithTaggedFlag("SMBDEFAULT", 5)
                .WithTaggedFlag("SMBHOST", 6)
                .WithTaggedFlag("DUALF", 7)
                .WithTag("PEC", 8, 8)
                .WithReservedBits(16, 16)
                .WithReadCallback((_, __) =>
                {
                    // RM0008: ADDR clears only after SR1 is read followed by SR2. STM32 HAL's IRQ
                    // reads SR2 first to inspect the direction, then SR1 to discover ADDR.
                    if(!addressStatusRead || !addressSent.Value) return;
                    addressStatusRead = false;
                    addressSent.Value = false;
                    if(dataState == DataState.ReadData)
                        QueueUpdate(UpdateDataReceive);
                })
            ;

            Registers.ClockControl.Define(this)
                .WithTag("CCR", 0, 12)
                .WithReservedBits(12, 2)
                .WithTaggedFlag("DUTY", 14)
                .WithTaggedFlag("F/S", 15)
                .WithReservedBits(16, 16)
            ;

            Registers.RiseTime.Define(this)
                .WithTag("TRISE", 0, 6)
                .WithReservedBits(6, 26)
            ;
        }

        private void ExecuteScheduledAction()
        {
            lock(updateLock)
            {
                scheduledAction?.Invoke();
            }
        }

        private void UpdateSchedule(bool? enable = null)
        {
            if(machine.SystemBus.TryGetCurrentCPU(out var cpu))
            {
                cpu.SyncTime();
            }
            machine.ClockSource.ExchangeClockEntryWith(ExecuteScheduledAction,
                entry => entry.With(enabled: enable ?? entry.Enabled, frequency: Frequency, value: 0));
        }

        private void QueueUpdate(Action action)
        {
            lock(updateLock)
            {
                scheduledAction = action;
                UpdateSchedule(enable: true);
            }
        }

        private void UpdateDataTransmission()
        {
            if(!txDataEmpty.Value)
            {
                this.NoisyLog("TxE updated in scheduled action");
                txDataEmpty.Value = true;
                byteTransferFinished.Value = false;
                QueueUpdate(UpdateDataTransmission);
            }
            else
            {
                this.NoisyLog("TxE's BTF updated in scheduled action");
                byteTransferFinished.Value = true;
            }
            UpdateInterrupts();
        }

        private void ClearReadStopWhenReady()
        {
            // Hardware clears CR1.STOP after the final byte is received, even if DR has not been read yet.
            // STM32 HAL's single-byte RxNE interrupt waits for this flag before reading DR.
            if(dataState == DataState.LastRead && rxDataNotEmpty.Value && !byteTransferFinished.Value)
                stop.Value = false;
        }

        private void UpdateDataReceive()
        {
            if(!rxDataNotEmpty.Value)
            {
                this.NoisyLog("RxNE updated in scheduled action");
                rxDataNotEmpty.Value = true;
                byteTransferFinished.Value = false;
                if(dataState != DataState.LastRead && (!firstReadByte || acknowledgeNext.Value || acknowledgePosition.Value))
                    QueueUpdate(UpdateDataReceive);
            }
            else if(dataState != DataState.LastRead)
            {
                this.NoisyLog("RxNE's BTF updated in scheduled action");
                byteTransferFinished.Value = true;
            }
            ClearReadStopWhenReady();
            UpdateInterrupts();
        }

        private void HandleDataWrite(byte value)
        {
            lock(updateLock)
            {
                txDataEmpty.Value = false;
                rxDataNotEmpty.Value = false;
                // Assume access after SR1 read
                startBit.Value = false;
                byteTransferFinished.Value = false;

                switch(dataState)
                {
                case DataState.WriteAddress:
                    var newAddress = BitHelper.GetValue(value, offset: 1, size: 7);
                    if(address != newAddress)
                    {
                        if(HostBus >= 0)
                        {
                            child = new IterbI2c(HostBus, newAddress);
                        }
                        else if(!TryGetByAddress(newAddress, out child))
                        {
                            this.WarningLog("Child address changed to 0x{0:X}, but target is not registered", newAddress);
                            child = null;
                            address = null;
                            acknowledgeFailure.Value = true;
                            dataState = DataState.Idle;
                            UpdateIdle();
                            UpdateInterrupts();
                            return;
                        }
                        address = newAddress;
                        this.DebugLog("Child address changed to 0x{0:X}", address);
                    }
                    dataDirection.Value = BitHelper.IsBitSet(value, 0) ? Direction.Receive : Direction.Transmit;
                    // iterb: the device model answers the address header itself (busy, asleep, nothing to read)
                    if(child is IterbI2c addressed && !addressed.Connect(dataDirection.Value == Direction.Transmit))
                    {
                        this.DebugLog("0x{0:X} NACKed the address header", address);
                        addressed.FinishTransmission();
                        acknowledgeFailure.Value = true;
                        dataState = DataState.Idle;
                        UpdateIdle();
                        UpdateInterrupts();
                        return;
                    }
                    addressSent.Value = true;

                    if(data.Count > 0)
                    {
                        this.DebugLog("Clearing non-empty buffer: {0}", Misc.PrettyPrintCollectionHex(data));
                        data.Clear();
                    }

                    if(dataDirection.Value == Direction.Transmit)
                    {
                        txDataEmpty.Value = true;
                        dataState = DataState.WriteData;
                        QueueUpdate(UpdateDataTransmission);
                    }
                    else
                    {
                        dataState = DataState.ReadData;
                        firstReadByte = true;
                        if(data.Count == 0)
                        {
                            data.EnqueueRange(child.Read(I2CReadCount));
                            this.DebugLog("Performed read from 0x{0:X}: {1}", address, Misc.PrettyPrintCollectionHex(data));
                        }
                    }
                    this.NoisyLog("Selected 0x{0:X} for {1}", address, dataDirection.Value == Direction.Transmit ? "write" : "read");
                    break;
                case DataState.WriteData:
                    // iterb: each byte goes to the device model as it is shifted out; a NACK sets AF and ends the byte (no TxE/BTF)
                    if(child is IterbI2c target)
                    {
                        if(!target.WriteByte(value))
                        {
                            // the byte was not acknowledged: no TxE/BTF for it, and the TxE/BTF update queued by the previous byte is cancelled
                            // (otherwise a late TxE after AF makes the F1 HAL continue the transfer and the bus stays busy)
                            this.DebugLog("0x{0:X} NACKed data byte 0x{1:X}", address, value);
                            UpdateSchedule(enable: false);
                            txDataEmpty.Value = false;
                            byteTransferFinished.Value = false;
                            acknowledgeFailure.Value = true;
                            UpdateInterrupts();
                            return;
                        }
                        txDataEmpty.Value = true;
                        QueueUpdate(UpdateDataTransmission);
                        break;
                    }
                    data.Enqueue(value);
                    txDataEmpty.Value = true;
                    QueueUpdate(UpdateDataTransmission);
                    break;
                default:
                    this.WarningLog("Writing data in improper state ({0}), ignoring", dataState);
                    return;
                }

                UpdateInterrupts();
            }
        }

        private byte HandleDataRead()
        {
            lock(updateLock)
            {
                var result = (byte)0x0;

                rxDataNotEmpty.Value = byteTransferFinished.Value;
                // Assume access after SR1 read
                byteTransferFinished.Value = false;

                switch(dataState)
                {
                case DataState.LastRead:
                    if(rxDataNotEmpty.Value)
                    {
                        // Not the last read yet, as the data register
                        // hasn't been read before setting stop
                        goto case DataState.ReadData;
                    }
                    UpdateSchedule(enable: false);
                    result = PerformRead();
                    firstReadByte = false;
                    child?.FinishTransmission();
                    if(mode.Value == Mode.Master)
                    {
                        this.DebugLog("Restarting transmission");
                        dataState = DataState.WriteAddress;
                    }
                    else
                    {
                        this.DebugLog("Stopping transmission");
                        dataState = DataState.Idle;
                        UpdateIdle();
                    }
                    stop.Value = false;
                    break;
                case DataState.ReadData:
                    result = PerformRead();
                    firstReadByte = false;
                    QueueUpdate(UpdateDataReceive);
                    break;
                default:
                    this.WarningLog("Reading data in improper state ({0}), returning 0x0", dataState);
                    break;
                }

                return result;
            }
        }

        private byte PerformRead()
        {
            if(data.TryDequeue(out var b))
            {
                return b;
            }
            if(child == null)
            {
                this.DebugLog("Child not registered, returning 0x0");
                return 0x0;
            }

            data.EnqueueRange(child.Read(I2CReadCount));
            this.DebugLog("Performed read from 0x{0:X}: {1}", address, Misc.PrettyPrintCollectionHex(data));
            return data.TryDequeue(out b) ? b : (byte)0x0;
        }

        private void UpdateIdle()
        {
            lock(updateLock)
            {
                if(dataState != DataState.Idle)
                {
                    return;
                }

                if(!peripheralEnable.Value)
                {
                    mode.Value = Mode.Slave;
                    startBit.Value = false;
                    addressSent.Value = false;
                    byteTransferFinished.Value = false;
                    dataDirection.Value = Direction.Default;
                    acknowledgeFailure.Value = false;
                    UpdateSchedule(enable: false);
                }
            }
        }

        private void UpdateInterrupts()
        {
            var bufferEventState = false;
            bufferEventState |= txDataEmpty.Value;
            bufferEventState |= rxDataNotEmpty.Value;

            var eventState = false;
            eventState |= startBit.Value;
            eventState |= addressSent.Value;
            eventState |= byteTransferFinished.Value;
            eventState |= bufferInterruptEnable.Value && bufferEventState;

            if(eventInterruptEnable.Value && eventState)
            {
                this.DebugLog("Event IRQ sent");
                EventInterrupt.Blink();
            }

            var errorState = false;
            errorState |= acknowledgeFailure.Value;

            if(errorInterruptEnabled.Value && errorState)
            {
                this.DebugLog("Error IRQ sent");
                ErrorInterrupt.Blink();
            }
        }

        // Frequency of sending byte of data
        // frequency field is in MHz
        private ulong Frequency => 1000000UL / 8 * frequency.Value;

        private Action scheduledAction;

        private DataState dataState;

        private IFlagRegisterField peripheralEnable;
        private IFlagRegisterField start;
        private IFlagRegisterField stop;
        private IFlagRegisterField acknowledgeNext;
        private IFlagRegisterField acknowledgePosition;
        private IValueRegisterField frequency;
        private IFlagRegisterField errorInterruptEnabled;
        private IFlagRegisterField eventInterruptEnable;
        private IFlagRegisterField bufferInterruptEnable;
        private IFlagRegisterField startBit;
        private IFlagRegisterField addressSent;
        private IFlagRegisterField byteTransferFinished;
        private IFlagRegisterField rxDataNotEmpty;
        private IFlagRegisterField txDataEmpty;
        private IFlagRegisterField acknowledgeFailure;
        private IEnumRegisterField<Mode> mode;
        private IEnumRegisterField<Direction> dataDirection;

        private int? address;
        private bool addressStatusRead;
        private bool firstReadByte;
        private II2CPeripheral child;
        private readonly object updateLock = new object();
        private readonly Queue<byte> data = new Queue<byte>();

        private const ulong MinimalFrequency = 2;
        private const ulong MaximalFrequency = 42;

        public enum Registers
        {
            Control1        = 0x00,
            Control2        = 0x04,
            OwnAddress1     = 0x08,
            OwnAddress2     = 0x0C,
            Data            = 0x10,
            Status1         = 0x14,
            Status2         = 0x18,
            ClockControl    = 0x1C,
            RiseTime        = 0x20,
        }

        private enum Mode
        {
            Slave = 0,
            Master = 1,
        }

        private enum Direction
        {
            Default = 0,
            Receive = 0,
            Transmit = 1,
        }

        private enum DataState
        {
            Idle,
            WriteAddress,
            WriteData,
            ReadData,
            LastRead,
        }
    }
}
