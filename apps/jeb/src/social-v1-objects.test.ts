import { buildUri, decodeObject } from "pubky-social-specs";
import { describe, expect, it, vi } from "vitest";
import { deleteOwnedPost } from "./post.js";
import { buildBotProfile } from "./profile.js";
import { ownMediaReference, planMediaUpload, putMedia } from "./upload.js";
import { deleteArtifactTag, putArtifactTag } from "./reply-tags.js";
import type { Transport } from "./homeserver.js";

const owner = "9o6xrx8wgqu48dmb47uep6w3dgbwdnf5jgw83gbeuxg9yi7x444y";
const id = "003641VSSK0KG";
const v0 = `pubky://${owner}/pub/pubky.app/posts/${id}`;
const v1 = buildUri(owner, "post", id);

describe("Social v1 operator writes", () => {
  it("writes raw media once and puts the same content-addressed URL on the profile", async () => {
    const image = new Uint8Array([0xff, 0xd8, 0xff, 0xff]);
    const plan = planMediaUpload("v1", owner, image, "avatar.jpg", { maxBytes: 100, label: "avatar" });
    const putBytes = vi.fn<Transport["putBytes"]>(),
      putJson = vi.fn<Transport["putJson"]>();
    await putMedia({ putBytes, putJson } as unknown as Transport, plan);
    expect(putBytes).toHaveBeenCalledWith(plan.bytesPath, image);
    expect(putJson).not.toHaveBeenCalled();
    expect(ownMediaReference(plan.fileUrl, owner)).toBe(plan.fileUrl);
    expect(() => ownMediaReference(plan.fileUrl.replace("/pub/", "/priv/"), owner)).toThrow(
      "Expected a public file URI under the bot key",
    );
    const profile = buildBotProfile(owner, { policyUrl: v0 }, { image: plan.fileUrl }, "v1");
    const actual = decodeObject(profile.url, new TextEncoder().encode(JSON.stringify(profile.json)), "user");
    expect(actual.image).toBe(plan.fileUrl);
    expect(actual.links?.[0].url).toContain(`/post/${owner}/${id}`);
  });

  it("deletes the original v0 SDK tag for a whitespace-padded historical approval", async () => {
    const transport = {
      botPk: owner,
      writerEpoch: async () => "v0",
      putJson: vi.fn<Transport["putJson"]>(),
      deleteJson: vi.fn<Transport["deleteJson"]>(),
    };
    const t = transport as unknown as Transport;
    const { PubkySpecsBuilder } = await import("pubky-app-specs");
    const historical = new PubkySpecsBuilder(owner).createTag("\t" + v0 + "\n", "release");
    await deleteArtifactTag(t, "\t" + v0 + "\n", "release");
    // A pending legacy approval containing a BOM must also be revocable.
    await deleteArtifactTag(t, "\ufeff" + v0 + "\u00a0", "release");
    expect(transport.deleteJson.mock.calls).toEqual([[historical.meta.path], [historical.meta.path]]);
  });

  it("a migrated tag's two target spellings resolve to one indexed tag for apply and revoke", async () => {
    const transport = {
      botPk: owner,
      writerEpoch: async () => "v1",
      putJson: vi.fn<Transport["putJson"]>(),
      deleteJson: vi.fn<Transport["deleteJson"]>(),
    };
    const t = transport as unknown as Transport;
    const uri = await putArtifactTag(t, v0, "release");
    expect(await putArtifactTag(t, v1, "release")).toBe(uri);
    const [path, json] = transport.putJson.mock.calls[0]!;
    expect(path).toContain("/pub/social/v1/tags/");
    expect(decodeObject(uri, new TextEncoder().encode(JSON.stringify(json)), "tag").uri).toBe(v1);
    await deleteArtifactTag(t, v0, "release");
    expect(transport.deleteJson.mock.calls.at(-1)).toEqual([path]);
  });

  it("deletes each verified legacy, private and public copy and leaves media alone", async () => {
    const publicPath = `/pub/social/v1/posts/${id}/${id}.json`;
    const privatePath = publicPath.replace("/pub/", "/priv/");
    const transport = {
      botPk: owner,
      writerEpoch: async () => "v1",
      deleteJson: vi.fn<Transport["deleteJson"]>(),
      listPostVersions: async (_id: string, root: string) => (root === "public" ? [publicPath] : [privatePath]),
    };
    await expect(deleteOwnedPost(transport as unknown as Transport, id)).resolves.toBe(v1);
    expect(transport.deleteJson.mock.calls.map(([path]) => path)).toEqual([
      `/pub/pubky.app/posts/${id}`,
      publicPath,
      privatePath,
    ]);
    transport.deleteJson.mockClear();
    transport.listPostVersions = async () => {
      throw Error("listing unavailable");
    };
    await expect(deleteOwnedPost(transport as unknown as Transport, id)).rejects.toThrow("listing unavailable");
    expect(transport.deleteJson).not.toHaveBeenCalled();
  });
});
