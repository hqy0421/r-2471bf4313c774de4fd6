/**
 * 生成走览复核的演示夹具（可信代码生成合成数据，非外部下载数据）。
 * 运行：node scripts/make-review-fixtures.mjs
 * 产物：examples/review/scripts/（v1 原始脚本、v2 围栏修订、v3 撤线版）
 *       examples/review/scripts-latest/（现场只留存的 v3）
 *       examples/review/records/（合规走览、缺支线选择的可疑记录、跨版本走览）
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinPacks, serializePack, validatePack } from "../src/catalog/pack.mjs";
import { DraftEditor } from "../src/catalog/editor.mjs";
import { Session } from "../src/walk/session.mjs";
import { exportJournal } from "../src/walk/journal.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const reviewDir = resolve(root, "examples/review");
const recordsDir = resolve(reviewDir, "records");
const scriptsDir = resolve(reviewDir, "scripts");
const latestDir = resolve(reviewDir, "scripts-latest");
for (const dir of [recordsDir, scriptsDir, latestDir]) mkdirSync(dir, { recursive: true });

const pier = () => structuredClone(builtinPacks.get("tidal-pier"));
const writeJson = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf8");
const dumpRecord = (session, file) => {
  const text = exportJournal(session.pack, session.journal);
  writeFileSync(resolve(recordsDir, file), text.endsWith("\n") ? text : text + "\n", "utf8");
  console.log("wrote", file, "events:", session.journal.events.map(e => `#${e.number}:${e.kind}`).join(" "));
};

/* ---------------- 脚本版本 ---------------- */

// v1：冻结基线（芦苇支线、资料室连廊、两个铆钉讲解点都在）。
const v1 = pier();
writeJson(resolve(scriptsDir, "tidal-pier.v1.json"), JSON.parse(serializePack(v1)));

// v2：只修订水位尺围栏/稿件（路线结构不变），用于演示记录内合规变化。
const v2Base = pier();
const editor = new DraftEditor(v2Base);
editor.editStop("waterline", {
  x: 30, y: 32, radius: 5, language: "zh-CN",
  caption: "靠近水位尺，观察不同潮位留下的颜色（修订稿）。", duration: 18,
});
const v2 = editor.publish(v2Base, () => {});
writeJson(resolve(scriptsDir, "tidal-pier.v2.json"), JSON.parse(serializePack(v2)));

// v3：现场后来撤去芦苇支线与资料室连廊（含芦苇侧铆钉、潮泥样本），
// 并清理所有指向被撤路段的岔口选项；仍然是可发布的合法包。
const v3 = structuredClone(v2);
v3.revision = 3;
v3.legs = v3.legs.filter(leg => !["reed", "archive-walk"].includes(leg.id));
v3.places = v3.places.filter(place => !["west", "archive"].includes(place.id));
v3.stops = v3.stops.filter(stop => !["reed-rivet", "specimen"].includes(stop.id));
v3.branches = v3.branches
  .map(branch => ({ ...branch, options: branch.options.filter(id => !["reed", "archive-walk"].includes(id)) }))
  .filter(branch => branch.options.length > 0);
validatePack(v3);
writeJson(resolve(scriptsDir, "tidal-pier.v3-route-removed.json"), JSON.parse(serializePack(v3)));
// 现场当前只保留撤线后的脚本。
writeJson(resolve(latestDir, "tidal-pier.json"), JSON.parse(serializePack(v3)));
console.log("wrote script versions v1, v2, v3 (+ scripts-latest/v3)");

/* ---------------- 记录 1：完整合规走览（含语言/底图切换） ---------------- */

{
  const session = new Session(pier(), { makeId: () => "fixture-compliant" });
  session.start("front");                                  // #1 start 潮门·正向
  session.move({ x: 28, y: 32, accuracy: 2 }, "gps");     // #2 cue waterline 水位尺
  session.move({ x: 48, y: 32, accuracy: 2 }, "gps");       // #3 branch 抵达分潮亭
  session.choose("reed");                                  // #4 choice 选芦苇支线
  session.move({ x: 60, y: 34, accuracy: 2 }, "gps");       // #5 cue reed-rivet 芦苇侧铆钉
  session.setLanguage("en");                                // #6 language（不算领用）
  session.setLayer("survey");                              // #7 map（不算领用）
  session.move({ x: 88, y: 44, accuracy: 2 }, "gps");       // #8 branch 抵达芦苇台
  session.choose("archive-walk");                           // #9 choice 进资料室连廊
  session.move({ x: 73, y: 48, accuracy: 2 }, "gps");       // #10 cue specimen 潮泥（英文缺轨回退中文）
  session.setLanguage("zh-CN");                            // #11 language
  session.move({ x: 59, y: 51, accuracy: 2 }, "gps");        // #12 finish 资料室
  dumpRecord(session, "record-compliant.walk.json");
}

/* ---------------- 记录 2：首个真实错误——未选芦苇支线却发布芦苇讲解 ---------------- */

{
  const pack = pier();
  const session = new Session(pack, { makeId: () => "fixture-missing-branch" });
  session.start("front");                                  // #1 start
  session.move({ x: 48, y: 32, accuracy: 2 }, "gps");       // #2 branch 抵达分潮亭（可选 anchor/reed）
  // 记录中没有 choice("reed")；却出现一条芦苇侧铆钉的讲解发布（典型的外来/篡改记录）。
  session.journal.append("cue", {
    exhibitId: pack.id,
    revision: 1,
    layerId: "visitor",
    language: "zh-CN",
    legId: "reed",
    direction: 1,
    stopId: "reed-rivet",
    title: "共享地标 · 铆钉",
    trackLanguage: "zh-CN",
    at: { x: 60, y: 34 },
  });                                                      // #3 可疑 cue
  session.setLanguage("en");                                // #4 language 切换
  session.setLayer("survey");                              // #5 map 切换
  dumpRecord(session, "record-missing-branch.walk.json");
}

/* ---------------- 记录 3：跨脚本版本的诚实走览（合规变化演示） ---------------- */

{
  const packA = pier(); // v1
  const session = new Session(packA, { makeId: () => "fixture-revision-change" });
  session.start("front");                                  // #1 start（v1）
  session.move({ x: 28, y: 32, accuracy: 2 }, "gps");       // #2 cue waterline（v1 旧围栏中心 28,32）
  const revisionEditor = new DraftEditor(packA);
  revisionEditor.editStop("waterline", {
    x: 30, y: 32, radius: 5, language: "zh-CN",
    caption: "靠近水位尺，观察不同潮位留下的颜色（修订稿）。", duration: 18,
  });
  revisionEditor.publish(packA, next => session.replacePack(next)); // #3 revision v1→v2
  session.move({ x: 48, y: 32, accuracy: 2 }, "gps");       // #4 branch 分潮亭（v2）
  session.choose("anchor");                                // #5 choice 选锚链支线（正向进入）
  session.move({ x: 60, y: 34, accuracy: 2 }, "gps");       // #6 cue chain-rivet（v2）
  session.move({ x: 88, y: 23, accuracy: 2 }, "gps");        // #7 finish 锚链台
  dumpRecord(session, "record-revision-change.walk.json");
}

console.log("fixtures ready under", reviewDir);
