# 闲鱼客服台 · XianyuDesk

> 一个人守 20+ 个闲鱼号的本地客服工作台：一号一套独立浏览器 profile，消息聚合到单窗口，话术库 + 价目表 + AI 客服（含议价记忆与风格学习）+ 行情热度报告。

基于 Electron 33 的桌面应用，全部数据落在本机，不经过任何第三方服务器（除你自己配置的大模型 API）。

<p align="center">
  <img src="assets/app-icon.png" width="128" alt="logo">
</p>

---

## 目录

- [为什么做这个](#为什么做这个)
- [功能一览](#功能一览)
- [截图](#截图)
- [快速开始](#快速开始)
- [技术架构](#技术架构)
- [数据目录](#数据目录)
- [配置详解](#配置详解)
- [使用说明](#使用说明)
- [AI 客服机制](#ai-客服机制)
- [行情热度算法](#行情热度算法)
- [打包发布](#打包发布)
- [MCP / 本地桥](#mcp--本地桥)
- [已知限制与合规提示](#已知限制与合规提示)
- [Roadmap](#roadmap)

---

## 为什么做这个

闲鱼没有开放客服 API。多号运营的痛点是：

- 20 个号 = 20 个浏览器窗口，切来切去漏消息；
- 同一台电脑上多号共用 cookie 会串号、被风控；
- 客服话术、票档底价散在微信备忘录里，新人上手就报错价；
- 想知道「这场演出在闲鱼上卖多少钱、多少人想要」，只能一个个翻。

这个工具把上面四件事收进一个窗口：**账号隔离 → 消息聚合 → 话术/价目统一 → AI 接待 → 行情参考**。

## 功能一览

| 模块 | 能力 |
|---|---|
| **账号矩阵** | 一号一个 `persist:acc_00X` 分区，cookie / localStorage / IndexedDB / 缓存 / 下载目录完全隔离；每个号可单独配代理出口 |
| **工作台** | 单窗口聚合：左侧账号、中间聊天（`WebContentsView` 保活）、右侧快捷话术；左右两栏都能折叠成窄条，1280 屏收起后聊天区 1182px |
| **收件箱** | 全号消息汇总、未读统计、刷新 / 全部已读 / 清空；未读以页面快照为准，不会残留「100+ 红点」 |
| **话术库** | 三级作用域 `shared / group / account`，关键词或正则命中，`forbidAuto` 标记永远只出草稿 |
| **价目表** | 每场演出 × 日期 × 票档：面值 / 底价(7 折成本) / 报价上下限；AI 报价与守卫都以此为准 |
| **AI 客服** | 意图识别 → 话术召回 → 大模型生成 → 报价守卫 → 自动 / 草稿 / 转人工 三档决策；带议价记忆与说话风格学习 |
| **行情热度** | 用登录态抓闲鱼同款在售：价格、想要人数、地区、标签 → 热度分（冷/温/热/爆）+ DeepSeek 五段式报告 |
| **登录续期** | 记录每个号登录态建立时间，剩 2 天标黄、1 天标红，重扫不重建 profile |
| **本地桥** | `bridge.js` 只监听 `127.0.0.1`，带 token，供外部 MCP / HTTP 客户端读取会话、发消息、取草稿 |

## 截图

| 行情热度 | 设置与风格学习 |
|---|---|
| ![行情热度](docs/预览-行情热度.png) | ![设置](docs/预览-设置与风格学习.png) |

| 账号矩阵 | 价目表 |
|---|---|
| ![账号矩阵](docs/预览-账号矩阵.png) | ![价目表](docs/预览-价目表.png) |

## 快速开始

### 环境

- Node.js 18+（仅开发需要；打包后的 app 自带运行时）
- macOS 10.15+ / Windows 10+ / Linux（Electron 支持，但只在 macOS 与 Windows 上实测过）

### 开发运行

```bash
git clone https://github.com/<your-name>/xianyu-desk.git
cd xianyu-desk
npm install            # 只装 electron
npm start
```

首次启动会自动在用户目录创建数据根：

- macOS / Linux：`~/XianyuDesk`
- Windows：`C:\Users\<用户名>\XianyuDesk`

并生成 20 个账号占位（`acc_001` … `acc_020`），同时打开 1 号窗口。

### 首次配置三步

1. **登录**：账号矩阵点「打开」→ 弹出该号的独立浏览器窗口 → 用闲鱼 App 扫码。登录态存在这个号的 profile 里，约 7 天有效。
2. **填 AI**：设置页填 `Base URL` / `Model` / `API Key`（DeepSeek 兼容 OpenAI 协议），例如 `https://api.deepseek.com/v1` + `deepseek-chat`。不填也能用，会回退到话术库兜底。
3. **录价目**：价目表页签按「演出 / 日期 / 面值 / 底价」新增行，报价上下限自动算（底价 +20 / +30）。

### 环境变量（调试用）

| 变量 | 作用 |
|---|---|
| `DESK_DATA_ROOT` | 覆盖数据根目录，便于隔离测试 |
| `DESK_OPEN=N` | 启动时打开前 N 个账号（默认 1，`0` 表示不打开） |
| `DESK_TAB=market\|inbox\|scripts\|pricing\|settings` | 启动直接切到某个页签 |
| `DESK_SHOT=/path` | 启动 12 秒后截图面板到指定目录 |
| `DESK_LAYOUT_LOG=/path` | 写窗口与聊天区实际矩形，用于核对布局 |
| `DESK_MARKET_SCAN=关键词` | 启动后跑一次行情采样，结果写 `data/market-scan-result.json` |
| `DESK_MARKET_REPORT=1` | 采样后顺便生成报告 |
| `DESK_NO_AUTO=1` | 关闭自动回复引擎（测试时避免误发） |

## 技术架构

```
┌───────────────────────────── Electron 主进程 (main.js) ─────────────────────────────┐
│                                                                                      │
│  面板窗口 panel.html  ←→  IPC  ←→  main.js  ←→  src/store.js     账号/话术/价目/收件箱 │
│  (renderer/panel.js)                │          src/ai.js         意图 + 报价守卫     │
│                                     │          src/memory.js     议价记忆 + 风格     │
│                                     │          src/market.js     采样 + 热度分       │
│                                     │                                                │
│  账号视图 WebContentsView × N  ←────┘   session.fromPartition('persist:acc_00X')     │
│  account-preload.js 注入：会话列表采集 / 打字发送 / 未读上报                          │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

关键设计：

- **一个窗口，N 个视图**：每个账号是一个 `WebContentsView`，切号只是 `setVisible`，不重载页面，后台 IM 心跳不中断。
- **每个号一个 session 分区**：`persist:acc_001` 目录即登录态，整目录拷走就能迁移；配合 `accounts.json` 里的 `proxy` 可做出口隔离。
- **页面内不注入第三方脚本**：采集与发送逻辑全部在 `account-preload.js`，通过 `ipcRenderer` 回传，页面侧无外部请求。
- **降级优先**：没有 API Key 时 AI 层自动回退到关键词话术，永远有可用草稿；模型超时 20 秒也会回退。

## 数据目录

```
~/XianyuDesk/
├── config/
│   ├── accounts.json     账号台账（名称 / 实名主体 / 支付宝 / 分组 / 代理）
│   ├── scripts.json      话术库
│   ├── pricing.json      价目表（面值 / 底价 / 报价区间）
│   ├── ai.json           AI 配置（含 Key，建议 chmod 600）
│   ├── market.json       行情监控词与采集号
│   └── style.json        AI 学到的说话风格
├── data/
│   ├── inbox.json        收件箱缓存与草稿
│   ├── negotiation.json  每会话议价进度
│   ├── style-samples.json 回复样本
│   ├── auto.log          自动回复日志（含跳过原因）
│   └── market/<词>.json  行情采样历史（最多 60 次）与报告
├── app-data/Partitions/  每个账号的浏览器 profile
└── downloads/<acc>/      每个账号的独立下载目录
```

备份：整个 `~/XianyuDesk` 打包即可。**profile 丢了就要重新扫码**，建议每天 rsync 或 Time Machine。

## 配置详解

### accounts.json

```json
[{
  "id": "acc_001",
  "name": "闲鱼号 01",
  "owner": "实名主体姓名",
  "alipay": "绑定支付宝",
  "group": "ticket",
  "proxy": "",
  "msgUrl": "https://www.goofish.com/im",
  "enabled": true,
  "cookieSince": 1795450871041
}]
```

- `group` 决定命中的分组话术；`proxy` 形如 `http=127.0.0.1:7890`，留空走系统网络。
- `cookieSince` 用于 7 天到期提醒，扫码成功时自动更新。

### scripts.json

```json
{
  "id": "s_001",
  "scope": "shared",
  "accountId": "",
  "group": "",
  "keywords": ["在吗", "在不在", "有人吗"],
  "matchType": "keyword",
  "content": "在的，请问您看的是哪一件？",
  "forbidAuto": false,
  "priority": 10
}
```

- 命中优先级：`account > group > shared`，同层按 `priority` 降序。
- 关键词用 `|` 或逗号分隔；`matchType: "regex"` 时第一个关键词按正则解释。
- `forbidAuto: true` 的话术永远只进草稿，不自动发送（议价、退款类建议勾上）。

### pricing.json

```json
{
  "id": "p_001",
  "event": "扬州枣林湾音乐盛典",
  "date": "2026-11-28",
  "face": 380,
  "floor": 266,
  "targetMin": 286,
  "targetMax": 296,
  "note": "内场"
}
```

口径：**底价 = 面值 × 0.7（成本价）**，报价区间 = 底价 +20 ~ +30，任何情况下不低于 `floor`。

### ai.json

```json
{
  "enabled": true,
  "baseURL": "https://api.deepseek.com/v1",
  "apiKey": "sk-...",
  "model": "deepseek-chat",
  "autoSend": true,
  "autoBargain": true,
  "maxConcessions": 2,
  "minConfidence": 0.55,
  "autoSendIntents": ["greeting", "stock", "how_to_buy", "ship_time", "spec"]
}
```

- `autoSend` 是总开关，默认 `false`（先跑草稿）。
- `autoBargain` 打开后议价可自动，但必须有价目、有报价、且没被守卫拦住。
- `autoSendIntents` 之外的一律走草稿。

## 使用说明

### 工作台

- 左侧账号列表：点头像切号，顶部 `◀` 收成窄条（带未读红点）。
- 中间聊天：真实页面，右键选中文字可正常复制（已放行剪贴板权限）。
- 右侧话术：双击即填入输入框，自己确认后发送；顶部 `▶` 收成竖排窄条。
- 折叠状态记在 `localStorage`，重启保持。

### 收件箱

汇总所有号的最新会话，按未读排序。顶部工具条：**刷新 / 全部已读 / 清空**。未读口径以页面快照为准，页面里读过了面板就跟着清零，不会出现假红点。

### 行情

1. 「行情」页签输入演出名 → **加入监控**。
2. 点 **立即采样**（约 20–40 秒）：用 `market.json` 里配置的采集号登录态打开闲鱼搜索页，滚动 3 次抓首屏商品。
3. 看热度分、价格分布、在售清单。
4. 点 **生成热度报告**，DeepSeek 结合你的价目输出：竞争格局 / 价格带 / 建议挂牌 / 补票优先级 / 风险提示。

> 采样是低频的：同词 45 秒冷却、只抓首屏约 30 条、不翻页，目的是尽量不触发风控。采集号建议用专门的观察号，不要拿主客服号去搜。

### 设置

- AI 开关、自动发送、自动议价、置信度阈值、自动意图白名单。
- **我的说话风格**：手动发和自动发的回复都会进样本库，攒够 5 条点「学习我的风格」，DeepSeek 总结成风格画像注入后续所有对话。

## AI 客服机制

```
买家消息
   │
   ├─ 关键词命中红线？（退款/投诉/站外交易/绝对化承诺）→ 直接 human
   │
   ├─ 话术召回（account > group > shared）→ 兜底草稿
   │
   ├─ 大模型生成（带：匹配票档 + 底价 + 议价记忆 + 风格画像）
   │
   ├─ 报价守卫
   │    ├─ 草稿里出现低于 floor 的数字 → risk=high → human
   │    └─ 本轮让价超过 10 元 / 让价次数用完 → guard → 草稿
   │
   └─ 决策
        ├─ auto    白名单意图 + 置信度达标 + 未触发守卫
        ├─ confirm 其余情况，出草稿等人点发送
        └─ human   高风险，只提示
```

**议价记忆**（`data/negotiation.json`）：按 `账号|买家` 记住「谈到哪个票档、上一轮报多少、让过几次」。

- 首次报价取 `targetMax`，不主动给底价；
- 最多让 2 次、每次 ≤10 元；
- 用完次数只能按实价坚持或转人工；
- 换票档会重新起算。

**发送节奏**（防批量特征）：同账号每小时 ≤30 条、同会话 45 秒冷却、10 分钟内最多 2 条、每次发送前随机延迟 2.5–7 秒。

## 行情热度算法

```
热度分 = 40% × 需求 + 30% × 价格 + 15% × 供给紧张 + 15% × 新鲜度

需求     = min(100, 平均每件想要数 / 120 × 100)
价格     = 中位价 / 面值中位 映射到 0~100（0.55 → 1.05）
供给紧张 = max(0, 100 - 在售数量 × 2)
新鲜度   = 新发布或降价商品占比 × 100（近似 ×2 封顶）

<40 冷 · 40–60 温 · 60–80 热 · >80 爆
```

没有匹配票档时价格项不计入，权重按剩余项归一。

## 打包发布

### macOS（universal，Intel + Apple Silicon）

```bash
npx electron-packager . "闲鱼客服台" \
  --platform=darwin --arch=arm64 --out=build/arm64 \
  --icon=build/app-icon.icns --app-bundle-id=com.xianyu.desk \
  --extra-resource=build/mac-extra/seed-config \
  --ignore='^/dist' --ignore='^/docs' --ignore='^/build' --prune

npx electron-packager . "闲鱼客服台" --platform=darwin --arch=x64 --out=build/x64 ...

npx @electron/universal --x64-app build/x64/闲鱼客服台-darwin-x64/闲鱼客服台.app \
                       --arm64-app build/arm64/闲鱼客服台-darwin-arm64/闲鱼客服台.app \
                       --out build/universal/闲鱼客服台.app

codesign --force --deep -s - "build/universal/闲鱼客服台.app"
```

### Windows（免安装绿色版）

解压 [Electron win32-x64](https://github.com/electron/electron/releases) 的发行包，把 `resources/app` 换成项目源码，`resources/seed-config` 放一份初始配置，改 exe 图标即可。

> 没有代码签名，首次运行会被 SmartScreen 拦一下，点「更多信息 → 仍要运行」。cookie 不能跨系统搬，换机要重新扫码。

## MCP / 本地桥

`bridge.js` 给外部 AI 客户端（如自研工作台、MCP Server）提供本地接口：

- 只监听 `127.0.0.1:17890`，启动时生成 24 字节随机 token，存 `config/bridge.json`（0600）；
- 提供读取会话列表、拉取会话消息、发送消息、生成草稿、抢占「单写者」等能力；
- 不包含业务逻辑，全部复用主进程已有能力。

`mcp/xianyu-mcp.js` 是一个 MCP Server 封装，`mcp/xianyu-mcp.sh` 负责在没装 Node 的机器上找可用运行时。

## 已知限制与合规提示

**技术限制**

- 闲鱼没有开放客服接口，采集依赖页面 DOM 启发式；平台改版后需要重新校准选择器（面板有「采集调试」快照兜底）。
- 网页版不推送新消息，靠 4–9 秒轮询「最后一条消息变化」，分钟级延迟属正常。
- 会话列表是虚拟滚动，只采集当前渲染出来的行，更早的会话要滚动或搜索后才出现。
- 登录态约 7 天到期，属平台行为，重扫即可，profile 不重建。
- 行情采样只抓首屏约 30 条，不含翻页，样本量有限，热度分适合看趋势而非精确统计。

**合规提示**

- 本项目是**自有账号的客服效率工具**，不提供绕过验证码、破解风控、批量注册等能力。
- 平台规则对自动化操作有限制，账号风险由使用者自担；建议自动发送只开标准问答，议价、售后、投诉一律留人工。
- 请勿用于刷单、虚假交易、倒卖实名账号等违规场景。
- 代码中的价目、场次、话术均为示例数据，上线前请替换为你自己的。

## Roadmap

- [ ] 网页版控制台：本地 Agent + 云端面板（登录态留在本地，服务器只做聚合与展示）
- [ ] 多场次价目导入（Excel / CSV）
- [ ] 登录到期主动提醒（系统通知 / 机器人推送）
- [ ] 行情趋势图（多次采样画曲线，而不只是单次快照）
- [ ] 多坐席协作与操作审计

## License

内部项目，未授权请勿分发。如需开源协议请自行补充 `LICENSE`。