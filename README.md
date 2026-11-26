# Antigravity 账号池 (Account Pool)

在 Antigravity 2.0 Hub 侧边栏中统一管理多个 Google 账号与内置代理节点的 Agent 插件：实时监控所有账号的 5 小时与周额度、支持无感热切换、429 自动换号续跑、多对话并发分流，并内置基于 Mihomo 内核的 Clash / V2Ray 节点与分账号代理路由。

---

## 界面预览

<table>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/overview-dark.png" alt="深色液态玻璃主面板" width="320"><br>
      <sub><b>深色液态玻璃主面板</b>（3D 标题、热切换仪表与账号卡片）</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/proxy-glass-select.png" alt="内置代理节点与玻璃下拉菜单" width="320"><br>
      <sub><b>内置代理与玻璃下拉菜单</b>（Clash/V2Ray 导入与全局节点）</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="docs/screenshots/multi-conversation.png" alt="多对话独立路由与账号详情" width="320"><br>
      <sub><b>多对话独立分流与分组明细</b>（并发隔离路由与模型权限）</sub>
    </td>
    <td align="center" width="50%">
      <img src="docs/screenshots/overview-light.png" alt="浅色主题自适应" width="320"><br>
      <sub><b>浅色主题自适应</b>（随 Antigravity 宿主自动切换明暗配色）</sub>
    </td>
  </tr>
</table>

---

## 核心特性

### 1. 多账号双桶额度实时监控
- **跨账号并发查询**：利用各账号独立的 Refresh Token 并发拉取 `retrieveUserQuotaSummary`，无需切号即可在一个面板中查看全部账号余额。
- **Gemini 双桶精确判定**：仅统计 `gemini-5h`（滚动 5 小时窗口）与 `gemini-weekly`（周窗口），综合剩余取二者最小值；`3p-5h` / `3p-weekly`（Claude / GPT 独立池）不误触发切号。
- **健康度与耗尽预测**：记录历史可用率与最近 288 个额度采样点，展示迷你消耗走势图，并在持续消耗时估算距见底的剩余分钟数；网络抖动标为「网络不可达」并保留上次值，避免断网误切。
- **授权失效检测**：识别 `invalid_grant` 状态，标红提示并通过「重新授权」（自动附带 `login_hint`）一键刷新凭证。

### 2. 无感热切换与断点自动续跑
- **热切换中继（推荐）**：通过独立常驻守护进程 `relay-daemon.mjs` 与 `CLOUD_CODE_URL` 接管 `v1internal:*` 请求；切换账号只修改中继内存中的目标 Token，不重启 Antigravity、不中断正在进行的对话与流式输出。
- **429 / 配额 403 自动重路由与自动恢复**：请求遇到配额受限时自动切换池内最空闲账号重试同一请求；对连续 5 次出现 `TOS_VIOLATION` 的账号自动移出自动轮换（保留在池中），后台会按指数退避周期性探测并在上游恢复资格与额度后自动将其恢复至可用状态，无需人工重新启用（手动停用的账号不会被覆盖）。
- **Stop / PreInvocation 双 Hook 护航**：由 `hooks/guard.mjs` 捕获异常与切换事件，配合会话粘性与断点重放机制降低长任务中断风险。
- **多对话独立路由**：支持全局热切换，或开启「多对话独立账号路由」，让并发运行的不同对话自动绑定各自独立的账号互不干扰。

### 3. 内置代理节点与分账号路由
- **无需外部代理客户端**：面板内置节点管理与路由，支持一键自动下载 Mihomo 核心并在本地按需拉起隔离监听端口。
- **兼容多种导入格式**：
  - 订阅链接自动/指定格式导入（Clash YAML / V2Ray Base64）
  - 手动粘贴 Clash `proxies:` YAML（含块级与流式语法）
  - 手动粘贴或 Base64 导入 `vless://`、`vmess://`、`trojan://`、`ss://`、`hy2://`、`hysteria2://`、`socks5://`、`http://` 节点链接
- **灵活的路由粒度**：支持为整个账号池设置**全局代理节点**，或为**每个账号单独绑定**不同代理节点 / 直连；支持单节点或全量并发测速与出口 IP 验证。

### 4. 液态玻璃侧边栏界面
- 采用 Antigravity 官方 `SIDECAR_UI_ENTRYPOINT_AUX_PANE` 侧栏集成，自适应宿主明暗主题（Dark / Light）。
- 包含连续 WebGPU 玻璃折射背景（`AeroShards`，WebGL2 自动降级 `GradientASCII`）、3D 挤压标题（`DepthText`）、边缘追光按钮（`SpecularButton`）、流体光晕指针（`GlowCursor`）与全局玻璃质感自定义下拉菜单（`GlassSelect`）。
- 支持窗口/光标脱离侧边栏时持续流畅渲染，不冻结动效；同时限制了 DPR、格栅采样与后端 `sinceRev` 增量轮询以控制 GPU 与 CPU 占用。

### 5. 本地与远程安全存储
- **Windows 本地**：`pool.json` 中的敏感 Token 使用系统 DPAPI 用户级加密存储，中继与面板仅监听 `127.0.0.1`。
- **Linux SSH 远程**：`deploy-ssh.ps1` 同步账号时自动转为 AES-256-GCM 加密与 `0600` 权限落盘。

---

## 运行环境要求

- **客户端**：Antigravity 2.0 Hub（Windows 本地桌面版，或远程 Linux SSH Server）
- **运行时**：Node.js >= 18（内置 `fetch` 与 ESM 支持，推荐 Node.js v20 / v22 LTS）
- **Shell**：Windows PowerShell 5.1 或 PowerShell 7+（`pwsh`）

---

## 安装方法

### 方式一：Windows 本地安装（标准流程）

1. 下载并解压源码压缩包到本地目录（例如 `antigravity-account-pool\`）。
2. 在插件根目录打开 PowerShell，执行安装脚本：

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

如果本机未安装 `pwsh`，也可使用系统自带 Windows PowerShell：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

`install.ps1` 会自动完成以下操作：
- 检测本机 `node.exe`（Node >= 18）并将 `hooks.json` 内的 Node 路径重写为本机实际路径。
- 复制 `plugin.json`、`hooks.json`、`hooks/`、`sidecars/`、`launch.*`、`scripts/cred-*.ps1` 与 `README.md` 到 `~/.gemini/config/plugins/antigravity-account-pool/`。
- 初始化运行时数据目录 `%LOCALAPPDATA%\AntigravityAccountPool\`。

> 常用安装脚本参数：
> - `.\install.ps1 -DryRun`：仅预览将复制/修改的文件，不写入磁盘。
> - `.\install.ps1 -NodePath "D:\node\node.exe"`：手动指定 `node.exe` 路径。
> - `.\install.ps1 -Uninstall`：卸载插件文件（默认保留 `%LOCALAPPDATA%\AntigravityAccountPool\` 下的账号库与备份）。

3. **激活插件并打开面板**：
   - 完全退出并重启 Antigravity。
   - 在 Antigravity 中访问 `customization://antigravity-account-pool`，确认插件开关已打开。
   - 打开侧边栏面板：`sidecar://antigravity-account-pool/pool/`。

---

### 方式二：以无感热切换模式启动（推荐日常使用）

直接从桌面图标启动 Antigravity 不会注入 `CLOUD_CODE_URL` 环境变量，此时切号会走「写凭据 + 重启语言服务器」回落路径。推荐日常使用安装目录（或源码目录）下的 `launch.bat` / `launch.ps1` 启动：

**方法 A：双击或命令行运行 `launch.bat`**

```bat
launch.bat              :: 关闭已有实例并以热切换中继模式启动 Antigravity
launch.bat 18090        :: 指定中继监听端口
launch.bat --norelay    :: 不启用中继（使用常规凭据重启切换）
launch.bat --keep       :: 若 Antigravity 已在运行则跳过重启直接退出
```

**方法 B：使用 PowerShell 启动脚本**

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\launch.ps1 -Restart
# 可选参数：-RelayPort 18090 / -NoRelay / -ExePath "自定义路径\Antigravity.exe"
```

启动完成后打开账号池侧边栏，顶部状态栏会显示 **热切换** 徽章。也可通过以下命令确认 Language Server 已接入中继：

```powershell
findstr /C:"Overriding CloudCodeServerURL" "%APPDATA%\Antigravity\logs\language_server.log"
```

---

### 方式三：部署到远程 Linux SSH 服务器

若使用 Antigravity 连接远程 Linux 主机，可在本地执行远程一键部署脚本（脚本需在已安装免密 SSH 登录的环境运行）：

```powershell
.\deploy-ssh.ps1 -HostSpec "user@your-server-ip"
```

可选参数：
- `-RelayPort 18090`：指定远程中继端口。
- `-SkipAccountSync`：仅部署插件代码与守护进程，不同步本地账号库。
- `-RestartRemoteLs`：同步并写好 `~/.bashrc`、`~/.profile` 中的 `CLOUD_CODE_URL` 后重启远端服务。

脚本会自动检查远端架构；若缺少 Node >= 18 会免 sudo 安装至 `~/.local/antigravity-node`，并将本地 DPAPI 账号解密后经标准输入流转存为远端 AES-256-GCM（权限 `0600`）加密库。

---

### 可选优化：修复 Antigravity 长提示词中文输入卡顿

若在 Antigravity 较长的提示词输入框中使用中文输入法出现候选词卡顿，可在源码目录运行仓库自带的原位可逆补丁脚本（仅修改 `app.asar` 内的 `dist/preload.js`，自动备份至 `app.asar.bak-before-ime-fix`）：

```powershell
# 应用补丁
node .\scripts\patch-antigravity-ime.mjs --apply

# 校验字节大小、SHA-256 完整性与补丁状态
node .\scripts\patch-antigravity-ime.mjs --verify

# 如需还原原版 app.asar
node .\scripts\patch-antigravity-ime.mjs --restore
```

应用后完全重启一次 Antigravity 即可生效；每次 Antigravity 客户端官方升级覆盖 `app.asar` 后需重新执行 `--apply`。

---

## 使用说明

### 1. 添加 Google 账号
点击面板顶部 **+ 添加账号**：
- **浏览器授权（推荐）**：点击「用浏览器登录 Google 账号」，后端自动起临时回调端口并使用 PKCE 流程完成 OAuth2 授权，回传后写入加密账号库并立刻检测可用模型权限与当前额度。
- **手动粘贴 Token**：展开「手动粘贴 token」，粘贴 Refresh Token（`1//...`）或含 `refresh_token` 的 JSON 即可入池。

### 2. 配置内置代理节点
展开 **内置代理节点** 卡片：
1. 若本机尚未安装内置内核，点击 **下载内核**（或在首次启用/导入节点时自动拉取 Mihomo 到数据目录 `bin/`）。
2. 在订阅框输入 Clash / V2Ray 订阅链接并选择解析格式（默认 `自动`），点击 **导入**；或展开「粘贴 Clash YAML 或 V2Ray 节点链接导入」粘贴文本。
3. 导入后点击 **全测** 测试全部节点连通性、延迟与出口 IP。
4. 在 **全局代理** 下拉菜单选择所有账号默认走的节点，或在单个账号卡片右侧单独选择其专属代理节点或保持直连/跟随全局。

### 3. 常用策略设置
- **自动切号**：开启后当当前账号综合剩余 <= 阈值（默认 `8%`）且冷却时间（默认 `120` 秒）已过时自动换至池内最优账号。
- **多对话独立账号路由**：开启并发分流后，可在 **对话账号分配** 卡片查看每个活跃对话绑定的账号并按对话单独锁定。
- **轮询与冷却参数**：可在「策略与轮询参数」折叠面板内调整轮询间隔（默认 `60` 秒）和切换冷却时间。

---

## 源码目录结构

```text
antigravity-account-pool/
├── plugin.json                     插件清单（名称、描述、版本、推荐指令）
├── hooks.json                      PreInvocation / Stop 双 Hook 声明
├── install.ps1                     Windows 本地安装与卸载脚本
├── launch.ps1                      PowerShell 热切换启动器
├── launch.bat                      双击一键热切换启动器（支持 --norelay / --keep）
├── deploy-ssh.ps1                  Linux SSH 远程一键部署与加密同步脚本
├── README.md                       说明文档
├── docs/
│   └── screenshots/                README 界面预览截图
├── hooks/
│   └── guard.mjs                   Hook 入口（预检与 429 换号续跑拦截）
├── scripts/
│   ├── cred-read.ps1               Windows Credential Manager 读取辅助
│   ├── cred-write.ps1              Windows Credential Manager 写入辅助
│   ├── cred-delete.ps1             Windows Credential Manager 删除辅助
│   └── patch-antigravity-ime.mjs   可选：Antigravity 长提示词中文输入卡顿原位补丁
└── sidecars/
    └── pool/
        ├── sidecar.json            侧边栏视图与启动策略声明
        ├── main.mjs                Sidecar 后端服务（API、轮询调度、静态资源缓存）
        ├── relay.mjs               本地 HTTP 热切换中继核心
        ├── relay-daemon.mjs        独立中继守护进程
        ├── lib/
        │   ├── cred.mjs            凭据读写与格式封装
        │   ├── dpapi.mjs           Windows DPAPI / Linux AES-256-GCM 加解密
        │   ├── health.mjs          账号健康度与可用率评估
        │   ├── history.mjs         额度时序采样与消耗 ETA 估算
        │   ├── importers.mjs       账号 Token/JSON 解析导入辅助
        │   ├── ls.mjs              Language Server 探测与双桶额度判定
        │   ├── oauth-flow.mjs      Google OAuth2 PKCE 本地回调流程
        │   ├── pool.mjs            账号池核心存储、增量状态版本与并发拉取
        │   ├── proxy-http.mjs      代理感知 HTTP/HTTPS/SOCKS5 请求适配
        │   ├── proxy-manager.mjs   Mihomo 内核管理、分账号本地端口分配与测速
        │   ├── proxy-parser.mjs    Clash YAML / V2Ray 多协议与订阅解析器
        │   ├── session.mjs         对话轨迹采集、空闲等待与断点重放
        │   └── switch.mjs          回落路径凭据切换与语言服务器重载
        └── ui/
            ├── index.html          侧边栏主界面结构
            ├── style.css           液态玻璃主题样式（Dark / Light）
            ├── app.js              前端交互状态、增量轮询与 GlassSelect 组件
            ├── aero-shards.js      WebGPU 玻璃碎片光影背景渲染器
            ├── react-bits.js       DepthText / SpecularButton / GlowCursor / GradientASCII
            └── liquid-glass.js     卡片边缘追光、微距磁吸与主题联动引擎
```

### 运行时文件（位于 `%LOCALAPPDATA%\AntigravityAccountPool\`）

| 路径 | 说明 |
|---|---|
| `pool.json` | 账号库与插件配置（Token 使用 DPAPI 加密） |
| `oauth-clients.json` | 首次启动自动从本机 Antigravity 客户端提取并缓存的 OAuth 客户端配置（也可通过环境变量覆盖） |
| `history.json` | 各账号近期额度采样点（每号最多保留 288 条） |
| `proxies.json` | 导入的订阅、代理节点配置与绑定关系 |
| `bin/mihomo.exe` | 按需下载的内置代理内核可执行文件 |
| `runtime.json` | 当前运行中的 Sidecar 端口、校验 Token 与状态信息 |
| `relay.json` | 独立中继守护进程端口与 PID |
| `backups/` | 每次写入系统凭据前的自动备份快照 |
| `logs/sidecar.log` | 后端与中继运行日志（已脱敏，不含凭据原文） |

---

## 常见问题排查

1. **侧边栏面板无法打开**
   - 检查 `%LOCALAPPDATA%\AntigravityAccountPool\logs\sidecar.log` 是否记录 `listening on 127.0.0.1:...`。
   - 确认 Node.js 版本 >= 18 且已重新安装插件并重启 Antigravity。
2. **界面顶部未显示「热切换」徽章**
   - 说明 Antigravity 启动时未注入 `CLOUD_CODE_URL`，请关闭客户端后通过 `launch.bat` 或 `launch.ps1 -Restart` 启动。
3. **全部账号显示「网络不可达」或测速失败**
   - 检查本机系统代理或内置代理节点设置，确保可正常连通 `oauth2.googleapis.com` 与 `daily-cloudcode-pa.googleapis.com`。
4. **插件升级或 Antigravity 客户端升级后如何更新**
   - 重新运行 `.\install.ps1` 覆盖插件目录即可保留账号库无损升级；若此前使用过中文输入卡顿补丁，客户端升级后可再执行 `node .\scripts\patch-antigravity-ime.mjs --apply`。

---

## 卸载插件

```powershell
pwsh -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
```

卸载后请重启 Antigravity。插件卸载脚本仅删除 `~/.gemini/config/plugins/antigravity-account-pool/` 下的插件文件；如需彻底清除账号数据、代理订阅与日志，请手动删除 `%LOCALAPPDATA%\AntigravityAccountPool\` 目录。
