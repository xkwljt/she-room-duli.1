# 给 DeepSeek 看的安装说明

> 你（DeepSeek）现在是在**玩家的电脑上**，手里有命令行和文件工具。
> 玩家让你把「她的房间」装起来。这份说明就是给你看的：照着做，别自由发挥。
> 每一步该做什么、哪些必须停下来问玩家，都写明了。

---

## 0. 这是什么，你怎么对待它

「她的房间」是三条**独立**的本机小程序，靠 HTTP 相连：

| 部分 | 目录 | 端口 | 干什么 |
| --- | --- | --- | --- |
| 房间内核 | `she/` | 8790（8780 只读镜像） | 浏览器里那间屋：视频状态机 + 处境 |
| QQ 桥接 | `qq-bridge/` | 3100 | QQ ↔ DeepSeek ↔ 房间；给 DeepSeek 一个 `she_room` 工具 |
| 桌宠 | 玩家已装的 dsh-pet 插件 | 7340 | 她「出门」到桌面上的那具身体（不在本仓库里） |

**三条铁律：**

1. **只用仓库里自带的 `qq-bridge/`。** 它是带房间功能的改造版。`qq-bridge/README.md` 正文里写的
   `git clone https://github.com/Derpyu520/qq-bridge.git` 是**上游**的说明，**不要照做**——上游版没有房间功能。
2. **会动玩家东西的操作，先说清楚再做**：改 `~/.dsh` 下的文件、改桥接的 `config.json`、装软件，都属于这类。
3. **需要玩家本人做的事，你做不了，别硬试**：扫码登录 QQ、重启 DeepSeek Harness、输密码。

---

## 1. 开始之前，先问清楚 / 看清楚

在动手前逐项确认，缺什么就告诉玩家：

- [ ] **Windows**。不是 Windows 就停：一键脚本和桌面操作用不了。
- [ ] **DeepSeek Harness 桌面端**装过、**能打开**。没装就先让玩家去装（你装不了）。
- [ ] **Node.js ≥ 22.13，并且带 npm**。检查：`node -v`、`npm -v`。
      注意：Harness 自带的运行时**只有 `node.exe`、没有 npm**，装桥接依赖会失败。
      缺的话：`winget install OpenJS.NodeJS.LTS`（装完要**重开一个终端**才认得到 PATH），或者请玩家装。
- [ ] **桌宠插件 dsh-pet** 装过（在 Harness 的「插件管理」里）。没装也不影响房间，只影响她「出门到桌面」。
- [ ] **QQ 号**：强烈建议玩家用**小号**。把账号交给 AI 等于把控制权交给模型。
- [ ] 加速器：GitHub 下载不动时，请玩家自己开加速器，你别去找来路不明的镜像站。

---

## 2. 下载

```bat
git clone https://github.com/Yixuanmoffat/she-room.git D:\she-room
```

或（没有 git 时）从仓库网页 **Code → Download ZIP**，解压到 `D:\she-room`。

要求：**纯英文路径**，不含中文、空格、`&`、`!`、`%`。下文一律把解压出来的目录叫 `<仓库根>`。

解压后先清点，缺文件就是没下全：

```bat
cd /d <仓库根>
dir clips\发呆循环 clips\看书 clips\画画 clips\看窗
node setup\install.mjs --check
```

`clips\` 下应当有 **21 个 `.mp4`**。`--check` 只检查、一个字节都不写；这一步它会报「没找到 QQ 桥接」「桥接还没挂进 Harness」
之类，**都正常**（下面才装）。只要有 `[X]` 不是「缺视频 / 缺文件 / 没有 node」，就继续。

---

## 3. 装 QQ 桥接

```bat
cd /d <仓库根>\qq-bridge
npm install
copy config.example.json config.json
```

### 3.1 挂进 DeepSeek Harness（最容易漏，漏了 QQ 上毫无反应）

先看玩家在用哪个 **profile**：

```bat
dir "%USERPROFILE%\.dsh\profiles"
```

有哪个文件夹就用哪个名字。桌面端通常是 **`desktop`**：

```bat
node scripts\setup-dsh.mjs desktop
```

> **必须带 profile 名**。不带参数它默认装进 `web`，桌面端根本不读那个目录——表现就是
> 桥接在跑、QQ 也能连，但她就是不理人。

做完**请玩家重启一次 DeepSeek Harness**（预设和 MCP 只在启动时加载）。

### 3.2 SnowLuma（QQ 协议端）——需要玩家本人操作

1. 下载：<https://github.com/SnowLuma/SnowLuma/releases/latest> 选 `SnowLuma-v<版本>-win-x64.zip`，解压到例如 `C:\SnowLuma`，双击 `launcher.bat`。
2. **玩家本人**在浏览器打开它日志里打印的 WebUI 地址，用日志里的初始密码登录，按引导**扫码**登录 QQ。
3. 在 WebUI 里开启 **WebSocket 服务端** 和 **HTTP API**，记下两个端口（默认 `3001` / `3000`）和 `accessToken`（没配就留空）。

然后编辑 `<仓库根>\qq-bridge\config.json`：

```json
"snowluma": {
  "wsUrl": "ws://127.0.0.1:3001",
  "httpUrl": "http://127.0.0.1:3000",
  "accessToken": "WebUI 里配置的 token，没有就留空"
}
```

- `wsUrl` 填 **WebSocket** 端口，`httpUrl` 填 **HTTP** 端口，**不能是同一个**（否则 MCP 工具报 HTTP 426）。
- `allow.private` 填**玩家自己的 QQ 号**（问玩家，**不要猜、不要抄示例**）。
  留空 + `allowAllWhenEmpty: false` 时她谁都不理——这是故意的，填上白名单她才开口。
- `dsh.authToken` **留空**（桥接会用 `~/.dsh/.credentials.yaml` 离线铸造会话，不用管）。

---

## 4. 回到仓库根目录，跑安装器

```bat
cd /d <仓库根>
node setup\install.mjs
```

（玩家自己双击 `安装.bat` 也是它。）它只做两件会写盘的事，其余都是检查：

1. 把这台电脑的实际路径记到 `she\local-paths.json`（删掉这个文件就回到默认值）；
2. 如果桥接的 `config.json` 里还没有 `socialV2.sheRoom`：**先备份**成 `config.json.bak-she-room-<时间>`，再补上。

看完输出：有 `[X]` 就按它后面的提示处理，再跑一次。`[..]` 是可选项。

---

## 5. 把天气城市换成玩家自己的

`she\model-v9.json` 最下面：

```json
"weather": { "city": "哈尔滨", "lat": 45.8038, "lon": 126.535, "timezone": "Asia/Shanghai" }
```

问玩家在哪个城市，把 `city` / `lat` / `lon` 换掉（经纬度自己查准）。**只改这三项**，别动文件里别的东西。
玩家不肯说就不改（那她看到的是哈尔滨的天气）。

---

## 6. 启动并验证

```bat
cd /d <仓库根>
start "" "1 一键启动全部.bat"
```

它会把桥接拉起来（如果 3100 没在线），再起房间服务，最后打开浏览器。你逐项核对：

| 检查 | 命令 / 办法 | 应该看到 |
| --- | --- | --- |
| 房间活着 | `curl http://127.0.0.1:8790/api/health` | `"ok":true`，`version` 是 v0.61 |
| 页面能开 | 浏览器 `http://127.0.0.1:8790/player-v9.html` | 那间屋，她在动 |
| 全链路 | `node she\status.mjs` | 各段都通 |
| 桥接活着 | `curl http://127.0.0.1:3100` | 有响应 |
| 桥接连上 QQ | 桥接窗口日志 | `SnowLuma 已连接` |
| 她有 `she_room` 工具 | 让玩家在 QQ 上说「你现在在哪」 | 她答得出自己在屋里哪儿、在干什么 |

哪一步不对：双击 `3 检查连接状态.bat`（就是 `node she\status.mjs`），它会一段一段说哪里不通。

---

## 7. 可选：桌宠改造（**必须先问玩家**）

```bat
node setup\install.mjs --check --patch-pet
node setup\install.mjs --patch-pet
```

第一条只自检，第二条才真做。它会改两处：

- 桌宠插件 dsh-pet 的两个文件（放开动作数量上限 8 → 64、走路不瞬移、不再跟着 Harness 的状态乱动）；
- 角色包 `~/.dsh/pets/<包名>/pet.json`（登记 26 个动作口子）。

脚本自己会先备份，能还原。**不做也行**，房间本身不受影响，只是桌面上部分小动作点播不了。
改的是 Harness 的插件文件，所以**先跟玩家说明，同意再做**。装了多个角色包时用 `--pet=<包名>` 指定。

---

## 8. 平时怎么用（告诉玩家）

| 想做什么 | 双击哪个 |
| --- | --- |
| 全部启动 | `1 一键启动全部.bat` |
| 只开房间 | `2 打开她的房间.bat` |
| 查哪儿不通 | `3 检查连接状态.bat` |
| 关掉房间 | `5 停止房间服务.bat` |
| 体检 / 修路径 | `安装.bat` |

- 最小化的「她的房间服务-不要关闭」窗口别关；桥接窗口也别关。
- 书放 `she\books\`（`txt` / `md`）。
- 画画需要 ComfyUI（可选）：装了的话在 `she\_local-env.bat` 里写 `set "COMFY=<ComfyUI 目录>"`。不装她就画不出图（会如实说）。
- `ffmpeg` / `ffprobe` 装了才有「抬眼看屏幕」「看房间」；不装她会如实说做不到。

---

## 9. 不要做的事

- **不要** clone 上游 `Derpyu520/qq-bridge`，也不要把本仓库的桥接覆盖掉。
- **不要**替玩家编 QQ 号、群号、token、密码。不知道就问。
- **不要**把 `config.json`、`state\`、控制台令牌贴进对话或发出去——里面有玩家的账号信息。
- **不要**把桥接控制台（3100）或房间端口（8790 / 8780）暴露到公网或改监听地址。它们只监听 `127.0.0.1`，就该这样。
- **不要**跳过「重启 DeepSeek Harness」这一步，也不要自己用别的方式替代 `node scripts/setup-dsh.mjs <profile>`。
- **不要**改 `she\serve.mjs`、`she\model-v9.json`（除了第 5 步那三项）来「修」什么。真有问题先跑 `node she\run-all-tests.mjs`，把输出发给玩家。

---

## 附：出问题时先看这几样

| 现象 | 多半是 | 怎么确认 |
| --- | --- | --- |
| QQ 上完全没反应 | 没跑 `setup-dsh.mjs`、profile 填错、或没重启 Harness | `dir "%USERPROFILE%\.dsh\profiles\<profile>\cordis.patch.yml"` 里有没有 `mcp-snowluma`；`node setup\install.mjs --check` |
| QQ 上没反应，但上面都对 | 白名单没填 | `config.json` 的 `allow.private` 里有没有玩家的 QQ 号 |
| 桥接起了但说连不上 QQ | SnowLuma 没开、端口填错、WS/HTTP 填反 | 桥接窗口日志 |
| 她说「看不见房间」 | 房间服务没起，或用的是上游桥接 | `curl http://127.0.0.1:8790/api/health` |
| 8790 被占 | 另一份房间还开着 | 到那份里双击 `5 停止房间服务.bat` |
| 页面空白 / 她不动 | 视频没下全 | `clips\` 下是不是 21 个 `.mp4` |
| `npm install` 失败 | 没有 npm，或网络 | `npm -v`；换源或开加速器 |
| .bat 双击闪退 / 乱码 | 路径有中文或特殊符号；或解压时文件名乱了 | 换纯英文路径；用 7-Zip 重新解压 |
