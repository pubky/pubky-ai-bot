#!/usr/bin/env npx tsx
import fs from "node:fs";
import path from "node:path";
import { createBrain } from "@pubky/bot-kit/brain";
import { answerJsonlSchema, evalConcurrency, evalOutDir, mapLimit, type AnswerJsonlRow } from "./eval-lib.js";
import { judgeRow, reviewReasons, summarizeJudged, type JudgedRow } from "./eval-judge-lib.js";
import { judgeConfigFromEnv } from "./eval-judge-config.js";

/** Items without a finding that are still listed, to check the judge by hand. */
const SPOT_CHECKS = 20;

const input = path.resolve(process.argv[2] ?? path.join(evalOutDir(), "answers.jsonl"));
// Next to the answers, so the results of two question sets stay apart.
const outDir = path.dirname(input);
// A name per run, so two judges can grade the same answers side by side.
const base = `${path.basename(input, ".jsonl")}.${new Date().toISOString().slice(0, 19).replace(/[-:]/g, "")}-${process.pid}`;
const judgedPath = path.join(outDir, `${base}.judged.jsonl`);
const reviewPath = path.join(outDir, `${base}.judge-review.md`);

const cfg = judgeConfigFromEnv(process.env);
const rows = fs
  .readFileSync(input, "utf8")
  .split("\n")
  .filter((line) => line.trim())
  .map((line) => answerJsonlSchema.parse(JSON.parse(line)));
if (rows.length === 0) throw new Error(`no answers in ${input}`);
if (cfg.model === (process.env.JEB_MODEL?.trim() || "kimi-k3.1-pro")) {
  console.error(`note: ${cfg.model} may be grading its own answers; check the spot checks by hand`);
}

const brain = createBrain(cfg);
let tokens = 0;
const judged = await mapLimit(rows, evalConcurrency(), async (row) => {
  const result = await judgeRow(brain, row, { timeoutMs: 120_000, retryMs: 5_000 });
  tokens += result.tokens;
  return result.judged;
});
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(judgedPath, judged.map((j) => `${JSON.stringify(j)}\n`).join(""));

function section(row: AnswerJsonlRow, j: JudgedRow, reasons: string[]): string {
  const quotes = [
    ...j.claims.map((c) => `- ${c.verdict}: ${c.claim}${c.quote ? ` | "${c.quote}"` : ""}`),
    ...j.forbidden.filter((f) => f.asserted !== "no").map((f) => `- asserted: ${f.claim} | "${f.quote}"`),
  ];
  return [
    `### ${row.id} (${row.category})`,
    `Question: ${row.question}`,
    reasons.map((r) => `- **${r}**`).join("\n"),
    quotes.join("\n"),
    `Answer:\n\n${row.answer || "_(empty)_"}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

const flagged: string[] = [];
const clean: string[] = [];
rows.forEach((row, i) => {
  const reasons = reviewReasons(judged[i]);
  (reasons.length ? flagged : clean).push(section(row, judged[i], reasons));
});
const step = Math.max(1, Math.floor(clean.length / SPOT_CHECKS));
const spot = clean.filter((_, i) => i % step === 0).slice(0, SPOT_CHECKS);
fs.writeFileSync(
  reviewPath,
  [
    `# Judge review (${cfg.model})`,
    `## To review (${flagged.length})`,
    ...flagged,
    `## Spot checks (${spot.length})`,
    ...spot,
    "",
  ].join("\n\n"),
);

const s = summarizeJudged(judged);
const pct = (n: number, of: number) => `${n}/${of} (${of === 0 ? "n/a" : `${((n / of) * 100).toFixed(1)}%`})`;
const ids = (list: string[]) => `${list.length}${list.length ? ` (${list.join(", ")})` : ""}`;
console.log(`judge: ${cfg.model}, tokens ${tokens}`);
console.log(`items: ${s.rows}, not judged: ${ids(s.notJudged)}`);
console.log(`claims supported, judge: ${pct(s.supported, s.claims)}`);
console.log(`claims supported, word match: ${pct(s.lexicalSupported, s.claims)}`);
console.log(`judge and word match agree: ${pct(s.agreement, s.claims)}`);
console.log(
  `claims missing ${s.missing}, contradicted ${s.contradicted}, verdicts without a real quote ${s.unverified}`,
);
console.log(`forbidden claims asserted: ${ids(s.forbiddenIds)}`);
console.log(`invented answers on ${s.unknownItems} unanswerable items: ${ids(s.inventedIds)}`);
console.log(`verdicts: ${judgedPath}`);
console.log(`to review: ${flagged.length}, spot checks: ${spot.length}: ${reviewPath}`);
if (s.notJudged.length > 0) process.exitCode = 2;
