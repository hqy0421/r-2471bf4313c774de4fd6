import {
  createScriptArchive,
  parseWalkRecord,
  packsFromDocument,
  reviewBatch,
  renderBatchText,
  VERDICT_LABEL,
} from "../review/audit.mjs";
import { actions, button, download, field, input, node, options, panel, section, table } from "../workbench/dom.mjs";

const verdictClass = verdict => ({
  compliant: "review-badge-ok",
  violation: "review-badge-error",
  undetermined: "review-badge-unknown",
}[verdict] ?? "");

const directionText = direction => direction === 1 ? "正向" : direction === -1 ? "反向" : "方向未知";
const coordText = point => point && Number.isFinite(point.x) ? `(${Math.round(point.x * 100) / 100}, ${Math.round(point.y * 100) / 100})` : "无坐标";

function badge(verdict) {
  return node("span", VERDICT_LABEL[verdict] ?? verdict, { class: `review-badge ${verdictClass(verdict)}` });
}

function routeMenusBox(finding) {
  const box = node("div", undefined, { class: "review-routes" });
  const menus = finding.availableRoutes ?? [];
  if (menus.length) {
    box.append(node("p", "当时脚本中可选的路：", { class: "review-route-title" }));
    for (const menu of menus) {
      const item = node("div", undefined, { class: "review-menu" });
      item.append(node("p",
        `来路「${menu.incomingLegTitle}」(${menu.incomingLegId} · ${directionText(menu.direction)})` +
        `${menu.junctionTitle ? ` · 岔口在「${menu.junctionTitle}」` : ""}${menu.recordedContext ? "（记录中最后所处来路）" : ""}`));
      const list = node("ul", undefined, { class: "review-options" });
      for (const option of menu.options) {
        const li = node("li", `${option.title}（${option.legId}）`);
        if (option.required) li.classList.add("review-required");
        list.append(li);
      }
      item.append(list);
      box.append(item);
    }
  }
  for (const entry of finding.entryRoutes ?? []) {
    box.append(node("p", `另有入口「${entry.title}」可直接进入「${entry.legTitle}」(${entry.legId} · ${directionText(entry.direction)})。`,
      { class: "review-entry" }));
  }
  if (!menus.length && !(finding.entryRoutes?.length)) {
    box.append(node("p", "当时脚本中没有找到可到达该路线的岔口或入口配置。"));
  }
  return box;
}

function findingBox(finding, { headline = false } = {}) {
  const box = node("div", undefined, {
    class: `review-finding review-finding-${finding.verdict}${headline ? " review-headline" : ""}`,
  });
  const head = node("p", undefined, { class: "review-finding-head" });
  head.append(node("strong", `活动 #${finding.number}「${finding.title ?? finding.stopId ?? "未知讲解"}」`));
  head.append(document.createTextNode(` · v${finding.event.revision ?? "?"} · ${finding.event.language ?? "?"} · 坐标 ${coordText(finding.event.at)}`));
  head.append(badge(finding.verdict));
  box.append(head);
  box.append(node("p", `路线上下文：${finding.event.legId ?? "?"} / ${directionText(finding.event.direction)}；讲解点：${finding.stopId ?? "?"}。`));
  for (const reason of finding.reasons) {
    box.append(node("p", `[${reason.code}] ${reason.message}`, { class: `review-reason review-reason-${reason.severity}` }));
  }
  if (finding.verdict === "violation" && finding.reasons.some(reason => reason.code === "missing-branch-choice")) {
    box.append(routeMenusBox(finding));
  }
  return box;
}

function renderReport(result) {
  const report = result.report;
  const wrap = panel(`${result.name} · ${report.exhibitId}`);
  const head = node("div", undefined, { class: "review-report-head" });
  head.append(badge(result.verdict));
  head.append(node("span",
    `活动 ${report.record.eventCount} 条 · 讲解 ${report.summary.cueEvents} 条 · 去重领用 ${report.summary.distinctClaims} 次` +
    `（语言切换 ${report.summary.languageSwitches}、底图切换 ${report.summary.mapSwitches} 不计领用）`,
    { class: "review-meta" }));
  wrap.append(head);

  if (report.firstError) {
    const errorPanel = node("section", undefined, { class: "review-first-error" });
    errorPanel.append(node("h4", "首个真实错误"));
    errorPanel.append(findingBox(report.firstError, { headline: true }));
    wrap.append(errorPanel);
  } else if (report.unresolved.length) {
    wrap.append(node("p", "未确认真实错误，但存在无法判定事项，不能直接认定合规。", { class: "review-note review-note-unknown" }));
  } else {
    wrap.append(node("p", "未发现与发生时脚本不符的真实错误。", { class: "review-note review-note-ok" }));
  }

  if (report.changes.length) {
    const changeBox = node("details", undefined, { class: "review-changes" });
    changeBox.append(node("summary", `合规变化：记录期间 ${report.changes.length} 次脚本版本切换（与首个真实错误分开）`));
    for (const change of report.changes) {
      const block = node("div", undefined, { class: "review-change" });
      block.append(node("p", `#${change.atEventNumber} 活动处 v${change.fromRevision} → v${change.toRevision}（${change.eventKind}）`));
      const ul = node("ul");
      for (const line of change.lines) ul.append(node("li", line));
      block.append(ul);
      changeBox.append(block);
    }
    wrap.append(changeBox);
  }

  if (report.unresolved.length) {
    const unknownBox = node("section", undefined, { class: "review-unresolved" });
    unknownBox.append(node("h4", "无法判定事项"));
    const ul = node("ul");
    for (const item of report.unresolved) {
      ul.append(node("li", `#${item.number}「${item.title ?? item.stopId}」：${item.message}`));
    }
    unknownBox.append(ul);
    wrap.append(unknownBox);
  }

  const rows = report.findings.map(finding => [
    String(finding.number),
    `${finding.title ?? finding.stopId}\n${finding.stopId ?? ""}`,
    `v${finding.event.revision ?? "?"}`,
    VERDICT_LABEL[finding.verdict],
    finding.reasons.map(reason => reason.message).join(" ") || finding.checks.route.message,
  ]);
  wrap.append(table(["#", "讲解", "版本", "判定", "核对说明"], rows, "逐条核对（仅 cue 讲解活动）"));

  const claimLines = report.claims.map(claim =>
    `${claim.key}「${claim.title ?? claim.stopId}」#${claim.eventNumbers.join("、#")}${claim.count > 1 ? `（重复发布 ${claim.count} 次，仍计 1 次领用）` : ""}`);
  if (claimLines.length) {
    const claimBox = node("details", undefined, { class: "review-claims" });
    claimBox.append(node("summary", `领用核对：${report.summary.distinctClaims} 次领用（语言/底图切换不计）`));
    const ul = node("ul");
    for (const line of claimLines) ul.append(node("li", line));
    claimBox.append(ul);
    wrap.append(claimBox);
  }
  return wrap;
}

function renderBatch(batch) {
  const wrap = node("div");
  const s = batch.summary;
  const chips = node("div", undefined, { class: "review-chips" });
  for (const [text, cls] of [
    [`记录 ${s.reviewed}/${s.records} 可复核`, "ok"],
    [`合规 ${s.compliant}`, "ok"],
    [`含真实错误 ${s.withViolations}（${s.violationCues} 条讲解）`, "error"],
    [`含无法判定 ${s.withUndetermined}（${s.undeterminedCues} 条讲解）`, "unknown"],
    [`解析失败 ${s.failed}`, s.failed ? "error" : "muted"],
  ]) {
    chips.append(node("span", text, { class: `review-chip review-chip-${cls}` }));
  }
  wrap.append(chips);
  for (const result of batch.results) {
    if (!result.ok) {
      wrap.append(panel(result.name, node("p", `记录无法解析：${result.error}`, { class: "review-reason review-reason-error" })));
    } else {
      wrap.append(renderReport(result));
    }
  }
  return wrap;
}

export function mountReview(area, getContext) {
  const ui = section("走览记录复核",
    "导入馆方收到的走览记录与各时期脚本包，按事件发生时的脚本核对讲解能否真的发生。首次出现未选对应支线却发布讲解时，会列出那条活动和当时可选的路；单纯切换语言或底图不计第二次领用；历史脚本或对应内容缺失时标为无法判定。");

  const recordFiles = input("file", { accept: ".json,application/json", multiple: "" });
  const packFiles = input("file", { accept: ".json,application/json", multiple: "" });
  const includeCurrent = input("checkbox");
  includeCurrent.checked = true;
  const focusStop = node("select");
  const result = node("div");
  const exportJson = button("导出 JSON 报告", () => {
    if (!batch) return;
    download("storyroute-review-batch.json", JSON.stringify(batch, null, 2));
  }, { class: "secondary" });
  const exportText = button("导出文本报告", () => {
    if (!batch) return;
    download("storyroute-review-report.txt", renderBatchText(batch), "text/plain");
  }, { class: "secondary" });
  exportJson.disabled = true;
  exportText.disabled = true;
  let batch = null;

  function refreshFocusOptions() {
    const pack = getContext().session?.pack;
    options(focusStop, [["", "全部讲解（默认）"], ...(pack ? pack.stops.map(stop =>
      [stop.id, `${stop.title} · ${pack.legs.find(leg => leg.id === stop.legId)?.title ?? stop.legId}`]) : [])], focusStop.value);
  }

  async function runReview() {
    const packs = [];
    const context = getContext();
    if (includeCurrent.checked) {
      if (context.packs instanceof Map) packs.push(...context.packs.values());
      else if (context.session?.pack) packs.push(context.session.pack);
    }
    for (const file of packFiles.files) {
      const doc = JSON.parse(await file.text());
      packs.push(...packsFromDocument(doc));
    }
    if (!packs.length) throw new Error("请选择各时期脚本包文件，或勾选使用当前已加载的展览脚本。");

    const items = [];
    for (const file of recordFiles.files) {
      const record = parseWalkRecord(await file.text());
      items.push({ name: file.name, record });
    }
    if (includeCurrent.checked && context.session?.journal?.events?.length) {
      const { session } = context;
      items.push({
        name: `当前走览 · ${session.pack.title}`,
        record: { schema: 1, exhibitId: session.pack.id, runId: session.journal.runId, events: session.journal.events },
      });
    }
    if (!items.length) throw new Error("请选择至少一份走览记录文件；或先在上方走一段，再勾选复核当前走览。");

    const reviewOptions = focusStop.value ? { stopId: focusStop.value } : {};
    batch = reviewBatch(items, createScriptArchive(packs), reviewOptions);
    result.replaceChildren(renderBatch(batch));
    exportJson.disabled = false;
    exportText.disabled = false;
    const s = batch.summary;
    return `复核完成：${s.reviewed} 份记录；真实错误 ${s.withViolations} 份、无法判定 ${s.withUndetermined} 份、解析失败 ${s.failed} 份。`;
  }

  const runButton = button("开始复核", ui.attempt(runReview));
  const currentLabel = node("label", undefined, { class: "work-check" });
  currentLabel.append(includeCurrent, document.createTextNode(" 同时使用当前已加载的全部脚本与本次走览记录"));
  const material = panel("选择复核材料",
    field("走览记录 JSON（可多选，导出的 .walk.json）", recordFiles),
    field("历史脚本包 JSON（可多选；含已撤线路的旧版本）", packFiles),
    currentLabel,
    field("聚焦某场讲解（可选）", focusStop),
    actions(runButton, exportJson, exportText),
  );
  ui.body.append(material, result);

  return {
    element: ui.element,
    refresh() {
      refreshFocusOptions();
    },
  };
}
