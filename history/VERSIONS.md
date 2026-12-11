# 年夜饭菜单 H5 — 历史版本快照

本目录保存每一版的完整代码快照。每个 `vN.zip` 解压后为 `web/` 目录（index.html、css、js，v12 起含 vendor SDK）。

- **v1–v11**：从会话记录逐次回放重建。
- **v12–v16**：从 WorkBuddy `file-history`（每次文件改动前的落盘快照，按路径 sha256 + 版本号索引）逐文件取该版本对应时刻的副本组装，并用 `node --check` + 功能特征串交叉校验。

| 版本 | 时间 | 文件数 | 相对上一版变更的文件 |
|---|---|---|---|
| v1 | 2026-12-11 18:11 | 8 | 新增 index.html, 新增 js/auth.js, 新增 js/cloud.js, 新增 js/data.js, 新增 js/poster.js, 新增 js/public-config.js, 新增 js/storage.js, 新增 js/viewmodel.js |
| v2 | 2026-12-11 18:28 | 10 | 新增 css/app.css, index.html, 新增 js/app.js, js/auth.js |
| v3 | 2026-12-11 18:33 | 10 | index.html, js/app.js |
| v4 | 2026-12-11 18:47 | 10 | index.html, js/cloud.js |
| v5 | 2026-12-11 18:57 | 10 | index.html |
| v6 | 2026-12-11 19:04 | 10 | index.html, js/app.js |
| v7 | 2026-12-11 19:15 | 11 | index.html, js/app.js, 新增 js/cropper.js |
| v8 | 2026-12-11 19:40 | 11 | index.html, js/app.js, js/auth.js, js/cropper.js |
| v9 | 2026-12-11 19:45 | 11 | index.html, js/app.js |
| v10 | 2026-12-11 19:59 | 11 | css/app.css, index.html, js/app.js |
| v11 | 2026-12-11 20:25 | 11 | css/app.css, index.html, js/app.js |
| v12 | 2026-12-11 20:51 | 12 | index.html, js/app.js, js/data.js, js/viewmodel.js, css/app.css（首次纳入 vendor） |
| v13 | 2026-12-11 21:02 | 12 | index.html, js/app.js, js/data.js, css/app.css |
| v14 | 2026-12-11 21:16 | 12 | index.html, js/app.js, js/data.js |
| v15 | 2026-12-11 21:32 | 12 | index.html, js/app.js, css/app.css |
| v16 | 2026-12-11 21:47 | 12 | index.html, js/app.js |

## 各版本功能说明

### v11 — 左分类栏回退
菜单左 tab 回退为 76px 窄栏、字号 14px、选中态普通朱红；空分类不展示（`buildGroups` 内部跳过空分类，删除 `.cat-empty` 占位）。菜单主标题 `menu-hero` 与分类标题样式保留。

### v12 — 采购清单 + 做法 + 查看做法
主厨定稿后可按人数一键生成采购清单：食材从各菜「做法」里按 `基准克重 × 实际人数 ÷ 基准份量` 缩放，按食材分类聚合，重复菜克重累加。清单先进 draft 态可删改家里已有的食材，确认后转 active 可逐项勾选划掉，采购完毕转 done 并跳回菜品管理。

配套改动：
- 数据库新增 `recipes`、`recipe_ingredients`、`shopping_lists`、`shopping_items` 四表，均 RLS 限主厨；聚合逻辑放在 `generate_shopping_list(p_servings)` RPC（SECURITY DEFINER）。
- `data.js` 新增 saveRecipe / replaceIngredients / getRecipeByDish / generateShoppingList / updateShoppingList / updateShoppingItem / deleteShoppingItem / addShoppingItem。
- `viewmodel.js` 新增 indexRecipes / groupShoppingItems。
- 点单汇总每道菜右侧加「查看做法」。

### v13 — 做法独立入口
用户反馈做法不该塞在「编辑菜品」里。改为菜品管理每道菜行内单独一个「做法」按钮，进入独立的 `chef-recipe` 页：做法步骤、基准份量、食材明细可增删。`renderDishEdit` 里的做法相关 HTML/状态/保存逻辑全部移除。

同时新增「✨从步骤自动提取食材」：调用免费大模型（`hy4flash-free`）解析做法步骤文本，输出结构化食材 JSON（category 限定 肉/菜/辛香料/调料/主食/其他），带 JSON 解析容错。

### v14 — 辛香料分类
食材分类从五类扩为六类：新增「辛香料」（葱姜蒜、八角、桂皮、迷迭香、香叶、花椒、干辣椒等增香去腥的天然香料），与「调料」（瓶装/粉状调味品）区分。采购清单分组顺序同步为 肉 → 菜 → 辛香料 → 调料 → 主食 → 其他。

辛香料按标准名归并：名称有 1~2 字重复视为同一物，克重相加（蒜 + 大蒜 → 大蒜）。映射表 `spice_aliases`，聚合时 `COALESCE(sa.canonical, ri.name)`。

### v15 — 「查看做法」弹窗重做
弹窗原本全屏撑满、看不到顶部与关闭按钮。改为固定尺寸（`max-height: min(76vh, 620px)`），做法正文在框内上下滚动，关闭按钮固定底部，字号缩到 12px，只显示做法不显示食材。关键点：`#modal-body` 必须设 `flex` + `min-height: 0`，否则内部 `overflow-y` 不生效。

### v16 — 修复点菜后页面跳回顶部
点菜成功后原来调用 `renderMenu()` 整页重绘，`#app.innerHTML` 被清空导致 body 高度归 0，滚动位置强制回到顶部。改为就地更新：`applyOrderLocally()` 在内存快照的 orders 里增删当前用户这一条，`refreshDishCard()` 只改该卡片的人数文本和按钮状态，其余 DOM 不动。

同一类问题一并修：采购清单勾选从 `renderShopping()` 整页重绘改为直接切 `.checked` 类并更新「已购 x / y 项」；删除食材仍重绘，但前后保存/恢复 `window.scrollY`。

## 说明

- 当前线上版本为 **v16**，与仓库根目录的文件树一致。
- v12 起快照包含 `vendor/workbuddy-cloud-sdk.global.js`（早期快照不含，需自行补该 SDK 才能直接运行）。
- 历史快照用于比对与回溯，不是 git 提交；根目录始终是最新版本的真实文件树。
