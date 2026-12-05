import { routeClaim } from "../walk/journal.mjs";
import { distance, finitePoint } from "../site/geometry.mjs";
import { endpoint, validatePack } from "../catalog/pack.mjs";

/**
 * 走览记录复核（StoryRoute Review）
 *
 * 馆方收到一份走览记录后，需要判断其中的讲解发布（cue）是否真能按
 * “事件发生时”的展览脚本发生。核心规则：
 *  1. 每条 cue 都按它自带的 revision 去脚本档案中找当时的展览包，
 *     不能用现场当前版本替代；找不到当时脚本或对应内容时判为“无法判定”。
 *  2. 讲解点所属支线必须在记录中留有对应的路线选择（choice）或入口（start）
 *     证据；首次缺失时要给出那条活动以及当时岔口可选的路。
 *  3. 只有 cue 活动构成“讲解领用”，按 legId/stopId 去重；
 *     语言切换（language）与底图切换（map）只是状态变化，绝不计为第二次领用。
 *  4. 记录内的脚本版本切换单独整理为“合规变化”，与“首个真实错误”分开陈述。
 */

export const REVIEW_SCHEMA = "storyroute-review/1";
export const BATCH_SCHEMA = "storyroute-review-batch/1";

export const VERDICT = Object.freeze({
  COMPLIANT: "compliant",
  VIOLATION: "violation",
  UNDETERMINED: "undetermined",
});

export const VERDICT_LABEL = Object.freeze({
  compliant: "可按当时脚本发生",
  violation: "与当时脚本不符（真实错误）",
  undetermined: "无法判定",
});

export const VERDICT_RANK = Object.freeze({
  compliant: 0,
  undetermined: 1,
  violation: 2,
});

const directionText = direction => direction === 1 ? "正向" : direction === -1 ? "反向" : "方向未知";
const coordText = point => point && Number.isFinite(point.x) && Number.isFinite(point.y)
  ? `(${round(point.x)}, ${round(point.y)})` : "无坐标";
const round = value => Math.round(value * 100) / 100;

/* ------------------------------------------------------------------ */
/* 记录解析与领用统计                                                    */
/* ------------------------------------------------------------------ */

export function parseWalkRecord(input) {
  const data = typeof input === "string" ? JSON.parse(input) : input;
  if (!data || typeof data !== "object" || data.schema !== 1 ||
      typeof data.exhibitId !== "string" || !Array.isArray(data.events)) {
    throw new Error("走览记录格式无效：需要 schema=1、exhibitId 与 events 数组");
  }
  const events = data.events.map((event, index) => {
    if (!event || typeof event !== "object" || typeof event.kind !== "string") {
      throw new Error(`第 ${index + 1} 条活动格式无效`);
    }
    return { ...event, number: Number.isSafeInteger(event.number) ? event.number : index + 1 };
  });
  return { schema: 1, exhibitId: data.exhibitId, runId: typeof data.runId === "string" ? data.runId : "", events };
}

/**
 * 汇总记录中的讲解领用。领用身份与运行时 Journal.claims 完全一致：
 * routeClaim(legId, stopId)。language / map / heard 等活动不产生领用。
 */
export function collectClaims(events) {
  const byKey = new Map();
  const cueEvents = [];
  const languageEvents = [];
  const mapEvents = [];
  const heardEvents = [];
  const otherEvents = [];

  for (const event of events) {
    if (event.kind === "cue") {
      cueEvents.push(event);
      if (!event.stopId || !event.legId) continue;
      const key = routeClaim(event.legId, event.stopId);
      let claim = byKey.get(key);
      if (!claim) {
        claim = { key, legId: event.legId, stopId: event.stopId, title: event.title ?? null,
          eventNumbers: [], count: 0 };
        byKey.set(key, claim);
      }
      claim.count += 1;
      claim.eventNumbers.push(event.number);
      if (!claim.title && event.title) claim.title = event.title;
    } else if (event.kind === "language") {
      languageEvents.push(event);
    } else if (event.kind === "map") {
      mapEvents.push(event);
    } else if (event.kind === "heard") {
      heardEvents.push(event);
    } else {
      otherEvents.push(event);
    }
  }

  return {
    claims: Array.from(byKey.values()).map(claim => ({ ...claim, firstNumber: claim.eventNumbers[0] })),
    cueEvents,
    languageEvents,
    mapEvents,
    heardEvents,
    otherEvents,
  };
}

/* ------------------------------------------------------------------ */
/* 脚本档案（按场馆 + 修订版本解析“发生时的脚本”）                          */
/* ------------------------------------------------------------------ */

/**
 * 从多种归档文档中提取展览包：
 *  - 单个展览包（schema 1，含 stops）
 *  - 展览包数组
 *  - { packs: [...] }
 *  - { exhibits: { <exhibitId>: [pack, ...] | { <revision>: pack } } }
 *  - { schema: "storyroute-script-archive", versions: [pack, ...] }
 * 每个包都会经过 validatePack，非法包直接抛错（由批量调用方决定是否跳过）。
 */
export function packsFromDocument(input) {
  const doc = typeof input === "string" ? JSON.parse(input) : input;
  const found = [];
  const visit = value => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    if (value.schema === 1 && Array.isArray(value.stops) && typeof value.id === "string") {
      found.push(validatePack(value));
      return;
    }
    if (Array.isArray(value.packs)) {
      value.packs.forEach(visit);
      return;
    }
    if (Array.isArray(value.versions)) {
      value.versions.forEach(visit);
      return;
    }
    if (value.exhibits && typeof value.exhibits === "object") {
      for (const versions of Object.values(value.exhibits)) {
        if (Array.isArray(versions)) versions.forEach(visit);
        else if (versions && typeof versions === "object") Object.values(versions).forEach(visit);
      }
    }
  };
  visit(doc);
  return found;
}

export function createScriptArchive(packs = []) {
  const byExhibit = new Map();
  const duplicates = [];
  for (const pack of packs) {
    if (!pack || typeof pack.id !== "string" || !Number.isSafeInteger(pack.revision)) {
      throw new Error("脚本档案中存在缺少场馆编号或修订版本的展览包");
    }
    let versions = byExhibit.get(pack.id);
    if (!versions) {
      versions = new Map();
      byExhibit.set(pack.id, versions);
    }
    if (versions.has(pack.revision)) {
      duplicates.push({ exhibitId: pack.id, revision: pack.revision });
      continue; // 同一版本重复归档时保留先载入的一份
    }
    versions.set(pack.revision, pack);
  }
  return {
    schema: "storyroute-script-archive/1",
    byExhibit,
    duplicates,
    revisions(exhibitId) {
      return Array.from(byExhibit.get(exhibitId)?.keys() ?? []).sort((a, b) => a - b);
    },
  };
}

export function resolveScript(archive, exhibitId, revision) {
  const versions = archive?.byExhibit?.get(exhibitId);
  const availableRevisions = versions ? Array.from(versions.keys()).sort((a, b) => a - b) : [];
  if (!versions || versions.size === 0) {
    return { status: "no-archive", pack: null, availableRevisions };
  }
  if (!Number.isSafeInteger(revision)) {
    return { status: "no-revision-tag", pack: null, availableRevisions };
  }
  const pack = versions.get(revision);
  if (!pack) return { status: "missing-revision", pack: null, availableRevisions };
  return { status: "ok", pack, availableRevisions };
}

/**
 * 接受 createScriptArchive 的产物，也宽容地接受：
 * 展览包数组、Map<exhibitId, Map<revision,pack>>、Map<exhibitId,pack[]>、
 * 或 { [exhibitId]: pack[] | { [revision]: pack } }。
 */
export function asScriptArchive(archive) {
  if (!archive) return createScriptArchive([]);
  if (archive.byExhibit instanceof Map) return archive;
  if (Array.isArray(archive)) return createScriptArchive(archive);
  if (archive instanceof Map) {
    const packs = [];
    for (const value of archive.values()) {
      if (value instanceof Map) packs.push(...value.values());
      else if (Array.isArray(value)) packs.push(...value);
    }
    return createScriptArchive(packs);
  }
  if (typeof archive === "object") {
    const packs = [];
    for (const value of Object.values(archive)) {
      if (Array.isArray(value)) packs.push(...value);
      else if (value && typeof value === "object") packs.push(...Object.values(value));
    }
    return createScriptArchive(packs);
  }
  return createScriptArchive([]);
}

/* ------------------------------------------------------------------ */
/* 脚本版本差异（合规变化）                                              */
/* ------------------------------------------------------------------ */

const byId = list => new Map((list ?? []).map(item => [item.id, item]));

export function diffPacks(before, after) {
  const bLegs = byId(before.legs);
  const aLegs = byId(after.legs);
  const bStops = byId(before.stops);
  const aStops = byId(after.stops);
  const bEntries = byId(before.entries);
  const aEntries = byId(after.entries);

  const diffList = (bMap, aMap, decorate) => {
    const added = [];
    const removed = [];
    for (const [id, item] of aMap) if (!bMap.has(id)) added.push(decorate(item, null));
    for (const [id, item] of bMap) if (!aMap.has(id)) removed.push(decorate(item, null));
    return { added, removed };
  };

  const stopsChanged = [];
  for (const [id, afterStop] of aStops) {
    const beforeStop = bStops.get(id);
    if (!beforeStop) continue;
    const geometryChanged = beforeStop.center.x !== afterStop.center.x ||
      beforeStop.center.y !== afterStop.center.y || beforeStop.radius !== afterStop.radius;
    const ownershipChanged = beforeStop.legId !== afterStop.legId || beforeStop.title !== afterStop.title;
    const tracksChanged = JSON.stringify(beforeStop.tracks) !== JSON.stringify(afterStop.tracks);
    if (geometryChanged || ownershipChanged || tracksChanged) {
      stopsChanged.push({
        id, title: afterStop.title,
        before: { legId: beforeStop.legId, title: beforeStop.title, center: { ...beforeStop.center }, radius: beforeStop.radius, tracks: beforeStop.tracks },
        after: { legId: afterStop.legId, title: afterStop.title, center: { ...afterStop.center }, radius: afterStop.radius, tracks: afterStop.tracks },
        geometryChanged, ownershipChanged, tracksChanged,
      });
    }
  }

  const branchKey = branch => branch.legId + ":" + branch.direction;
  const bBranches = new Map((before.branches ?? []).map(branch => [branchKey(branch), branch]));
  const aBranches = new Map((after.branches ?? []).map(branch => [branchKey(branch), branch]));
  const branchesChanged = [];
  for (const [key, afterBranch] of aBranches) {
    const beforeBranch = bBranches.get(key);
    if (!beforeBranch) {
      branchesChanged.push({ key, legId: afterBranch.legId, direction: afterBranch.direction,
        status: "added", beforeOptions: [], afterOptions: [...afterBranch.options],
        addedOptions: [...afterBranch.options], removedOptions: [] });
      continue;
    }
    const addedOptions = afterBranch.options.filter(id => !beforeBranch.options.includes(id));
    const removedOptions = beforeBranch.options.filter(id => !afterBranch.options.includes(id));
    if (addedOptions.length || removedOptions.length) {
      branchesChanged.push({ key, legId: afterBranch.legId, direction: afterBranch.direction,
        status: "changed", beforeOptions: [...beforeBranch.options], afterOptions: [...afterBranch.options],
        addedOptions, removedOptions });
    }
  }
  for (const [key, beforeBranch] of bBranches) {
    if (!aBranches.has(key)) {
      branchesChanged.push({ key, legId: beforeBranch.legId, direction: beforeBranch.direction,
        status: "removed", beforeOptions: [...beforeBranch.options], afterOptions: [],
        addedOptions: [], removedOptions: [...beforeBranch.options] });
    }
  }

  return {
    fromRevision: before.revision,
    toRevision: after.revision,
    legs: diffList(bLegs, aLegs, leg => ({ id: leg.id, title: leg.title })),
    entries: diffList(bEntries, aEntries, entry => ({ id: entry.id, title: entry.title, legId: entry.legId, direction: entry.direction })),
    stops: { ...diffList(bStops, aStops, stop => ({ id: stop.id, title: stop.title, legId: stop.legId })), changed: stopsChanged },
    branches: branchesChanged,
    languages: {
      added: (after.languages ?? []).filter(code => !(before.languages ?? []).includes(code)),
      removed: (before.languages ?? []).filter(code => !(after.languages ?? []).includes(code)),
    },
  };
}

const legTitle = (pack, legId) => pack?.legs?.find(leg => leg.id === legId)?.title ?? legId;

export function describeDiff(diff, packAfter) {
  const lines = [];
  for (const leg of diff.legs.added) lines.push(`新增路段「${leg.title}」(${leg.id})`);
  for (const leg of diff.legs.removed) lines.push(`撤去路段「${leg.title}」(${leg.id})`);
  for (const stop of diff.stops.added) lines.push(`新增讲解点「${stop.title}」(${stop.id}，所属 ${legTitle(packAfter, stop.legId)})`);
  for (const stop of diff.stops.removed) lines.push(`撤去讲解点「${stop.title}」(${stop.id}，原属 ${stop.legId})`);
  for (const change of diff.stops.changed) {
    if (change.geometryChanged) {
      lines.push(`讲解点「${change.title}」围栏调整：中心 ${coordText(change.before.center)}、半径 ${change.before.radius} → 中心 ${coordText(change.after.center)}、半径 ${change.after.radius}`);
    }
    if (change.ownershipChanged) {
      lines.push(`讲解点「${change.title}」改属路段：${change.before.legId} → ${change.after.legId}`);
    }
    if (change.tracksChanged && !change.geometryChanged && !change.ownershipChanged) {
      lines.push(`讲解点「${change.title}」稿件内容修订`);
    }
  }
  for (const entry of diff.entries.added) lines.push(`新增入口「${entry.title}」(${entry.id})`);
  for (const entry of diff.entries.removed) lines.push(`撤去入口「${entry.title}」(${entry.id})`);
  for (const branch of diff.branches) {
    const incoming = `岔口「${legTitle(packAfter, branch.legId)} · ${directionText(branch.direction)}」`;
    if (branch.status === "added") {
      lines.push(`${incoming}新增，可选路：${branch.afterOptions.map(id => `「${legTitle(packAfter, id)}」`).join("、")}`);
    } else if (branch.status === "removed") {
      lines.push(`${incoming}撤去岔口配置（原可选：${branch.beforeOptions.map(id => `「${legTitle(packAfter, id)}」`).join("、")}）`);
    } else {
      const parts = [];
      if (branch.addedOptions.length) parts.push(`新增 ${branch.addedOptions.map(id => `「${legTitle(packAfter, id)}」`).join("、")}`);
      if (branch.removedOptions.length) parts.push(`移除 ${branch.removedOptions.map(id => `「${legTitle(packAfter, id)}」`).join("、")}`);
      lines.push(`${incoming}选项变化：${parts.join("；")}`);
    }
  }
  if (diff.languages.added.length) lines.push(`新增语言轨道：${diff.languages.added.join("、")}`);
  if (diff.languages.removed.length) lines.push(`撤去语言轨道：${diff.languages.removed.join("、")}`);
  return lines;
}

/* ------------------------------------------------------------------ */
/* 路线证据与“当时可选的路”                                              */
/* ------------------------------------------------------------------ */

function routeMenuForBranch(pack, branch, requiredLegId, recordedContext) {
  const leg = pack.legs.find(item => item.id === branch.legId);
  let junctionId = null;
  let junctionTitle = null;
  try {
    junctionId = endpoint(leg, branch.direction);
    junctionTitle = pack.places.find(place => place.id === junctionId)?.title ?? junctionId;
  } catch {
    junctionId = branch.junction ?? null;
  }
  return {
    kind: "branch",
    key: branch.legId + ":" + branch.direction,
    incomingLegId: branch.legId,
    incomingLegTitle: leg?.title ?? branch.legId,
    direction: branch.direction,
    junctionId,
    junctionTitle,
    recordedContext: !!recordedContext,
    options: (branch.options ?? []).map(id => ({
      legId: id,
      title: pack.legs.find(item => item.id === id)?.title ?? id,
      required: id === requiredLegId,
    })),
  };
}

/** 找出当时脚本中所有能进入目标路段的岔口菜单，并标出记录实际所在的来路。 */
function availableRouteMenus(pack, cue, events, cueIndex) {
  const menus = (pack.branches ?? [])
    .filter(branch => Array.isArray(branch.options) && branch.options.includes(cue.legId))
    .map(branch => routeMenuForBranch(pack, branch, cue.legId, false));

  const contextEvent = findLastContextEvent(events, cueIndex);
  let contextKey = null;
  if (contextEvent && contextEvent.legId && Number.isInteger(contextEvent.direction)) {
    contextKey = contextEvent.legId + ":" + contextEvent.direction;
    const matched = menus.find(menu => menu.key === contextKey);
    if (matched) matched.recordedContext = true;
  }
  menus.sort((a, b) => Number(b.recordedContext) - Number(a.recordedContext));

  const entries = (pack.entries ?? [])
    .filter(entry => entry.legId === cue.legId && (cue.direction == null || entry.direction === cue.direction))
    .map(entry => ({
      kind: "entry",
      entryId: entry.id,
      title: entry.title,
      legId: entry.legId,
      legTitle: pack.legs.find(leg => leg.id === entry.legId)?.title ?? entry.legId,
      direction: entry.direction,
      required: true,
      recordedContext: contextKey === entry.legId + ":" + entry.direction,
    }));

  return { menus, entries, contextEvent: contextEvent ? {
    number: contextEvent.number, kind: contextEvent.kind, legId: contextEvent.legId, direction: contextEvent.direction,
    placeId: contextEvent.placeId ?? null,
  } : null };
}

function findLastContextEvent(events, beforeIndex) {
  for (let i = beforeIndex - 1; i >= 0; i--) {
    const event = events[i];
    if (["start", "choice", "branch"].includes(event.kind) && event.legId && Number.isInteger(event.direction)) {
      return event;
    }
  }
  return null;
}

/** 依据记录自身的 start / choice 序列，判断 cue 的路线状态是否有进入证据。 */
function authorizeCue(cue, events, cueIndex) {
  const evidence = [];
  for (let i = 0; i < cueIndex; i++) {
    const event = events[i];
    if (event.kind !== "start" && event.kind !== "choice") continue;
    if (!event.legId) continue;
    const exactDirection = cue.direction == null || !Number.isInteger(event.direction) || event.direction === cue.direction;
    if (event.legId === cue.legId && exactDirection) {
      evidence.push({ number: event.number, kind: event.kind, legId: event.legId, direction: event.direction,
        entryId: event.entryId ?? null, previousLeg: event.previousLeg ?? null, junction: event.junction ?? null });
    }
  }
  if (evidence.length === 0) {
    return { status: "missing", authorizedBy: null, evidence: [], message: "记录中没有进入该支线的入口或路线选择活动" };
  }
  const byStart = evidence.find(item => item.kind === "start");
  const authorizing = evidence[evidence.length - 1];
  return {
    status: byStart && authorizing.kind === "start" ? "entry" : "chosen",
    authorizedBy: authorizing.number,
    authorizationKind: authorizing.kind,
    evidence,
    message: authorizing.kind === "start"
      ? `由起步活动 #${authorizing.number} 的入口路线直接进入`
      : `由路线选择活动 #${authorizing.number} 选中该支线`,
  };
}

/** 校验一条 choice 在其发生版本脚本中是否真的是合法选项。 */
function checkChoiceTransition(event, events, archive) {
  const resolution = resolveScript(archive, event.exhibitId ?? events[0]?.exhibitId, event.revision);
  if (resolution.status !== "ok") {
    return { number: event.number, kind: "choice", status: "unverifiable", reason: resolution.status,
      message: `缺少 choice #${event.number} 发生时的脚本 v${event.revision ?? "?"}，无法校验该岔口选项` };
  }
  const pack = resolution.pack;
  const previousLeg = event.previousLeg;
  let previousDirection = null;
  if (previousLeg && event.junction) {
    const leg = pack.legs.find(item => item.id === previousLeg);
    if (leg) {
      if (leg.from === event.junction) previousDirection = -1;
      else if (leg.to === event.junction) previousDirection = 1;
    }
  }
  const branch = previousLeg && Number.isInteger(previousDirection)
    ? (pack.branches ?? []).find(item => item.legId === previousLeg && item.direction === previousDirection)
    : null;
  if (!branch) {
    return { number: event.number, kind: "choice", status: "invalid",
      message: `choice #${event.number} 的来路岔口（${previousLeg ?? "?"} · ${directionText(previousDirection)}）在 v${event.revision} 脚本中不存在` };
  }
  if (!branch.options.includes(event.legId)) {
    return { number: event.number, kind: "choice", status: "invalid",
      message: `choice #${event.number} 选择了「${legTitle(pack, event.legId)}」，但当时岔口可选路为 ${branch.options.map(id => `「${legTitle(pack, id)}」`).join("、")}` };
  }
  return { number: event.number, kind: "choice", status: "valid",
    message: `choice #${event.number} 符合 v${event.revision} 岔口配置（${branch.options.map(id => legTitle(pack, id)).join("、")}）` };
}

function checkStartTransition(event, record, archive) {
  const resolution = resolveScript(archive, event.exhibitId ?? record.exhibitId, event.revision);
  if (resolution.status !== "ok") {
    return { number: event.number, kind: "start", status: "unverifiable", reason: resolution.status,
      message: `缺少 start #${event.number} 发生时的脚本 v${event.revision ?? "?"}` };
  }
  const entry = resolution.pack.entries.find(item => item.id === event.entryId);
  if (!entry) {
    return { number: event.number, kind: "start", status: "invalid",
      message: `start #${event.number} 使用的入口 ${event.entryId ?? "?"} 在 v${event.revision} 脚本中不存在` };
  }
  if (event.legId && (entry.legId !== event.legId || entry.direction !== event.direction)) {
    return { number: event.number, kind: "start", status: "invalid",
      message: `start #${event.number} 的路线上下文与入口 ${entry.id} 定义不符` };
  }
  return { number: event.number, kind: "start", status: "valid", message: `start #${event.number} 入口「${entry.title}」符合 v${event.revision} 脚本` };
}

/* ------------------------------------------------------------------ */
/* 单条 cue 核对                                                         */
/* ------------------------------------------------------------------ */

function auditCue(event, index, record, archive, transitionByNumber) {
  const finding = {
    number: event.number,
    eventNumber: event.number,
    kind: "cue",
    stopId: event.stopId ?? null,
    title: event.title ?? null,
    event: {
      legId: event.legId ?? null,
      direction: Number.isInteger(event.direction) ? event.direction : null,
      revision: Number.isSafeInteger(event.revision) ? event.revision : null,
      language: event.language ?? null,
      layerId: event.layerId ?? null,
      trackLanguage: event.trackLanguage ?? null,
      at: finitePoint(event.at) ? { x: event.at.x, y: event.at.y } : null,
    },
    verdict: VERDICT.COMPLIANT,
    script: { status: "unknown", revision: event.revision ?? null, availableRevisions: [], packTitle: null },
    stop: null,
    checks: {
      identity: { status: "unknown", message: "" },
      fence: { status: "unknown", distance: null, radius: null, message: "" },
      route: { status: "unknown", authorizedBy: null, message: "" },
    },
    reasons: [],
    availableRoutes: [],
    entryRoutes: [],
    context: null,
    requiredRoute: null,
  };

  const addReason = (code, severity, message) => finding.reasons.push({ code, severity, message });

  if (!event.stopId || !event.legId) {
    finding.verdict = VERDICT.UNDETERMINED;
    finding.script.status = "malformed";
    addReason("malformed-cue", "unknown", "该讲解活动缺少 stopId 或 legId，无法对照脚本判定");
    return finding;
  }

  const resolution = resolveScript(archive, event.exhibitId ?? record.exhibitId, event.revision);
  finding.script = {
    status: resolution.status,
    revision: Number.isSafeInteger(event.revision) ? event.revision : null,
    availableRevisions: resolution.availableRevisions,
    packTitle: resolution.pack?.title ?? null,
  };

  if (resolution.status !== "ok") {
    finding.verdict = VERDICT.UNDETERMINED;
    if (resolution.status === "no-archive") {
      addReason("script-archive-missing", "unknown",
        `复核档案中没有场馆「${record.exhibitId}」的任何脚本版本，无法读取该活动发生时的脚本`);
    } else if (resolution.status === "no-revision-tag") {
      addReason("revision-unavailable", "unknown", "该讲解活动未携带脚本版本号，无法确定应读取哪一版脚本");
    } else {
      addReason("revision-unavailable", "unknown",
        `记录标明活动发生于脚本 v${event.revision}，但档案中没有该版本（现有：${resolution.availableRevisions.map(v => "v" + v).join("、") || "无"}）；不能用现场当前版本替代判定`);
    }
    return finding;
  }

  const pack = resolution.pack;
  const stop = pack.stops.find(item => item.id === event.stopId);
  if (!stop) {
    finding.verdict = VERDICT.UNDETERMINED;
    addReason("stop-content-missing", "unknown",
      `发生时脚本 v${event.revision}（${pack.title}）中找不到讲解点「${event.stopId}」或其所属路线；若该路线后来被撤去，需补充发生时期的脚本才能判定`);
    return finding;
  }

  finding.stop = { id: stop.id, title: stop.title, legId: stop.legId, center: { ...stop.center }, radius: stop.radius };
  finding.requiredRoute = { legId: stop.legId, title: legTitle(pack, stop.legId) };

  // 身份一致性：cue 自带的路线上下文必须与讲解点登记的路段一致（真实客户端只会在所属路段触发）。
  if (event.legId !== stop.legId) {
    finding.checks.identity = { status: "mismatch", message:
      `活动记录的路线是 ${event.legId}，但讲解点「${stop.title}」在 v${event.revision} 脚本中登记于 ${stop.legId}` };
    addReason("stop-leg-mismatch", "error", finding.checks.identity.message);
  } else {
    finding.checks.identity = { status: "ok", message: `路线上下文与讲解点所属路段一致（${legTitle(pack, stop.legId)}）` };
  }

  // 围栏核对：记录的触发坐标必须落在当时围栏内。
  if (finitePoint(event.at)) {
    const distanceToCenter = distance(event.at, stop.center);
    const inside = distanceToCenter <= stop.radius;
    finding.checks.fence = {
      status: inside ? "inside" : "outside",
      distance: round(distanceToCenter), radius: stop.radius,
      message: inside
        ? `触发坐标 ${coordText(event.at)} 位于 v${event.revision} 围栏内（距中心 ${round(distanceToCenter)} ≤ 半径 ${stop.radius}）`
        : `触发坐标 ${coordText(event.at)} 在 v${event.revision} 围栏外（距中心 ${round(distanceToCenter)} > 半径 ${stop.radius}）`,
    };
    if (!inside) addReason("outside-fence", "error", finding.checks.fence.message);
  } else {
    finding.checks.fence = { status: "unknown", distance: null, radius: stop.radius,
      message: "活动未记录触发坐标，围栏位置无法核对" };
  }

  // 路线授权：start 入口或先前 choice 必须把该 Directed leg 带入。
  const authorization = authorizeCue(event, record.events, index);
  finding.checks.route = { status: authorization.status, authorizedBy: authorization.authorizedBy, message: authorization.message };

  if (authorization.status === "missing") {
    finding.checks.route.message = `讲解点属于支线「${legTitle(pack, stop.legId)}」(${stop.legId})，但在此活动之前的记录中没有选中该支线的 choice，也没有匹配的入口 start`;
    addReason("missing-branch-choice", "error", finding.checks.route.message);
    const menus = availableRouteMenus(pack, event, record.events, index);
    finding.availableRoutes = menus.menus;
    finding.entryRoutes = menus.entries;
    finding.context = menus.contextEvent;
  } else {
    const authorizingEventNumber = authorization.authorizedBy;
    const transition = transitionByNumber?.get(authorizingEventNumber);
    if (transition && transition.status === "invalid") {
      finding.checks.route.status = "illegal-choice";
      addReason("illegal-choice", "error", transition.message);
    } else if (transition && transition.status === "unverifiable") {
      addReason("choice-script-unavailable", "unknown", transition.message);
    }
    if (authorization.status === "chosen") {
      const menus = availableRouteMenus(pack, event, record.events, index);
      finding.availableRoutes = menus.menus;
      finding.entryRoutes = menus.entries;
      finding.context = menus.contextEvent;
    }
  }

  if (finding.reasons.some(reason => reason.severity === "error")) {
    finding.verdict = VERDICT.VIOLATION;
  } else if (finding.reasons.some(reason => reason.severity === "unknown")) {
    // 结构证据已成立但个别旁证无法核对时仍按合规呈现，unknown 仅作提示；
    // 只有脚本/内容无法解析时才在上方提前返回 undetermined。
    finding.verdict = VERDICT.COMPLIANT;
  } else {
    finding.verdict = VERDICT.COMPLIANT;
  }
  return finding;
}

/* ------------------------------------------------------------------ */
/* 版本分段与合规变化                                                    */
/* ------------------------------------------------------------------ */

function buildSegmentsAndChanges(record, archive, findings) {
  const verdictByNumber = new Map(findings.map(finding => [finding.number, finding.verdict]));
  const segments = [];
  const changes = [];
  let current = null;
  let previousRevision = null;

  const pushSegment = () => {
    if (!current) return;
    current.cueNumbers = current.eventNumbers.filter(number => verdictByNumber.has(number));
    current.verdicts = { compliant: 0, violation: 0, undetermined: 0 };
    for (const number of current.cueNumbers) current.verdicts[verdictByNumber.get(number)] += 1;
    segments.push(current);
  };

  record.events.forEach((event, index) => {
    const revision = Number.isSafeInteger(event.revision) ? event.revision : null;
    if (current && revision !== current.revision) {
      pushSegment();
      const transitionNumber = event.number;
      const fromRevision = current.revision;
      const toRevision = revision;
      const fromResolution = resolveScript(archive, record.exhibitId, fromRevision);
      const toResolution = resolveScript(archive, record.exhibitId, toRevision);
      const change = {
        sequence: changes.length + 1,
        atEventNumber: transitionNumber,
        eventKind: event.kind,
        fromRevision,
        toRevision,
        explicitPreviousRevision: event.kind === "revision" ? event.previousRevision ?? null : null,
        determinable: fromResolution.status === "ok" && toResolution.status === "ok",
        lines: [],
        diff: null,
      };
      if (change.determinable) {
        change.diff = diffPacks(fromResolution.pack, toResolution.pack);
        change.lines = describeDiff(change.diff, toResolution.pack);
        if (change.lines.length === 0) change.lines = ["两版脚本的路线、讲解点与岔口配置没有可核对的差异"];
      } else {
        const missing = [];
        if (fromResolution.status !== "ok") missing.push(`v${fromRevision}（${fromResolution.status}）`);
        if (toResolution.status !== "ok") missing.push(`v${toRevision}（${toResolution.status}）`);
        change.lines = [`版本切换缺少可对照的脚本：${missing.join("、")}，合规变化无法完整比对`];
      }
      changes.push(change);
      current = { revision, startNumber: event.number, endNumber: event.number, eventCount: 1, eventNumbers: [event.number] };
    } else if (!current) {
      current = { revision, startNumber: event.number, endNumber: event.number, eventCount: 1, eventNumbers: [event.number] };
    } else {
      current.endNumber = event.number;
      current.eventCount += 1;
      current.eventNumbers.push(event.number);
    }
    previousRevision = revision;
    void index;
  });
  pushSegment();
  return { segments, changes };
}

/* ------------------------------------------------------------------ */
/* 主入口                                                                */
/* ------------------------------------------------------------------ */

export function reviewRecord(input, archive, options = {}) {
  const record = parseWalkRecord(input);
  const scriptArchive = asScriptArchive(archive);
  const claims = collectClaims(record.events);

  const transitions = [];
  const transitionByNumber = new Map();
  for (const event of record.events) {
    if (event.kind === "start") {
      const check = checkStartTransition(event, record, scriptArchive);
      transitions.push(check);
      transitionByNumber.set(event.number, check);
    } else if (event.kind === "choice") {
      const check = checkChoiceTransition(event, record.events, scriptArchive);
      transitions.push(check);
      transitionByNumber.set(event.number, check);
    }
  }

  const findings = record.events
    .map((event, index) => event.kind === "cue" ? auditCue(event, index, record, scriptArchive, transitionByNumber) : null)
    .filter(Boolean);

  const { segments, changes } = buildSegmentsAndChanges(record, scriptArchive, findings);

  const violationFindings = findings.filter(finding => finding.verdict === VERDICT.VIOLATION);
  const undeterminedFindings = findings.filter(finding => finding.verdict === VERDICT.UNDETERMINED);
  const firstError = violationFindings[0] ?? null;
  const firstMissingBranch = findings.find(finding =>
    finding.reasons.some(reason => reason.code === "missing-branch-choice")) ?? null;

  let target = null;
  if (options.eventNumber != null || options.stopId) {
    const matched = findings.filter(finding =>
      (options.eventNumber != null && finding.number === Number(options.eventNumber)) ||
      (options.stopId && finding.stopId === options.stopId));
    target = {
      requested: { eventNumber: options.eventNumber ?? null, stopId: options.stopId ?? null },
      numbers: matched.map(finding => finding.number),
      verdict: matched.length
        ? matched.reduce((worst, finding) => VERDICT_RANK[finding.verdict] > VERDICT_RANK[worst] ? finding.verdict : worst, VERDICT.COMPLIANT)
        : null,
      message: matched.length ? "" : "记录中没有匹配的讲解活动",
    };
  }

  const verdict = violationFindings.length
    ? VERDICT.VIOLATION
    : undeterminedFindings.length ? VERDICT.UNDETERMINED : VERDICT.COMPLIANT;

  return {
    schema: REVIEW_SCHEMA,
    kind: "record-review",
    exhibitId: record.exhibitId,
    runId: record.runId,
    record: { eventCount: record.events.length, firstNumber: record.events[0]?.number ?? null, lastNumber: record.events.at(-1)?.number ?? null },
    options: { stopId: options.stopId ?? null, eventNumber: options.eventNumber ?? null },
    archive: {
      revisions: scriptArchive.revisions(record.exhibitId),
      duplicates: scriptArchive.duplicates ?? [],
    },
    summary: {
      totalEvents: record.events.length,
      cueEvents: claims.cueEvents.length,
      distinctClaims: claims.claims.length,
      duplicateCueEvents: claims.cueEvents.length - claims.claims.length,
      languageSwitches: claims.languageEvents.length,
      mapSwitches: claims.mapEvents.length,
      heardEvents: claims.heardEvents.length,
      cues: {
        total: findings.length,
        compliant: findings.filter(f => f.verdict === VERDICT.COMPLIANT).length,
        violation: violationFindings.length,
        undetermined: undeterminedFindings.length,
      },
      verdict,
    },
    claims: claims.claims,
    transitions,
    segments,
    changes,
    findings,
    firstError,
    firstMissingBranch,
    unresolved: undeterminedFindings.map(finding => ({
      number: finding.number, stopId: finding.stopId, title: finding.title,
      code: finding.reasons[0]?.code ?? "unresolved",
      message: finding.reasons.map(reason => reason.message).join(" "),
    })),
    target,
  };
}

/** 季度批量复核：items 形如 [{ name, record }]，record 可为记录对象或 JSON 字符串。 */
export function reviewBatch(items, archive, options = {}) {
  const list = Array.isArray(items) ? items : [];
  const results = list.map((item, index) => {
    const name = item?.name ?? `走览记录 ${index + 1}`;
    try {
      const record = item && Object.prototype.hasOwnProperty.call(item, "record") ? item.record : item;
      const report = reviewRecord(record, archive, options);
      return { name, ok: true, exhibitId: report.exhibitId, verdict: report.summary.verdict, report };
    } catch (error) {
      return { name, ok: false, error: error.message };
    }
  });
  const reports = results.filter(result => result.ok);
  const summary = {
    records: list.length,
    reviewed: reports.length,
    failed: results.length - reports.length,
    compliant: reports.filter(result => result.verdict === VERDICT.COMPLIANT).length,
    withViolations: reports.filter(result => result.verdict === VERDICT.VIOLATION).length,
    withUndetermined: reports.filter(result => result.verdict === VERDICT.UNDETERMINED).length,
    violationCues: reports.reduce((sum, result) => sum + result.report.summary.cues.violation, 0),
    undeterminedCues: reports.reduce((sum, result) => sum + result.report.summary.cues.undetermined, 0),
  };
  let firstError = null;
  for (const result of results) {
    if (result.ok && result.report.firstError) {
      const finding = result.report.firstError;
      firstError = {
        name: result.name, exhibitId: result.exhibitId,
        number: finding.number, stopId: finding.stopId, title: finding.title,
        code: finding.reasons[0]?.code ?? null,
        message: finding.reasons.map(reason => reason.message).join(" "),
        availableRoutes: finding.availableRoutes,
      };
      break;
    }
  }
  return { schema: BATCH_SCHEMA, kind: "batch-review", summary, firstError, results };
}

/* ------------------------------------------------------------------ */
/* 中文报告渲染                                                          */
/* ------------------------------------------------------------------ */

function activityLine(finding) {
  const event = finding.event;
  return `活动 #${finding.number}「${finding.title ?? finding.stopId ?? "未知讲解"}」（cue 讲解开始，stop=${finding.stopId ?? "?"}）` +
    ` · v${event.revision ?? "?"} · 语轨 ${event.trackLanguage ?? event.language ?? "?"} · 坐标 ${coordText(event.at)}` +
    ` · 路线上下文 ${event.legId ?? "?"} / ${directionText(event.direction)}`;
}

function renderAvailableRoutes(finding, indent = "    ") {
  const out = [];
  const menus = finding.availableRoutes ?? [];
  if (menus.length) {
    out.push(`${indent}当时脚本中可进入该支线的岔口菜单：`);
    menus.forEach((menu, i) => {
      const where = menu.junctionTitle ? `在「${menu.junctionTitle}」(${menu.junctionId})` : "";
      const context = menu.recordedContext ? "（记录中最后所处来路）" : "";
      out.push(`${indent}  ${i + 1}. 来路「${menu.incomingLegTitle}」(${menu.incomingLegId} · ${directionText(menu.direction)})${where}${context}：`);
      out.push(`${indent}     可选路：${menu.options.map(option => `「${option.title}」(${option.legId})${option.required ? " ← 对应支线，记录未选中" : ""}`).join("、")}`);
    });
  }
  for (const entry of finding.entryRoutes ?? []) {
    out.push(`${indent}另有入口「${entry.title}」(${entry.entryId}) 直接进入「${entry.legTitle}」(${entry.legId} · ${directionText(entry.direction)})${entry.recordedContext ? "（与记录起步一致）" : ""}。`);
  }
  if (!menus.length && !(finding.entryRoutes?.length)) {
    out.push(`${indent}当时脚本中没有找到可到达该路线的岔口或入口配置。`);
  }
  return out;
}

export function renderReviewText(report, { markdown = false } = {}) {
  const L = [];
  const h1 = text => markdown ? `# ${text}` : text;
  const h2 = text => markdown ? `## ${text}` : `\n【${text}】`;
  const bullet = text => markdown ? `- ${text}` : `  · ${text}`;
  const hr = markdown ? "\n---\n" : "────────────────────────────────";

  L.push(h1("走览记录复核报告"));
  L.push(`场馆：${report.exhibitId}${report.findings[0]?.script.packTitle ? `（${report.findings[0].script.packTitle}）` : ""} · 走览 ${report.runId || "（无 runId）"}`);
  L.push(`记录活动 ${report.record.eventCount} 条，其中讲解发布 ${report.summary.cueEvents} 条；档案脚本版本：${report.archive.revisions.map(v => "v" + v).join("、") || "（无）"}`);
  L.push(`总体结论：${VERDICT_LABEL[report.summary.verdict]}（合规 ${report.summary.cues.compliant} · 真实错误 ${report.summary.cues.violation} · 无法判定 ${report.summary.cues.undetermined}）`);

  L.push(h2("一、首个真实错误"));
  if (report.firstError) {
    const finding = report.firstError;
    L.push(markdown ? `### ${activityLine(finding)}` : activityLine(finding));
    for (const reason of finding.reasons.filter(r => r.severity === "error")) L.push(bullet("问题：" + reason.message));
    if (finding.reasons.some(r => r.code === "missing-branch-choice")) {
      L.push(...renderAvailableRoutes(finding));
    }
    L.push(bullet(`判定：${VERDICT_LABEL[finding.verdict]}`));
    if (report.firstMissingBranch && report.firstMissingBranch.number !== finding.number) {
      L.push(bullet(`其中首个“未选支线即发布讲解”的活动为 #${report.firstMissingBranch.number}，详见逐条核对。`));
    }
  } else if (report.unresolved.length) {
    L.push("本记录未确认任何真实错误；但存在无法判定的讲解（见第三节），不能直接认定整场记录合规。");
  } else {
    L.push("未发现与发生时脚本不符的真实错误，全部讲解均可按当时脚本发生。");
  }

  L.push(h2("二、合规变化（记录期间的脚本版本演进）"));
  if (!report.changes.length) {
    L.push("记录期间脚本版本未切换，全部活动按同一版本核对。");
  } else {
    for (const change of report.changes) {
      L.push(`${change.sequence}. 第 #${change.atEventNumber} 条活动处 v${change.fromRevision} → v${change.toRevision}（活动类型 ${change.eventKind}${change.explicitPreviousRevision != null ? `，revision 事件声明 previousRevision=v${change.explicitPreviousRevision}` : ""}）`);
      for (const line of change.lines) L.push(bullet(line));
    }
    L.push("说明：以上是脚本本身的合规基础变化，与记录中是否存在伪造/误触发的首个真实错误分开判断。");
  }

  L.push(h2("三、无法判定事项"));
  if (!report.unresolved.length) {
    L.push("无。");
  } else {
    for (const item of report.unresolved) {
      L.push(bullet(`#${item.number}「${item.title ?? item.stopId}」：${item.message}`));
    }
  }

  L.push(h2("四、领用核对（语言/底图切换不计领用）"));
  L.push(`cue 讲解活动 ${report.summary.cueEvents} 条，按 legId/stopId 去重后领用 ${report.summary.distinctClaims} 次；` +
    `语言切换 ${report.summary.languageSwitches} 次、底图切换 ${report.summary.mapSwitches} 次、讲解完成 ${report.summary.heardEvents} 次，均不计入领用。`);
  for (const claim of report.claims) {
    L.push(bullet(`领用 ${claim.key}「${claim.title ?? claim.stopId}」：活动 #${claim.eventNumbers.join("、#")}${claim.count > 1 ? `（同一讲解重复发布 ${claim.count} 次，去重后仍为 1 次领用）` : ""}`));
  }

  L.push(h2("五、逐条核对"));
  for (const finding of report.findings) {
    const mark = { compliant: "✓ 合规", violation: "✗ 真实错误", undetermined: "？ 无法判定" }[finding.verdict];
    L.push(`#${finding.number} ${finding.title ?? finding.stopId} · v${finding.event.revision ?? "?"} → ${mark}`);
    for (const reason of finding.reasons) L.push(`    - [${reason.code}] ${reason.message}`);
    if (finding.verdict === VERDICT.VIOLATION && finding.reasons.some(r => r.code === "missing-branch-choice")) {
      L.push(...renderAvailableRoutes(finding, "      "));
    }
  }
  L.push(hr);
  L.push("本报告由 StoryRoute 走览复核生成：判定只依据记录自带版本与馆方归档脚本；缺少发生时脚本或对应内容时一律标为无法判定。");
  return L.join("\n");
}

export function renderBatchText(batch, { markdown = false } = {}) {
  const L = [];
  L.push(markdown ? "# 季度走览记录批量复核报告" : "════════════════════════════════════\n季度走览记录批量复核报告");
  const s = batch.summary;
  L.push(`共复核 ${s.records} 份记录：成功 ${s.reviewed} 份，解析失败 ${s.failed} 份；` +
    `合规 ${s.compliant} 份，含真实错误 ${s.withViolations} 份，含无法判定 ${s.withUndetermined} 份；` +
    `累计真实错误讲解 ${s.violationCues} 条，无法判定讲解 ${s.undeterminedCues} 条。`);
  if (batch.firstError) {
    const e = batch.firstError;
    L.push("");
    L.push(`批量首个真实错误：[${e.name}] 活动 #${e.number}「${e.title ?? e.stopId}」（${e.code}）—— ${e.message}`);
    for (const line of renderAvailableRoutes({ availableRoutes: e.availableRoutes ?? [] }, "  ")) L.push(line);
  }
  L.push("");
  batch.results.forEach((result, index) => {
    if (!result.ok) {
      L.push(`${index + 1}. ${result.name}：记录无法解析 —— ${result.error}`);
      return;
    }
    const report = result.report;
    const first = report.firstError;
    L.push(`${index + 1}. ${result.name}（${result.exhibitId}）：${VERDICT_LABEL[result.verdict]}；` +
      `错误 ${report.summary.cues.violation} / 无法判定 ${report.summary.cues.undetermined} / 领用 ${report.summary.distinctClaims}`);
    if (first) {
      L.push(`    首个真实错误：#${first.number}「${first.title ?? first.stopId}」${first.reasons[0]?.message ?? ""}`);
    }
    if (report.unresolved.length) {
      L.push(`    无法判定：${report.unresolved.map(item => `#${item.number}(${item.code})`).join("、")}`);
    }
  });
  return L.join("\n");
}
