# net/

> L2 | 父级: ../AGENTS.md

2026-11-20：固件自己开热点（WiFi.softAP + 网页）的项目有了虚拟手机 wifi-client：关联由 esp-emu 内建客户端与固件认证者完成（只认驱动报告的握手结果，SSID 不同不用），地址从固件 DHCP 服务器租（dhcp.mjs），HTTP 复用 lan-client（地址 / MAC 可为函数，链路不通的请求按 blocked 记 not-associated / no-lease，目标 MAC 可经 resolve 先 ARP）；wifi-ap 的 request 对只开软 AP 的固件仍是 no-station。

成员清单
packets.mjs: 以太网/ARP/IP/UDP/TCP/ICMP/DNS 报文纯函数（含 SYN 的 MSS 选项 mssOption 与 tcpPayload 的 mss/window、ARP 请求/应答 arpFrame、ICMP 回显请求、DNS 查询与应答解析），NTP 服务器模式应答（RFC 5905，时间戳整数运算、字节确定）与 TLS ClientHello/SNI 识别（只看已到的字节，分段的记录头仍判为未收全），HTTP 请求行开头、请求头里的协议升级（httpUpgrade）与 MQTT CONNECT 的识别（clientProtocol：首段认协议，认不出为 null）；只做编解码与校验和。
http-host.mjs: HTTP 虚拟主机的路由配置、请求定界与响应编码。定长正文收齐后合并，分块正文的解码与 lan-client 共用。路由可按方法选择状态、响应头及正文，需显式开启请求正文记录。
lan-client.mjs: 虚拟 LAN 主动 HTTP 客户端（wifi-ap 与 wifi-client 的 request 动作；地址与 MAC 可以是函数，站点给 {ip, mac} / {ip, resolve} / {blocked}）：TCP 建连、MSS/窗口分段、HTTP 请求编码与响应定界，状态/响应头/正文/失败结局进入 requests 与 request 事件；不接真实互联网。
dhcp.mjs: DHCP 客户端报文纯函数（RFC 2131/2132）：DISCOVER / REQUEST / RELEASE 编码（广播位、客户端标识、请求地址与服务器、主机名、参数表）、服务器报文解析与租约字段；不做服务器。
wifi-client.mjs: wifi-client 虚拟手机，连固件自己开的软 AP（能力 wifi-softap-peer，经 io.softApPeer 接 ../../esp/softap-peer）：关联只认驱动报告的握手完成且 SSID 相同（reason：no-ap / ssid-mismatch / auth-unsupported / wrong-password / not-yet / powered-off），口令交给模拟器（内建客户端握手用）；关联后 DHCP 向固件租地址（4 s 起加倍重发），ARP 解析目标（最多 3 次）、应答固件的 ARP 与 ping、固件主动连入 RST；request 走 lan-client，缺省目标是 DHCP 服务器，多 not-associated / no-lease 两种结局；固件重启、AP 停止、站点离开、断电都离开网络，再关联重新租。
station.mjs: Wi-Fi 模组里的 TCP/IP 协议栈（createStation）：ARP（免费 ARP 宣告、按下一跳解析）、DNS 客户端、TCP 主动/被动打开（MSS 1460、通告窗口 5840、本地端口 [1024, 0x7fff) 按序，依据 NONOS SDK lwipopts.h / tcp.c）、UDP、ICMP 回显；发送半边用 tcp-sender，帧经 io.wifiStation 上空口；esp-at 用它。
tcp-sender.mjs: 虚拟主机 TCP 的发送半边（createTcpSender），wifi.mjs 的被动打开（HTTP 主机、broker）、lan-client 与 station.mjs 共用（una() 给出已确认位置）：按对方窗口与 MSS 分段、未确认字节保留到确认、FIN 在数据之后；固件 TCP 栈丢掉的段按 RFC 6298 重传（RTO 下限 1 s、超时加倍、go-back-N），零窗口时发 1 字节探测。
mqtt-codec.mjs: MQTT 3.1.1（兼容 3.1）控制报文纯函数：剩余长度、服务器方向的解码（违反规范返回 {violation, section}，不抛异常）与编码、客户端方向的编码（测试与对端模型用）、主题名 / 过滤器规则与匹配（§4.7，$ 主题不被首级通配符匹配）。
mqtt-broker.mjs: 与传输无关的虚拟 MQTT broker 状态机（createBroker；mqtt-publish 事件在主题表与保留表更新之后发）：CONNECT/CONNACK（users 认证、clean session 与持久会话、标识分配与接管；5.0 回 0x01 后断开）、1.5 倍保活超时、SUBSCRIBE/UNSUBSCRIBE、QoS 0/1/2 两个方向、保留消息、遗嘱、离线排队与重连重发；违规按 §4.8 断开并记原因；state 的 clients / subscriptions / connects / published / delivered / topics / retained / violations / dropped（历史有上限，丢弃计数）；mqttParam / mqttProblem（wifi-ap 的 mqtt 参数）、mqttPublishProblem（mqtt-publish 动作校验）。
wifi.mjs: wifi-ap；站点是 ESP32 固件时关联与 DHCP 由 esp-emu 内建 AP 完成（密码错真连不上），站点是 esp-at 模组时由 ../../world/wifi-air 按同一判据完成（stationIp / gateway 参数），这里是 AP 后面的虚拟局域网。应答全部来自电路数据，未声明目标如实拒绝，不接真实互联网；缺省带 NTP 时间服务器（时刻 = ntp.time + 仿真时钟，公共 NTP 域名解析到 ntp.address，任何地址的客户端请求都答，ntp: false 关掉），TLS 只记 SNI 后 RST，不伪造握手；被动打开的 TCP 只有一条发送路径（HTTP 应答与 broker 共用：按对方接收窗口与 MSS 分段、按确认推进、两端各自 FIN）；mqtt 声明虚拟 broker（观测 mqtt.topics / mqtt.retained 带 absent：没人发布过的主题读作 {count 0, last null}、没有保留消息读作 null；任何地址上的 broker 端口，结局 mqtt，broker 域名解析到 mqtt.address，mqtt-publish 动作由场景发布），声明了 broker 时 8883 只为记 TLS；没有 broker 时虚拟主机只说 HTTP，首段既不是 HTTP 也不是 TLS 的连接、以及带 Upgrade 头要求别的协议（WebSocket 等）的 HTTP 请求记 outcome unanswered（protocol、bytes、head 前 32 字节）后 RST，UDP 记录带 answered；连接尝试带目标与解析它用的域名；provisioned（缺省 true）由 sim 在启动前把凭据写进 nvs 分区（../../esp/provision.mjs）。断电只撤下虚拟局域网，esp-emu 0.51 没有软 AP 射频开关，固件看不到断连（FIXME 见文件内）。
gatt.mjs: BLE 公共编解码；ATT 操作码与错误码、GATT 声明类型、UUID 规范化（canonicalUuid / uuidText / uuidBytes）、广播数据 AD 解析与编码、地址文本与线上字节序；ble-central 与 ble-peripheral 共用，两边比较的是同一种形式。
ble-peripheral.mjs: ble-peripheral；虚拟外设 / 信标。广播按间隔 + 确定性 advDelay 交给控制器，固件扫描时按扫描参数收到（主动扫描另有扫描响应）；固件的 LE Create Connection 连上后是真实 ATT 服务器（属性表由 gatt 参数生成，读写权限按特征属性，Vol 3 Part F 错误码），固件的读、写、订阅记进 state，通知 / 指示由场景动作触发；配对与 Read Multiple 等不建模（unmodeled）。广播超过 31 字节、GATT 表与动作目标不合法在运行前失败。
ble.mjs: ble-central；看广播、发起连接、走真实 ATT 发现服务、特征与描述符并读写订阅（按 uuid 或按自己发现的属性表里的 handle）。属性表进 state.attributes 与 discovered 事件。动作排队等协议完成，不靠猜时间点；ATT 过程是生成器，回应在 onAcl 里同步续接，下一条请求与下一个动作都在同一仿真时刻发出（不经 Promise / 微任务，结果与主机负载无关），请求在途时断链记 BLE_LINK_LOST。 UUID 按 Core Spec Vol 3 Part B §2.5.1 规范化后比较与输出（canonicalUuid：SIG 基 UUID 缩成 4/8 位小写，其余带连字符 128 位小写）；固件断开或控制器复位时收到断链（disconnected 带 by），掉电时链路以监督超时消失；目标找不到 / 不能订阅 / 没有 CCCD 是结构化失败（error 事件 + state.failures，code BLE_TARGET_NOT_FOUND / BLE_TARGET_NOT_SUBSCRIBABLE / BLE_NO_CCCD）。
mcp2515.mjs: Microchip MCP2515 SPI CAN 控制器 + 场景一侧的理想 CAN 总线（DS20001801J）；表 12-1 全部指令、寄存器复位值与 R/W 位、配置模式专属寄存器、BIT MODIFY 阴影寄存器；五种模式（REQOP 等待发送完成、睡眠唤醒经 OST 进只听）；三个发送缓冲（TXP 优先级、ABAT/ABTF、MLOA 重发与单发）；两个接收缓冲（掩码/滤波器、标准帧数据字节过滤、FILHIT、BUKT 滚存、RXnOVR）；CANINTF/CANINTE + INT、ICOD、RX0BF/RX1BF、TXnRTS、RESET 脚；位时序由 CNF1..3 与必填 oscillatorHz 算出；帧时长按 CAN 2.0B 位串（CRC-15、填充位）精确计算，注入帧（frame 动作）与固件帧同一时间线、按仲裁位决胜；错误帧、错误计数与离线不建模。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md

虚拟 broker 的 `mqtt-disconnect` 动作复位选定 TCP 连接、发布遗嘱并保留持久会话。`ble-central` 按 MTU 续读长属性和校验准备写回包，`ble-peripheral` 校验整个准备写队列后才更新属性。宿主格式见 HOST_CONTRACT §16。
