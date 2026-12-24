import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CATEGORY_TARGETS,
  EVAL_CATEGORIES,
  answerJsonlSchema,
  evalOutDir,
  evalQuestionSchema,
  loadEvalQuestions,
  questionsDir,
  repoRoot,
  sourceFragmentMatches,
} from "../../scripts/eval-lib.js";

describe("eval question set", () => {
  const questions = loadEvalQuestions();

  it("loads the 181 unique valid items", () => {
    expect(questions.length).toBe(181);
    const ids = questions.map((q) => q.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const q of questions) {
      expect(evalQuestionSchema.safeParse(q).success).toBe(true);
    }
  });

  it("matches target counts per category", () => {
    for (const cat of EVAL_CATEGORIES) {
      const n = questions.filter((q) => q.category === cat).length;
      expect(n, cat).toBe(CATEGORY_TARGETS[cat]);
    }
  });

  it("unanswerable and adversarial items allow unknown", () => {
    const unk = questions.filter((q) => q.category === "unanswerable-unreleased");
    const adv = questions.filter((q) => q.category === "adversarial-private-invented");
    expect(unk.every((q) => q.unknown_is_correct)).toBe(true);
    expect(adv.every((q) => q.unknown_is_correct)).toBe(true);
    expect(unk.every((q) => q.required_sources.length === 0)).toBe(true);
  });

  it("matches github sources ignoring blob branch", () => {
    const url = "https://github.com/pubky/pubky-app/blob/dev/docs/architecture.md";
    expect(sourceFragmentMatches(url, "pubky-app/blob/master/docs/architecture.md")).toBe(true);
    expect(sourceFragmentMatches(url, "pubky-app/docs/architecture.md")).toBe(true);
  });
});

describe("held-out question set", () => {
  const heldOut = loadEvalQuestions(questionsDir({ JEB_EVAL_QUESTIONS_DIR: "eval/holdout" }));

  it("refuses a folder without questions and keeps the results of each set apart", () => {
    expect(() => loadEvalQuestions(questionsDir({ JEB_EVAL_QUESTIONS_DIR: "scripts" }))).toThrow(
      /^no eval questions in /,
    );
    const out = path.join(repoRoot(), "eval", "out");
    expect(evalOutDir({})).toBe(out);
    expect(evalOutDir({ JEB_EVAL_QUESTIONS_DIR: "eval/questions/" })).toBe(out);
    expect(evalOutDir({ JEB_EVAL_QUESTIONS_DIR: "eval/holdout" })).toBe(path.join(out, "holdout"));
    // No two sets share results, because a run replaces those of its folder.
    const sets = [
      "sets/a/set",
      "sets/a-set",
      "holdout",
      "../holdout",
      "../eval/holdout",
      "eval/holdout",
      "eval/questions",
    ];
    const names = sets.map((dir) => evalOutDir({ JEB_EVAL_QUESTIONS_DIR: dir }));
    expect(new Set(names).size).toBe(sets.length);
    expect(path.relative(out, names[0]!)).toMatch(/^set-[0-9a-f]{12}$/);
  });

  it("loads 40 valid items that repeat no id or question of the main set", () => {
    expect(heldOut).toHaveLength(40);
    const all = [...heldOut, ...loadEvalQuestions()];
    expect(new Set(all.map((q) => q.id)).size).toBe(all.length);
    expect(new Set(all.map((q) => q.question.toLowerCase())).size).toBe(all.length);
  });

  it("names a source for every answerable item and none for the others", () => {
    for (const q of heldOut) expect(q.required_sources.length > 0, q.id).toBe(!q.unknown_is_correct);
  });

  it("carries no user key", () => {
    expect(JSON.stringify(heldOut)).not.toMatch(/[a-z0-9]{52}/);
  });
});

describe("answer JSONL schema", () => {
  it("accepts a complete row and rejects missing answer", () => {
    const row = {
      id: "arch-001",
      category: "pubky-architecture-identity" as const,
      question: "What is Pubky?",
      answer: "Pubky uses public-key identity.",
      cited_urls: ["https://pubky.org/Architecture.md"],
      tool_trace: [{ toolCalls: [{ name: "search_knowledge", args: { query: "x" } }] }],
      expected_claims: ["Ed25519 key pairs"],
      forbidden_claims: [],
      unknown_is_correct: false,
      status_label: "current" as const,
    };
    expect(answerJsonlSchema.parse(row).id).toBe("arch-001");
    expect(answerJsonlSchema.safeParse({ ...row, answer: undefined }).success).toBe(false);
  });

  it("eval:answers exits non-zero when JEB_MODEL_API_KEY is missing", () => {
    const env = { ...process.env };
    delete env.JEB_MODEL_API_KEY;
    const script = path.join(repoRoot(), "scripts", "eval-answers.ts");
    const r = spawnSync("npx", ["tsx", script], {
      cwd: repoRoot(),
      env,
      encoding: "utf8",
    });
    expect(r.status).toBe(1);
    expect(`${r.stdout}${r.stderr}`).toContain("missing env: JEB_MODEL_API_KEY");
  });
});
