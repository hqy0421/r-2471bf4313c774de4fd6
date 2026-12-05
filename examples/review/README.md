# 走览复核夹具（Review Fixtures）

这套合成数据用于演示和验证「走览记录复核」。所有记录由仓库自带的 `Session` 按真实事件契约生成（`npm run fixtures` 可重新生成），脚本包均通过 `validatePack`。

## 目录

- `scripts/tidal-pier.v1.json` — 潮汐码头 v1：完整基线，含「锚链支线」「芦苇支线」「资料室连廊」、铆钉共享地标两侧讲解点与潮泥样本。
- `scripts/tidal-pier.v2.json` — v2：仅把「水位尺」围栏中心由 (28,32) 调到 (30,32) 并修订稿件，路线结构不变（用于合规变化）。
- `scripts/tidal-pier.v3-route-removed.json` — v3：现场撤去芦苇支线与资料室连廊（删除 `reed`、`archive-walk` 路段，`reed-rivet`、`specimen` 讲解点及所有指向被撤路段的岔口选项），仍是可发布的合法包。
- `scripts-latest/tidal-pier.json` — 只保留 v3 的现场当前脚本（模拟撤线后档案只剩新版）。
- `records/record-compliant.walk.json` — 12 条活动的诚实走览：潮门正向 → 水位尺 → 分潮亭选芦苇 → 芦苇铆钉 → 切 English / 测绘底图 → 芦苇台选资料室连廊 → 潮泥（英文缺轨回退中文）→ 切回中文 → 资料室结束。
- `records/record-missing-branch.walk.json` — 5 条活动的可疑记录：#1 从潮门正向起步、#2 抵达分潮亭，但没有任何 `choice`，#3 却发布了芦苇侧铆钉讲解（`reed/reed-rivet`，v1，坐标 (60,34)），#4/#5 只是语言与底图切换。
- `records/record-revision-change.walk.json` — 7 条活动：#1/#2 发生在 v1（水位尺在旧围栏触发），#3 是 `revision` 事件（v1→v2），#4–#7 在 v2 下选锚链支线并触发锚链侧铆钉。

## 预期复核结论

| 记录 | 脚本档案 | 结论 | 关键点 |
| --- | --- | --- | --- |
| `record-compliant.walk.json` | `scripts/`（v1–v3） | 全部合规（3/3） | 领用 3 次；语言切换 2、底图切换 1 不计领用 |
| `record-missing-branch.walk.json` | `scripts/`（含 v1） | **真实错误 1 条** | 首个真实错误 = #3；列出 `arrival:1` 分潮亭菜单「锚链支线/芦苇支线」与 `anchor:-1` 菜单「进场栈桥/芦苇支线」 |
| `record-missing-branch.walk.json` | `scripts-latest/`（仅 v3） | **无法判定 1 条** | 记录标明 v1，档案只有 v3；不得用撤线后的脚本定罪 |
| `record-revision-change.walk.json` | `scripts/` | 全部合规（2/2） | 合规变化章节给出水位尺围栏 (28,32)→(30,32)；两条 cue 分别按 v1/v2 核对 |
| 整个 `records/` 目录 | `scripts/` | 2 份合规、1 份含真实错误 | 批量摘要：violationCues=1 |

## 复现命令

```sh
# 重新生成夹具
npm run fixtures

# 头条场景：缺支线选择 → 首个真实错误 + 当时可选的路
node ../../src/review/cli.mjs \
  --records records/record-missing-branch.walk.json \
  --packs scripts --format markdown

# 撤线后缺少发生时脚本 → 无法判定
node ../../src/review/cli.mjs \
  --records records/record-missing-branch.walk.json \
  --packs scripts-latest --format text

# 季度批量
node ../../src/review/cli.mjs --records records --packs scripts \
  --format json --out report-batch.json
```

本目录下的 `report-missing-branch.md`、`report-undetermined.md`、`report-batch.json` 是上述命令的示例输出，供快速查阅；重新运行命令即可刷新。
