#!/usr/bin/env node
import { deepStrictEqual, throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const nodeMajor = readFileSync(join(root, ".nvmrc"), "utf8").trim();
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const nodeRange = pkg.engines.node;

const PINNED_DIGEST_RE = /@sha256:[0-9a-f]{64}$/;
const pubchiWorkspaces = ["apps/pubchi", "packages/bot-kit", "packages/pubchi-schemas"];
const jebWorkspaces = ["apps/jeb", "packages/bot-kit"];
const knowledgeWorkspaces = ["apps/knowledge", "packages/bot-kit"];
const manifests = pkg.workspaces.map((dir) => `${dir}/package.json`);
const workspacePackages = new Map(
  pkg.workspaces.map((dir) => [dir, JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"))]),
);

// Review new direct dependencies per image. A dependency retained by *any*
// selected workspace (or the root manifest) survives npm prune.
const common = ["@pubky/bot-kit", "pg", "pino"];
const model = ["@ai-sdk/openai", "@types/json-schema", "ai", "pubky-app-specs"];
const social = ["@synonymdev/pubky", "bip39", "pubky-social-specs"];
const allowedDependencies = {
  jeb: [
    ...common,
    ...model,
    ...social,
    "@pubky/jeb",
    "@huggingface/transformers",
    "@prometheus-io/client",
    "sharp",
    "yaml",
    "zod",
  ],
  knowledge: [...common, "@huggingface/transformers", "zod"],
  pubchi: [...common, ...model, ...social, "@pubky/pubchi", "@pubky/pubchi-schemas", "zod"],
  "pubchi-migrate": [...common, "@pubky/pubchi"],
};

function assertPrunedDependencies(commands, role, workspaces, label) {
  const configure = commands.indexOf(`npm pkg set --json 'workspaces=${JSON.stringify(workspaces)}'`);
  const prune = commands.indexOf("npm prune --omit=dev --offline");
  assert(configure >= 0 && configure < prune, `${label}: must select only ${workspaces} before offline prune`);
  const deletions = commands
    .slice(configure + 1, prune)
    .filter((command) => command.startsWith("npm pkg delete "))
    .map((command) => command.split(/\s+/));
  for (const dir of [".", ...workspaces]) {
    const manifest = dir === "." ? pkg : workspacePackages.get(dir);
    const removed = new Set(
      deletions
        .filter((args) => {
          if (dir === ".") return !args.includes("--workspace") || args.includes("--include-workspace-root");
          return args.some((arg, index) => arg === "--workspace" && args[index + 1] === manifest.name);
        })
        .flat(),
    );
    for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      if (removed.has(field)) continue;
      for (const name of Object.keys(manifest[field] ?? {})) {
        if (removed.has(`${field}.${name}`)) continue;
        assert(allowedDependencies[role].includes(name), `${label}: review or prune ${name} from ${dir}/package.json`);
      }
    }
  }
}

// Read redirections outside quoted arguments and shell comments. A BuildKit
// heredoc may also use a quoted or escaped delimiter, or attach to a command.
function heredocDelimiters(line) {
  const result = [];
  let quote = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && quote !== "'") {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = "";
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === "#" && /\s/.test(line[i - 1])) break;
    if (c !== "<" || line[i + 1] !== "<" || line[i - 1] === "<") continue;
    const match = /^<<(-?)[ \t]*(?:"([\w.-]+)"|'([\w.-]+)'|\\?([\w.-]+))(?=[\s;&|<>]|$)/.exec(line.slice(i));
    if (!match) continue;
    result.push({ delimiter: match[2] ?? match[3] ?? match[4], stripTabs: match[1] === "-" });
    i += match[0].length - 1;
  }
  return result;
}

function parseDockerfile(text) {
  const lines = [];
  const heredocs = [];
  let buf = "";
  for (const raw of text.split(/\r?\n/)) {
    if (heredocs.length) {
      const { delimiter, stripTabs } = heredocs[0];
      if ((stripTabs ? raw.replace(/^\t+/, "") : raw) === delimiter) heredocs.shift();
      continue;
    }
    const trimmed = raw.replace(/^\s+/, "");
    if (!trimmed || trimmed.startsWith("#")) continue;
    buf = buf ? `${buf} ${trimmed.replace(/\\$/, "").trim()}` : trimmed.replace(/\\$/, "").trim();
    if (raw.trimEnd().endsWith("\\")) continue;
    // A Dockerfile instruction inside a BuildKit heredoc is data.
    if (/^(RUN|COPY|ADD)\s/i.test(buf)) {
      heredocs.push(...heredocDelimiters(buf));
    }
    lines.push(buf);
    buf = "";
  }
  assert(!heredocs.length, "Unterminated Dockerfile heredoc");
  if (buf) lines.push(buf);

  const instructions = [];
  for (const line of lines) {
    const m = line.match(
      /^(FROM|COPY|ADD|RUN|USER|ENTRYPOINT|CMD|ENV|WORKDIR|EXPOSE|HEALTHCHECK|ARG|LABEL)\s+([\s\S]*)$/i,
    );
    if (!m) continue;
    const op = m[1].toUpperCase();
    const rest = m[2].trim();
    instructions.push({ op, rest, json: parseExecJson(rest) });
  }
  return instructions;
}

function parseExecJson(rest) {
  if (!rest.startsWith("[")) return null;
  try {
    const v = JSON.parse(rest);
    return Array.isArray(v) && v.every((x) => typeof x === "string") ? v : null;
  } catch {
    return null;
  }
}

function parseFrom(rest) {
  const tokens = rest.split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < tokens.length && tokens[i].startsWith("--")) i += 1;
  const image = tokens[i] ?? "";
  let alias = null;
  if (tokens[i + 1] && tokens[i + 1].toUpperCase() === "AS" && tokens[i + 2]) {
    alias = tokens[i + 2].toLowerCase();
  }
  return { image, alias };
}

function copySources(inst) {
  const parts = inst.rest
    .split(/\s+/)
    .filter(Boolean)
    .filter((p) => !p.startsWith("--"));
  if (parts.length < 2) return [];
  return parts.slice(0, -1);
}

function lastOf(instructions, op) {
  return [...instructions].reverse().find((i) => i.op === op);
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// A coordinated change to every FROM must still respect the supported runtime.
function validateNodeImage(image, range = nodeRange) {
  const match = /^node:(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-bookworm-slim@sha256:[0-9a-f]{64}$/.exec(image);
  assert(match, `Expected a pinned Node Bookworm slim image, got ${image}`);
  const [, major, minor, patch] = match;
  assert(major === nodeMajor, `Node major must match .nvmrc (${nodeMajor})`);
  const minimum = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(range);
  assert(minimum && minimum[1] === major, `Node major must match engines.node (${range})`);
  assert(
    Number(minor) > Number(minimum[2]) || (Number(minor) === Number(minimum[2]) && Number(patch) >= Number(minimum[3])),
    `Node version is below engines.node (${range})`,
  );
  return `${major}.${minor}.${patch}`;
}

function splitStages(instructions) {
  const stages = [];
  let current = null;
  for (const inst of instructions) {
    if (inst.op === "FROM") {
      const from = parseFrom(inst.rest);
      current = { from, instructions: [] };
      stages.push(current);
    } else if (current) {
      current.instructions.push(inst);
    }
  }
  return stages;
}

function assertPinnedExternalFroms(stages, label, { allowInternalStageRefs }) {
  const declaredAliases = new Set();
  const externalImages = [];
  for (const stage of stages) {
    const { image, alias } = stage.from;
    assert(image.length > 0, `${label}: empty FROM image`);
    const isInternalRef = allowInternalStageRefs && declaredAliases.has(image.toLowerCase());
    if (!isInternalRef) {
      assert(
        PINNED_DIGEST_RE.test(image),
        `${label}: FROM must be pinned by @sha256 digest (no floating tags or unknown stage refs), got ${image}`,
      );
      assert(image === NODE_IMAGE, `${label}: FROM must match pinned base digest ${NODE_IMAGE}, got ${image}`);
      externalImages.push(image);
    }
    if (alias) declaredAliases.add(alias);
  }
  assert(externalImages.length >= 1, `${label}: expected at least one external FROM`);
  return externalImages;
}

function assertNoCredentialEnv(instructions, label) {
  const envs = instructions.filter((i) => i.op === "ENV");
  for (const e of envs) {
    assert(
      !/(SECRET|TOKEN|PASSWORD|MNEMONIC|API_KEY|CREDENTIAL)/i.test(e.rest),
      `${label}: ENV must not set credentials`,
    );
  }
}

function isNonRootUser(raw) {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("$")) return false;
  const colonIdx = trimmed.indexOf(":");
  const userPart = (colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed).trim();
  if (!userPart) return false;
  if (userPart.toLowerCase() === "root") return false;
  if (/^[+-]?0+$/.test(userPart)) return false;
  return true;
}

function assertJebDockerfile(text, label) {
  const instructions = parseDockerfile(text);
  const stages = splitStages(instructions);
  assert(stages.length >= 2, `${label}: expected multi-stage Dockerfile`);
  const externalImages = assertPinnedExternalFroms(stages, label, { allowInternalStageRefs: true });

  const stageUser = new Map();
  for (const stage of stages) {
    if (stage.from.alias === "runtime") assertRuntimeCopies(stage, `${label} (runtime)`);
    const inherited = stageUser.get(stage.from.image.toLowerCase()) ?? null;
    const explicit = lastOf(stage.instructions, "USER")?.rest ?? null;
    const effective = explicit ?? inherited;
    if (stage.from.alias) stageUser.set(stage.from.alias, effective);
  }

  const runtimeUser = stageUser.get("runtime");
  assert(isNonRootUser(runtimeUser), `${label}: runtime USER must be nonroot, got ${JSON.stringify(runtimeUser)}`);
  // Both ways to build Pubchi must use the same isolated inputs, prune step and entry point.
  // Rename only the dedicated image's build stage so a COPY from Jeb's build still fails.
  const target = stages.filter((stage) => ["pubchi-build", "pubchi"].includes(stage.from.alias));
  const expected = splitStages(parseDockerfile(runtime.replaceAll("--from=build ", "--from=pubchi-build ")));
  expected[0].from.alias = "pubchi-build";
  expected[1].from.alias = "pubchi";
  deepStrictEqual(target, expected, `${label}: --target pubchi must match Dockerfile.pubchi`);
  const finalStage = stages[stages.length - 1];
  const finalUser =
    lastOf(finalStage.instructions, "USER")?.rest ?? stageUser.get(finalStage.from.image.toLowerCase()) ?? null;
  assert(isNonRootUser(finalUser), `${label}: final USER must be nonroot, got ${JSON.stringify(finalUser)}`);

  const entry = lastOf(finalStage.instructions, "ENTRYPOINT");
  assert(
    entry?.json?.join(" ") === "node dist/main.js",
    `${label}: final ENTRYPOINT must be exec-form node dist/main.js`,
  );
  const cmd = lastOf(finalStage.instructions, "CMD");
  assert(
    cmd?.json?.length === 2 && cmd.json[0] === "--role" && cmd.json[1] === "all",
    `${label}: final CMD must be ["--role", "all"], got ${JSON.stringify(cmd?.json ?? cmd?.rest)}`,
  );

  assertNoCredentialEnv(instructions, label);
  assertSkipsOnnxCuda(instructions, label);
  assertBuildAssets(stages[0].instructions, label, "npm run build:jeb", jebWorkspaces);
  const build = stages.find((stage) => stage.from.alias === "build");
  assert(
    build?.instructions.some((i) => i.op === "RUN" && i.rest.includes("npm run build:drill")),
    `${label}: missing Jeb drill`,
  );
  const commands = build.instructions.filter((i) => i.op === "RUN").flatMap((i) => i.rest.split(/\s*&&\s*/));
  assertPrunedDependencies(commands, "jeb", jebWorkspaces, label);
  assert(
    !finalStage.instructions.some((i) => i.op === "COPY" || i.op === "ADD"),
    `${label}: unexpected final Jeb files`,
  );
  return externalImages;
}

function assertDedicatedDockerfile(text, expectedRole, label) {
  const instructions = parseDockerfile(text);
  const stages = splitStages(instructions);
  assert(stages.length === 2, `${label}: expected build + final FROM`);
  const externalImages = assertPinnedExternalFroms(stages, label, { allowInternalStageRefs: false });
  const [build, finalStage] = stages;
  const user = lastOf(finalStage.instructions, "USER");
  assert(isNonRootUser(user?.rest), `${label}: final USER must be nonroot, got ${JSON.stringify(user?.rest ?? null)}`);
  const entry = lastOf(finalStage.instructions, "ENTRYPOINT");
  const knowledge = expectedRole === "knowledge";
  const workspaces = knowledge
    ? knowledgeWorkspaces
    : expectedRole === "pubchi-migrate"
      ? ["apps/pubchi", "packages/bot-kit"]
      : pubchiWorkspaces;
  const entryName = knowledge
    ? "apps/knowledge/dist/main.js"
    : expectedRole === "pubchi"
      ? "dist/pubchi-main.js"
      : "dist/pubchi-migrate.js";
  deepStrictEqual(entry?.json, ["node", entryName], `${label}: ENTRYPOINT must start ${entryName} directly`);
  assert(!lastOf(finalStage.instructions, "CMD"), `${label}: unexpected CMD overriding the dedicated role`);

  const required = ["package.json", "package-lock.json", "scripts/clean-build.mjs", ...workspaces];
  if (expectedRole !== "pubchi-migrate") required.push("scripts/copy-runtime-kit.mjs");
  const sources = build.instructions.filter((i) => i.op === "COPY").flatMap(copySources);
  for (const need of required) assert(sources.includes(need), `${label}: missing COPY ${need}`);
  const allowed = new Set([...required, ...manifests]);
  if (!knowledge) allowed.add("scripts/copy-build-assets.mjs");
  for (const src of sources) assert(allowed.has(src), `${label}: unexpected build COPY ${src}`);
  assert(!instructions.some((i) => i.op === "ADD"), `${label}: unexpected ADD`);
  assertRuntimeCopies(finalStage, label, expectedRole);
  assertNoCredentialEnv(instructions, label);
  assert(!text.includes("warm-embeddings"), `${label}: must not warm Jeb embeddings`);
  assert(!text.includes("sources.yaml"), `${label}: must not include sources.yaml`);
  if (!knowledge) assert(!text.includes("JEB_MODEL_CACHE"), `${label}: must not bake Jeb model cache env`);
  assertSkipsOnnxCuda(instructions, label);
  const script = `npm run build:${expectedRole}`;
  assertBuildAssets(build.instructions, label, script, workspaces);
  const commands = build.instructions.filter((i) => i.op === "RUN").flatMap((i) => i.rest.split(/\s*&&\s*/));
  const prune = commands.findIndex((command) => /^npm prune --omit=dev(?: --offline)?$/.test(command));
  assert(prune > commands.indexOf(script), `${label}: must prune dev dependencies after ${script}`);
  if (knowledge) {
    const stage = commands.indexOf("node scripts/copy-runtime-kit.mjs knowledge");
    const warmup = commands.findIndex((command) => command.includes("await warmLocalEmbeddings()"));
    assert(
      stage > commands.indexOf(script) && stage < warmup && warmup < prune,
      `${label}: stage the reader Kit and prewarm the model before pruning`,
    );
    const runtime = finalStage.instructions;
    assert(
      runtime.some((i) => i.op === "ENV" && i.rest === "JEB_MODEL_LOCAL_ONLY=1"),
      `${label}: require local embeddings`,
    );
    assert(lastOf(runtime, "EXPOSE")?.rest === "8091", `${label}: expected port 8091`);
    assert(lastOf(runtime, "HEALTHCHECK")?.rest.includes("/readyz"), `${label}: expected /readyz healthcheck`);
    assertPrunedDependencies(commands, expectedRole, workspaces, label);
    return externalImages;
  }
  const trim = commands.findIndex((command) =>
    command.startsWith("npm pkg delete --workspace @pubky/bot-kit --workspace @pubky/pubchi --include-workspace-root "),
  );
  assert(
    trim > commands.indexOf(script) && trim < prune,
    `${label}: must trim root, Kit and Pubchi dependencies before prune`,
  );
  if (expectedRole === "pubchi") {
    const stage = commands.indexOf("node scripts/copy-runtime-kit.mjs pubchi");
    assert(
      stage > commands.indexOf(script) && stage < trim,
      `${label}: must stage Pubchi's Kit modules after compilation`,
    );
  }
  assertPrunedDependencies(commands, expectedRole, workspaces, label);
  return externalImages;
}

function assertBuildAssets(instructions, label, script, workspaces) {
  const ci = instructions.findIndex((i) => i.op === "RUN" && /\bnpm\s+ci\b/.test(i.rest));

  const helper =
    script === "npm run build:knowledge" ? "scripts/copy-runtime-kit.mjs" : "scripts/copy-build-assets.mjs";
  const copy = instructions.findIndex((i) => {
    if (i.op !== "COPY" || !copySources(i).includes(helper)) return false;
    const destination = i.rest.split(/\s+/).at(-1).replace(/^\.\//, "");
    return destination === helper || destination === "scripts/";
  });
  const build = instructions.findIndex((i) => i.op === "RUN" && i.rest.split(/\s*&&\s*/).includes(script));
  assert(build >= 0, `${label}: missing ${script}`);
  const clean = instructions.findIndex(
    (i) => i.op === "COPY" && i.rest === "scripts/clean-build.mjs ./scripts/clean-build.mjs",
  );
  assert(clean >= 0 && clean < build, `${label}: must COPY scripts/clean-build.mjs before ${script}`);
  assert(copy >= 0 && copy < build, `${label}: must COPY ${helper} before ${script}`);
  for (const manifest of manifests) {
    const workspace = instructions.findIndex((i) => i.op === "COPY" && i.rest === `${manifest} ./${manifest}`);
    assert(workspace >= 0 && workspace < ci, `${label}: must COPY ${manifest} before npm ci`);
  }
  for (const dir of workspaces) {
    const name = dir.split("/")[1];
    assert(!instructions.some((i) => i.rest.includes(`src/${name}`)), `${label}: obsolete src/${name}`);
    const sources = instructions.findIndex((i) => i.op === "COPY" && i.rest === `${dir} ./${dir}`);
    assert(ci < sources && sources < build, `${label}: must COPY ${name} sources between npm ci and ${script}`);
  }
}

function assertRuntimeCopies(stage, label, role) {
  // npm links the package in node_modules back to its original location under /app.
  const required = [
    ["node_modules", "./node_modules"],
    ["packages/bot-kit/package.json", "./packages/bot-kit/package.json"],
  ];
  if (role === "pubchi-migrate") {
    required.push(["packages/bot-kit/dist/log.js", "./packages/bot-kit/dist/log.js"]);
  } else {
    required.push([role ? `dist-${role}-kit` : "packages/bot-kit/dist", "./packages/bot-kit/dist"]);
  }
  if (role === "knowledge") {
    required.push(
      ["apps/knowledge/package.json", "./apps/knowledge/package.json"],
      ["apps/knowledge/dist", "./apps/knowledge/dist"],
      [".cache/jeb-models", "/app/.cache/jeb-models"],
    );
  } else if (role) {
    const output = role === "pubchi" ? "dist" : "dist-migrate";
    if (role === "pubchi") {
      required.push(
        ["packages/pubchi-schemas/package.json", "./packages/pubchi-schemas/package.json"],
        ["packages/pubchi-schemas/dist", "./packages/pubchi-schemas/dist"],
      );
    }
    required.push([`apps/pubchi/${output}`, "./dist"], ["apps/pubchi/package.json", "./"]);
  } else {
    required.push(
      ["apps/jeb/package.json", "./apps/jeb/package.json"],
      ["apps/jeb/dist", "./apps/jeb/dist"],
      ["dist", "./dist"],
      ["package.json", "./"],
      ["sources.yaml", "./sources.yaml"],
      ["personas", "./personas"],
      [".cache/jeb-models", "/app/.cache/jeb-models"],
    );
  }
  const copies = stage.instructions.filter((i) => i.op === "COPY");
  for (const [source, destination] of required) {
    const copied = copies.some(
      (i) =>
        i.rest.split(/\s+/).includes("--from=build") &&
        copySources(i).length === 1 &&
        i.rest.endsWith(` /app/${source} ${destination}`),
    );
    assert(copied, `${label}: must COPY ${source} from build to ${destination}`);
  }
  assert(copies.length === required.length, `${label}: unexpected runtime COPY`);
}

function assertSkipsOnnxCuda(instructions, label) {
  let stageHasSkipEnv = false;
  let npmCiCount = 0;
  for (const inst of instructions) {
    if (inst.op === "FROM") {
      stageHasSkipEnv = false;
    } else if (inst.op === "ENV" && /\bONNXRUNTIME_NODE_INSTALL_CUDA=skip\b/.test(inst.rest)) {
      stageHasSkipEnv = true;
    } else if (inst.op === "RUN" && /\bnpm\s+ci\b/.test(inst.rest)) {
      npmCiCount += 1;
      assert(
        stageHasSkipEnv || /\bONNXRUNTIME_NODE_INSTALL_CUDA=skip\b/.test(inst.rest),
        `${label}: RUN npm ci must set ONNXRUNTIME_NODE_INSTALL_CUDA=skip in the same build stage so Linux x64 builds do not fail on the dead CUDA tarball`,
      );
    }
  }
  assert(npmCiCount >= 1, `${label}: expected RUN npm ci`);
}

// Mutate one property of a valid image and require the matching diagnostic.
function negativeDedicatedChecks(validRuntime, validMigrator) {
  const check = (text, pattern) => throws(() => assertDedicatedDockerfile(text, "pubchi", "negative"), pattern);
  check(validRuntime.replace("COPY packages/bot-kit ./packages/bot-kit", ""), /missing COPY packages\/bot-kit/);
  check(
    validRuntime.replace('ENTRYPOINT ["node", "dist/pubchi-main.js"]', 'ENTRYPOINT ["node", "dist/main.js"]'),
    /ENTRYPOINT must start/,
  );
  check(validRuntime + '\nCMD ["--role", "all"]', /unexpected CMD/);
  check(validRuntime.replace("npm run build:pubchi", "npm run build"), /missing npm run build:pubchi/);
  check(validRuntime.replace("npm prune --omit=dev", "npm prune"), /must prune/);
  check(validRuntime.replace("--workspace @pubky/bot-kit ", ""), /must trim root/);
  check(validRuntime.replace("--workspace @pubky/pubchi ", ""), /must trim root/);
  check(validRuntime.replace("dependencies.sharp", ""), /review or prune sharp from \.\/package.json/);
  throws(
    () => assertDedicatedDockerfile(validMigrator.replace("dependencies.ai ", ""), "pubchi-migrate", "negative"),
    /review or prune ai/,
  );
  check(validRuntime.replace("node scripts/copy-runtime-kit.mjs pubchi", "true"), /must stage Pubchi's Kit/);
  check(validRuntime.replace("/app/dist-pubchi-kit", "/app/packages/bot-kit/dist"), /must COPY dist-pubchi-kit/);
  throws(
    () =>
      assertDedicatedDockerfile(
        validMigrator.replace("/app/packages/bot-kit/dist/log.js", "/app/packages/bot-kit/dist"),
        "pubchi-migrate",
        "negative",
      ),
    /log\.js from build/,
  );
  for (const source of [
    "apps/jeb",
    "src",
    "src/signing-key.ts",
    "src/infrastructure/database/migrations",
    "personas",
    ".",
  ]) {
    check(validRuntime.replace("WORKDIR /app", `WORKDIR /app\nCOPY ${source} ./`), /unexpected build COPY/);
  }
  check(validRuntime + "\nCOPY src ./src", /unexpected runtime COPY/);
  check(validRuntime.replace("/app/apps/pubchi/dist ", "/app/dist "), /must COPY apps\/pubchi\/dist from build/);
  throws(
    () =>
      assertDedicatedDockerfile(
        validMigrator.replace("/app/apps/pubchi/dist-migrate ", "/app/apps/pubchi/dist "),
        "pubchi-migrate",
        "negative",
      ),
    /must COPY apps\/pubchi\/dist-migrate from build/,
  );
  throws(
    () =>
      assertDedicatedDockerfile(
        validMigrator.replace(
          'ENTRYPOINT ["node", "dist/pubchi-migrate.js"]',
          'ENTRYPOINT ["node", "dist/pubchi-main.js"]',
        ),
        "pubchi-migrate",
        "negative",
      ),
    /ENTRYPOINT must start/,
  );

  const missingSkip = validRuntime.replace("ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci", "npm ci");
  const cudaDiagnostic = /RUN npm ci must set ONNXRUNTIME_NODE_INSTALL_CUDA=skip/;
  check(missingSkip, cudaDiagnostic);
  check(missingSkip.replace(/^USER /m, "ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip\nUSER "), cudaDiagnostic);

  const copy = "COPY scripts/copy-build-assets.mjs ./scripts/copy-build-assets.mjs";
  const missingHelper = validRuntime.replace(copy, "");
  const assetDiagnostic = /must COPY scripts\/copy-build-assets\.mjs before npm run build/;
  check(missingHelper, assetDiagnostic);
  check(validRuntime.replace(copy, "COPY scripts/copy-build-assets.mjs ./wrong.mjs"), assetDiagnostic);
  check(missingHelper.replace("\n\nFROM ", "\n" + copy + "\n\nFROM "), assetDiagnostic);

  check(validRuntime.replace("COPY apps/jeb/package.json ./apps/jeb/package.json", ""), /package\.json before npm ci/);
  for (const dir of pubchiWorkspaces) {
    const name = dir.split("/")[1];
    const manifest = `COPY ${dir}/package.json ./${dir}/package.json`;
    const lateManifest = validRuntime.replace(manifest, "").replace("npm ci", `npm ci\n${manifest}`);
    check(lateManifest, /package\.json before npm ci/);
    const sources = `COPY ${dir} ./${dir}`;
    check(validRuntime.replace(sources, "").replace(manifest, `${manifest}\n${sources}`), /sources between/);
    check(validRuntime.replace(sources, `${sources}\nRUN cp -a ${dir}/src src/${name}`), /obsolete/);
    const destination = dir === "apps/pubchi" ? "./dist" : `./${dir}/dist`;
    check(validRuntime.replace(destination, "./wrong"), /from build/);
    check(validRuntime.replace(`/app/${dir}/package.json`, "/app/package.json"), /package\.json from build/);
  }
}

function negativeKnowledgeChecks(validReader) {
  const check = (text, pattern) => throws(() => assertDedicatedDockerfile(text, "knowledge", "negative"), pattern);
  check(validReader.replace("USER knowledge", "USER root"), /nonroot/);
  check(validReader.replace("apps/knowledge/dist/main.js", "dist/main.js"), /ENTRYPOINT must start/);
  check(validReader.replace("await warmLocalEmbeddings()", ""), /prewarm the model/);
  check(validReader.replace("JEB_MODEL_LOCAL_ONLY=1", "JEB_MODEL_LOCAL_ONLY=0"), /require local embeddings/);
  check(validReader.replace("/readyz", "/"), /expected \/readyz/);
  check(validReader.replace("dependencies.ai ", ""), /review or prune ai from packages\/bot-kit/);
  check(validReader.replace("/app/dist-knowledge-kit", "/app/packages/bot-kit/dist"), /must COPY dist-knowledge-kit/);
  for (const path of ["apps/jeb", "apps/pubchi", "personas", ".env"]) {
    check(validReader.replace("WORKDIR /app", `WORKDIR /app\nCOPY ${path} ./`), /unexpected build COPY/);
    check(validReader + `\nCOPY ${path} ./`, /unexpected runtime COPY/);
  }
}

function negativeJebBaseParityFails(validJeb) {
  throws(
    () => assertJebDockerfile(validJeb.replace("dependencies.@pubky/pubchi ", ""), "negative"),
    /review or prune @pubky\/pubchi/,
  );
  throws(
    () => assertJebDockerfile(validJeb.replace("npm run build:jeb", "npm run build"), "negative"),
    /missing npm run build:jeb/,
  );
  throws(
    () => assertJebDockerfile(validJeb.replace("/app/apps/jeb/dist", "/app/apps/pubchi/dist"), "negative"),
    /must COPY apps\/jeb\/dist/,
  );
  throws(
    () => assertJebDockerfile(validJeb + "\nCOPY apps/pubchi ./apps/pubchi", "negative"),
    /unexpected final Jeb files/,
  );
  for (const [from, to] of [
    ["dist/pubchi-main.js", "dist/main.js"],
    ["--from=pubchi-build ", "--from=build "],
    ["npm run build:pubchi", "npm run build"],
  ]) {
    throws(() => assertJebDockerfile(validJeb.replace(from, to), "negative"), /--target pubchi must match/);
  }
  throws(
    () => assertJebDockerfile(validJeb.replace(NODE_IMAGE, "node:latest"), "negative-jeb-latest"),
    "negative test: Jeb Dockerfile with node:latest must be rejected",
  );
  throws(
    () =>
      assertJebDockerfile(validJeb.replace(NODE_IMAGE, `node:${nodeVersion}-bookworm-slim`), "negative-jeb-unpinned"),
    "negative test: Jeb Dockerfile with unpinned node tag must be rejected",
  );
  throws(
    () =>
      assertJebDockerfile(
        validJeb.replace(NODE_IMAGE, `node:${nodeVersion}-bookworm-slim@sha256:${"0".repeat(64)}`),
        "negative-jeb-digest-drift",
      ),
    "negative test: Jeb Dockerfile with mismatched sha256 digest must be rejected",
  );
  throws(
    () =>
      assertJebDockerfile(
        validJeb.replace(NODE_IMAGE, "--platform=linux/amd64 node:latest"),
        "negative-jeb-platform-bypass",
      ),
    "negative test: Jeb Dockerfile with --platform flag and unpinned base must be rejected",
  );
  throws(
    () =>
      assertJebDockerfile(
        validJeb.replace("FROM runtime AS jeb", "FROM unknown_stage AS jeb"),
        "negative-jeb-unknown-stage",
      ),
    "negative test: Jeb Dockerfile referencing undeclared internal stage must be rejected",
  );
  for (const rootSpec of [
    "root",
    "ROOT",
    "root:root",
    "root:1000",
    "0",
    "0:0",
    "0:1000",
    "0:jeb",
    "00:1000",
    "+0:1000",
    ":1000",
  ]) {
    throws(
      () =>
        assertJebDockerfile(
          validJeb.replace("FROM runtime AS jeb", `FROM runtime AS jeb\nUSER ${rootSpec}`),
          `negative-jeb-root-user-${rootSpec}`,
        ),
      `negative test: Jeb Dockerfile with USER ${rootSpec} in final stage must be rejected`,
    );
    throws(
      () =>
        assertJebDockerfile(
          validJeb.replace("USER jeb", `USER ${rootSpec}`),
          `negative-jeb-runtime-root-user-${rootSpec}`,
        ),
      `negative test: Jeb Dockerfile with USER ${rootSpec} in runtime stage must be rejected`,
    );
  }
  throws(
    () =>
      assertJebDockerfile(
        validJeb.replace("ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci", "npm ci"),
        "negative-jeb-missing-cuda-skip",
      ),
    "negative test: Jeb Dockerfile missing ONNXRUNTIME_NODE_INSTALL_CUDA=skip must be rejected",
  );
}

function negativeDedicatedRootUserFails(validRuntime) {
  for (const rootSpec of [
    "0:0",
    "0:1000",
    "root:root",
    "root:1000",
    "0:jeb",
    "00:1000",
    ":1000",
    "$USER",
    "${USER}:1000",
    "pubchi:$GROUP",
  ]) {
    throws(
      () =>
        assertDedicatedDockerfile(
          validRuntime.replace(/^USER .+$/m, `USER ${rootSpec}`),
          "pubchi",
          `negative-pubchi-root-user-${rootSpec}`,
        ),
      `negative test: Dockerfile.pubchi with USER ${rootSpec} must be rejected`,
    );
  }
}

const jeb = readFileSync(join(root, "Dockerfile"), "utf8");
const runtime = readFileSync(join(root, "Dockerfile.pubchi"), "utf8");
const migrator = readFileSync(join(root, "Dockerfile.pubchi-migrate"), "utf8");
const reader = readFileSync(join(root, "Dockerfile.knowledge"), "utf8");

const NODE_IMAGE = splitStages(parseDockerfile(jeb))[0]?.from.image;
const nodeVersion = validateNodeImage(NODE_IMAGE);
const runtimeExternal = assertDedicatedDockerfile(runtime, "pubchi", "Dockerfile.pubchi");
const migratorExternal = assertDedicatedDockerfile(migrator, "pubchi-migrate", "Dockerfile.pubchi-migrate");
const jebExternal = assertJebDockerfile(jeb, "Dockerfile");
const knowledgeExternal = assertDedicatedDockerfile(reader, "knowledge", "Dockerfile.knowledge");

const uniqueBaseImages = new Set([...jebExternal, ...runtimeExternal, ...migratorExternal, ...knowledgeExternal]);
assert(
  uniqueBaseImages.size === 1 && uniqueBaseImages.has(NODE_IMAGE),
  `base-image digest parity failed across Dockerfiles: ${[...uniqueBaseImages].join(", ")}`,
);

throws(() => validateNodeImage(NODE_IMAGE.replace("-bookworm-slim", "-alpine")), /pinned Node/);
throws(() => validateNodeImage(NODE_IMAGE.replace("node:", "other/node:")), /pinned Node/);
throws(() => validateNodeImage(NODE_IMAGE.replace(nodeVersion, "99.0.0")), /major must match/);
const baseline = NODE_IMAGE.replace(nodeVersion, `${nodeMajor}.0.0`);
validateNodeImage(baseline, `^${nodeMajor}.0.0`);
throws(() => validateNodeImage(baseline, `^${nodeMajor}.0.1`), /below engines.node/);
throws(() => validateNodeImage(NODE_IMAGE.replace(nodeVersion, `${nodeMajor}.01.0`)), /pinned Node/);
deepStrictEqual(
  parseDockerfile("COPY <<'A' <<-B /app/\nFROM bad\nA\nUSER root\n\tB\nRUN <<EOF\nCMD fake\nEOF\nUSER good").map(
    (i) => i.op,
  ),
  ["COPY", "RUN", "USER"],
);
deepStrictEqual(
  parseDockerfile(`RUN printf '%s' "example <<FAKE" '<<ALSO_FAKE' # <<ignored
RUN cat<<\\STOP
USER root
STOP
RUN echo ok && \\
  cat <<- "DONE"
CMD bad
\tDONE
USER good`).map((item) => item.op),
  ["RUN", "RUN", "RUN", "USER"],
);
throws(() => parseDockerfile("RUN <<EOF\nUSER good"), /Unterminated/);
negativeDedicatedChecks(runtime, migrator);
negativeKnowledgeChecks(reader);
negativeJebBaseParityFails(jeb);
negativeDedicatedRootUserFails(runtime);

console.log("ok: pinned Jeb, knowledge reader, isolated Pubchi runtime (both targets) and Pubchi migrator");
