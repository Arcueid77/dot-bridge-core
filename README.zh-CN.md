# dot-bridge-core

[简体中文](README.zh-CN.md) · [English](README.md)

已有 dot 桥的唯一共享实现，要求 Node.js >=24.15 且 <25。包中不含模型 API、平台 SDK、生产凭据、数据库或 Tunnel key。部署通过固定版本包使用，无需单独克隆此仓库。

## 任务、队列与本地语音

长任务可通过 `begin_<channel>_task` 建立记录、`save_<channel>_task_result` 保存完整文字结果，并用任务查询工具读取。超过被动回复期限后，本人可通过 `/tasks` 和 `/result <编号>` 主动查询，保留时间沿用来源消息规则。明确被平台拒绝的一次性主动发送，可用 `retry_<channel>_outbound`、当前版本与 `confirm=true` 手动重试；结果不明的发送保留 uncertain。

受保护交互配置中的 `queue.mode` 支持 `independent`、`serial`、`batch`，默认 independent。`window_ms` 为 0–3000，`max_messages` 为 2–20。合并只处理同一会话、话题、成员范围和订阅代次中尚未读取的纯文字，保留每条来源与唯一锚点及结果。QQ、飞书通过共享适配器继续使用原数据库和租约工作器。

Linux 可配置 `DOT_BRIDGE_SPEECH_SYNTHESIS=local-espeak`、`DOT_BRIDGE_SPEECH_VOICE=zh`，复用受保护音频 guard 与共享锁。管理员安装 `/usr/bin/espeak-ng`、FFmpeg、prlimit、flock。`check_<channel>_speech` 返回实际本地准备状态，`reply_<channel>_speech` 接收最多 2000 字符、120 秒的回答并保存完整文字。QQ／微信使用原生语音，飞书／Telegram 使用 Opus，Discord 可启用原生语音附件，LINE 使用最长 60 秒的 M4A，钉钉／企微以 WAV 文件交付。媒体配置按渠道核对。

鉴权后的本机 `/runtime` 返回运行源码 SHA、版本及工具和事件目录指纹。Git 源码归档展开 `source-revision.txt`，组件包携带该来源文件。管理端核对运行与安装目录，原 dot 已加载的插件目录另在原插件中刷新。

## 提供的能力

- 严格的 HTTPS 回调传输、公网 DNS/IP 和 TLS 校验、loopback 聚合路由。
- 私有目录、文件、数据库、Windows ACL 与单机锁检查。
- 加密 SQLite 收件箱、发件箱、轮询游标、消息去重、订阅世代和优雅停止。
- 本人配对的专用入口：显式批准、临时口令或官方扫码、验证后独占保存，不覆盖旧凭据。
- 受保护的 SILK／音频转换、可选本地 Whisper、PDF／Office／文本摘录。
- 真实渐进回复、有界 typing 与处理反馈、同会话／话题／发言人近期上下文。
- 可选的长文分段计划与逐段确认、本人私聊状态／队列／订阅／取消命令。
- 绑定原消息的加密分块文件上传，以及按发起人、会话和话题核对的原生选项回传。
- 工作日与固定间隔提醒、暂停与恢复、发送历史和分页列表。

默认只有配对的本人私聊。Telegram／Discord 可显式配置群、成员白名单或全员、@／关键词／全消息触发与上下文范围。原 dot 的私有记忆由原平台管理，群任务必须禁止披露私聊记忆。

每个附件最多 5 MiB。原件、转写和截断摘录分开表达；私有下载引用和密钥只在加密状态中保留。处理前后和每次出站阶段都会重新核对授权。结果不明的发送保持 `uncertain`，升级、重启与重复工具调用都不会自动重发。

新字段与状态表采用增量方式；保留原 storage key、绑定、队列、去重和订阅。需要降级时先处理在途渐进回复，不能用旧数据库覆盖已收到的新消息。配置、MCP 接口与各平台差异见[渠道合同](docs/channel-provider-contract.md)和[总仓库配置说明](https://github.com/Arcueid77/dot-bridge/blob/main/docs/new-channels.md)。

原 dot 的暂停、会话重置和审批留在原平台；桥状态明确报告控制能力未接通，不调用未公开接口。


## 配置与接口

### 长任务与连续消息

`begin_<channel>_task` 记录实际开始的工作及被动回复窗口剩余时间。
`save_<channel>_task_result` 保存一份完整文字结果，支持在该窗口结束后保存；
`get_<channel>_task_result` 通过原有效订阅读取。本人可在原私聊使用 `/tasks`
和 `/result 编号` 查询。结果沿用现有加密数据库和保留期限，查询消息使用本次新消息的正常回复机制。

共享渠道的受保护交互策略支持 `queue.mode`，可选 `independent`（默认）、`serial`
和 `batch`。合并模式使用 `queue.window_ms`（0～3000，默认 750）及
`queue.max_messages`（2～20，默认 5）。每条来源保留自己的编号和共同回复结果，
最后一条来源承接回复。合并范围由会话、话题和已配置的成员上下文决定。
附件、引用及已经开始处理的工作分别回复。

LINE 的原生选项使用经过签名验证的 postback，绑定回复接口确认的提示消息、原发送人、
原私聊和有期限的随机选项；首次选择持久保存。

| 项目 | 用法 |
| --- | --- |
| 交互策略 | Telegram／Discord／微信使用 `DOT_BRIDGE_INTERACTION_POLICY_FILE`；飞书沿用自己的策略格式 |
| 接收范围 | 默认本人私聊；Telegram／Discord 的受控群显式配置并协调 `conversation=configured` 订阅 |
| 状态 | 共享渠道的 `get_<channel>_reply_status` 查询最终发送，处理提示租约独立；最终尚未排队时保持 `none` |
| 进度 | Telegram／Discord／QQ 传完整累计文本，飞书传新增文本；序号从 1 连续递增 |
| 订阅 | 共享渠道租期最多七天，实际以返回数据为准；原 dot／平台负责续订 |
| 原 dot 控制 | 暂停、会话重置、审批保持原平台操作流程 |

每个后端与路由器分别使用独立 service key，MCP 和内部上游均保持 loopback。官方 Tunnel 的一个 target 指向聚合路由器，并使用聚合 key 的文件引用。runtime key 用于运行 Tunnel，来源消息的授权仍由桥的已核对绑定与范围判断。

## 本地处理运行环境

受保护的 PDF／Office／音频处理目前使用 Linux 进程。准备 root 所有、服务用户不可写的 FFmpeg、Python 3、prlimit；PDF 提取需要主机安装 `pypdf`。文档工作进程通过管道接收数据并返回有界摘录；不将不完整摘录当作完整文件。

本地 Whisper 可选配置：

```dotenv
DOT_BRIDGE_AUDIO_TRANSCRIPTION=local-whisper
DOT_BRIDGE_WHISPER_BINARY=/protected/runtime/whisper-cli
DOT_BRIDGE_WHISPER_MODEL=/protected/runtime/ggml-base.bin
DOT_BRIDGE_AUDIO_GUARD=/protected/runtime/no-core-dump.so
```

检查程序、模型和父目录的属主及权限。由 `audio/no-core-dump.c` 构建的 guard 禁止子进程转储，私有锁目录和 flock 让本地识别串行执行。渠道附件仍限 5 MiB。单次转写最多 120 秒，静音或超时可能返回 `unsupported`。

Windows 的私有文件检查需要本机 NTFS 和 Python 3.10 或更高版本，可用 `DOT_BRIDGE_PYTHON` 指定绝对路径。Linux／Windows 是当前验证目标；macOS 尚未验证，欢迎试用并反馈。

## 附件续读

core 0.15.0 在现有 `get_<channel>_attachment` 中增加范围参数。一般读取可返回原件，指定范围只返回文字和元数据。沿用原消息、附件序号和 `next` 的全部字段，每次都重新检查授权。没有 `next`、访问到期或权限撤销时停止。

文本按 UTF-16 偏移，PDF 按页，Office 按 XML 部件。音频默认每段 15 秒，SILK 每段最多解码 100 秒。企微语音直接读取消息里的平台转写。字段、上限和静音处理见[适配器接口](docs/channel-provider-contract.md)。

## 开发与版本维护

```sh
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
npm run check
npm test
```

以已提交、干净的固定 SHA 打包，消费仓库记录 core 版本、源 SHA 和压缩包 SHA-256。同一发行组合使用同一份 core 包。文档修改维护提取清单的规范化哈希；安装和真实账号接入分别验证。

配置、凭据与数据留在源码目录外。升级先处理在途工作，保留原 key／数据库；七天逻辑清理与 journal、WAL、备份各自的保留策略分别管理。开发接口见[渠道合同](docs/channel-provider-contract.md)，部署见[统一入口](https://github.com/Arcueid77/dot-bridge)。
