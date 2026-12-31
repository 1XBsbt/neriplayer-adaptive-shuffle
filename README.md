# 自适应随机（Adaptive Shuffle for NeriPlayer）

[![CI](https://github.com/1XBsbt/neriplayer-adaptive-shuffle/actions/workflows/ci.yml/badge.svg)](https://github.com/1XBsbt/neriplayer-adaptive-shuffle/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/1XBsbt/neriplayer-adaptive-shuffle)](https://github.com/1XBsbt/neriplayer-adaptive-shuffle/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
![Platforms](https://img.shields.io/badge/Platforms-Android%20%7C%20iOS%20%7C%20Desktop-5B7CFA)

一个为 [NeriPlayer](https://github.com/cwuom/NeriPlayer)（Android / iOS）与 [NeriPlayer Desktop](https://github.com/cwuom/NeriPlayer-Desktop)（Windows / macOS / Linux）打造的个性化随机播放模组。

它无缝适配 NeriPlayer 原生的「随机播放」开关，结合原生的**音乐情绪（17 维情绪 + 能量/明亮度）**、**分层曲风标签**与你的**完播、秒切、收藏行为**，把传统「均匀无记忆」的随机播放升级为越听越懂你、且能实时响应此刻心情变化的**自适应随机**。

---

## 核心特性

- **无缝适配原生随机**：直接用 NeriPlayer 原生随机开关即可；关闭随机（顺序听专辑）时完全不干涉播放顺序，仅在后台静默学习。
- **全端通用 · 原生 M3E / 桌面界面**：同一份 `.zip` 模组包直接支持 Android、iOS 与 PC 桌面端；仪表盘与嵌入卡片全部使用 NeriPlayer 原生组件块渲染，自动匹配 M3E / Miuix 与深浅色主题。
- **品味仪表盘 & 嵌入卡片（v0.2.0）**：
  - 媒体库顶栏一键打开「品味仪表盘」，查看情绪分布环形图、本次会话能量轨迹、曲风标签与常听歌手；
  - 歌单详情页与播放页菜单嵌入轻量氛围卡片，随时切换心情。
- **氛围锁定 & 临时屏蔽（v0.2.0）**：
  - 一键锁定预设氛围（动感燃曲 / 欢快明快 / 治愈舒缓 / 深夜安静 / 思念怀旧）或**直接锁定当前正在播放的歌曲氛围**；
  - 在仪表盘点按任意曲风标签或歌手即可临时屏蔽/恢复，不改动原歌单。
- **双模式跨设备无损同步（v0.2.0）**：
  - **离线同步码**：基于 `neri.zlib` 压缩的 `NPAS2:` 短同步码，剪贴板复制粘贴即可双向无损合并；
  - **可选 GitHub Gist 云同步**：仅连接单一可信域名 `api.github.com`，支持自动发现已有私有 Gist 与每 6 小时自动双向合并；**关闭联网权限后所有本地功能仍 100% 离线可用**。
- **双层自适应学习 + 四大防茧房算法（v0.2.1 升级）**：长期 EMA 画像（含 4 时段分桶）+ 短期会话漂移 + **Thompson Sampling（Beta 分布冷启动探索）** + **48 小时跨天新鲜度衰减** + **MMR 多样性重排** + **Spotify 风格 Dithering 歌手打散**。

---

## 安装与更新

### 方式一：从链接直接安装（推荐）

1. 在 NeriPlayer 中打开 **设置 → 模组 → 从链接安装**。
2. 粘贴以下最新版本下载地址：

```text
https://github.com/1XBsbt/neriplayer-adaptive-shuffle/releases/latest/download/adaptive-shuffle.zip
```

3. 核对权限后点击 **安装**，开启随机播放即可生效。

### 方式二：手动下载安装包

1. 前往本仓库 [Releases](https://github.com/1XBsbt/neriplayer-adaptive-shuffle/releases/latest) 下载 `adaptive-shuffle.zip`。
2. 在 NeriPlayer 中打开 **设置 → 模组 → 从文件安装**，选中该文件。

> **升级保留数据**：从 `v0.1.0` 升级到 `v0.2.0` 时，原有特征缓存和品味画像会自动迁移保留，不会丢失。

---

## 权限透明说明

| 权限 | 用途 | 可否关闭 |
|---|---|---|
| `player.read` | 监听歌曲情绪/曲风分析（`audio.analysis`）、播放完成/切歌事件与随机模式状态 | 核心必需 |
| `playback.modify` | 通过 `queue.transform` 与 `player.beforeNext` 优化随机播放顺序 | 核心必需 |
| `storage` | 在本机缓存紧凑歌曲特征与品味画像（LRU 控制在 1 MB 以内） | 核心必需 |
| `history.read` / `library.read` | 冷启动读取近 90 天收听统计、监听红心收藏与歌单识别率 | 可关闭（自动降级） |
| `ui.page` / `ui.bar` / `ui.menu` / `ui.toast` / `ui.dialog` / `ui.share` | 品味仪表盘、歌单/播放页卡片、快捷反馈菜单、同步弹窗与复制同步码 | 按需开启 |
| `network api.github.com` | **仅用于可选的 GitHub Gist 私有云同步**（不访问任何其他域名） | **可随时关闭，不影响本地随机与离线同步码** |

---

## 本地开发与测试

需要 Node.js 20+ 与 Python 3.9+（无需安装任何第三方依赖）：

```bash
# 运行核心算法与同步合并单元测试
npm test

# 运行离线随机听歌回测模拟器（验证切歌漂移、歌手间隔与 1000 首性能）
npm run simulate

# 使用 NeriPlayer 官方工具校验模组包
npm run check

# 打包可安装的 ZIP
npm run pack
```

真机实时热更新调试（需在 NeriPlayer 中开启 MCP）：

```bash
python tools/pack.py . --live http://<手机IP>:8765/mcp
```

---

## 目录结构

- `mod.js`：模组清单、设置项声明、页面/卡片/定时任务与钩子绑定入口
- `lib/constants.js`：17 维情绪、氛围预设与默认参数
- `lib/features.js`：特征提取、分层标签拆分、紧凑编解码与同歌手冷启动推断
- `lib/storage.js`：`schemaVersion` 迁移（v1 → v2）、防抖持久化与 1 MB LRU 预算保护
- `lib/profile.js`：长期 EMA 画像、时段分桶、短期会话漂移、氛围锁定与 CRDT 屏蔽表
- `lib/scorer.js`：相似度、情绪平滑度、偏好、疲劳度、屏蔽降权与探索分计算
- `lib/shuffle.js`：Softmax 温度抽样、歌手打散与队列/下一首调度
- `lib/sync.js`：幂等双向无损合并、`NPAS2:` zlib 同步码编解码与 GitHub Gist 同步
- `lib/ui.js`：原生品味仪表盘（`ui.page`）与歌单/播放页轻量卡片（`ui.card`）
- `i18n/`：中英双语翻译
- `test/`：单元测试与离线听歌场景回测

---

## 路线图

- [x] **v0.1.0**：核心自适应随机引擎（情绪 + 分层曲风 + 双层画像 + 冷启动 + 快捷菜单 + 跨端支持）
- [x] **v0.2.0**：原生 M3E 品味仪表盘（`ui.page`）、歌单/播放页氛围卡片（`ui.card`）、预设/当前歌曲氛围锁定、标签/歌手临时屏蔽、离线压缩同步码 + GitHub Gist 自动云同步
- [ ] **v0.3.0**：队列末尾相似曲库无缝续播（`queue.ending`）、推荐解释面板、风格预设模式

---

## License

[MIT](./LICENSE)
