# 活动日历 · 原神 / 星铁 / 绝区零 / 鸣潮 / 终末地

五款游戏的**限时活动**图文日历，顶部 tab 切换游戏，进行中的活动实时显示剩余时间。
持续整版本的长线活动、战令、常驻玩法会收进折叠区，不占主列表。

## 构建产物

- `public/` — **部署目录**，只放 `index.html` 和它用到的图（约 6 MB）。
- `index.html` + `assets/` — 仓库根目录的同款页面，给 GitHub Pages「分支直出」用。
- `standalone.html` — 单文件版，图片内嵌 base64，可直接发给别人 / 本地打开（不进仓库、不入部署）。

## 数据从哪来

**默认是「仅 API 模式」**：活动只来自 SRA 公共 API；没有封面的活动直接隐藏，不生成占位图。

| 来源 | 用途 |
|---|---|
| SRA 公共 API（`starrailassistant.top/api/v1/activity/{ys,sr,zzz,ww,end}.json`） | 默认唯一活动来源：标题、起止时间、简介、封面、版本号（`version` + `versionName`）。免费无 key。不提供卡池与前瞻直播 |
| `data/games.json` | 游戏名、主题色、图标；其中 `version` 每次构建按 API 自动同步写回 |
| `data/previews.json` | 版本前瞻直播条目（人工维护）：`{game,title,iso,desc,img}`，`iso` 是直播开始时间；直播前作为「前瞻直播」卡置顶（显示距开播倒计时，进度条按直播时间走），直播次日 12:00 自动进「近期已结束」 |
| `data/banners.json` | 当前角色卡池（人工维护：角色名、卡池名、起止时间、`imgs` 角色配图数组；结束时间已过就自动消失，多角色可横滑切换） |

仅 API 模式的规则（`sraActivities` / `saveSRACover` / `syncVersion`）：
- 时间无时区按 +08:00 解析；取「结束不早于 21 天前、开始不晚于 35 天后」的条目，超过 180 天的常驻/新手长期项不纳入。
- 没有 `cover`，或封面下载/转换失败的条目直接隐藏；封面压成 1200×675 webp 存 `assets/sra-<game>-<hash>.webp`
  （竖图/长图用「模糊底 + 完整居中原图」）。封面缓存 URL 规则：先带来源 Referer，失败再不带头重试。
- 时长超过 21 天的归入「整版本」折叠区，不占主列表；顶部 tab 的计数 = 主列表 + 整版本 + 已结束。
- API 数据缓存 `data/cache/sra-<game>.json`；`--no-discover` 只读缓存、不联网，本地没有封面图的条目会被隐藏。
- `--with-local` 恢复旧流程：`data/curated.json` 人工底表 + B 站官方动态（`opus/feed/space`）自动发现 + SRA `mergeSRA` 补漏校正（规则见 git 历史）。

## 本地运行

```bash
npm install --ignore-scripts   # sharp 的安装脚本在受限环境下会被拦，忽略即可
npm run build
```

产物：`public/`、`index.html`、`standalone.html`、`data/last-build.json`（本次构建的结构化结果）。
`npm run build:no-discover` 只读 `data/cache/sra-<game>.json` 与本地已有的封面图，不联网，适合离线改样式。

## 自动更新

`.github/workflows/update.yml`：每天 05:00（北京时间，cron `0 21 * * *` UTC）自动
`npm ci` → `node build.mjs` → 提交回仓库；也可以在 Actions 页面手动 `workflow_dispatch`。

## 部署

### Cloudflare Workers（当前用的）

仓库里的 `wrangler.jsonc` 已把静态资源目录指到 `./public`，所以**不会**再把 `node_modules` 传上去。

在 Workers & Pages 的构建设置里确认两项：

| 设置 | 值 |
|---|---|
| Build command | `npm ci && npm run build` |
| Deploy command | `npx wrangler deploy` |

`public/` 是构建产物、不进仓库，所以 Build command 里必须有 `npm run build`，否则部署时找不到目录。

### GitHub Pages（备选）

Settings → Pages → Source 选 `Deploy from a branch`，分支 `main`、目录 `/ (root)`。
根目录的 `index.html` + `assets/` 就是完整站点。

## 维护

- 默认模式的活动数据无需手工维护：直接改 SRA API 上游即可；本地只是 `data/cache/sra-<game>.json` 缓存。旧流程（`--with-local`）才用 `data/curated.json`（`st: true` = 整版本长线活动）。
- 主列表的判定：时长 ≤ 21 天且未结束；时长超过 21 天的进「整版本」折叠区；已结束保留 21 天。
- 没有封面的活动不会出现在页面上（旧版生成的 `assets/sra-*-ph-*.webp` 占位图已废弃，不再引用）。
- API 封面统一存 `assets/sra-<game>-<hash>.webp`（1200×675）；卡池和前瞻的手工封面仍用 `assets/<game>-NN.webp`。
