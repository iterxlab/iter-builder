# bin/

> L2 | 父级: ../AGENTS.md

成员清单
iterb.mjs: `iterb` 可执行入口；Node <20.19.0 直接报 ENV_NODE_TOO_OLD；设了 HTTP(S)_PROXY 且 Node 22.21+/24+ 时以 NODE_USE_ENV_PROXY=1 重启，让内置 fetch 走代理。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
