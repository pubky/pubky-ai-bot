# Jeb public knowledge index

Stage 1 week 2 ticket 8. Corpus is public-only. Internal strategy documents, annual reports, budgets, and `.cursor/plans` are refused at ingest (path logged, contents never stored).

## Private retrieval for Pubchi

Jeb searches its local corpus directly. The optional [Knowledge service](ops/knowledge.md)
provides private HTTP access for Pubchi. Its handler checks the host and bearer
token before tracking callers by socket address. Each caller gets a burst
of ten requests and recovers one token every 100 ms. The handler tracks up
to 1,024 addresses. It drops fully replenished entries after one idle second
and returns HTTP 429 to new callers while all slots are active.

## Layout

- `sources.yaml` — versioned manifest (`git`, `http`, `http-site`, `pubky-collection`, disabled `local`)
- `apps/jeb/src/knowledge/` — ingestion job, source policy, embedding settings and search tool
- `packages/bot-kit/src/knowledge/` — document indexing, chunking, embedding adapters and retrieval
- `scripts/ingest.ts` — `npm run ingest -- [--source id] [--full]`
- `apps/jeb/src/infrastructure/database/migrations/020_knowledge.sql` — `vector` + `pg_trgm`
- Tool: `search_knowledge` in `apps/jeb/src/tools.ts`, wired in `apps/jeb/src/answer.ts` with citation rules from plan §4.3

Setting `enabled: false` or `confidentiality: excluded` in `sources.yaml` removes the source and its indexed documents and chunks on the next ingest of that source, including incremental runs. A missing local directory alone leaves its index intact.

### What an ingest removes

An ingest removes a document only when its source says the document is gone.
Content that could not be read keeps its indexed copy. Content refused by the
confidentiality gate is always removed. A site page that could not be read,
or an indexed file that the listing could not see, is checked against the
path rules only, because its text is unknown.

| Kind | Removed | Kept |
| --- | --- | --- |
| `http-site` | After a crawl in which every page gave a final answer: pages that return 404 or 410, redirect to another host, are not HTML, have no text, exceed 2 MiB, are no longer linked, or fall outside `allow_paths`, robots.txt or `max_pages` | Every indexed page of the source, if any page fails in another way (5xx, 403, 429, timeout, network error, a redirect without a target, in a loop or to an address with [more than a path](#credentials-in-source-urls), such as `/login?next=`), robots.txt cannot be read (5xx, timeout, network error), or the start page yields no document. A failed page can be the only link to other pages |
| `pubky-collection` | Items that left the collection, are past the item cap, or that Nexus answers with a final error | Items whose read fails with 5xx, 408, 429, a timeout or a network error |
| `http` | Nothing. Any 4xx other than 408 and 429, a redirect, a location that is not a valid http or https URL or [has more than a path](#credentials-in-source-urls), a rejected content type or a body over 2 MiB stops the run with status 1 before later sources | The indexed copy, if the read fails with 5xx, 408, 429, a timeout or a network error |
| `git`, `local` | Files absent from a listing that still matches at least one file | Every indexed file whose path the rules still allow, if the listing matches nothing. If a directory cannot be read, only the files indexed below it |

To retire a whole source, set `enabled: false`.

The report counts removed documents in `ingest.deleted` and unread content in
`ingest.unavailable`. A run with unavailable content prints the report, logs
each unavailable page or item, and exits with status 2. Run it again once the
source recovers. A run that fails exits with status 1.

### Credentials in source URLs

A user name, query, fragment or parameter (`;jsessionid=`) can carry a token, and
no list of names finds every one. So only plain addresses are read, stored,
cited and logged: a host and a path without `;`, `=`, `@` or an escaped `%`. The
rule is in `plain-address.ts`.

- An `http` or `http-site` location, a `cite_base` and a `nexus` address must be
  plain and in normal form.
- A crawl skips every other link and logs how many it skipped. A page that a site
  links only with a query, such as `/list?page=2` or `/about?lang=de`, is not
  indexed, and neither are pages that only such a page links to. None of the
  current sites needs one.
- Addresses that an earlier version stored with more than a path are cleaned in
  documents and chunks at the start of the next run, also when the site is down.
  A document whose own path is not plain is removed.

A source that is disabled or not public is not checked, so one whose URL leaked
a token can still be revoked. Its refusal is recorded under the source id. The
next run after an address changes replaces it in the index, also for documents
whose text stayed the same.

### Retrying an interrupted import

Ingestion commits the document hash, metadata and replacement chunks together.
A reader sees the previous version until the replacement commits. If a write
fails, retry the same source with `npm run ingest -- --source <id>`. The stored
hash still identifies the last committed version, so an incremental run picks
up the changed document. Other documents may already have committed.

If an older import saved the hash without all the chunks, reindex that source
with `npm run ingest -- --source <id> --full`. An incremental run alone could
skip a document whose hash already matches.

An incremental run does not embed a document whose hash matches. It still
updates the stored citation URL and version, so a new `cite_base` or source
revision takes effect without `--full`. Its ingest time stays unchanged.
An HTTP answer without `ETag` or `Last-Modified` has no version of its own.
Changed content then stores the time it was read, and an unchanged document
keeps its stored version.

## Ecosystem status pages

`content/knowledge/*.md` (source `jeb-ecosystem-status`) holds dated summaries of released versions and capabilities: the ecosystem overview, Pubky Core, Pubky apps and services, Paykit, Locks, Pubky Market, Bitkit, and how to answer roadmap questions. Each page links its public sources. Ingest clones them from `pubky/pubky-ai-bot` on `main`, so a change takes effect after it merges and the source is re-ingested. When a listed component ships a release, update the version, date and "as of" line in the same pass.

Only public material belongs there: released repositories, public release notes, the live sites and the published Terms. No private repositories, draft releases, unreleased proposals or internal schedules.

`kind: pubky-collection` fetches a collection post from Nexus (`GET {nexus}/v0/post/{author}/{id}`, host-pinned). It reads legacy `long` posts and Social v1 `article` posts, counting each author and post ID once across both paths. Citations use app links (`https://pubky.app/post/{author}/{id}`). Items that left the collection are removed on the next ingest of that source, incremental or full. The item cap is `JEB_COLLECTION_MAX_ITEMS` (default 200).

`kind: http-site` crawls `location` on the same host, respects robots.txt, caps `max_pages` (default 60), 30 s / 2 MiB per page, optional `allow_paths` globs. HTML is reduced to headings and paragraphs. Links to images, PDFs, archives and fonts are not fetched. A robots.txt that answers 4xx, redirects without a valid target, more than five times, to any other host or to an address with more than a path, allows every path. A redirect on the same host is followed, and so is one between the apex and `www` names over the same protocol and port for the sites listed in `WWW_ALIAS_SITES` (`http-site.ts`), and only the first 512 KiB of the file is read. If robots.txt cannot be read (5xx, timeout, network error), the crawl is skipped and the source keeps its index.

Embeddings default to **local** `Xenova/bge-small-en-v1.5` (384-d) via `@huggingface/transformers` on CPU. Cache: `JEB_MODEL_CACHE` (repo `.cache/jeb-models`, gitignored). First download is about **141 MiB**. OpenAI-compatible: `JEB_EMBED_PROVIDER=openai-compatible` plus `JEB_EMBED_MODEL`, `JEB_EMBED_API_KEY`, `JEB_EMBED_BASE_URL`. Requests carry at most 64 inputs and time out after 30 s. Each vector is matched to its input by the response `index`. Mixing dimensions is an error.

The document hash covers the path, the text and any embedding model other than the local default. After a model change, the next ingest embeds every document again without `--full`. Until that ingest finishes for every source, the index holds vectors from both models, so run it before serving queries with the new model.

## Databases

| Database | Env | Purpose |
| --- | --- | --- |
| `jeb_vitest_<suffix>` | Suite URL selected by [Vitest setup](test-database.md) | Bot, Scout and database tests. By default the suffix depends on the worktree. |
| `jeb_knowledge_unit_<suffix>_w<n>` | Created per [test worker](test-database.md#parallel-workers), on the server of `JEB_KNOWLEDGE_TEST_DATABASE_URL` or the suite | Knowledge tests **delete data**, so they only use these copies. |
| `jeb_eval` | Set `JEB_EVAL_DATABASE_URL` explicitly | Ingested public corpus for retrieval and answer evaluation. Keep separate from both test databases. |
| production | `DATABASE_URL` | Live bot. Never use for tests. |

Check the destination of each connection before running the
[evaluation setup](evaluation.md#how-to-run).

Ingest and eval still take `DATABASE_URL` (or `JEB_EVAL_DATABASE_URL` for eval). Historical proof below used `jeb_knowledge_test`; the eval corpus now lives in `jeb_eval`.

## Proof ingest (`jeb_knowledge_test`, 2026-09-03)

Command: `DATABASE_URL=postgres://127.0.0.1:5432/jeb_knowledge_test npm run ingest -- --full`

| Metric | Value |
| --- | --- |
| Wall time | 105169 ms (~105 s) |
| Sources processed | 19 |
| Documents | 164 |
| Chunks | 3695 |
| Refused this run | 1 |
| Refusal rule | `internal-strategy-document` (path only: `Synonym/articles/pubky/rise-of-the-robots.md`) |
| Database size | 47437491 bytes (~45 MiB) |

Slashtags is included as a **historical** HTTP source: `https://raw.githubusercontent.com/synonymdev/slashtags/master/README.md`.

## Sample retrieval (top-3 source URLs)

Historical removal retained from the measured 10-entry sample (not a current query): **what is Atomicity sealed blob** — *Removed query; it is not a current evaluation item.*

Current query sample:

1. **how does a pubky reply reference its parent** — `https://pubky.org/index.md`; `https://pubky.org/Explore/Pubky Core/API.md`; `https://github.com/pubky/pubky-app-specs/blob/master/SPEC.md`
2. **what ports does the static testnet use** — `https://pubky.org/Explore/Technologies/Pubky Docker.md`; `https://pubky.org/Explore/Technologies/Jeb - Pubky AI Bot.md`; `https://github.com/pubky/paykit-rs/blob/master/docs/TESTNET_SETUP.md`
3. **what is credible exit** — `https://pubky.org/Explore/Concepts/Credible Exit.md` (two chunks)
4. **is Slashtags still used** — `https://raw.githubusercontent.com/synonymdev/slashtags/master/README.md` (historical, two chunks); `https://raw.githubusercontent.com/pubky/nexus-scout/master/examples.md`
5. **what does Nexus Scout return on /v1/query** — `https://nexus-scout.pubky.app/llms.txt`; `https://raw.githubusercontent.com/pubky/nexus-scout/master/SKILL.md`; `https://raw.githubusercontent.com/pubky/nexus-scout/master/README.md`
6. **what is a pubky homeserver session** — `https://github.com/pubky/pubky-core/blob/master/docs/GETTING_STARTED.md`; `https://pubky.org/FAQ.md`; `https://pubky.org/Troubleshooting.md`
7. **how do tags work in pubky-app-specs** — `https://pubky.org/Explore/Pubky App/Introduction.md`; `https://github.com/pubky/pubky-app-specs/blob/master/SPEC.md`; `https://pubky.org/Glossary.md`
8. **what is Paykit payment discovery** — `https://pubky.org/Explore/Technologies/Paykit.md`; `https://pubky.org/index.md`; `https://github.com/pubky/paykit-rs/blob/master/docs/PAYKIT_PROTOCOL_V0.md`
9. **what is pkarr used for** — `https://pubky.org/Troubleshooting.md`; `https://github.com/pubky/pkarr/blob/master/README.md`; `https://pubky.org/Explore/Pubky Core/Pkarr/0.Introduction.md`

## Container-mode ingest (`jeb_container_test`, 2026-09-03)

Command: `JEB_SOURCES_SKIP_LOCAL=1 DATABASE_URL=postgres://127.0.0.1:5432/jeb_container_test npm run ingest -- --full`

| Metric | Value |
| --- | --- |
| Wall time | 165594 ms (~166 s) |
| Sources processed | 21 |
| Documents | 247 |
| Chunks | 4059 |
| Refused this run | 2 (`confidential-marker`) |
| Database size | 33068723 bytes (~32 MiB) |

The proof totals above are historical pre-cleanup measurements and are not a post-cleanup corpus claim. A full ingest on 2026-12-22 gave 336 documents and 4,614 chunks from 27 sources.

## Retrieval ranking

Hybrid search (`websearch_to_tsquery` + pgvector cosine → RRF k=40, lexical weight 1.2) then multiplies **status**, **kind** (git/http/local ≫ http-site and pubky-collection), and a **path boost** when the question names the document leaf (`FAQ`, `Glossary`, `PubkyRing`, …). Markdown chunks store `filename` + heading path + body; document hashes use `index-v2-title` so re-ingest re-embeds. Alias OR-expansion covers homeserver, pkarr/pkdns, z32, and WoT. Cap one hit per URL and at most two site-crawl hits. Jeb's `search_knowledge` then adds the two passages closest to the question by embedding that ranking left out, because the answer is often in another part of a listed document. Within one answer a repeated search skips passages already returned. The Knowledge service keeps the ranked list only.

`scripts/eval-retrieval.ts --explain <id>` prints top-10 lexical/vector/RRF/status/kind and where required sources rank. `--latency` averages warm retrieval over answerable questions.

Historical pre-cleanup measurement (2026-09-04, `jeb_container_test`): **91.1%** answerable top-5 (144/158), every category ≥ 80%, historical top-status 100% (5/5). Warm `search_knowledge` **11.3 ms** average (n=158). Current rates are in [evaluation](evaluation.md#current-corpus-2026-12-22).
