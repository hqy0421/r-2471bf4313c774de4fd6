#!/usr/bin/env node
/**
 * StoryRoute 走览记录批量复核命令行。
 *
 * 示例：
 *   node src/review/cli.mjs \
 *     --records examples/review/records \
 *     --packs examples/review/scripts \
 *     --format markdown
 *   node src/review/cli.mjs --records walk.json --packs v1.json v2.json --out report.json
 *   node src/review/cli.mjs --records suspicious.walk.json --packs scripts-latest --format json
 */
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createScriptArchive,
  packsFromDocument,
  parseWalkRecord,
  reviewBatch,
  renderBatchText,
  renderReviewText,
} from "./audit.mjs";

const HELP = `StoryRoute 走览记录复核
用法：
  node src/review/cli.mjs --records <记录文件或目录> [更多...] --packs <脚本包文件或目录> [更多...]
                         [--format text|markdown|json] [--out <报告.json>]
                         [--stop <讲解点id>] [--event <活动序号>] [--strict]
说明：
  --records  馆方收到的走览记录 JSON（exportJournal 产物，或含 events 的同构文档）；目录会递归读取 *.json
  --packs    各时期发布的展览脚本包 JSON（可传多个文件/目录；也接受 {packs:[...]} 或脚本档案文档）
  --format   text（默认）/ markdown / json（机器可读批量报告）
  --out      将完整 JSON 复核报告写入该文件
  --stop     只聚焦指定讲解点 id（报告仍包含整条记录的逐条核对）
  --event    只聚焦指定活动序号
  --strict   任一份记录存在确认的真实错误时以退出码 1 结束（便于季度流水线）
`;

function parseArgs(argv) {
  const args = { records: [], packs: [], format: "text", out: null, stop: null, event: null, strict: false, help: false };
  const multiFlags = new Set(["--records", "--packs"]);
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--help" || token === "-h") { args.help = true; continue; }
    if (token === "--strict") { args.strict = true; continue; }
    if (token === "--format") { args.format = argv[++i] ?? "text"; continue; }
    if (token === "--out") { args.out = argv[++i] ?? null; continue; }
    if (token === "--stop") { args.stop = argv[++i] ?? null; continue; }
    if (token === "--event") { args.event = Number(argv[++i]); continue; }
    if (multiFlags.has(token)) {
      const key = token.slice(2);
      while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) args[key].push(argv[++i]);
      continue;
    }
    // 允许 --records=path 形式
    const inline = token.match(/^--(records|packs|format|out|stop|event)=(.+)$/);
    if (inline) {
      const [, key, value] = inline;
      if (multiFlags.has("--" + key)) args[key].push(value);
      else if (key === "event") args.event = Number(value);
      else args[key] = value;
      continue;
    }
    throw new Error(`无法识别的参数：${token}（使用 --help 查看用法）`);
  }
  if (!["text", "markdown", "json"].includes(args.format)) throw new Error("--format 只支持 text、markdown、json");
  if (args.event != null && !Number.isSafeInteger(args.event)) throw new Error("--event 需要整数活动序号");
  return args;
}

function collectJsonFiles(paths) {
  const files = [];
  for (const rawPath of paths) {
    const path = resolve(rawPath);
    let stat;
    try { stat = statSync(path); } catch { throw new Error(`路径不存在：${rawPath}`); }
    if (stat.isFile()) {
      if (path.endsWith(".json")) files.push(path);
    } else if (stat.isDirectory()) {
      for (const entry of readdirSync(path, { recursive: true, withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith(".json")) files.push(join(entry.parentPath ?? entry.path, entry.name));
      }
    } else {
      throw new Error(`不是文件或目录：${rawPath}`);
    }
  }
  return Array.from(new Set(files)).sort();
}

function loadPacks(packPaths) {
  const packs = [];
  const errors = [];
  for (const file of collectJsonFiles(packPaths)) {
    try {
      const doc = JSON.parse(readFileSync(file, "utf8"));
      for (const pack of packsFromDocument(doc)) packs.push(pack);
    } catch (error) {
      errors.push(`${file}: ${error.message}`);
    }
  }
  return { packs, errors };
}

function loadRecords(recordPaths) {
  const items = [];
  const errors = [];
  for (const file of collectJsonFiles(recordPaths)) {
    try {
      const doc = JSON.parse(readFileSync(file, "utf8"));
      // 脚本包文件误放进记录目录时给出明确提示而不是污染复核。
      if (doc && typeof doc === "object" && doc.schema === 1 && Array.isArray(doc.stops) && !Array.isArray(doc.events)) {
        errors.push(`${file}: 看起来是展览脚本包而非走览记录，已跳过`);
        continue;
      }
      parseWalkRecord(doc); // 提前校验形状
      items.push({ name: relative(process.cwd(), file) || file, record: doc });
    } catch (error) {
      errors.push(`${file}: ${error.message}`);
    }
  }
  return { items, errors };
}

function outputText(batch, format) {
  if (format === "json") return JSON.stringify(batch, null, 2);
  const markdown = format === "markdown";
  if (batch.results.length === 1 && batch.results[0].ok) {
    return renderReviewText(batch.results[0].report, { markdown });
  }
  return renderBatchText(batch, { markdown });
}

export function runCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (!args.records.length) throw new Error("必须通过 --records 指定至少一份走览记录（--help 查看用法）");
  if (!args.packs.length) throw new Error("必须通过 --packs 指定脚本包/档案目录（复核需要读取发生时脚本）");

  const { packs, errors: packErrors } = loadPacks(args.packs);
  const { items, errors: recordErrors } = loadRecords(args.records);
  for (const message of [...packErrors, ...recordErrors]) process.stderr.write(`[警告] ${message}\n`);
  if (!packs.length) throw new Error("没有从 --packs 路径读到任何有效展览脚本包");
  if (!items.length) throw new Error("没有从 --records 路径读到任何有效走览记录");

  const archive = createScriptArchive(packs);
  const options = {};
  if (args.stop) options.stopId = args.stop;
  if (args.event != null) options.eventNumber = args.event;
  const batch = reviewBatch(items, archive, options);

  if (args.out) writeFileSync(resolve(args.out), JSON.stringify(batch, null, 2) + "\n", "utf8");
  process.stdout.write(outputText(batch, args.format) + "\n");

  if (args.strict && batch.summary.withViolations > 0) return 1;
  return 0;
}

// 仅在作为脚本直接执行时运行（被测试 import 时不触发）。
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    process.exitCode = runCli();
  } catch (error) {
    process.stderr.write(`复核失败：${error.message}\n`);
    process.exitCode = 2;
  }
}
