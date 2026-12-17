#!/usr/bin/env node
import { throws } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const nodeMajor = readFileSync(join(root, ".nvmrc"), "utf8").trim();
const nodeRange = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).engines.node;

const PINNED_DIGEST_RE = /@sha256:[0-9a-f]{64}$/;

const REQUIRED_COPY_SOURCES = [
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.build.json",
  "packages/bot-kit",
  "packages/pubchi",
  "packages/pubchi-schemas",
  "src",
];

const FORBIDDEN_COPY_SOURCES = [
  "sources.yaml",
  "packages/jeb",
  "scripts/warm-embeddings.ts",
  "scripts/killswitch-drill.ts",
  ".cache/jeb-models",
  ".env",
];

function parseDockerfile(text) {
  const lines = [];
  let buf = "";
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.replace(/^\s+/, "");
    if (!trimmed || trimmed.startsWith("#")) continue;
    buf = buf ? `${buf} ${trimmed.replace(/\\$/, "").trim()}` : trimmed.replace(/\\$/, "").trim();
    if (raw.trimEnd().endsWith("\\")) continue;
    lines.push(buf);
    buf = "";
  }
  if (buf) lines.push(buf);

  const instructions = [];
  for (const line of lines) {
    const m = line.match(/^(FROM|COPY|RUN|USER|ENTRYPOINT|CMD|ENV|WORKDIR|EXPOSE|ARG|LABEL)\s+([\s\S]*)$/i);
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
function validateNodeImage(image) {
  const match = /^node:(\d+)\.(\d+)\.(\d+)-bookworm-slim@sha256:[0-9a-f]{64}$/.exec(image);
  assert(match, `Expected a pinned Node Bookworm slim image, got ${image}`);
  const [, major, minor, patch] = match;
  assert(major === nodeMajor, `Node major must match .nvmrc (${nodeMajor})`);
  const minimum = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(nodeRange);
  assert(minimum && minimum[1] === major, `Node major must match engines.node (${nodeRange})`);
  assert(
    Number(minor) > Number(minimum[2]) || (Number(minor) === Number(minimum[2]) && Number(patch) >= Number(minimum[3])),
    `Node version is below engines.node (${nodeRange})`,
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
  if (!trimmed) return false;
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
    if (stage.from.alias === "runtime" || stage.from.alias === "pubchi") {
      assertSchemaRuntime(stage, `${label} (${stage.from.alias})`);
    }
    const inherited = stageUser.get(stage.from.image.toLowerCase()) ?? null;
    const explicit = lastOf(stage.instructions, "USER")?.rest ?? null;
    const effective = explicit ?? inherited;
    if (stage.from.alias) stageUser.set(stage.from.alias, effective);
  }

  const runtimeUser = stageUser.get("runtime");
  assert(isNonRootUser(runtimeUser), `${label}: runtime USER must be nonroot, got ${JSON.stringify(runtimeUser)}`);
  if (stageUser.has("pubchi")) {
    const pubchiUser = stageUser.get("pubchi");
    assert(isNonRootUser(pubchiUser), `${label}: pubchi stage USER must be nonroot, got ${JSON.stringify(pubchiUser)}`);
  }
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
  assertBuildAssets(stages[0].instructions, label);
  return externalImages;
}

function assertDedicatedDockerfile(text, expectedRole, label) {
  const instructions = parseDockerfile(text);
  const stages = splitStages(instructions);
  assert(stages.length >= 2, `${label}: expected build + final FROM`);
  const externalImages = assertPinnedExternalFroms(stages, label, { allowInternalStageRefs: false });
  const finalStage = stages[stages.length - 1];
  const user = lastOf(finalStage.instructions, "USER");
  assert(isNonRootUser(user?.rest), `${label}: final USER must be nonroot, got ${JSON.stringify(user?.rest ?? null)}`);
  const entry = lastOf(finalStage.instructions, "ENTRYPOINT");
  assert(entry?.json?.join(" ") === "node dist/main.js", `${label}: ENTRYPOINT must be exec-form node dist/main.js`);
  const cmd = lastOf(finalStage.instructions, "CMD");
  assert(
    cmd?.json?.length === 2 && cmd.json[0] === "--role" && cmd.json[1] === expectedRole,
    `${label}: CMD must be ["--role", "${expectedRole}"], got ${JSON.stringify(cmd?.json ?? cmd?.rest)}`,
  );
  const copies = instructions.filter((i) => i.op === "COPY");
  const sources = copies.flatMap(copySources);
  for (const need of REQUIRED_COPY_SOURCES) {
    assert(
      sources.some((s) => s === need || s.split(" ").includes(need)),
      `${label}: missing COPY ${need} (parsed COPY sources: ${sources.join(", ")})`,
    );
  }
  for (const bad of FORBIDDEN_COPY_SOURCES) {
    assert(
      !sources.some((s) => s === bad || s.endsWith(`/${bad}`) || s.includes(bad)),
      `${label}: must not COPY ${bad}`,
    );
  }
  const materialize = instructions.some(
    (i) =>
      i.op === "RUN" &&
      i.rest.includes("cp -a packages/bot-kit/src src/bot-kit") &&
      i.rest.includes("cp -a packages/pubchi/src src/pubchi"),
  );
  assert(materialize, `${label}: must materialize bot-kit and pubchi sources into src/`);
  assertSchemaRuntime(finalStage, label);
  assertNoCredentialEnv(instructions, label);
  assert(!text.includes("warm-embeddings"), `${label}: must not warm Jeb embeddings`);
  assert(!text.includes("sources.yaml"), `${label}: must not include sources.yaml`);
  assert(!text.includes("JEB_MODEL_CACHE"), `${label}: must not bake Jeb model cache env`);
  assertSkipsOnnxCuda(instructions, label);
  assertBuildAssets(stages[0].instructions, label);
  return externalImages;
}

function assertBuildAssets(instructions, label) {
  const manifest = "packages/pubchi-schemas/package.json";
  const ci = instructions.findIndex((i) => i.op === "RUN" && /\bnpm\s+ci\b/.test(i.rest));
  const workspace = instructions.findIndex((i) => i.op === "COPY" && i.rest === `${manifest} ./${manifest}`);
  assert(workspace >= 0 && workspace < ci, `${label}: must COPY ${manifest} before npm ci`);
  assert(!instructions.some((i) => i.rest.includes("src/pubchi-schemas")), `${label}: obsolete src/pubchi-schemas`);

  const helper = "scripts/copy-build-assets.mjs";
  const copy = instructions.findIndex((i) => {
    if (i.op !== "COPY" || !copySources(i).includes(helper)) return false;
    const destination = i.rest.split(/\s+/).at(-1).replace(/^\.\//, "");
    return destination === helper || destination === "scripts/";
  });
  const build = instructions.findIndex((i) => i.op === "RUN" && /\bnpm\s+run\s+build(?:\s|$)/.test(i.rest));
  assert(copy >= 0 && copy < build, `${label}: must COPY ${helper} before npm run build`);
  const schemas = instructions.findIndex(
    (i) => i.op === "COPY" && copySources(i).some((s) => s === "packages" || s === "packages/pubchi-schemas"),
  );
  assert(ci < schemas && schemas < build, `${label}: must COPY schema sources between npm ci and npm run build`);
}

function assertSchemaRuntime(stage, label) {
  // npm links the package in node_modules back to its original location under /app.
  for (const path of ["node_modules", "packages/pubchi-schemas/package.json", "packages/pubchi-schemas/dist"]) {
    const copied = stage.instructions.some(
      (i) =>
        i.op === "COPY" && i.rest.split(/\s+/).includes("--from=build") && i.rest.endsWith(` /app/${path} ./${path}`),
    );
    assert(copied, `${label}: must COPY ${path} from build to its runtime location`);
  }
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
function negativeDedicatedChecks(validRuntime) {
  const check = (text, pattern) => throws(() => assertDedicatedDockerfile(text, "pubchi", "negative"), pattern);
  check(validRuntime.replace("COPY packages/bot-kit ./packages/bot-kit", ""), /missing COPY packages\/bot-kit/);
  check(validRuntime.replace('CMD ["--role", "pubchi"]', 'CMD ["--role", "all"]'), /CMD must be/);

  const missingSkip = validRuntime.replace("ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci", "npm ci");
  const cudaDiagnostic = /RUN npm ci must set ONNXRUNTIME_NODE_INSTALL_CUDA=skip/;
  check(missingSkip, cudaDiagnostic);
  check(missingSkip.replace("USER jeb", "ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip\nUSER jeb"), cudaDiagnostic);

  const copy = "COPY scripts/copy-build-assets.mjs ./scripts/copy-build-assets.mjs";
  const missingHelper = validRuntime.replace(copy, "");
  const assetDiagnostic = /must COPY scripts\/copy-build-assets\.mjs before npm run build/;
  check(missingHelper, assetDiagnostic);
  check(validRuntime.replace(copy, "COPY scripts/copy-build-assets.mjs ./wrong.mjs"), assetDiagnostic);
  check(missingHelper.replace("\n\nFROM ", "\n" + copy + "\n\nFROM "), assetDiagnostic);

  const manifest = "COPY packages/pubchi-schemas/package.json ./packages/pubchi-schemas/package.json";
  const lateManifest = validRuntime.replace(manifest, "").replace("npm ci", `npm ci\n${manifest}`);
  check(lateManifest, /package\.json before npm ci/);
  const sources = "COPY packages/pubchi-schemas ./packages/pubchi-schemas";
  check(validRuntime.replace(sources, "").replace(manifest, `${manifest}\n${sources}`), /COPY schema sources between/);
  check(
    validRuntime.replace(sources, `${sources}\nRUN cp -a packages/pubchi-schemas/src src/pubchi-schemas`),
    /obsolete/,
  );
  check(validRuntime.replace("./packages/pubchi-schemas/dist", "./wrong"), /dist from build/);
  check(
    validRuntime.replace("/app/packages/pubchi-schemas/package.json", "/app/package.json"),
    /package\.json from build/,
  );
}

function negativeJebBaseParityFails(validJeb) {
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
        validJeb.replace(`FROM ${NODE_IMAGE} AS build`, "FROM --platform=linux/amd64 node:latest AS build"),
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
  for (const rootSpec of ["0:0", "0:1000", "root:root", "root:1000", "0:jeb", "00:1000", ":1000"]) {
    throws(
      () =>
        assertDedicatedDockerfile(
          validRuntime.replace("USER jeb", `USER ${rootSpec}`),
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

const NODE_IMAGE = splitStages(parseDockerfile(jeb))[0]?.from.image;
const nodeVersion = validateNodeImage(NODE_IMAGE);
const jebExternal = assertJebDockerfile(jeb, "Dockerfile");
const runtimeExternal = assertDedicatedDockerfile(runtime, "pubchi", "Dockerfile.pubchi");
const migratorExternal = assertDedicatedDockerfile(migrator, "pubchi-migrate", "Dockerfile.pubchi-migrate");

const uniqueBaseImages = new Set([...jebExternal, ...runtimeExternal, ...migratorExternal]);
assert(
  uniqueBaseImages.size === 1 && uniqueBaseImages.has(NODE_IMAGE),
  `base-image digest parity failed across Dockerfiles: ${[...uniqueBaseImages].join(", ")}`,
);

throws(() => validateNodeImage(NODE_IMAGE.replace("-bookworm-slim", "-alpine")), /pinned Node/);
throws(() => validateNodeImage(NODE_IMAGE.replace("node:", "other/node:")), /pinned Node/);
throws(() => validateNodeImage(NODE_IMAGE.replace(nodeVersion, "99.0.0")), /major must match/);
throws(() => validateNodeImage(NODE_IMAGE.replace(nodeVersion, `${nodeMajor}.0.0`)), /below engines.node/);
negativeDedicatedChecks(runtime);
negativeJebBaseParityFails(jeb);
negativeDedicatedRootUserFails(runtime);

console.log(
  "ok: Dockerfile (base digest parity + CMD --role all), Dockerfile.pubchi (CMD --role pubchi), Dockerfile.pubchi-migrate (CMD --role pubchi-migrate)",
);
