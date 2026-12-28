# 自适应随机（Adaptive Shuffle for NeriPlayer）

[![CI](https://github.com/1XBsbt/neriplayer-adaptive-shuffle/actions/workflows/ci.yml/badge.svg)](https://github.com/1XBsbt/neriplayer-adaptive-shuffle/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/1XBsbt/neriplayer-adaptive-shuffle)](https://github.com/1XBsbt/neriplayer-adaptive-shuffle/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
![Platforms](https://img.shields.io/badge/Platforms-Android%20%7C%20iOS%20%7C%20Desktop-5B7CFA)

一个为 [NeriPlayer](https://github.com/cwuom/NeriPlayer)（Android / iOS）与 [NeriPlayer Desktop](https://github.com/cwuom/NeriPlayer-Desktop)（Windows / macOS / Linux）打造的**纯本地、零联网**个性化随机播放模组。

它无缝适配 NeriPlayer 原生的「随机播放」开关，结合原生的**音乐情绪（17 维情绪 + 能量/明亮度）**、**分层曲风标签**与你的**完播、秒切、收藏行为**，把传统「均匀无记忆」的随机播放升级为越听越懂你、且能实时响应此刻心情变化的**自适应随机**。

---

## 核心特性

- **无缝适配原生随机**：直接用 NeriPlayer 原生随机开关即可；关闭随机（顺序听专辑）时完全不干涉播放顺序，仅在后台静默学习。
- **全端通用**：同一份 `.zip` 模组包直接支持 Android、iOS 与 PC 桌面端（Windows / macOS / Linux）。
- **纯本地、零联网权限**：不需要任何 AI API Key，不申请 `network` 权限，听歌记录绝不出本机，离线/飞行模式照常运行。
- **双层自适应学习**：
  - **长期品味画像（EMA）**：持续沉淀偏好的情绪、曲风、BPM 与歌手，并支持按早/午/晚/深夜 4 个时段区分口味。
  - **短期会话漂移**：滑动追踪最近 6 首的完播与秒切。如果你突然连续切掉几首高能快歌，下一首会立刻转向舒缓曲风。
- **分层曲风匹配**：自动拆解 `流行-日本流行`、`二次元-动漫主题曲` 等 `大类-子类` 标签，让同大类曲风共享软相似度。
- **防茧房 & 保留随机感**：采用温度 Softmax 概率抽样 + 歌手间隔冷却 + 情绪平滑衔接 + 未分析新歌探索加分，避免一直循环同一批老歌。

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

> **升级保留数据**：后续发版时在模组详情页点击 **检查更新** 即可无缝升级，本地已学到的歌曲特征与品味画像会自动保留。

---

## 权限透明说明

本模组坚持最小权限原则，**不申请任何 `network` 权限**：

| 权限 | 用途 |
|---|---|
| `player.read` | 监听歌曲情绪/曲风分析（`audio.analysis`）、播放完成/切歌事件与随机模式状态 |
| `playback.modify` | 通过 `queue.transform` 与 `player.beforeNext` 优化随机播放顺序 |
| `history.read` | 首次安装时读取最近 90 天收听统计作为冷启动先验（只读） |
| `library.read` | 监听收藏变化以加强正向偏好（只读） |
| `storage` | 在本机缓存紧凑歌曲特征与品味画像（LRU 控制在 1 MB 以内） |
| `ui.menu` / `ui.toast` | 在歌曲菜单中添加「多推/少推这类风格」及轻量提示 |

---

## 本地开发与测试

需要 Node.js 20+ 与 Python 3.9+（无需安装任何第三方依赖）：

```bash
# 运行核心算法单元测试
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

- `mod.js`：模组清单、设置项声明以及钩子/事件绑定入口
- `lib/constants.js`：17 维情绪定义与默认参数
- `lib/features.js`：特征提取、分层标签拆分、紧凑编解码与同歌手冷启动推断
- `lib/storage.js`：`schemaVersion` 迁移、防抖持久化与 1 MB LRU 预算保护
- `lib/profile.js`：长期 EMA 画像、时段分桶、短期会话漂移与历史冷启动
- `lib/scorer.js`：相似度、情绪平滑度、偏好、疲劳度与探索分计算
- `lib/shuffle.js`：Softmax 温度抽样、歌手打散与队列/下一首调度
- `i18n/`：中英双语翻译
- `test/`：单元测试与离线听歌场景回测

---

## 路线图

- [x] **v0.1.0**：核心自适应随机引擎（情绪 + 分层曲风 + 双层画像 + 冷启动 + 快捷菜单 + 跨端支持）
- [ ] **v0.2.0**：可视化品味仪表盘页面（`ui.page`）、歌单/播放页氛围卡片（`ui.card`）、手动锁定情绪、PC/手机画像 JSON 导入导出
- [ ] **v0.3.0**：队列末尾相似曲库无缝续播（`queue.ending`）、风格预设模式

---

## License

[MIT](./LICENSE)
