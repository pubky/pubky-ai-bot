import pino from "pino";
import { expect, it } from "vitest";
import { redactPaths } from "./log.js";

function logRecord(record: Record<string, unknown>) {
  let output = "";
  const logger = pino(
    { redact: { paths: [...redactPaths], remove: true } },
    {
      write(line: string) {
        output += line;
      },
    },
  );
  logger.info(record, "test");
  expect(JSON.parse(output).msg).toBe("test");
  return output;
}

const token = "synthetic-credential-for-a-test";

it("removes root and nested Knowledge credentials from structured logs", () => {
  const output = logRecord({
    PUBCHI_KNOWLEDGE_TOKEN: token,
    knowledgeToken: token,
    env: { PUBCHI_KNOWLEDGE_TOKEN: token },
    cfg: { knowledgeToken: token },
  });
  expect(output).not.toContain(token);
});

it.each(redactPaths)("removes the configured field %s without removing sibling fields", (path) => {
  const [parent, field] = path.split(".");
  const key = parent === "*" ? "request" : parent;
  const record = field ? { [key]: { [field]: token, safe: true } } : { [key]: token, safe: true };
  const output = logRecord(record);
  expect(output).not.toContain(token);
  expect(JSON.parse(output)).toMatchObject(field ? { [key]: { safe: true } } : { safe: true });
});
