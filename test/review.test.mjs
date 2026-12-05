import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { builtinPacks, serializePack } from "../src/catalog/pack.mjs";
import { Session } from "../src/walk/session.mjs";
import {
  VERDICT,
  collectClaims,
  createScriptArchive,
  packsFromDocument,
  parseWalkRecord,
  reviewBatch,
  reviewRecord,
  renderBatchText,
  renderReviewText,
} from "../src/review/audit.mjs";
import * as walkReviewShim from "../src/walk/review.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const fixture = name => JSON.parse(readFileSync(resolve(root, "examples/review", name), "utf8"));
const cliPath = resolve(root, "src/review/cli.mjs");

const pier = () => structuredClone(builtinPacks.get("tidal-pier"));
const archiveOf = (...packs) => createScriptArchive(packs);
const historyArchive = () => createScriptArchive([
  ...["scripts/tidal-pier.v1.json", "scripts/tidal-pier.v2.json", "scripts/tidal-pier.v3-route-removed.json"]
    .map(file => packsFromDocument(readFileSync(resolve(root, "examples/review", file), "utf8"))[0]),
]);

/** 直接往 Journal 里塞一条带完整上下文的 cue，模拟馆方收到的外来记录。 */
function forgedCueRecord({ revision = 1, legId = "reed", direction = 1, stopId = "reed-rivet", at = { x: 60, y: 34 } } = {}) {
  const pack = pier();
  const session = new Session(pack, { makeId: () => "forged" });
  session.start("front");
  session.move({ x: 48, y: 32, accuracy: 2 }, "gps"); // #2 抵达分潮亭，未做 choice
  session.journal.append("cue", {
    exhibitId: pack.id, revision, layerId: "visitor", language: "zh-CN",
    legId, direction, stopId, title: "共享地标 · 铆钉", trackLanguage: "zh-CN", at,
  });
  return session.journal;
}

test("领用统计只认 cue 的 leg/stop 去重，语言与底图切换不算第二次领用", () => {
  const events = [
    { number: 1, kind: "start", legId: "arrival", direction: 1 },
    { number: 2, kind: "cue", legId: "chain", stopId: "rivet" },
    { number: 3, kind: "language", legId: "chain", direction: -1, trackLanguage: "en" },
    { number: 4, kind: "map", legId: "chain", direction: -1 },
    { number: 5, kind: "heard", stopId: "rivet", trackLanguage: "en" },
    { number: 6, kind: "language", legId: "chain", direction: -1 },
    { number: 7, kind: "cue", legId: "chain", stopId: "rivet" }, // 同一领用重复发布
  ];
  const stats = collectClaims(events);
  assert.equal(stats.cueEvents.length, 2);
  assert.equal(stats.claims.length, 1);
  assert.deepEqual(stats.claims[0].eventNumbers, [2, 7]);
  assert.equal(stats.languageEvents.length, 2);
  assert.equal(stats.mapEvents.length, 1);
  assert.equal(stats.heardEvents.length, 1);

  const record = parseWalkRecord({ schema: 1, exhibitId: "x", runId: "r", events });
  const report = reviewRecord(record, createScriptArchive([pier()]));
  assert.equal(report.summary.distinctClaims, 1);
  assert.equal(report.summary.languageSwitches, 2);
  assert.equal(report.summary.mapSwitches, 1);
});

test("真实 Session 走出的完整芦苇支线记录全部合规，且切换事件不产生额外领用", () => {
  const record = fixture("records/record-compliant.walk.json");
  const report = reviewRecord(record, historyArchive());
  assert.equal(report.summary.verdict, VERDICT.COMPLIANT);
  assert.equal(report.summary.cues.compliant, 3);
  assert.equal(report.summary.cues.violation, 0);
  assert.equal(report.summary.distinctClaims, 3);
  assert.equal(report.summary.languageSwitches, 2);
  assert.equal(report.summary.mapSwitches, 1);
  assert.deepEqual(report.findings.map(f => [f.number, f.verdict]), [
    [2, "compliant"], [5, "compliant"], [10, "compliant"],
  ]);
  const reedCue = report.findings.find(f => f.stopId === "reed-rivet");
  assert.equal(reedCue.checks.route.status, "chosen");
  assert.equal(reedCue.checks.route.authorizedBy, 4);
  assert.equal(reedCue.checks.fence.status, "inside");
  assert.equal(report.firstError, null);
});

test("首次未选支线却发布讲解：指出那条活动与当时可选的路，判为首个真实错误", () => {
  const record = fixture("records/record-missing-branch.walk.json");
  const report = reviewRecord(record, historyArchive());

  assert.equal(report.summary.verdict, VERDICT.VIOLATION);
  assert.equal(report.summary.cues.violation, 1);
  // 首个真实错误就是 #3 那条可疑 cue。
  assert.ok(report.firstError);
  assert.equal(report.firstError.number, 3);
  assert.equal(report.firstError.stopId, "reed-rivet");
  assert.equal(report.firstError.verdict, VERDICT.VIOLATION);
  assert.equal(report.firstError.reasons[0].code, "missing-branch-choice");
  // 活动要素齐全：坐标、版本、语轨、路线上下文。
  assert.deepEqual(report.firstError.event.at, { x: 60, y: 34 });
  assert.equal(report.firstError.event.revision, 1);
  assert.equal(report.firstError.event.trackLanguage, "zh-CN");
  // 当时可选的路：记录最后处在 arrival:1 分潮亭，菜单为 anchor/reed。
  const menus = report.firstError.availableRoutes;
  assert.equal(menus.length, 2);
  const contextMenu = menus[0];
  assert.equal(contextMenu.recordedContext, true);
  assert.equal(contextMenu.key, "arrival:1");
  assert.equal(contextMenu.junctionTitle, "分潮亭");
  assert.deepEqual(contextMenu.options.map(o => o.legId), ["anchor", "reed"]);
  assert.equal(contextMenu.options.find(o => o.required).legId, "reed");
  const otherMenu = menus.find(m => m.key === "anchor:-1");
  assert.deepEqual(otherMenu.options.map(o => o.legId), ["arrival", "reed"]);
  // 报告文本必须出现馆方要求的关键表述。
  const text = renderReviewText(report);
  assert.match(text, /首个真实错误/);
  assert.match(text, /活动 #3/);
  assert.match(text, /当时脚本中可进入该支线的岔口菜单/);
  assert.match(text, /芦苇支线/);
  assert.match(text, /语言切换 1 次、底图切换 1 次.*不计入领用/);
  assert.match(text, /无法判定事项/);
});

test("现场撤线后只剩当前脚本：读不到发生时 v1 时清楚标为无法判定而非错误", () => {
  const record = fixture("records/record-missing-branch.walk.json");
  const latest = createScriptArchive([packsFromDocument(readFileSync(
    resolve(root, "examples/review/scripts-latest/tidal-pier.json"), "utf8"))[0]]);
  const report = reviewRecord(record, latest);
  assert.equal(report.summary.verdict, VERDICT.UNDETERMINED);
  assert.equal(report.firstError, null);
  assert.equal(report.unresolved.length, 1);
  assert.equal(report.unresolved[0].code, "revision-unavailable");
  assert.match(report.unresolved[0].message, /v1/);
  assert.match(report.unresolved[0].message, /现有：v3/);
  const text = renderReviewText(report);
  assert.match(text, /无法判定/);
  assert.match(text, /不能用现场当前版本替代判定/);
});

test("发生版本脚本存在但其中已无该讲解内容时标为无法判定", () => {
  const journal = forgedCueRecord({ revision: 3 }); // v3 已撤去 reed-rivet
  const report = reviewRecord({ schema: 1, exhibitId: "tidal-pier", runId: journal.runId, events: journal.events }, historyArchive());
  const cue = report.findings[0];
  assert.equal(cue.verdict, VERDICT.UNDETERMINED);
  assert.equal(cue.reasons[0].code, "stop-content-missing");
  assert.match(cue.reasons[0].message, /找不到讲解点/);
  assert.equal(report.firstError, null);
});

test("档案完全没有该场馆脚本时整组 cue 均为无法判定", () => {
  const record = fixture("records/record-missing-branch.walk.json");
  const report = reviewRecord(record, createScriptArchive([]));
  assert.equal(report.summary.verdict, VERDICT.UNDETERMINED);
  assert.equal(report.unresolved[0].code, "script-archive-missing");
});

test("反向入口直接在锚链支线上触发讲解不需要 choice", () => {
  const session = new Session(pier(), { makeId: () => "reverse-entry" });
  session.start("reverse"); // entry reverse = anchor:-1，从锚链台出发
  session.move({ x: 60, y: 34, accuracy: 2 }, "gps");
  const record = { schema: 1, exhibitId: "tidal-pier", runId: session.journal.runId, events: session.journal.events };
  const report = reviewRecord(record, archiveOf(pier()));
  assert.equal(report.summary.verdict, VERDICT.COMPLIANT);
  const cue = report.findings[0];
  assert.equal(cue.checks.route.status, "entry");
  assert.equal(cue.checks.route.authorizedBy, 1);
});

test("触发坐标落在当时围栏外判为真实错误（outside-fence）", () => {
  const journal = forgedCueRecord({ at: { x: 90, y: 60 } }); // 远离 (60,34) r8
  const record = { schema: 1, exhibitId: "tidal-pier", runId: journal.runId, events: journal.events };
  const report = reviewRecord(record, archiveOf(pier()));
  const cue = report.findings[0];
  assert.equal(cue.verdict, VERDICT.VIOLATION);
  assert.ok(cue.reasons.some(r => r.code === "outside-fence"));
  assert.ok(cue.reasons.some(r => r.code === "missing-branch-choice"));
});

test("记录中的 choice 不在当时脚本选项内时判非法选择", () => {
  const pack = pier();
  const session = new Session(pack, { makeId: () => "illegal-choice" });
  session.start("front");
  session.move({ x: 48, y: 32, accuracy: 2 }, "gps"); // #2 branch arrival:1
  // 手工追加一条指向 reed 的 choice，但把事件版本标成一个只保留 anchor 选项的修订。
  const removed = structuredClone(pack);
  removed.revision = 2;
  removed.branches = removed.branches.map(b => b.legId === "arrival" && b.direction === 1
    ? { ...b, options: ["anchor"] } : b);
  session.journal.append("choice", {
    exhibitId: pack.id, revision: 2, layerId: "visitor", language: "zh-CN",
    legId: "reed", direction: 1, previousLeg: "arrival", junction: "junction",
  }); // #3 非法 choice（v2 的 arrival:1 没有 reed）
  session.journal.append("cue", {
    exhibitId: pack.id, revision: 2, layerId: "visitor", language: "zh-CN",
    legId: "reed", direction: 1, stopId: "reed-rivet", title: "共享地标 · 铆钉",
    trackLanguage: "zh-CN", at: { x: 60, y: 34 },
  }); // #4
  const record = { schema: 1, exhibitId: "tidal-pier", runId: session.journal.runId, events: session.journal.events };
  const report = reviewRecord(record, archiveOf(pack, removed));
  const cue = report.findings.find(f => f.number === 4);
  assert.equal(cue.verdict, VERDICT.VIOLATION);
  assert.ok(cue.reasons.some(r => r.code === "illegal-choice"));
  const choiceCheck = report.transitions.find(t => t.number === 3);
  assert.equal(choiceCheck.status, "invalid");
  assert.match(choiceCheck.message, /可选路为/);
});

test("记录跨版本升级时把合规变化与首个错误分开陈述", () => {
  const record = fixture("records/record-revision-change.walk.json");
  const report = reviewRecord(record, historyArchive());
  assert.equal(report.firstError, null);
  assert.equal(report.summary.verdict, VERDICT.COMPLIANT);
  assert.equal(report.changes.length, 1);
  const change = report.changes[0];
  assert.deepEqual([change.fromRevision, change.toRevision], [1, 2]);
  assert.equal(change.atEventNumber, 3);
  assert.equal(change.determinable, true);
  assert.ok(change.lines.some(line => line.includes("水位尺") && line.includes("(28, 32)") && line.includes("(30, 32)")));
  // 两条 cue 分别按各自版本核对。
  const waterline = report.findings.find(f => f.stopId === "waterline");
  assert.equal(waterline.event.revision, 1);
  assert.equal(waterline.checks.fence.status, "inside");
  const chain = report.findings.find(f => f.stopId === "chain-rivet");
  assert.equal(chain.event.revision, 2);
  assert.equal(chain.checks.route.authorizedBy, 5);
  // 分段统计。
  assert.deepEqual(report.segments.map(s => [s.revision, s.startNumber, s.endNumber]), [[1, 1, 2], [2, 3, 7]]);
  const text = renderReviewText(report, { markdown: true });
  assert.match(text, /合规变化/);
  assert.match(text, /v1 → v2/);
});

test("季度批量复核汇总多份不同时期记录并容忍坏记录", () => {
  const good = fixture("records/record-compliant.walk.json");
  const bad = fixture("records/record-missing-branch.walk.json");
  const weird = { name: "损坏记录", record: { schema: 1, exhibitId: "tidal-pier" } }; // 缺 events
  const batch = reviewBatch([
    { name: "三月·合规团", record: good },
    { name: "三月·可疑团", record: bad },
    weird,
  ], historyArchive());
  assert.equal(batch.summary.records, 3);
  assert.equal(batch.summary.reviewed, 2);
  assert.equal(batch.summary.failed, 1);
  assert.equal(batch.summary.compliant, 1);
  assert.equal(batch.summary.withViolations, 1);
  assert.equal(batch.summary.violationCues, 1);
  assert.equal(batch.results[2].ok, false);
  assert.match(batch.results[2].error, /events/);
  assert.ok(batch.firstError);
  assert.equal(batch.firstError.name, "三月·可疑团");
  assert.equal(batch.firstError.number, 3);
  assert.equal(batch.firstError.code, "missing-branch-choice");
  assert.ok(batch.firstError.availableRoutes.some(m => m.key === "arrival:1"));
  const text = renderBatchText(batch);
  assert.match(text, /季度走览记录批量复核报告/);
  assert.match(text, /批量首个真实错误：\[三月·可疑团\] 活动 #3/);
  assert.match(text, /首个真实错误：#3/);
});

test("reviewRecord 接受多种档案形态（数组 / Map 嵌套 / 普通映射）", () => {
  const record = fixture("records/record-compliant.walk.json");
  const v1 = packsFromDocument(readFileSync(resolve(root, "examples/review/scripts/tidal-pier.v1.json"), "utf8"))[0];
  const viaArray = reviewRecord(record, [v1]); // 该记录的 cue 都在 v1
  assert.equal(viaArray.summary.verdict, VERDICT.COMPLIANT);
  const viaNestedMap = reviewRecord(record, new Map([["tidal-pier", new Map([[1, v1]])]]));
  assert.equal(viaNestedMap.summary.verdict, VERDICT.COMPLIANT);
  const viaPlain = reviewRecord(record, { "tidal-pier": { 1: v1 } });
  assert.equal(viaPlain.summary.verdict, VERDICT.COMPLIANT);
  const empty = reviewRecord(record, null);
  assert.equal(empty.summary.verdict, VERDICT.UNDETERMINED);
});

test("stopId 聚焦只影响 target，不影响全量逐条核对", () => {
  const record = fixture("records/record-compliant.walk.json");
  const report = reviewRecord(record, historyArchive(), { stopId: "reed-rivet" });
  assert.equal(report.findings.length, 3);
  assert.deepEqual(report.target.numbers, [5]);
  assert.equal(report.target.verdict, VERDICT.COMPLIANT);
  const missing = reviewRecord(record, historyArchive(), { stopId: "nope" });
  assert.equal(missing.target.verdict, null);
  assert.match(missing.target.message, /没有匹配/);
});

test("档案文档支持数组、packs 包裹与 exhibits 映射，并拒绝非法包", () => {
  const v1 = pier();
  const viaArray = createScriptArchive(packsFromDocument([v1]));
  assert.deepEqual(viaArray.revisions("tidal-pier"), [1]);
  const viaBundle = packsFromDocument({ packs: [v1] });
  assert.equal(viaBundle.length, 1);
  const viaExhibits = packsFromDocument({ exhibits: { "tidal-pier": { 1: v1 } } });
  assert.equal(viaExhibits.length, 1);
  const dup = createScriptArchive([v1, { ...v1, title: "重复版本" }]);
  assert.equal(dup.duplicates.length, 1);
  assert.equal(dup.revisions("tidal-pier").length, 1);
  assert.throws(() => packsFromDocument({ ...v1, revision: 999, branches: [] }), /无法从入口走到的路段/);
});

test("walk/review 别名模块转出同一套复核 API", () => {
  assert.equal(walkReviewShim.reviewRecord, reviewRecord);
  assert.equal(walkReviewShim.reviewBatch, reviewBatch);
  assert.equal(typeof walkReviewShim.renderReviewText, "function");
});

test("CLI 端到端：批量目录产出 JSON 报告且严格模式按错误退出", () => {
  const out = execFileSync(process.execPath, [
    cliPath,
    "--records", resolve(root, "examples/review/records"),
    "--packs", resolve(root, "examples/review/scripts"),
    "--format", "json",
  ], { encoding: "utf8" });
  const batch = JSON.parse(out);
  assert.equal(batch.schema, "storyroute-review-batch/1");
  assert.equal(batch.summary.reviewed, 3);
  assert.equal(batch.summary.withViolations, 1);
  const suspect = batch.results.find(r => r.name.endsWith("record-missing-branch.walk.json"));
  assert.equal(suspect.report.firstError.number, 3);
  assert.ok(suspect.report.firstError.availableRoutes.some(m => m.key === "arrival:1"));

  const md = execFileSync(process.execPath, [
    cliPath,
    "--records", resolve(root, "examples/review/records/record-missing-branch.walk.json"),
    "--packs", resolve(root, "examples/review/scripts-latest"),
    "--format", "markdown",
  ], { encoding: "utf8" });
  assert.match(md, /无法判定/);
  assert.match(md, /revision-unavailable|没有该版本/);

  const strict = spawnSync(process.execPath, [
    cliPath,
    "--records", resolve(root, "examples/review/records/record-missing-branch.walk.json"),
    "--packs", resolve(root, "examples/review/scripts"),
    "--strict",
  ], { encoding: "utf8" });
  assert.equal(strict.status, 1);
  const strictOk = spawnSync(process.execPath, [
    cliPath,
    "--records", resolve(root, "examples/review/records/record-compliant.walk.json"),
    "--packs", resolve(root, "examples/review/scripts"),
    "--strict",
  ], { encoding: "utf8" });
  assert.equal(strictOk.status, 0);
});

test("导出的脚本包夹具自身通过包校验且 v3 确实撤去了芦苇路线", () => {
  const v1 = packsFromDocument(readFileSync(resolve(root, "examples/review/scripts/tidal-pier.v1.json"), "utf8"))[0];
  const v3 = packsFromDocument(readFileSync(resolve(root, "examples/review/scripts/tidal-pier.v3-route-removed.json"), "utf8"))[0];
  assert.equal(v1.stops.some(s => s.id === "reed-rivet"), true);
  assert.equal(v3.stops.some(s => s.id === "reed-rivet"), false);
  assert.equal(v3.legs.some(l => l.id === "reed"), false);
  assert.equal(v3.branches.some(b => b.options.includes("reed")), false);
  // serializePack 往返一致。
  assert.equal(JSON.parse(serializePack(v1)).id, "tidal-pier");
});
