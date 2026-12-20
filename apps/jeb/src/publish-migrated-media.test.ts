import { describe, expect, it, vi } from "vitest";
import { prepareWrite, writePrepared, type PostWrite } from "./engine/publish/post-write.js";
import type { Transport } from "./homeserver.js";

const owner = "8kkppkmiubfq4pxn6f73nqrhhhgkb5xyfprntc9si3np9ydbotto";
const origin = `pubky://${owner}`;
const id = "00364CFS0WRF0";
const initial = `/pub/social/v1/posts/${id}/${id}.json`;
const subsequent = `/pub/social/v1/posts/${id}/00364CFS0WRF1.json`;
// Inputs and output of pubky-social-migrator 1.0.0-rc.2. The media id comes from these exact bytes.
const imageBytes = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 0);
const file = "/pub/pubky.app/files/00364CFS0WRF1";
const blob = "/pub/pubky.app/blobs/NWKHMQ9W8BP4027GEHVZ23GD90";
const image = origin + "/pub/social/v1/files/NWKHMQ9W8BP4027GEHVZ23GD90.png";
const metadata = {
  name: "p.png",
  created_at: 1796810000000000,
  src: origin + blob,
  content_type: "image/png",
  size: 9,
};
const note = {
  kind: "note",
  content: "hello",
  parent: null,
  embed: null,
  attachments: [{ uri: image, name: "p.png" }],
};
const articleBody = { title: "Bull Market Weekly", body: "new" };
const article = {
  kind: "article",
  content: JSON.stringify({ ...articleBody, cover_image: image }),
  parent: null,
  embed: null,
  attachments: [],
};
const encoder = new TextEncoder();
const bytes = (value: unknown) => encoder.encode(JSON.stringify(value));

function fixture() {
  const objects = new Map<string, Uint8Array>([
    [file, bytes(metadata)],
    [blob, imageBytes],
  ]);
  let migrated = false;
  const writes: string[] = [];
  const home: Transport = {
    botPk: owner,
    writerEpoch: async () => (migrated ? "v1" : "v0"),
    getJson: async (path) => (objects.has(path) ? JSON.parse(new TextDecoder().decode(objects.get(path))) : null),
    getBytes: async (path) => {
      const content = objects.get(path);
      if (!content) throw Object.assign(new Error("missing"), { status: 404 });
      return content;
    },
    putJson: async (path, value) => {
      objects.set(path, bytes(value));
      writes.push(path);
    },
    putBytes: async () => {
      throw new Error("unexpected PUT");
    },
    deleteJson: async () => {
      throw new Error("unexpected DELETE");
    },
    listPosts: async () => [],
    reauth: async () => {},
  };
  return {
    home,
    objects,
    writes,
    migrate: async (op: PostWrite, migratedPost: unknown) => {
      const target = await prepareWrite(home, op, "v0");
      await writePrepared(home, op, target);
      objects.set(initial, bytes(migratedPost));
      migrated = true;
      return target;
    },
  };
}

const noteWrite: PostWrite = { type: "standalone", id, kind: "short", content: "hello", attachments: [origin + file] };

describe("reconciliation of a v0 write after the account migrates", () => {
  it("recognises a named, content-addressed image from the initial note, even after a later edit", async () => {
    const { home, objects, writes, migrate } = fixture();
    const target = await migrate(noteWrite, note);
    objects.set(subsequent, bytes({ ...note, content: "later edit" }));
    const onProgress = vi.fn<() => void>();
    expect((await writePrepared(home, noteWrite, target, true, undefined, onProgress)).path).toBe(initial);
    // Epoch, legacy post, migrated revision, attachment descriptor and blob.
    expect(onProgress).toHaveBeenCalledTimes(5);
    expect(writes).toEqual([`/pub/pubky.app/posts/${id}`]);
  });

  it("recognises the migrator promoting the first attached image to a weekly article cover", async () => {
    const { home, migrate, writes } = fixture();
    const op: PostWrite = { ...noteWrite, kind: "long", content: JSON.stringify(articleBody) };
    const target = await migrate(op, article);
    expect((await writePrepared(home, op, target, true)).path).toBe(initial);
    expect(writes).toHaveLength(1);
  });

  it("keeps the attachment when the v0 article already specifies a cover", async () => {
    const { home, migrate } = fixture();
    const content = JSON.stringify({ ...articleBody, cover_image: origin + file });
    const op: PostWrite = { ...noteWrite, kind: "long", content };
    const target = await migrate(op, { ...article, attachments: note.attachments });
    expect((await writePrepared(home, op, target, true)).path).toBe(initial);
  });

  it.each(["different content", "different attachment", "changed bytes", "missing descriptor", "foreign blob"])(
    "leaves the write unresolved for %s, even if a subsequent revision matches",
    async (mismatch) => {
      const { home, objects, migrate, writes } = fixture();
      const target = await migrate(noteWrite, note);
      if (mismatch === "different content") objects.set(initial, bytes({ ...note, content: "other" }));
      if (mismatch === "different attachment")
        objects.set(initial, bytes({ ...note, attachments: [{ uri: image, name: "other.png" }] }));
      if (mismatch === "changed bytes") objects.set(blob, Uint8Array.from([...imageBytes.slice(0, -1), 1]));
      if (mismatch === "missing descriptor") objects.delete(file);
      if (mismatch === "foreign blob") objects.set(file, bytes({ ...metadata, src: "https://example.com/" + blob }));
      objects.set(subsequent, bytes(note));
      await expect(writePrepared(home, noteWrite, target, true)).rejects.toThrow("epoch changed");
      expect(writes).toHaveLength(1);
    },
  );
});
