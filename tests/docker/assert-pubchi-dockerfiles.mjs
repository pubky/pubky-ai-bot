#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const nodeVersion = readFileSync(join(root, ".nvmrc"), "utf8").trim();
const NODE_IMAGE = `node:${nodeVersion}-bookworm-slim@sha256:c54438ba7af5c051f986abcbd084d07111a0c442343f3c27941806a4dddcb57c`;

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
      i.rest.includes("cp -a packages/pubchi/src src/pubchi") &&
      i.rest.includes("cp -a packages/pubchi-schemas/src src/pubchi-schemas"),
  );
  assert(materialize, `${label}: must materialize package sources into src/ (no build-time symlink reliance)`);
  assertNoCredentialEnv(instructions, label);
  assert(!text.includes("warm-embeddings"), `${label}: must not warm Jeb embeddings`);
  assert(!text.includes("sources.yaml"), `${label}: must not include sources.yaml`);
  assert(!text.includes("JEB_MODEL_CACHE"), `${label}: must not bake Jeb model cache env`);
  assertSkipsOnnxCuda(instructions, label);
  assertBuildAssets(stages[0].instructions, label);
  return externalImages;
}

function assertBuildAssets(instructions, label) {
  const helper = "scripts/copy-build-assets.mjs";
  const copy = instructions.findIndex((i) => i.op === "COPY" && copySources(i).includes(helper));
  const build = instructions.findIndex((i) => i.op === "RUN" && /\bnpm\s+run\s+build(?:\s|$)/.test(i.rest));
  assert(copy >= 0 && copy < build, `${label}: must COPY ${helper} before npm run build`);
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

function expectThrows(fn, msg) {
  let failed = false;
  try {
    fn();
  } catch {
    failed = true;
  }
  assert(failed, msg);
}

function negativeMissingCopyFails() {
  const bad = `
FROM ${NODE_IMAGE} AS build
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
COPY src ./src
FROM ${NODE_IMAGE}
USER jeb
ENTRYPOINT ["node", "dist/main.js"]
CMD ["--role", "pubchi"]
`;
  expectThrows(
    () => assertDedicatedDockerfile(bad, "pubchi", "negative-missing-packages"),
    "negative test: Dockerfile missing packages COPY must be rejected",
  );
}

function negativeWrongRoleFails() {
  const bad = `
FROM ${NODE_IMAGE} AS build
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
COPY packages/bot-kit ./packages/bot-kit
COPY packages/pubchi ./packages/pubchi
COPY packages/pubchi-schemas ./packages/pubchi-schemas
COPY src ./src
RUN cp -a packages/bot-kit/src src/bot-kit && cp -a packages/pubchi/src src/pubchi && cp -a packages/pubchi-schemas/src src/pubchi-schemas
FROM ${NODE_IMAGE}
USER jeb
ENTRYPOINT ["node", "dist/main.js"]
CMD ["--role", "all"]
`;
  expectThrows(
    () => assertDedicatedDockerfile(bad, "pubchi", "negative-wrong-role"),
    "negative test: CMD --role all must be rejected for runtime image",
  );
}

function negativeMissingCudaSkipFails() {
  const bad = `
FROM ${NODE_IMAGE} AS build
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci
COPY packages/bot-kit ./packages/bot-kit
COPY packages/pubchi ./packages/pubchi
COPY packages/pubchi-schemas ./packages/pubchi-schemas
COPY src ./src
RUN cp -a packages/bot-kit/src src/bot-kit && cp -a packages/pubchi/src src/pubchi && cp -a packages/pubchi-schemas/src src/pubchi-schemas
FROM ${NODE_IMAGE}
USER jeb
ENTRYPOINT ["node", "dist/main.js"]
CMD ["--role", "pubchi"]
`;
  expectThrows(
    () => assertDedicatedDockerfile(bad, "pubchi", "negative-missing-cuda-skip"),
    "negative test: Dockerfile missing ONNXRUNTIME_NODE_INSTALL_CUDA=skip must be rejected",
  );

  const wrongStage = bad.replace("USER jeb", "ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip\nUSER jeb");
  expectThrows(
    () => assertDedicatedDockerfile(wrongStage, "pubchi", "negative-wrong-stage-cuda-skip"),
    "negative test: ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip in a later stage must not satisfy build-stage npm ci",
  );
}

function negativeJebBaseParityFails(validJeb) {
  expectThrows(
    () => assertJebDockerfile(validJeb.replace(NODE_IMAGE, "node:latest"), "negative-jeb-latest"),
    "negative test: Jeb Dockerfile with node:latest must be rejected",
  );
  expectThrows(
    () =>
      assertJebDockerfile(validJeb.replace(NODE_IMAGE, `node:${nodeVersion}-bookworm-slim`), "negative-jeb-unpinned"),
    "negative test: Jeb Dockerfile with unpinned node tag must be rejected",
  );
  expectThrows(
    () =>
      assertJebDockerfile(
        validJeb.replace(NODE_IMAGE, `node:${nodeVersion}-bookworm-slim@sha256:${"0".repeat(64)}`),
        "negative-jeb-digest-drift",
      ),
    "negative test: Jeb Dockerfile with mismatched sha256 digest must be rejected",
  );
  expectThrows(
    () =>
      assertJebDockerfile(
        validJeb.replace(`FROM ${NODE_IMAGE} AS build`, "FROM --platform=linux/amd64 node:latest AS build"),
        "negative-jeb-platform-bypass",
      ),
    "negative test: Jeb Dockerfile with --platform flag and unpinned base must be rejected",
  );
  expectThrows(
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
    expectThrows(
      () =>
        assertJebDockerfile(
          validJeb.replace("FROM runtime AS jeb", `FROM runtime AS jeb\nUSER ${rootSpec}`),
          `negative-jeb-root-user-${rootSpec}`,
        ),
      `negative test: Jeb Dockerfile with USER ${rootSpec} in final stage must be rejected`,
    );
    expectThrows(
      () =>
        assertJebDockerfile(
          validJeb.replace("USER jeb", `USER ${rootSpec}`),
          `negative-jeb-runtime-root-user-${rootSpec}`,
        ),
      `negative test: Jeb Dockerfile with USER ${rootSpec} in runtime stage must be rejected`,
    );
  }
  expectThrows(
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
    expectThrows(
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

const jebExternal = assertJebDockerfile(jeb, "Dockerfile");
const runtimeExternal = assertDedicatedDockerfile(runtime, "pubchi", "Dockerfile.pubchi");
const migratorExternal = assertDedicatedDockerfile(migrator, "pubchi-migrate", "Dockerfile.pubchi-migrate");

const uniqueBaseImages = new Set([...jebExternal, ...runtimeExternal, ...migratorExternal]);
assert(
  uniqueBaseImages.size === 1 && uniqueBaseImages.has(NODE_IMAGE),
  `base-image digest parity failed across Dockerfiles: ${[...uniqueBaseImages].join(", ")}`,
);

negativeMissingCopyFails();
negativeWrongRoleFails();
negativeMissingCudaSkipFails();
negativeJebBaseParityFails(jeb);
negativeDedicatedRootUserFails(runtime);

console.log(
  "ok: Dockerfile (base digest parity + CMD --role all), Dockerfile.pubchi (CMD --role pubchi), Dockerfile.pubchi-migrate (CMD --role pubchi-migrate)",
);
