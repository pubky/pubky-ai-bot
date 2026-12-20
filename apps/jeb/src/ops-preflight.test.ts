import { execFile } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const SCRIPT = fileURLToPath(new URL("../../../scripts/ops/preflight-handoff.sh", import.meta.url));

type MockResponse = { status: number; body: unknown };

async function startMockHealthServer(getResponse: (path: string) => MockResponse): Promise<{
  server: Server;
  url: string;
}> {
  const server = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    const reply = getResponse(pathname);
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
}

async function runPreflight(
  env: Record<string, string | undefined>,
  args: string[] = [],
): Promise<{
  code: number;
  stdout: string;
  stderr: string;
}> {
  const cleanEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  try {
    const { stdout, stderr } = await execFileAsync("bash", [SCRIPT, ...args], {
      env: cleanEnv,
      timeout: 15_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

describe("scripts/ops/preflight-handoff.sh Jeb healthz, role identity, #53 readiness, and secret gates", () => {
  let server: Server;
  let baseUrl: string;
  let responses: Record<string, MockResponse>;
  let tmpDir: string;

  const jebNames = [
    "DATABASE_URL",
    "PUBKY_BOT_SECRET_KEY_HEX",
    "JEB_BOT_PK",
    "JEB_MODEL_API_KEY",
    "JEB_MODEL",
    "JEB_MODEL_BASE_URL",
    "JEB_HOMESERVER",
    "JEB_NEXUS_URL",
    "JEB_SCOUT_URL",
    "JEB_PORT",
  ];
  const knowledgeNames = ["DATABASE_URL", "JEB_KNOWLEDGE_PRIVATE_HOST", "PUBCHI_KNOWLEDGE_TOKEN"];

  const healthyDefaults = (): Record<string, MockResponse> => ({
    "/ingest/healthz": { status: 200, body: { ok: true, role: "ingest", lastPollAgeMs: 1200 } },
    "/reason/healthz": { status: 200, body: { ok: true, role: "reason", lastPollAgeMs: 5 } },
    "/publish/healthz": {
      status: 200,
      body: {
        ok: true,
        role: "publish",
        lastPollAgeMs: 5,
        publisher_auth: "ok",
        writer_epoch: "confirmed",
        held_publishes: 0,
      },
    },
    "/pubchi/healthz": {
      status: 200,
      body: {
        ok: true,
        config: true,
        database: true,
        migrations: true,
        role: "pubchi",
        mode: "runtime",
        model_routing: { primary: "kimi-k3.1-pro", fallback: "kimi-k3" },
      },
    },
  });

  beforeAll(async () => {
    responses = healthyDefaults();
    const started = await startMockHealthServer((pathname) => responses[pathname] ?? { status: 404, body: {} });
    server = started.server;
    baseUrl = started.url;
    tmpDir = mkdtempSync(join(tmpdir(), "preflight-test-"));
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each(["", "0", "5e4", " 50000", "+50000", "9007199254740992"])(
    "rejects invalid ingest age limit %j",
    async (value) => {
      const result = await runPreflight({ JEB_MAX_POLL_AGE_MS: value });
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("JEB_MAX_POLL_AGE_MS");
    },
  );

  it("passes when all three Jeb roles, publisher_auth:ok, writer_epoch:confirmed, and held_publishes=0 are healthy", async () => {
    responses = healthyDefaults();
    const res = await runPreflight({
      JEB_HEALTHZ_URL: `${baseUrl}/ingest/healthz`,
      JEB_REASON_HEALTHZ_URL: `${baseUrl}/reason/healthz`,
      JEB_PUBLISH_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
      PUBCHI_HEALTHZ_URL: `${baseUrl}/pubchi/healthz`,
    });
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("PASS  jeb ingest role:ingest");
    expect(res.stdout).toContain("PASS  jeb reason role:reason");
    expect(res.stdout).toContain("PASS  jeb publish role:publish");
    expect(res.stdout).toContain("PASS  jeb publish publisher_auth:ok");
    expect(res.stdout).toContain("PASS  jeb publish writer_epoch:confirmed");
    expect(res.stdout).toContain("PASS  jeb publish held_publishes=0");
    expect(res.stdout).not.toContain("FAIL ");
  });

  it("rejects one mocked publisher URL supplied for all three Jeb roles", async () => {
    responses = healthyDefaults();
    const res = await runPreflight({
      JEB_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
      JEB_REASON_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
      JEB_PUBLISH_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
    });
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("FAIL  jeb ingest role (mismatch_or_missing)");
    expect(res.stdout).toContain("FAIL  jeb reason role (mismatch_or_missing)");
    expect(res.stdout).toContain("PASS  jeb publish role:publish");
  });

  it("fails on unconfirmed writer_epoch or unknown/nonzero held_publishes", async () => {
    responses = {
      ...healthyDefaults(),
      "/publish/healthz": {
        status: 200,
        body: {
          ok: true,
          role: "publish",
          lastPollAgeMs: 5,
          publisher_auth: "ok",
          writer_epoch: "checking",
          held_publishes: 2,
        },
      },
    };
    const checkingAndHeld = await runPreflight({
      JEB_HEALTHZ_URL: `${baseUrl}/ingest/healthz`,
      JEB_REASON_HEALTHZ_URL: `${baseUrl}/reason/healthz`,
      JEB_PUBLISH_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
    });
    expect(checkingAndHeld.code).toBe(1);
    expect(checkingAndHeld.stdout).toContain("FAIL  jeb publish writer_epoch (checking)");
    expect(checkingAndHeld.stdout).toContain("FAIL  jeb publish held_publishes=2 (nonzero_holds)");

    responses = {
      ...healthyDefaults(),
      "/publish/healthz": {
        status: 200,
        body: {
          ok: true,
          role: "publish",
          lastPollAgeMs: 5,
          publisher_auth: "ok",
          writer_epoch: "paused",
          held_publishes: null,
        },
      },
    };
    const pausedAndUnknown = await runPreflight({
      JEB_HEALTHZ_URL: `${baseUrl}/ingest/healthz`,
      JEB_REASON_HEALTHZ_URL: `${baseUrl}/reason/healthz`,
      JEB_PUBLISH_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
    });
    expect(pausedAndUnknown.code).toBe(1);
    expect(pausedAndUnknown.stdout).toContain("FAIL  jeb publish writer_epoch (paused)");
    expect(pausedAndUnknown.stdout).toContain("FAIL  jeb publish held_publishes (unknown_or_missing)");
  });

  it("fails without silent skip when any Jeb healthz URL is unset", async () => {
    responses = healthyDefaults();
    const missingBoth = await runPreflight({
      JEB_HEALTHZ_URL: `${baseUrl}/ingest/healthz`,
    });
    expect(missingBoth.code).toBe(1);
    expect(missingBoth.stdout).toContain("FAIL  jeb reason /healthz (JEB_REASON_HEALTHZ_URL unset)");
    expect(missingBoth.stdout).toContain("FAIL  jeb publish /healthz (JEB_PUBLISH_HEALTHZ_URL unset)");

    const missingIngest = await runPreflight({
      JEB_REASON_HEALTHZ_URL: `${baseUrl}/reason/healthz`,
      JEB_PUBLISH_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
    });
    expect(missingIngest.code).toBe(1);
    expect(missingIngest.stdout).toContain("FAIL  jeb ingest /healthz (JEB_HEALTHZ_URL unset)");
  });

  it.each(["paused", "checking"])("fails preflight while initial publisher sign-in is %s", async (auth) => {
    responses = healthyDefaults();
    Object.assign(responses["/publish/healthz"].body as object, { publisher_auth: auth });
    const result = await runPreflight({
      JEB_HEALTHZ_URL: `${baseUrl}/ingest/healthz`,
      JEB_REASON_HEALTHZ_URL: `${baseUrl}/reason/healthz`,
      JEB_PUBLISH_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
    });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain(`FAIL  jeb publish publisher_auth (${auth})`);
  });

  it("fails when publisher_auth is failed or missing on publish /healthz", async () => {
    responses = {
      ...healthyDefaults(),
      "/publish/healthz": {
        status: 200,
        body: {
          ok: true,
          role: "publish",
          lastPollAgeMs: 5,
          publisher_auth: "failed",
          writer_epoch: "confirmed",
          held_publishes: 0,
        },
      },
    };
    const failedAuth = await runPreflight({
      JEB_HEALTHZ_URL: `${baseUrl}/ingest/healthz`,
      JEB_REASON_HEALTHZ_URL: `${baseUrl}/reason/healthz`,
      JEB_PUBLISH_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
    });
    expect(failedAuth.code).toBe(1);
    expect(failedAuth.stdout).toContain("FAIL  jeb publish publisher_auth (failed)");

    responses = {
      ...healthyDefaults(),
      "/publish/healthz": {
        status: 200,
        body: { ok: true, role: "publish", lastPollAgeMs: 5, writer_epoch: "confirmed", held_publishes: 0 },
      },
    };
    const missingAuth = await runPreflight({
      JEB_HEALTHZ_URL: `${baseUrl}/ingest/healthz`,
      JEB_REASON_HEALTHZ_URL: `${baseUrl}/reason/healthz`,
      JEB_PUBLISH_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
    });
    expect(missingAuth.code).toBe(1);
    expect(missingAuth.stdout).toContain("FAIL  jeb publish publisher_auth (missing_or_invalid)");
  });

  it("never passes with no Jeb health URLs even when another section passes", async () => {
    const cleanNamesFile = join(tmpDir, "jeb-env-clean.txt");
    writeFileSync(cleanNamesFile, [...jebNames, "ADMIN_TOKEN"].join("\n") + "\n");
    const res = await runPreflight({ JEB_ENV_NAMES_FILE: cleanNamesFile });
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("FAIL  jeb ingest /healthz (JEB_HEALTHZ_URL unset)");
    expect(res.stdout).toContain("FAIL  jeb reason /healthz (JEB_REASON_HEALTHZ_URL unset)");
    expect(res.stdout).toContain("FAIL  jeb publish /healthz (JEB_PUBLISH_HEALTHZ_URL unset)");
  });

  it("rejects non-boolean string 'true' values on Pubchi /healthz flags", async () => {
    responses = {
      ...healthyDefaults(),
      "/pubchi/healthz": {
        status: 200,
        body: {
          ok: "true",
          config: true,
          database: "true",
          migrations: true,
          role: "pubchi",
          mode: "runtime",
          model_routing: { primary: "kimi-k3.1-pro", fallback: "kimi-k3" },
        },
      },
    };
    const res = await runPreflight({
      JEB_HEALTHZ_URL: `${baseUrl}/ingest/healthz`,
      JEB_REASON_HEALTHZ_URL: `${baseUrl}/reason/healthz`,
      JEB_PUBLISH_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
      PUBCHI_HEALTHZ_URL: `${baseUrl}/pubchi/healthz`,
    });
    expect(res.code).toBe(1);
    expect(res.stdout).toContain("FAIL  pubchi ok (not_true)");
    expect(res.stdout).toContain("FAIL  pubchi database (not_true)");
  });

  it.each(["JEB_GITHUB_TOKEN", "PUBCHI_KNOWLEDGE_TOKEN"])("rejects %s in Jeb runtime env names", async (name) => {
    responses = healthyDefaults();
    const namesFile = join(tmpDir, "jeb-env.txt");
    writeFileSync(namesFile, [...jebNames, "ADMIN_TOKEN", name].join("\n") + "\n");
    const res = await runPreflight({
      JEB_HEALTHZ_URL: `${baseUrl}/ingest/healthz`,
      JEB_REASON_HEALTHZ_URL: `${baseUrl}/reason/healthz`,
      JEB_PUBLISH_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
      JEB_ENV_NAMES_FILE: namesFile,
    });
    expect(res.code).toBe(1);
    expect(res.stdout).toContain(`FAIL  jeb must not set ${name}`);
  });

  it("accepts separate Jeb and knowledge inventories with default bind address and port", async () => {
    responses = healthyDefaults();
    const jeb = join(tmpDir, "jeb-joint-env.txt");
    const knowledge = join(tmpDir, "knowledge-env.txt");
    writeFileSync(jeb, [...jebNames, "ADMIN_TOKEN"].join("\n") + "\n");
    writeFileSync(knowledge, knowledgeNames.join("\n") + "\n");
    const result = await runPreflight({
      JEB_HEALTHZ_URL: `${baseUrl}/ingest/healthz`,
      JEB_REASON_HEALTHZ_URL: `${baseUrl}/reason/healthz`,
      JEB_PUBLISH_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
      JEB_ENV_NAMES_FILE: jeb,
      KNOWLEDGE_ENV_NAMES_FILE: knowledge,
    });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("PASS  jeb does not set PUBCHI_KNOWLEDGE_TOKEN");
    expect(result.stdout).toContain("PASS  knowledge has PUBCHI_KNOWLEDGE_TOKEN");
  });

  it("checks all required knowledge names and rejects Jeb secrets", async () => {
    responses = healthyDefaults();
    const knowledge = join(tmpDir, "knowledge-invalid-env.txt");
    writeFileSync(knowledge, "JEB_KNOWLEDGE_BIND\nJEB_KNOWLEDGE_PORT\nPUBKY_BOT_SECRET_KEY_HEX\nJEB_MODEL_API_KEY\n");
    const result = await runPreflight({
      JEB_HEALTHZ_URL: `${baseUrl}/ingest/healthz`,
      JEB_REASON_HEALTHZ_URL: `${baseUrl}/reason/healthz`,
      JEB_PUBLISH_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
      KNOWLEDGE_ENV_NAMES_FILE: knowledge,
    });
    expect(result.code).toBe(1);
    for (const name of knowledgeNames) expect(result.stdout).toContain(`FAIL  knowledge missing ${name}`);
    expect(result.stdout).toContain("FAIL  knowledge must not set PUBKY_BOT_SECRET_KEY_HEX");
    expect(result.stdout).toContain("FAIL  knowledge must not set JEB_MODEL_API_KEY");
  });

  it("--db-only requires explicit database inputs and rejects unknown flags", async () => {
    const unknown = await runPreflight({}, ["--bogus"]);
    expect(unknown.code).toBe(2);
    const noInputs = await runPreflight({}, ["--db-only"]);
    expect(noInputs.code).toBe(2);
  });

  it.each(["JEB_DATABASE_URL", "JEB_DB_URL_INGEST", "JEB_DB_URL_REASON", "JEB_DB_URL_PUBLISH"])(
    "fails before any checks when split Jeb lacks a usable %s",
    async (name) => {
      const url = "postgres://login:private-password@example.invalid/staging";
      for (const value of [undefined, "", "   "]) {
        const result = await runPreflight(
          {
            JEB_DATABASE_URL: url,
            JEB_DB_URL_INGEST: url,
            JEB_DB_URL_REASON: url,
            JEB_DB_URL_PUBLISH: url,
            [name]: value,
          },
          ["--db-only"],
        );
        expect(result.code).toBe(2);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain(name);
        expect(result.stderr).not.toContain("private-password");
      }
    },
  );

  it("fails if a requested database check cannot run without psql", async () => {
    const bin = mkdtempSync(join(tmpDir, "bin-"));
    for (const tool of ["bash", "mktemp", "chmod", "rm", "dirname", "find", "sed", "grep", "sort", "tail"]) {
      const { stdout } = await execFileAsync("bash", ["-c", `type -P ${tool}`]);
      symlinkSync(stdout.trim(), join(bin, tool));
    }
    for (const tool of ["curl", "jq"]) writeFileSync(join(bin, tool), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const result = await runPreflight(
      {
        PATH: bin,
        JEB_DATABASE_URL: "postgres://example.invalid/staging",
      },
      ["--db-only", "--jeb-only"],
    );
    expect(result.code).not.toBe(0);
    expect(result.stdout + result.stderr).toContain("psql");
  });

  it.each([
    "PUBCHI_HEALTHZ_URL",
    "PUBCHI_EXPECTED_PRIMARY",
    "PUBCHI_EXPECTED_FALLBACK",
    "PUBCHI_RUNTIME_DATABASE_URL",
    "PUBCHI_MIGRATOR_DATABASE_URL",
    "PUBCHI_ENV_NAMES_FILE",
    "PUBCHI_MIGRATOR_ENV_NAMES_FILE",
    "KNOWLEDGE_ENV_NAMES_FILE",
    "KNOWLEDGE_PROBE_URL",
    "KNOWLEDGE_PRIVATE_HOST",
    "PUBCHI_KNOWLEDGE_TOKEN",
  ])("rejects --jeb-only with %s before running checks or exposing its value", async (name) => {
    const result = await runPreflight(
      {
        JEB_DATABASE_URL: "postgres://example.invalid/staging",
        [name]: "private-probe-setting",
      },
      ["--jeb-only"],
    );
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("cannot be combined");
    expect(result.stderr).not.toContain("private-probe-setting");
  });

  it("checks standalone Jeb without requiring disabled admin or knowledge credentials", async () => {
    responses = healthyDefaults();
    const bin = mkdtempSync(join(tmpDir, "bin-"));
    const head = Math.max(
      ...readdirSync(new URL("./infrastructure/database/migrations/", import.meta.url))
        .filter((name) => /^\d+_.*\.sql$/.test(name))
        .map((name) => Number.parseInt(name, 10)),
    );
    // Exercise all readiness gates without requiring a superuser test connection to pass as a service user.
    writeFileSync(
      join(bin, "psql"),
      `#!/bin/sh
case "$*" in
  *server_version_num*) echo 16 ;;
  *extversion*) echo 1.0 ;;
  *public.migrations*) echo ${head} ;;
  *rolsuper*) echo f ;;
  *has_table_privilege*) echo t ;;
  *count*) echo 0 ;;
  *) exit 1 ;;
esac
`,
      { mode: 0o700 },
    );
    const inventory = join(tmpDir, "standalone-names");
    const names = [...jebNames, "JEB_WRITER_EPOCH"];
    writeFileSync(inventory, names.join("\n") + "\n");
    const env = {
      PATH: `${bin}:${process.env.PATH}`,
      JEB_ENV_NAMES_FILE: inventory,
      JEB_HEALTHZ_URL: `${baseUrl}/ingest/healthz`,
      JEB_REASON_HEALTHZ_URL: `${baseUrl}/reason/healthz`,
      JEB_PUBLISH_HEALTHZ_URL: `${baseUrl}/publish/healthz`,
      JEB_DATABASE_URL: "postgres://example.invalid/staging",
    };
    const standalone = await runPreflight(env, ["--jeb-only"]);
    expect(standalone.code, standalone.stdout + standalone.stderr).toBe(0);
    expect(standalone.stdout).toContain("PASS  jeb migrations head");
    const joint = await runPreflight(env);
    expect(joint.code).toBe(1);
    expect(joint.stdout).toContain("FAIL  jeb missing ADMIN_TOKEN");
    const missing = await runPreflight({ ...env, JEB_DATABASE_URL: undefined }, ["--jeb-only"]);
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain("JEB_DATABASE_URL");
    writeFileSync(inventory, names.filter((name) => name !== "JEB_WRITER_EPOCH").join("\n"));
    expect((await runPreflight(env, ["--jeb-only"])).stdout).toContain("FAIL  jeb missing JEB_WRITER_EPOCH");
    writeFileSync(inventory, names.concat("JEB_DB_URL_INGEST", "JEB_DATABASE_URL").join("\n") + "\n");
    const mixed = await runPreflight(env, ["--jeb-only"]);
    expect(mixed.stdout).toContain("FAIL  jeb must not set JEB_DB_URL_INGEST");
    expect(mixed.stdout).toContain("FAIL  jeb must not set JEB_DATABASE_URL");
    writeFileSync(inventory, names.concat("GITHUB_TOKEN").join("\n") + "\n");
    const unsafe = await runPreflight(env, ["--jeb-only"]);
    expect(unsafe.code).toBe(1);
    expect(unsafe.stdout).toContain("FAIL  jeb must not set GITHUB_TOKEN");
  });
});
