import { Store } from "./db.js";
import type { Config } from "./config.js";
import { assertSigningKeyMatchesBotPk, openTransport } from "./homeserver.js";
import { log } from "./log.js";
import { revokePostTag } from "./publish.js";
import { applyTags, isArtifactTagLabel } from "./reply-tags.js";
import { envSwitchOn } from "./switches.js";
import { parsePostUri } from "./types.js";

export { ARTIFACT_TAG_VOCAB, ARTIFACT_TAG_MEANINGS, REPLY_TAG_VOCABULARY, REPLY_TAG_MEANINGS } from "./reply-tags.js";

function argvAfterRole(argv: string[]): string[] {
  const roleIdx = argv.indexOf("--role");
  return roleIdx >= 0 ? argv.slice(roleIdx + 2) : argv.slice(2);
}

export async function runTagsCli(cfg: Config, argv = process.argv): Promise<{ ok: boolean; lines: string[] }> {
  const [action, postUri, label, flag, handle, ...extra] = argvAfterRole(argv);
  const by = handle?.trim() ?? "";
  if (action !== "list") {
    if (action !== "apply" && action !== "revoke") {
      return { ok: false, lines: ["usage: --role tags apply|list|revoke"] };
    }
    if (!postUri || !label || flag !== "--by" || !by || by.startsWith("-") || extra.length) {
      const hint = action === "revoke" ? " (apply first if no approval row)" : "";
      return { ok: false, lines: [`usage: --role tags ${action} <postUri> <label> --by <handle>${hint}`] };
    }
    parsePostUri(postUri);
    if (action === "revoke" && !isArtifactTagLabel(label)) throw new Error("invalid tag label");
  }
  const signer = action === "revoke" ? assertSigningKeyMatchesBotPk(cfg.secretKeyHex, cfg.botPk) : undefined;
  const store = new Store(cfg.databaseUrl, signer);
  try {
    await store.migrate();
    if (action === "list") {
      const lines: string[] = [];
      const rows = await store.listArtifactTags();
      for (const row of rows) {
        lines.push(`${row.status}\t${row.post_uri}\t${row.label}`);
        log.info({ uri: row.post_uri, label: row.label }, "artifact tag");
      }
      lines.push(`count=${rows.length}`);
      return { ok: true, lines };
    }
    if (signer) {
      await store.assertPublisherIdentity(signer);
      const transport = await openTransport({
        secretKeyHex: cfg.secretKeyHex,
        homeserverPk: cfg.homeserverPk,
        signupToken: cfg.signupToken,
        testnet: cfg.testnet,
        nexusUrl: cfg.nexusUrl,
        writerEpoch: cfg.writerEpoch,
        expectedBotPk: signer,
      });
      await revokePostTag(store, transport, { postUri, label, approvedBy: by });
      return { ok: true, lines: ["revoked"] };
    }
    const { inserted } = await applyTags(
      { targetUri: postUri, labels: [label], mode: "artifact", approvedBy: by },
      { store, cfg, envSwitchOn },
    );
    log.info({ uri: postUri, label }, "artifact tag queued");
    return { ok: true, lines: [inserted ? "queued" : "already queued or published"] };
  } finally {
    await store.close();
  }
}
