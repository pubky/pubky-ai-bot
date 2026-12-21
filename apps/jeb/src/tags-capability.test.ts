import { describe, expect, it, vi } from "vitest";
import { applyTags } from "./reply-tags.js";
import type { Transport } from "./homeserver.js";

const BOT_PK = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SELF_URI = `pubky://${BOT_PK}/pub/pubky.app/posts/0000000000001`;
const FOREIGN_URI = "pubky://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/pub/pubky.app/posts/0000000000001";

class FakeTagStore {
  queued: Array<{ postUri: string; label: string; approvedBy: string }> = [];
  answered = new Set<string>();
  async botRepliedTo(postUri: string): Promise<boolean> {
    return this.answered.has(postUri);
  }
  async insertArtifactTag(row: { postUri: string; label: string; approvedBy: string }): Promise<boolean> {
    if (this.queued.some((q) => q.postUri === row.postUri && q.label === row.label)) return false;
    this.queued.push(row);
    return true;
  }
}

describe("applyTags capability gates", () => {
  it("artifact mode without approvedBy is refused", async () => {
    const store = new FakeTagStore();
    await expect(
      applyTags({ targetUri: FOREIGN_URI, labels: ["debate"], mode: "artifact" }, { store }),
    ).rejects.toThrow(/approvedBy is required/);
    expect(store.queued).toHaveLength(0);
  });

  it("artifact mode with empty approvedBy is refused", async () => {
    const store = new FakeTagStore();
    await expect(
      applyTags({ targetUri: FOREIGN_URI, labels: ["debate"], mode: "artifact", approvedBy: "   " }, { store }),
    ).rejects.toThrow(/approvedBy is required/);
    expect(store.queued).toHaveLength(0);
  });

  it("style-invalid label is refused", async () => {
    const store = new FakeTagStore();
    await expect(
      applyTags({ targetUri: FOREIGN_URI, labels: ["Hello"], mode: "artifact", approvedBy: "op" }, { store }),
    ).rejects.toThrow(/invalid tag label/);
    expect(store.queued).toHaveLength(0);
  });

  it("denylisted person label is refused (artifact)", async () => {
    const store = new FakeTagStore();
    await expect(
      applyTags({ targetUri: FOREIGN_URI, labels: ["john-carvalho"], mode: "artifact", approvedBy: "op" }, { store }),
    ).rejects.toThrow(/invalid tag label/);
    expect(store.queued).toHaveLength(0);
  });

  it("artifact mode without approvedBy succeeds when Jeb already answered", async () => {
    const store = new FakeTagStore();
    store.answered.add(FOREIGN_URI);
    const out = await applyTags({ targetUri: FOREIGN_URI, labels: ["homeserver"], mode: "artifact" }, { store });
    expect(out.inserted).toBe(true);
    expect(store.queued[0]?.approvedBy).toBe("jeb-answered");
  });

  it("queues once per label and reports an existing approval", async () => {
    const store = new FakeTagStore();
    const input = {
      targetUri: FOREIGN_URI,
      labels: ["homeserver", "homeserver"],
      mode: "artifact" as const,
      approvedBy: `jeb-interaction:${SELF_URI}`,
    };
    expect(await applyTags(input, { store })).toEqual({ inserted: true });
    expect(await applyTags({ ...input, approvedBy: "operator" }, { store })).toEqual({ inserted: false });
    expect(store.queued).toHaveLength(1);
  });

  it("only queues, even when a caller supplies a transport", async () => {
    const store = new FakeTagStore();
    const putJson = vi.fn<Transport["putJson"]>();
    const deps = { store, transport: { botPk: BOT_PK, putJson } };
    const out = await applyTags(
      { targetUri: FOREIGN_URI, labels: ["debate"], mode: "artifact", approvedBy: "op" },
      deps,
    );
    expect(out).toEqual({ inserted: true });
    expect(putJson).not.toHaveBeenCalled();
  });
});
