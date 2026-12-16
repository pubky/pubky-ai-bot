import pino from "pino";
import { expect, it } from "vitest";
import { redactPaths } from "./log.js";

it("removes root and nested Knowledge credentials from structured logs", () => {
  let output = "";
  const logger = pino(
    { redact: { paths: [...redactPaths], remove: true } },
    {
      write(line: string) {
        output += line;
      },
    },
  );
  const token = "synthetic-knowledge-value-for-a-test";
  logger.info(
    {
      PUBCHI_KNOWLEDGE_TOKEN: token,
      knowledgeToken: token,
      env: { PUBCHI_KNOWLEDGE_TOKEN: token },
      cfg: { knowledgeToken: token },
    },
    "test",
  );
  expect(JSON.parse(output).msg).toBe("test");
  expect(output.includes(token)).toBe(false);
});
