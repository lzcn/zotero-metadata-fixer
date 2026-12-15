import test from "node:test";
import assert from "node:assert/strict";
import { PDFUpdater } from "../.tests-build/pdf.js";
import { Operation } from "../.tests-build/operation.js";
import {
  PDF_CACHE_PREF,
  PDF_RECHECK_INTERVAL,
} from "../.tests-build/pdf-cache.js";
import { FakeItem, published } from "./helpers.mjs";

function fixture() {
  const item = new FakeItem();
  Object.assign(item.data, published);
  item.itemTypeID = 2;
  item.getAttachments = () => [7];
  const state = {
    imported: [],
    removed: [],
    downloads: 0,
    mime: "application/pdf",
    hash: "new",
    existing: "old",
    annotations: [],
    headers: {},
    heads: 0,
    trashed: [],
  };
  const operation = new Operation();
  const file = (path) => ({
    path,
    clone() {
      return file(this.path);
    },
    append(name) {
      this.path += "/" + name;
    },
    exists: () => true,
    remove() {
      state.removed.push(this.path);
    },
    copyTo() {},
  });
  const doc = {
    location: { href: "https://publisher.example/article" },
    querySelectorAll(selector) {
      if (selector === 'meta[name="citation_title"]')
        return [{ getAttribute: () => state.title || item.getField("title") }];
      if (selector.includes('meta[name="citation_doi"]'))
        return [{ getAttribute: () => state.doi || published.DOI }];
      if (selector === 'meta[name="citation_pdf_url"]')
        return [
          { getAttribute: () => "https://publisher.example/current.pdf" },
        ];
      if (selector === 'meta[name="citation_author"]')
        return [{ getAttribute: () => state.author || "Zhi Lu" }];
      return [];
    },
  };
  const preferences = new Map();
  const old = {
    id: 7,
    key: "OLDPDF77",
    parentID: item.id,
    deleted: false,
    attachmentContentType: "application/pdf",
    get attachmentHash() {
      return Promise.resolve(state.existing);
    },
    toJSON() {
      return { key: this.key, deleted: this.deleted };
    },
    isEditable: () => true,
    getAnnotations: () => state.annotations,
    getNotes: () => [],
    getNote: () => "",
    getField: () => "Full Text",
    async save() {
      await state.trashing?.();
    },
    async reload() {
      this.deleted = state.trashed.includes(this.id);
    },
  };
  const allAttachments = [old];
  item.getAttachments = () =>
    allAttachments.filter((entry) => !entry.deleted).map((entry) => entry.id);
  item.getBestAttachment = async () =>
    allAttachments.find((entry) => !entry.deleted);
  const response = () => ({
    status: 200,
    headers: { get: (name) => state.headers[name] || null },
  });
  const zotero = {
    Prefs: {
      get: (key) => preferences.get(key),
      set: (key, value) => preferences.set(key, value),
    },
    Libraries: { get: () => ({ filesEditable: state.writable !== false }) },
    Items: {
      get: (ids) => allAttachments.filter((entry) => ids.includes(entry.id)),
    },
    Attachments: {
      LINK_MODE_IMPORTED_URL: 1,
      getFileResolvers: () => [{ pageURL: "https://doi.org/" + published.DOI }],
      createTemporaryStorageDirectory: async () => file("/tmp/pdf-test"),
      createDirectoryForItem: async () => "/storage/new",
      getFileBaseNameFromItem: () => "paper",
    },
    Utilities: { Internal: { md5Async: async () => state.hash } },
    File: {
      getBinaryContentsAsync: async () =>
        state.sample ??
        (state.mime === "application/pdf" ? "%PDF-1.7" : "  <!doctype html>"),
      pathToFile: file,
      getValidFileName: (name) => name,
      copyToUnique: (_, target) => target,
      setNormalFilePermissions: async () => {},
    },
    MIME: { getMIMETypeFromFile: async () => state.mime },
    HTTP: {
      request: async (_, __, options) => {
        state.heads++;
        return state.heading
          ? state.heading(options)
          : {
              status: 200,
              getResponseHeader: (name) => state.headers[name] || null,
            };
      },
      download: async (_, __, options) => {
        state.downloads++;
        assert.equal(options.noCache, true);
        const result = await state.downloading?.(options);
        return result || response();
      },
    },
    Item: class {
      constructor() {
        this.id = 8 + state.imported.length;
        this.key = "NEWPDF" + this.id;
        this.hash = state.hash;
        state.pending = this;
      }
      get attachmentHash() {
        return Promise.resolve(this.hash);
      }
      toJSON() {
        return { key: this.key, deleted: this.deleted };
      }
      isEditable() {
        return true;
      }
      getAnnotations() {
        return [];
      }
      getNotes() {
        return [];
      }
      getNote() {
        return "";
      }
      getField() {
        return "Full Text";
      }
      async reload() {
        this.deleted = state.trashed.includes(this.id);
      }
      setField() {}
      setAutoAttachmentTitle() {}
      async save() {
        await state.saving?.();
      }
    },
    DB: {
      executeTransaction: async (run) => {
        const before = allAttachments.map((entry) => entry.deleted);
        try {
          await run();
          if (state.pending) {
            allAttachments.push(state.pending);
            state.pending = undefined;
            state.imported.push(true);
          }
          for (const entry of allAttachments)
            if (entry.deleted && !state.trashed.includes(entry.id))
              state.trashed.push(entry.id);
        } catch (error) {
          state.pending = undefined;
          allAttachments.forEach(
            (entry, index) => (entry.deleted = before[index]),
          );
          throw error;
        }
      },
    },
    FullText: { queueItem: async () => {} },
    logError() {},
    debug() {},
  };
  const updater = new PDFUpdater(zotero, async () => doc);
  return {
    item,
    state,
    operation,
    updater,
    zotero,
    doc,
    old,
    allAttachments,
    preferences,
  };
}

test("changed published PDF replaces the old main file without changing parent metadata", async () => {
  const { item, state, operation, updater } = fixture();
  const before = item.toJSON();
  assert.equal(await updater.update(item, operation), "added");
  assert.equal(state.imported.length, 1);
  assert.deepEqual(item.toJSON(), before);
  assert.deepEqual(state.removed, ["/tmp/pdf-test"]);
});

test("identical file is skipped even when downloaded from a different URL", async () => {
  const { item, state, operation, updater } = fixture();
  state.existing = state.hash;
  assert.equal(await updater.update(item, operation), "unchanged");
  assert.equal(state.imported.length, 0);
});

test("HTML challenge responses and conflicting article identities cannot become PDFs", async () => {
  for (const change of [
    { mime: "text/html" },
    { doi: "10.1000/other" },
    { title: "An entirely different article" },
  ]) {
    const { item, state, operation, updater } = fixture();
    Object.assign(state, change);
    await assert.rejects(
      updater.update(item, operation),
      /not a PDF|article identity/,
    );
    assert.equal(state.imported.length, 0);
    if (!change.mime) assert.equal(state.downloads, 0);
  }
});

test("cancellation aborts a pending download and prevents import", async () => {
  const { item, state, operation, updater } = fixture();
  let aborted = false;
  state.downloading = async (options) => {
    options.cancellerReceiver(() => {
      aborted = true;
    });
    operation.cancel();
  };
  await assert.rejects(updater.update(item, operation), /cancelled/);
  assert.equal(aborted, true);
  assert.equal(state.imported.length, 0);
  assert.deepEqual(state.removed, ["/tmp/pdf-test"]);
});

test("cancellation during import rolls back the transaction and removes new storage", async () => {
  const { item, state, operation, updater } = fixture();
  let saves = 0;
  state.saving = async () => {
    if (++saves === 2) operation.cancel();
  };
  await assert.rejects(updater.update(item, operation), /cancelled/);
  assert.equal(state.imported.length, 0);
  assert.deepEqual(state.removed, ["/storage/new", "/tmp/pdf-test"]);
});

test("concurrent parent edits prevent attachment writes", async () => {
  const { item, state, operation, updater } = fixture();
  state.downloading = async () => item.setField("title", "User edit");
  await assert.rejects(updater.update(item, operation), /changed during/);
  assert.equal(state.imported.length, 0);
});

test("preprints and libraries without file permissions are skipped", async () => {
  for (const preprint of [true, false]) {
    const { item, state, operation, updater } = fixture();
    if (preprint)
      Object.assign(item.data, {
        itemType: "preprint",
        DOI: "10.48550/arXiv.2501.01234",
      });
    else state.writable = false;
    assert.equal(await updater.update(item, operation), "skipped");
    assert.equal(state.downloads, 0);
  }
});

test("Zotero translators can supply the PDF when citation_pdf_url is absent", async () => {
  const { item, state, operation, updater, zotero, doc } = fixture();
  const query = doc.querySelectorAll;
  doc.querySelectorAll = (selector) =>
    selector.includes("citation_pdf_url") ? [] : query(selector);
  zotero.Utilities.Internal.getFileFromDocument = async (page) => {
    assert.equal(page, doc);
    return { url: "/translator.pdf" };
  };
  assert.equal(await updater.update(item, operation), "added");
  assert.equal(state.imported.length, 1);
});

test("a DOI-less article page requires author agreement as well as title agreement", async () => {
  for (const author of ["Zhi Lu", "Alice Smith"]) {
    const { item, state, operation, updater } = fixture();
    state.doi = "No DOI";
    state.author = author;
    if (author === "Zhi Lu")
      assert.equal(await updater.update(item, operation), "added");
    else {
      await assert.rejects(updater.update(item, operation), /article identity/);
      assert.equal(state.downloads, 0);
    }
  }
});

test("published DOI downloads never fall back to a retained manuscript URL", async () => {
  const { item, state, operation, updater, zotero } = fixture();
  item.data.url = "https://author.example/accepted-manuscript";
  zotero.Attachments.getFileResolvers = (_, methods) => {
    assert.deepEqual(methods, ["doi"]);
    return [{ pageURL: "https://doi.org/" + published.DOI }];
  };
  state.mime = "text/html";
  await assert.rejects(updater.update(item, operation), /not a PDF/);
  assert.equal(state.downloads, 1);
  assert.equal(state.imported.length, 0);
});

test("published records without a DOI use their verified article URL", async () => {
  const { item, operation, updater, zotero } = fixture();
  delete item.data.DOI;
  item.data.url = "https://publisher.example/article";
  zotero.Attachments.getFileResolvers = (_, methods) => {
    assert.deepEqual(methods, ["url"]);
    return [{ pageURL: item.data.url }];
  };
  assert.equal(await updater.update(item, operation), "added");
});

test("a replaced main PDF without Zotero annotations is moved to Trash", async () => {
  const { item, state, operation, updater, old, allAttachments } = fixture();
  state.annotations = [];
  const supplement = {
    id: 90,
    key: "SUPPLEMENT",
    deleted: false,
    attachmentContentType: "application/pdf",
    attachmentHash: Promise.resolve("supplement"),
  };
  allAttachments.push(supplement);
  assert.equal(await updater.update(item, operation), "added");
  assert.equal(old.deleted, true);
  assert.deepEqual(state.trashed, [7]);
  assert.equal(supplement.deleted, false);
});

test("annotations added while downloading protect the old PDF", async () => {
  const { item, state, operation, updater, old } = fixture();
  state.annotations = [];
  state.downloading = async () => {
    state.annotations.push("new highlight");
  };
  await assert.rejects(updater.update(item, operation), /annotations changed/);
  assert.equal(state.imported.length, 0);
  assert.equal(old.deleted, false);
});

test("local edits to the old file during download protect it", async () => {
  const { item, state, operation, updater, old } = fixture();
  state.annotations = [];
  state.downloading = async () => {
    state.existing = "edited";
  };
  await updater.update(item, operation);
  assert.equal(old.deleted, false);
});

test("failed import and cancellation during trashing restore the old PDF", async () => {
  for (const cancel of [true, false]) {
    const { item, state, operation, updater, old, preferences } = fixture();
    state.annotations = [];
    if (cancel) state.trashing = async () => operation.cancel();
    else
      state.saving = async () => {
        throw new Error("Save failed");
      };
    await assert.rejects(
      updater.update(item, operation),
      /cancelled|Save failed/,
    );
    assert.equal(old.deleted, false);
    assert.equal(state.imported.length, 0);
    assert.equal(preferences.has(PDF_CACHE_PREF), false);
  }
});

test("ETag reuse survives new updater instances and transfers no PDF body", async () => {
  const { item, state, operation, updater, zotero, doc } = fixture();
  state.headers = { ETag: '"v1"' };
  await updater.update(item, operation);
  state.heading = async (options) => {
    assert.equal(options.headers["If-None-Match"], '"v1"');
    return { status: 304, getResponseHeader: () => null };
  };
  assert.equal(
    await new PDFUpdater(zotero, async () => doc).update(item, operation),
    "unchanged",
  );
  assert.equal(state.downloads, 1);
  assert.equal(state.heads, 1);
});

test("changed remote ETag downloads a revision and trashes the last unannotated version", async () => {
  const { item, state, operation, updater, allAttachments } = fixture();
  state.headers = { ETag: '"v1"' };
  await updater.update(item, operation);
  const first = allAttachments.at(-1);
  state.headers = { ETag: '"v2"' };
  state.hash = "revision2";
  await updater.update(item, operation);
  assert.equal(state.downloads, 2);
  assert.equal(first.deleted, true);
  assert.equal(allAttachments[0].deleted, true);
});

test("stable Last-Modified and size avoid another PDF transfer", async () => {
  const { item, state, operation, updater } = fixture();
  state.headers = {
    "Last-Modified": "Fri, 16 Oct 2026 00:00:00 GMT",
    "Content-Length": "123",
  };
  await updater.update(item, operation);
  await updater.update(item, operation);
  assert.equal(state.downloads, 1);
  state.headers["Content-Length"] = "124";
  state.hash = "changed";
  await updater.update(item, operation);
  assert.equal(state.downloads, 2);
});

test("HEAD rejection falls back to conditional GET and handles 304 without importing", async () => {
  const { item, state, operation, updater } = fixture();
  state.headers = { ETag: '"v1"' };
  await updater.update(item, operation);
  state.heading = async () => {
    throw new Error("HTTP 405");
  };
  state.downloading = async (options) => {
    assert.equal(options.headers["If-None-Match"], '"v1"');
    return { status: 304 };
  };
  assert.equal(await updater.update(item, operation), "unchanged");
  assert.equal(state.imported.length, 1);
});

test("sources without validators reuse for 24 hours without sliding the expiry", async () => {
  const { item, state, operation, updater } = fixture();
  const now = Date.now;
  let time = now();
  Date.now = () => time;
  try {
    await updater.update(item, operation);
    time += PDF_RECHECK_INTERVAL / 2;
    await updater.update(item, operation);
    assert.equal(state.downloads, 1);
    time += PDF_RECHECK_INTERVAL / 2 + 1;
    await updater.update(item, operation);
    assert.equal(state.downloads, 2);
  } finally {
    Date.now = now;
  }
});

test("explicit PDF updates recheck a source without validators within 24 hours", async () => {
  const { item, state, operation, updater } = fixture();
  await updater.update(item, operation);
  state.hash = "revision2";
  assert.equal(
    await updater.update(item, operation, undefined, { recheck: true }),
    "added",
  );
  assert.equal(state.downloads, 2);
  assert.equal(state.imported.length, 2);
});

test("missing or edited local PDFs invalidate version reuse", async () => {
  for (const missing of [true, false]) {
    const { item, state, operation, updater, allAttachments } = fixture();
    state.headers = { ETag: '"v1"' };
    await updater.update(item, operation);
    allAttachments.at(-1).hash = missing ? null : "edited";
    state.downloading = async (options) => {
      assert.equal(options.headers["If-None-Match"], undefined);
    };
    await updater.update(item, operation);
    assert.equal(state.downloads, 2);
  }
});

test("a changed PDF URL invalidates reuse even if it advertises the same ETag", async () => {
  const { item, state, operation, updater, doc } = fixture();
  state.headers = { ETag: '"v1"' };
  await updater.update(item, operation);
  const original = doc.querySelectorAll;
  doc.querySelectorAll = (selector) =>
    selector.includes("citation_pdf_url")
      ? [{ getAttribute: () => "https://publisher.example/revision2.pdf" }]
      : original(selector);
  await updater.update(item, operation);
  assert.equal(state.downloads, 2);
});

test("invalid cache data is discarded so PDF checks can recover", async () => {
  for (const raw of [
    '{"version":99,"entries":[]}',
    "not json",
    '{"version":1,"entries":[["bad"]]}',
  ]) {
    const { item, state, operation, updater, preferences } = fixture();
    preferences.set(PDF_CACHE_PREF, raw);
    assert.equal(await updater.update(item, operation), "added");
    assert.equal(state.downloads, 1);
    assert.equal(state.imported.length, 1);
    assert.equal(JSON.parse(preferences.get(PDF_CACHE_PREF)).version, 1);
  }
});

test("a supplementary PDF is preserved even if Zotero treats it as the default attachment", async () => {
  const { item, state, operation, updater, old } = fixture();
  state.annotations = [];
  old.getField = () => "Supplementary material";
  await updater.update(item, operation);
  assert.equal(old.deleted, false);
});

function arxivFixture() {
  const data = fixture();
  const { item, state, zotero } = data;
  item.itemTypeID = 1;
  item.data = {
    ...item.data,
    itemType: "preprint",
    DOI: "10.48550/arXiv.2501.01234",
    url: "https://arxiv.org/abs/2501.01234v3",
    archiveID: "arXiv:2501.01234v3",
    publicationTitle: "",
  };
  state.versionText = "arXiv:2501.01234v1 [cs.LG]";
  state.latest = "2501.01234v3";
  state.reads = 0;
  state.lookups = 0;
  zotero.PDFWorker = {
    getFullText: async (_, pages) => {
      assert.equal(pages, 1);
      state.reads++;
      await state.reading?.();
      return { text: state.versionText };
    },
  };
  const download = zotero.HTTP.download;
  zotero.HTTP.download = (url, ...args) => {
    state.downloadURL = url;
    return download(url, ...args);
  };
  data.updater = new PDFUpdater(
    zotero,
    async () => {
      throw new Error("arXiv does not need a publisher page");
    },
    undefined,
    async () => {
      state.lookups++;
      await state.lookup?.();
      return {
        itemType: "preprint",
        title: item.getField("title"),
        archiveID: "arXiv:" + state.latest,
      };
    },
  );
  return data;
}

test("annotated arXiv PDFs skip version lookup and downloads", async () => {
  const { item, state, updater, operation, old } = arxivFixture();
  state.annotations = ["highlight"];
  const before = item.toJSON();
  assert.equal(await updater.update(item, operation), "annotated");
  assert.equal(state.lookups, 0);
  assert.equal(state.reads, 0);
  assert.equal(state.downloads, 0);
  assert.equal(old.deleted, false);
  assert.deepEqual(item.toJSON(), before);
});

test("arXiv retires only an identified, unannotated old main PDF", async () => {
  const { item, state, updater, operation, old } = arxivFixture();
  state.annotations = [];
  assert.equal(await updater.update(item, operation), "added");
  assert.equal(old.deleted, true);
  assert.equal(await updater.update(item, operation), "unchanged");
  assert.equal(state.reads, 1);
  assert.equal(state.downloads, 1);
});

test("unknown local arXiv versions download the verified latest PDF instead of guessing from metadata", async () => {
  for (const text of ["", "arXiv:2501.99999v9", "arXiv:2501.01234"]) {
    const { item, state, updater, operation } = arxivFixture();
    state.versionText = text;
    assert.equal(await updater.update(item, operation), "added");
    assert.equal(state.lookups, 1);
    assert.equal(state.downloads, 1);
  }
});

test("arXiv does not downgrade newer local files or download an equal version", async () => {
  for (const version of [3, 4]) {
    const { item, state, updater, operation } = arxivFixture();
    state.versionText = "arXiv:2501.01234v" + version;
    assert.equal(await updater.update(item, operation), "unchanged");
    assert.equal(state.downloads, 0);
  }
});

test("arXiv obtains a first PDF and rejects a different remote identifier", async () => {
  for (const id of ["2501.01234v3", "2501.99999v3"]) {
    const { item, state, updater, operation, allAttachments } = arxivFixture();
    allAttachments.length = 0;
    state.latest = id;
    if (id === "2501.01234v3")
      assert.equal(await updater.update(item, operation), "added");
    else
      await assert.rejects(updater.update(item, operation), /matching arXiv/);
    assert.equal(state.downloads, id === "2501.01234v3" ? 1 : 0);
  }
});

test("arXiv supports legacy identifiers and will not retire files changed during lookup", async () => {
  const { item, state, updater, operation, old } = arxivFixture();
  item.data.url = "https://arxiv.org/abs/hep-th/9901001";
  state.versionText = "arXiv:hep-th/9901001v1";
  state.latest = "hep-th/9901001v2";
  state.annotations = [];
  state.lookup = () => {
    state.existing = "concurrently-replaced";
  };
  assert.equal(await updater.update(item, operation), "added");
  assert.equal(state.downloadURL, "https://arxiv.org/pdf/hep-th/9901001v2");
  assert.equal(old.deleted, false);
});

test("cancelling arXiv extraction or download cannot import or retire a PDF", async () => {
  for (const stage of ["reading", "downloading"]) {
    const { item, state, updater, operation, old } = arxivFixture();
    state.annotations = [];
    state[stage] = () => {
      operation.cancel();
    };
    await assert.rejects(updater.update(item, operation), /cancelled/);
    assert.equal(state.imported.length, 0);
    assert.equal(old.deleted, false);
  }
});

test("blocked PDF downloads share the source cooldown across items and preserve the old file", async () => {
  const { SourcePolicy } = await import("../.tests-build/source-policy.js");
  const policy = new SourcePolicy();
  const { item, zotero, doc, state, old } = fixture();
  let calls = 0;
  zotero.HTTP.download = async () => {
    calls++;
    throw Object.assign(new Error("HTTP 403"), { status: 403 });
  };
  for (let i = 0; i < 2; i++) {
    const updater = new PDFUpdater(
      zotero,
      async () => doc,
      undefined,
      undefined,
      policy,
    );
    await assert.rejects(
      updater.update(item, new Operation()),
      /HTTP 403|access blocked/,
    );
  }
  assert.equal(calls, 1);
  assert.equal(old.deleted, false);
  assert.equal(state.imported.length, 0);
  assert.equal(state.removed.length, 2);
});

test("annotated published PDFs are skipped before resolving or downloading anything", async () => {
  const { item, state, zotero, old, allAttachments } = fixture();
  for (const separate of [false, true]) {
    state.annotations = separate ? [] : ["highlight"];
    if (separate)
      allAttachments.push({
        ...old,
        id: 9,
        key: "ANNOTATED",
        getAnnotations: () => ["highlight"],
      });
    zotero.Attachments.getFileResolvers = () => {
      throw new Error("No PDF resolution allowed");
    };
    const updater = new PDFUpdater(zotero, async () => {
      throw new Error("No article request allowed");
    });
    assert.equal(await updater.update(item, new Operation()), "annotated");
    assert.equal(old.deleted, false);
    assert.equal(state.downloads, 0);
  }
});

test("an arXiv-to-publication transition replaces its manuscript only after a valid formal PDF", async () => {
  for (const type of ["conferencePaper", "journalArticle"]) {
    for (const annotated of [false, true]) {
      const { item, state, updater, operation, old } = fixture();
      item.data.itemType = type;
      item.data.extra += "\nPreprint URL: https://arxiv.org/abs/2501.01234";
      old.getField = (field) =>
        field === "url" ? "https://arxiv.org/pdf/2501.01234v1" : "Full Text";
      state.annotations = annotated ? ["highlight"] : [];
      assert.equal(
        await updater.update(item, operation),
        annotated ? "annotated" : "added",
      );
      assert.equal(old.deleted, !annotated);
      assert.equal(state.downloads, annotated ? 0 : 1);
    }
  }
});

test("annotations arriving during the import transaction roll back the new file and old-file deletion", async () => {
  const { item, state, updater, operation, old } = fixture();
  state.trashing = () => {
    state.annotations.push("new annotation");
  };
  await assert.rejects(updater.update(item, operation), /annotations changed/);
  assert.equal(old.deleted, false);
  assert.equal(state.imported.length, 0);
});

test("ScienceDirect citation links are resolved by its translator before downloading", async () => {
  const { item, operation, updater, zotero, doc, state } = fixture();
  doc.location.href =
    "https://www.sciencedirect.com/science/article/pii/S1569843222003296";
  let translated = 0;
  let pdfURL;
  zotero.Utilities.Internal.getFileFromDocument = async (page) => {
    assert.equal(page, doc);
    translated++;
    return { url: "https://pdf.sciencedirectassets.com/current.pdf" };
  };
  const download = zotero.HTTP.download;
  zotero.HTTP.download = (url, ...args) => {
    pdfURL = url;
    return download(url, ...args);
  };
  assert.equal(await updater.update(item, operation), "added");
  assert.equal(translated, 1);
  assert.equal(pdfURL, "https://pdf.sciencedirectassets.com/current.pdf");
  assert.equal(state.downloads, 1);
});

test("ScienceDirect without an available translated PDF does not download its intermediate citation link", async () => {
  const { item, operation, updater, zotero, doc, state } = fixture();
  doc.location.href =
    "https://www.sciencedirect.com/science/article/pii/S1569843222003296";
  zotero.Utilities.Internal.getFileFromDocument = async () => false;
  assert.equal(await updater.update(item, operation), "unavailable");
  assert.equal(state.downloads, 0);
});

test("PDF updates do not inspect embedded annotations or pre-scan supplementary files", async () => {
  const { item, state, updater, operation, old, allAttachments } = fixture();
  old.hasEmbeddedAnnotations = async () =>
    assert.fail("Unexpected embedded annotation scan");
  let reads = 0;
  allAttachments.push({
    ...old,
    id: 9,
    key: "SUPPLEMENT",
    get attachmentHash() {
      reads++;
      return Promise.resolve("supplement");
    },
  });
  assert.equal(await updater.update(item, operation), "added");
  assert.equal(state.downloads, 1);
  assert.equal(reads, 1, "Only hash for deduplication");
});

test("DOI-linked open files can fill a missing PDF but never replace a user's copy", async () => {
  for (const missing of [false, true]) {
    const { item, state, operation, zotero, allAttachments, old } = fixture();
    if (missing) allAttachments.length = 0;
    const requests = [];
    zotero.Utilities.Internal.getOpenAccessPDFURLs = async (doi) => {
      assert.equal(doi, published.DOI);
      requests.push("oa");
      return [
        {
          url: "https://arxiv.org/pdf/2501.12345",
          version: "submittedVersion",
        },
        { url: "file:///invalid", version: "publishedVersion" },
        {
          url: "https://repo.example/accepted.pdf",
          version: "acceptedVersion",
        },
        { url: "https://repo.example/paper.pdf", version: "publishedVersion" },
      ];
    };
    const download = zotero.HTTP.download;
    zotero.HTTP.download = async (url, ...rest) => {
      requests.push(url);
      return download(url, ...rest);
    };
    const updater = new PDFUpdater(zotero, async () => {
      throw new Error("HTTP 403");
    });
    if (missing) {
      assert.equal(await updater.update(item, operation), "added");
      assert.deepEqual(requests, ["oa", "https://repo.example/paper.pdf"]);
      assert.equal(state.imported.length, 1);
    } else {
      await assert.rejects(updater.update(item, operation), /HTTP 403/);
      assert.deepEqual(requests, []);
      assert.equal(old.deleted, false);
    }
  }
});

test("cancelling an open access lookup prevents late imports", async () => {
  const { item, state, operation, zotero, allAttachments } = fixture();
  allAttachments.length = 0;
  zotero.Utilities.Internal.getOpenAccessPDFURLs = async () => {
    operation.cancel();
    return [{ url: "https://repo.example/a.pdf", version: "acceptedVersion" }];
  };
  const updater = new PDFUpdater(zotero, async () => {
    throw new Error("HTTP 403");
  });
  await assert.rejects(updater.update(item, operation), /cancelled/i);
  assert.equal(state.downloads, 0);
});

test("PDF only uses a verified DOI without rewriting the preprint or later downgrading its file", async () => {
  const { item, zotero, doc, state, operation, old } = arxivFixture();
  const before = item.toJSON();
  const pages = [];
  const updater = new PDFUpdater(
    zotero,
    async (url) => {
      pages.push(url);
      return doc;
    },
    undefined,
    async () => assert.fail("unexpected downgrade"),
  );
  assert.equal(
    await updater.update(item, operation, async () => published),
    "added",
  );
  assert.deepEqual(pages, ["https://doi.org/" + published.DOI]);
  assert.equal(old.deleted, true);
  assert.deepEqual(item.toJSON(), before);
  assert.equal(
    await updater.update(item, operation, async () => undefined),
    "skipped",
  );
  assert.equal(state.downloads, 1);
});

test("open access does not retry a conflicting article or a failed local import", async () => {
  for (const conflict of [true, false]) {
    const { item, state, operation, updater, zotero, allAttachments } =
      fixture();
    allAttachments.length = 0;
    let requests = 0;
    zotero.Utilities.Internal.getOpenAccessPDFURLs = async () => {
      requests++;
      return [];
    };
    if (conflict) state.doi = "10.1000/different";
    else
      state.saving = async () => {
        throw new Error("Import failed");
      };
    await assert.rejects(
      updater.update(item, operation),
      conflict ? /article identity/ : /Import failed/,
    );
    assert.equal(requests, 0);
    assert.equal(state.imported.length, 0);
  }
});

test("a DOI stored only in the URL resolves without falling back to a retained preprint DOI", async () => {
  const { item, state, operation, updater, zotero } = fixture();
  zotero.Attachments.getFileResolvers = () => [];
  item.data.DOI = "10.48550/arXiv.2501.01234";
  assert.equal(await updater.update(item, operation), "skipped");
  assert.equal(state.downloads, 0);
  item.data.DOI = "";
  item.data.url = "https://doi.org/" + published.DOI;
  assert.equal(await updater.update(item, operation), "added");
  assert.equal(state.downloads, 1);
});

test("Journal of Radars resolves the bilingual DOI and ignores the article self-link", async () => {
  for (const conflict of [false, true]) {
    const { item, state, doc, zotero, updater, operation } = fixture();
    item.data.title =
      "A Progressive EEG-supervised Method for Contactless Sleep Monitoring";
    item.data.DOI = "10.12000/JR26120";
    state.doi = conflict ? "10.12000/JR26121" : item.data.DOI;
    state.title = "基于脑电信息监督的渐进式非接触睡眠监测方法";
    doc.location.href = "https://radars.ac.cn/cn/article/doi/10.12000/JR26120";
    const preview =
      "https://radars.ac.cn//cn/article/pdf/preview/10.12000/JR26120.pdf";
    const query = doc.querySelectorAll;
    doc.querySelectorAll = (selector) => {
      if (selector.includes(".articleEn"))
        return [{ textContent: item.data.title }];
      if (selector.includes(".pdfview"))
        return [preview.replace("120.pdf", "121.pdf"), preview].map((url) => ({
          getAttribute: () => url,
        }));
      if (selector.includes("citation_pdf_url"))
        return [{ getAttribute: () => doc.location.href }];
      return query(selector);
    };
    const download = zotero.HTTP.download;
    zotero.HTTP.download = (url, ...args) => {
      assert.equal(url, preview);
      return download(url, ...args);
    };
    if (conflict) {
      await assert.rejects(updater.update(item, operation), /article identity/);
      assert.equal(state.downloads, 0);
    } else {
      assert.equal(await updater.update(item, operation), "added");
      assert.equal(state.downloads, 1);
    }
  }
});

test("an HTML security page with a PDF filename cannot replace an existing attachment", async () => {
  const { item, state, zotero, updater, operation } = fixture();
  state.sample = "\r\n   <!DOCTYPE html><title>安全验证</title>";
  let target;
  await assert.rejects(updater.update(item, operation), (error) => {
    target = error.blockedPDF;
    return target?.url === "https://publisher.example/current.pdf";
  });
  assert.deepEqual(state.trashed, []);
  assert.equal(state.imported.length, 0);
  zotero.BrowserRequest = {
    downloadPDFViaViewer: async (url) => {
      assert.equal(url, target.url);
      state.sample = "%PDF-1.6";
    },
  };
  assert.equal(
    await updater.update(item, operation, undefined, { viewerPDF: target }),
    "added",
  );
  assert.equal(state.imported.length, 1);
  assert.equal(state.downloads, 1);
});

test("supported publisher interstitials use Zotero without unsolicited viewer windows", async () => {
  const { item, state, zotero, updater, operation } = fixture();
  state.downloading = async () => {
    throw Object.assign(new Error("HTTP 403"), { status: 403 });
  };
  zotero.BrowserRequest = {
    getEntryForURL: () => ({}),
    downloadPDF: async (url, path, options) => {
      assert.equal(options.shouldDisplayCaptcha, false);
      assert.equal(url, "https://publisher.example/current.pdf");
      assert.match(path, /document.pdf$/);
    },
  };
  assert.equal(await updater.update(item, operation), "added");
  assert.equal(state.imported.length, 1);
});

test("a local drop can only fill a missing PDF and never triggers a network request", async () => {
  const { item, state, operation, updater, zotero, allAttachments } = fixture();
  const options = { localPDF: "/tmp/selected.pdf" };
  const imported = [];
  zotero.Attachments.importFromFile = async (args) => imported.push(args);
  zotero.File.pathToFile = (path) => ({ path, isFile: () => true });
  assert.equal(
    await updater.update(item, operation, undefined, options),
    "skipped",
  );
  assert.equal(imported.length, 0);
  allAttachments.length = 0;
  state.sample = "  <!DOCTYPE html><title>Just a moment...</title>";
  await assert.rejects(
    updater.update(item, operation, undefined, options),
    /not a PDF/,
  );
  assert.equal(imported.length, 0);
  state.sample = "%PDF-1.6";
  assert.equal(
    await updater.update(item, operation, undefined, options),
    "added",
  );
  assert.equal(imported.length, 1);
  assert.equal(imported[0].parentItemID, item.id);
  assert.equal(imported[0].file.path, options.localPDF);
  assert.equal(state.downloads, 0);
  assert.deepEqual(state.trashed, []);
});

test("a PDF added or a cancellation during local validation prevents a second attachment", async () => {
  for (const cancel of [true, false]) {
    const { item, operation, updater, zotero, allAttachments, old } = fixture();
    allAttachments.length = 0;
    zotero.File.pathToFile = (path) => ({ path, isFile: () => true });
    zotero.File.getBinaryContentsAsync = async () => {
      if (cancel) operation.cancel();
      else allAttachments.push(old);
      return "%PDF-1.6";
    };
    zotero.Attachments.importFromFile = async () =>
      assert.fail("Unexpected import");
    const pending = updater.update(item, operation, undefined, {
      localPDF: "/tmp/test.pdf",
    });
    if (cancel) await assert.rejects(pending, /cancelled/);
    else assert.equal(await pending, "skipped");
  }
});

test("automatic browser transfer follows publisher and open-copy attempts and keeps annotation guards", async () => {
  for (const outcome of [
    "open",
    "browser",
    "annotated",
    "throttled",
    "login",
    "changed",
  ]) {
    const { item, zotero, state, allAttachments, operation } = fixture();
    if (outcome !== "annotated") allAttachments.length = 0;
    else state.annotations = [{}];
    const requests = [];
    const resolve = async () => {
      requests.push("publisher");
      throw Object.assign(new Error("Access denied"), {
        status: outcome === "throttled" ? 429 : 403,
      });
    };
    zotero.Utilities.Internal.getOpenAccessPDFURLs = async () => {
      requests.push("open");
      return outcome === "open"
        ? [
            {
              url: "https://repository.example/paper.pdf",
              version: "publishedVersion",
            },
          ]
        : [];
    };
    const browser = {
      download: async (paper) => {
        requests.push("browser");
        assert.equal(paper.doi, published.DOI);
        if (outcome === "login") state.sample = "<html>Verify</html>";
        if (outcome === "changed") item.data.title = "Edited while waiting";
      },
    };
    const updater = new PDFUpdater(
      zotero,
      resolve,
      undefined,
      undefined,
      undefined,
      browser,
    );
    const task = updater.update(item, operation);
    if (outcome === "annotated") assert.equal(await task, "annotated");
    else if (
      outcome === "login" ||
      outcome === "changed" ||
      outcome === "throttled"
    )
      await assert.rejects(task, /HTML|changed|429/);
    else assert.equal(await task, "added");
    assert.equal(
      state.imported.length,
      ["open", "browser"].includes(outcome) ? 1 : 0,
    );
    assert.deepEqual(
      requests,
      outcome === "annotated"
        ? []
        : ["throttled", "open"].includes(outcome)
          ? ["publisher", "open"]
          : ["publisher", "open", "browser"],
    );
  }
});
