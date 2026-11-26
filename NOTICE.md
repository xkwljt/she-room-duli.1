# 第三方说明 / NOTICE

这个仓库（「她的房间」）里不是所有东西都是同一个人的作品。逐项写清楚：

## 1. 本仓库自己的部分 —— MIT

房间内核（`she/`）、房间视频素材（`clips/`、`she/assets/`）、一键脚本、安装器（`setup/`）和文档，
作者是 **Yixuanmoffat**，以 [MIT 许可证](LICENSE) 开放。
其中的视频素材是作者自制的，可以随包再分发。

## 2. `qq-bridge/` —— 基于上游改造，MIT

`qq-bridge/` 目录来自上游项目 **[Derpyu520/qq-bridge](https://github.com/Derpyu520/qq-bridge)**
（基于 v0.2.0-r4），版权归上游作者所有：

> MIT License
> Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors

上游的 `LICENSE` 原样保留在 [`qq-bridge/LICENSE`](qq-bridge/LICENSE)。

在本仓库这一份里，作者做了改造（没有另开分支，直接随包分发）：

| 改了什么 | 在哪 |
| --- | --- |
| 新增 `she_room` 这个 MCP 工具：让 DeepSeek 能「看房间处境」「让她动」「跟她说话」 | `src/she-room.js`、`src/mcp-snowluma-safe.js` |
| 新增房间处境注入：每条 QQ 消息前附上一行「她现在在哪、做什么、灯亮不亮」 | `src/she-room-prompt.js`、`src/bridge.js` |
| 新增发送闸门：她正忙（画画、出门中）时，消息等一等再发，不硬塞 | `src/she-send-gate.js`、`src/bridge.js` |
| 配置模板补上 `socialV2.sheRoom` 一段 | `config.example.json` |
| 之前的其他改造（人格卡机制、成长笔记、看天气/看窗、抖音联动、表情包通道等） | `src/`、`plugins/`、`dsh/`、`scripts/` 下多处 |

想对照上游、看具体改了哪些行，请以上游仓库为准。

## 3. 不在包里、需要各玩家自己装的东西

以下东西**不是**这个仓库的一部分，仓库里一份都没有，版权与许可见它们各自的发布页：

| 东西 | 是什么 | 从哪来 |
| --- | --- | --- |
| **DeepSeek Harness（dsh）** | AI 桌面端，整个项目跑在它上面 | DeepSeek 官方 |
| **dsh-pet** | 桌宠插件（桌面上那只小身体的 106 段小动作是这个插件自带的，不在本仓库） | DeepSeek Harness 的「插件管理」 |
| **角色包** | 桌面上那只角色的皮肤/动画包（`~/.dsh/pets/<包名>/`） | 皮肤中心或自己制作；本仓库不带任何角色包 |
| **SnowLuma** | QQ 协议端，桥接靠它收发 QQ 消息 | [SnowLuma 发布页](https://github.com/SnowLuma/SnowLuma/releases/latest) |
| **ffmpeg / ffprobe** | 「抬眼看屏幕」「给房间拍照」要用；不装也能养 | ffmpeg 官方或 `winget install Gyan.FFmpeg` |
| **ComfyUI**（可选） | 她画画用的画图服务；不装她就画不出图（会如实说） | ComfyUI 官方 |
| **书籍** | 她看的书（放到 `she/books/`） | 玩家自己的 |

「DeepSeek」「QQ」等名字是其各自权利人的商标，本项目与它们没有隶属关系。

## 4. 角色卡（人格）

桥接带「人格卡」机制（`qq-bridge/roles/`）。仓库里只保留上游自带的示例卡和说明；
**作者自己的角色卡不在包里**。玩家可以在桥接控制台的「人格与角色」页写自己的人设，不写也能用。

## 5. 隐私

发布前已逐文件清理过作者本机的痕迹（用户名路径、QQ 号、令牌、日志、私人文件等），
`qq-bridge/config.json` 与 `qq-bridge/state/` 不会进入仓库（见 `.gitignore`）。
