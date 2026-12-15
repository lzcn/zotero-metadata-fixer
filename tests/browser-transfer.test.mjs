import test from "node:test";
import assert from "node:assert/strict";
import { BrowserTransfer } from "../.tests-build/browser-transfer.js";
import { Operation } from "../.tests-build/operation.js";
import {
  pdfURL,
  intermediate,
  publisherPDF,
} from "../browser-extension/article.js";

const paper = {
  missing: true,
  url: "https://doi.org/10.1000/right",
  doi: "10.1000/right",
  title: "Recovering small objects from large noisy images",
  creators: [{ firstName: "Zhi", lastName: "Lu" }],
};
const page = {
  url: "https://journal.example/paper",
  titles: [paper.title],
  doi: paper.doi,
  authors: ["Zhi Lu"],
};
function setup() {
  const operation = new Operation();
  const endpoints = {};
  const launches = [];
  const writes = [];
  const z = {
    Server: { port: 23119, Endpoints: endpoints },
    getMainWindow: () => ({ crypto }),
    launchURL: (url) => launches.push(url),
    logError() {},
    File: {
      putNetworkStream: async (path, stream, n) => {
        writes.push(path);
        return n;
      },
    },
  };
  const session = new BrowserTransfer(z, operation, "default", () => {});
  const call = (data, headers = {}) => {
    const endpoint = new endpoints["/metadata-fixer/transfer"]();
    return endpoint.init({
      data,
      headers: {
        "zotero-allowed-request": new URL(launches[0]).hash.slice(1),
        "content-type": "application/json",
        ...headers,
      },
    });
  };
  const json = async (data) => JSON.parse((await call(data))[2]);
  const upload = (id, size = 1234) =>
    call(
      {},
      {
        "x-metadata-job": id,
        "content-type": "application/pdf",
        "content-length": size,
      },
    );
  return {
    z,
    operation,
    session,
    launches,
    endpoints,
    call,
    json,
    upload,
    writes,
  };
}

test("browser session binds verified bytes to one pending item and rejects replays", async () => {
  const {
    operation,
    session,
    endpoints,
    launches,
    call,
    json,
    upload,
    writes,
  } = setup();
  const pending = session.download(paper, "/tmp/first");
  assert.equal(
    await call({ action: "next" }, { "zotero-allowed-request": "wrong" }),
    403,
  );
  const { id, url } = await json({ action: "next" });
  assert.equal(url, paper.url);
  assert.equal(await upload(id), 400);
  for (const conflict of [
    { doi: "10.1000/wrong" },
    { doi: "" },
    { titles: ["Wrong publication"] },
    { url: "file:///etc/hosts" },
  ]) {
    assert.equal(
      (await json({ action: "check", id, ...page, ...conflict })).matched,
      false,
    );
    assert.equal(await upload(id), 400);
  }
  assert.equal((await json({ action: "check", id, ...page })).matched, true);
  assert.equal(await upload(id, 101 * 1024 * 1024), 400);
  assert.equal(await upload(id), 204);
  await pending;
  const next = session.download(paper, "/tmp/second");
  assert.equal(launches.length, 1);
  assert.equal(await upload(id), 400);
  assert.deepEqual(writes, ["/tmp/first"]);
  operation.cancel();
  await assert.rejects(next, /disconnected/);
  assert.deepEqual(Object.keys(endpoints), []);
});

test("a paper with no DOI requires the same origin, a matching title and authors", async () => {
  const { session, operation, json, call } = setup();
  const pending = session.download(
    { ...paper, url: page.url, doi: undefined },
    "/tmp/item",
  );
  const { id } = await json({ action: "next" });
  for (const conflict of [
    { url: "https://wrong.example/" },
    { authors: [] },
    { authors: ["Mary Yang"] },
  ]) {
    assert.equal(
      (await json({ action: "check", id, ...page, ...conflict })).matched,
      false,
    );
  }
  assert.equal((await json({ action: "check", id, ...page })).matched, true);
  await call({ id, action: "failed" });
  await assert.rejects(pending, /unavailable/);
  operation.cancel();
});

test("stopping during a stream drains the write before the staged file is released", async () => {
  const { session, operation, z, json, upload, endpoints } = setup();
  let release;
  const pending = session.download(paper, "/tmp/paper");
  z.File.putNetworkStream = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const { id } = await json({ action: "next" });
  await json({ id, action: "check", ...page });
  const writing = upload(id);
  assert.equal(await upload(id), 400);
  operation.cancel();
  assert.deepEqual(Object.keys(endpoints), []);
  release(1234);
  assert.equal(await writing, 400);
  await assert.rejects(pending, /transfer failed/);
});

test("PDF links stay on the publisher or its document host and exclude supplements", () => {
  for (const base of [
    "https://www.nature.com/articles/a",
    "https://dl.acm.org/doi/a",
    "https://any-journal.example/a",
  ]) {
    assert.equal(pdfURL("/file.pdf", base), new URL(base).origin + "/file.pdf");
    for (const link of [
      "javascript:alert(1)",
      "/supplement.pdf",
      "/appendix.pdf",
      "https://unsafe.example/file.pdf",
      base + "#x",
      "http://127.0.0.1/test.pdf",
    ])
      assert.equal(pdfURL(link, base), undefined);
  }
  const asset = "https://pdf.sciencedirectassets.com/file.pdf";
  assert.equal(pdfURL(asset, "https://www.sciencedirect.com/article"), asset);
  assert.equal(
    pdfURL(asset, "https://notsciencedirect.com/article"),
    undefined,
  );
  assert.equal(
    intermediate({ querySelector: () => ({ content: "0;URL=/article.pdf" }) }),
    "/article.pdf",
  );
});

test("browser rejects links to other articles on the same publication site", () => {
  const site = "https://journal.example/article";
  assert.equal(
    pdfURL("/doi/pdf/10.1234/wrong", site, "10.1234/right"),
    undefined,
  );
  assert.equal(
    pdfURL("/doi/pdf/10.1234%2Fwrong", site, "10.1234/right"),
    undefined,
  );
  assert.equal(
    pdfURL(
      "/content/pdf/10.1234/RIGHT.pdf",
      site,
      "https://doi.org/10.1234/right",
    ),
    "https://journal.example/content/pdf/10.1234/RIGHT.pdf",
  );
  assert.equal(
    pdfURL(
      "/stamp/stamp.jsp?arnumber=333",
      "https://ieeexplore.ieee.org/document/444",
    ),
    undefined,
  );
  assert.equal(
    pdfURL(
      "/science/article/pii/S333/pdfft",
      "https://www.sciencedirect.com/science/article/pii/S444",
    ),
    undefined,
  );
});

const traffic = {
  url: "https://www.sciencedirect.com/science/article/pii/S0968090X25000877",
  doi: "10.1016/j.trc.2025.105083",
  title:
    "Harmonizing recurring patterns and non-recurring trends in traffic datasets for enhanced estimation of missing information",
};
test("the publisher PDF entry and asset must refer to the verified article", () => {
  const entry = traffic.url + "/pdfft?pid=1-s2.0-S0968090X25000877-main.pdf";
  const asset =
    "https://pdf.sciencedirectassets.com/271729/1-s2.0-S0968090X25X00048/1-s2.0-S0968090X25000877/main.pdf";
  assert.equal(publisherPDF(traffic, entry), "entry");
  assert.equal(publisherPDF(traffic, asset), "file");
  for (const url of [
    asset.replace("00877", "00870"),
    entry.replace("00877-main", "00870-main"),
    asset.replace("main.pdf", "supplement.pdf"),
    asset.replace("assets.com", "assets.com.example"),
  ])
    assert.equal(publisherPDF(traffic, url), undefined);
});

test("native PDF collection requires the exact filename and matching document DOI", async () => {
  for (const outcome of [
    "fresh",
    "present",
    "stale",
    "wrong",
    "citation",
    "truncated",
    "symlink",
    "cancel",
  ]) {
    const { z, session, operation, json, call, writes } = setup();
    let exists = outcome !== "fresh";
    const input = "/Downloads/1-s2.0-S0968090X25000877-main.pdf";
    z.File.pathToFile = (path) => {
      assert.equal(path, input);
      return {
        exists: () => exists,
        isSymlink: () => outcome === "symlink",
        isFile: () => true,
        fileSize: 250,
      };
    };
    const content =
      outcome === "citation"
        ? "Reference " + traffic.doi
        : "<prism:doi>" +
          (outcome === "wrong" ? "10.1000/wrong" : traffic.doi) +
          "</prism:doi>";
    const file = new TextEncoder().encode(
      "%PDF-1.7\n" + content + (outcome === "truncated" ? "" : "\n%%EOF"),
    );
    z.getMainWindow = () => ({
      crypto,
      TextDecoder,
      ChromeUtils: {
        importESModule: () => ({
          Downloads: { getSystemDownloadsDirectory: async () => "/Downloads" },
        }),
      },
      PathUtils: { join: (...parts) => parts.join("/") },
      IOUtils: {
        read: async (path) => {
          assert.equal(path, input);
          if (outcome === "cancel") operation.cancel();
          return file;
        },
        write: async (path, bytes) => {
          assert.equal(bytes, file);
          writes.push(path);
        },
      },
    });
    const pending = session.download(
      { ...paper, ...traffic, missing: !["stale", "fresh"].includes(outcome) },
      "/stage",
    );
    const { id } = await json({ action: "next" });
    const collect = { action: "saved", id, path: "/untrusted" };
    assert.equal(await call(collect), 400);
    assert.deepEqual(
      await json({ action: "check", id, ...traffic, titles: [traffic.title] }),
      { matched: true, native: true },
    );
    if (!exists) {
      assert.deepEqual(await json(collect), { saved: false });
      exists = true;
    }
    if (["fresh", "present"].includes(outcome)) {
      assert.deepEqual(await json(collect), { saved: true });
      await pending;
      assert.deepEqual(writes, ["/stage"]);
    } else {
      const rejected = assert.rejects(pending, /Cannot collect/);
      assert.equal(await call(collect), 400);
      await rejected;
      assert.deepEqual(writes, []);
    }
    operation.cancel();
  }
});
