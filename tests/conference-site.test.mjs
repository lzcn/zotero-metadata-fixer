import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PublicationFinder } from "../.tests-build/providers.js";
import { MetadataRetriever } from "../.tests-build/translate.js";
import { conferenceSiteMetadata } from "../.tests-build/conference-site.js";
import {
  officialPublicationURL,
  conferenceSiteHint,
} from "../.tests-build/identifiers.js";
import { Runtime } from "../.tests-build/runtime.js";
import { en } from "../.tests-build/strings.js";
import { buildRepairPlan } from "../.tests-build/repair.js";
import { applyPlan } from "../.tests-build/update.js";
import { FakeItem, hostFor } from "./helpers.mjs";

const fixture = await readFile(
  new URL("fixtures/neurips-beyond-selection.html", import.meta.url),
  "utf8",
);
const work = JSON.parse(fixture.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1]);
const url = "https://neurips.cc/virtual/2026/poster/151663";
const documentFor = (record = work, title = work.name) => ({
  querySelectorAll: () => [{ textContent: JSON.stringify(record) }],
  querySelector: (selector) =>
    selector === "h1.event-title" ? { textContent: title } : null,
});
const link = (href, title = work.name) => ({
  getAttribute: () => href,
  textContent: title,
});

for (const [conference, host, id] of [
  ["ICML", "icml.cc", "66328"],
  ["ICLR", "iclr.cc", "10006831"],
]) {
  const html = await readFile(
    new URL(`fixtures/${conference.toLowerCase()}-2026.html`, import.meta.url),
    "utf8",
  );
  const record = JSON.parse(html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1]);
  test(`${conference} venue hints resolve official records before broad indexes or private forums`, async () => {
    const item = new FakeItem();
    Object.assign(item.data, {
      itemType: "conferencePaper",
      title: record.name,
      proceedingsTitle: conference,
      date: "2026",
      url: "",
      archiveID: "",
      creators: [
        {
          firstName: record.author[0].name.split(" ")[0],
          lastName: record.author[0].name.split(" ").at(-1),
          creatorType: "author",
        },
      ],
    });
    const pageURL = `https://${host}/virtual/2026/poster/${id}`;
    const requests = [];
    const finder = new PublicationFinder({
      text: async (value) => {
        requests.push(value);
        return "official list";
      },
      html: () => ({
        querySelectorAll: () => [
          link(pageURL, record.name),
          link(url, record.name),
        ],
      }),
    });
    for (const name of [
      "related",
      "crossref",
      "openAlex",
      "dblp",
      "openreview",
    ])
      finder[name] = async () =>
        assert.fail("Verified official hint should stop discovery");
    const retriever = new MetadataRetriever(
      {},
      finder,
      {},
      () => true,
      async () => documentFor(record, record.name),
    );
    let metadata;
    const lookup = await finder.find(item, false, async (candidate) => {
      metadata = await retriever.candidate(candidate);
      Runtime.prototype.validatePublication.call(
        { s: en },
        item,
        candidate,
        metadata,
      );
      return true;
    });
    assert.equal(lookup.candidates[0].url, pageURL);
    assert.deepEqual(lookup.warnings, []);
    assert.equal(metadata.proceedingsTitle, `${conference} 2026`);
    assert.equal(metadata.date, "2026");
    assert.equal(metadata.DOI, undefined);
    assert.equal(metadata.creators.length, record.author.length);
    assert.equal(officialPublicationURL(pageURL), true);
    await finder.conferenceSite(item, `${conference} 2026`);
    assert.deepEqual(requests, [`https://${host}/virtual/2026/papers.html`]);
    assert.throws(
      () => conferenceSiteMetadata(documentFor(work), pageURL),
      /Unverified/,
    );
  });
}

test("conference hints recognize names and NIPS while rejecting unsupported or yearless venues", () => {
  for (const [name, expected] of [
    ["NIPS 2016", "NeurIPS"],
    ["Advances in Neural Information Processing Systems 2026", "NeurIPS"],
    ["International Conference on Machine Learning 2026", "ICML"],
    ["International Conference on Learning Representations 2026", "ICLR"],
  ])
    assert.equal(conferenceSiteHint(name).conference, expected);
  for (const name of [
    "ICLR",
    "CVPR 2026 Workshops",
    "CVPRW 2026",
    "2026",
    "ICML 26",
  ])
    assert.equal(conferenceSiteHint(name), undefined);
});

test("a poster outside the official paper list cannot be promoted to the main conference", async () => {
  let active = true;
  const finder = { conferenceSite: async () => [] };
  const retriever = new MetadataRetriever(
    {},
    finder,
    {},
    () => active,
    async () => documentFor(),
  );
  await assert.rejects(retriever.url(url), /not in the official paper list/);
  finder.conferenceSite = async () => {
    active = false;
    return [];
  };
  await assert.rejects(retriever.url(url), /cancelled/);
});

test("arXiv conference hints resolve Beyond Selection before broad indexes", async () => {
  const item = new FakeItem();
  Object.assign(item.data, {
    title: work.name,
    url: "http://arxiv.org/abs/2609.35232",
    archiveID: "arXiv:2609.35232",
    DOI: "10.48550/arXiv.2609.35232",
    creators: [{ firstName: "Rui", lastName: "Zhong", creatorType: "author" }],
  });
  const before = item.toJSON();
  const requests = [];
  const finder = new PublicationFinder({
    text: async (value) => {
      requests.push(value);
      return "official list";
    },
    html: () => ({
      querySelectorAll: () => [
        link("/virtual/2026/poster/151663"),
        link("https://example.org/virtual/2026/poster/151663"),
        link("/virtual/2025/poster/151663"),
        link("/virtual/2026/workshop/151663"),
        link("/virtual/2026/poster/999", "Another paper"),
      ],
    }),
  });
  finder.related = async (_, hint) => {
    hint("Accepted at NeurIPS 2026 (Spotlight). Code: https://example.org");
    return [];
  };
  for (const name of [
    "crossref",
    "openAlex",
    "dblp",
    "openreview",
    "googleScholar",
  ])
    finder[name] = async () => assert.fail("Unnecessary broad search");
  const retriever = new MetadataRetriever(
    {},
    finder,
    {},
    () => true,
    async () => documentFor(),
  );
  let metadata;
  const lookup = await finder.find(item, true, async (candidate) => {
    metadata = await retriever.candidate(candidate);
    Runtime.prototype.validatePublication.call(
      { s: en },
      item,
      candidate,
      metadata,
    );
    return true;
  });
  assert.deepEqual(requests, ["https://neurips.cc/virtual/2026/papers.html"]);
  assert.equal(lookup.candidates.length, 1);
  assert.deepEqual(lookup.warnings, []);
  assert.equal(metadata.itemType, "conferencePaper");
  assert.equal(metadata.proceedingsTitle, "NeurIPS 2026");
  assert.equal(metadata.date, "2026");
  assert.equal(metadata.DOI, undefined);
  const host = hostFor(item);
  await applyPlan(
    item,
    buildRepairPlan(item, metadata, host, undefined, true),
    host,
    true,
  );
  assert.equal(item.getField("url"), url);
  assert.equal(item.getField("DOI"), "");
  assert.equal(item.id, 42);
  for (const field of [
    "tags",
    "collections",
    "relations",
    "notes",
    "attachments",
  ])
    assert.deepEqual(item.data[field], before[field]);
  assert.throws(
    () =>
      Runtime.prototype.validatePublication.call(
        { s: en },
        item,
        lookup.candidates[0],
        {
          ...metadata,
          creators: [{ firstName: "Other", lastName: "Author" }],
        },
      ),
    /Unverified/,
  );
});

test("NeurIPS lookup needs a conference-year hint and never infers acceptance from it", async () => {
  const finder = new PublicationFinder({
    text: async () => assert.fail("No conference hint"),
  });
  assert.deepEqual(await finder.conferenceSite(new FakeItem(), ""), []);
  assert.deepEqual(await finder.conferenceSite(new FakeItem(), "NeurIPS"), []);
  finder.net = {
    text: async () => "<html></html>",
    html: () => ({ querySelectorAll: () => [] }),
  };
  assert.deepEqual(
    await finder.conferenceSite(new FakeItem(), "Accepted at NeurIPS 2026"),
    [],
  );
});

test("NeurIPS metadata rejects missing, conflicting and ambiguous official records", () => {
  for (const record of [
    { ...work, creditText: "NeurIPS 2025" },
    { ...work, name: "Unrelated paper" },
    { ...work, author: [] },
    { ...work, author: [{ "@type": "Person", name: "" }] },
    [work, work],
    null,
  ])
    assert.throws(
      () => conferenceSiteMetadata(documentFor(record), url),
      /Unverified/,
    );
  assert.equal(officialPublicationURL(url), true);
  for (const value of [
    "https://neurips.cc/virtual/2026/papers.html",
    "https://neurips.cc/virtual/2026/workshop/151663",
    "https://example.org/virtual/2026/poster/151663",
    "https://constructor/virtual/2026/poster/151663",
  ]) {
    assert.equal(officialPublicationURL(value), false);
    assert.throws(
      () => conferenceSiteMetadata(documentFor(), value),
      /Unverified/,
    );
  }
});

test("CVPR list and attachment links stay within one main conference year", async () => {
  const item = new FakeItem();
  const page =
    "https://openaccess.thecvf.com/content/CVPR2026/html/Yuan_Seeing_Through_the_Noise_Improving_Infrared_Small_Target_Detection_and_CVPR_2026_paper.html";
  const pdf = page.replace("/html/", "/papers/").replace(".html", ".pdf");
  Object.assign(item.data, {
    title:
      "Seeing Through the Noise: Improving Infrared Small Target Detection and Segmentation from Noise Suppression Perspective",
    extra: "Conference: CVPR 2026",
    creators: [
      { firstName: "Maoxun", lastName: "Yuan", creatorType: "author" },
    ],
  });
  const requests = [];
  const finder = new PublicationFinder({
    text: async (url) => {
      requests.push(url);
      return "list";
    },
    html: () => ({
      querySelectorAll: () =>
        [
          page,
          page.replace("CVPR2026", "CVPR2026W"),
          page.replace("CVPR2026", "CVPR2025"),
          page.replace("thecvf.com", "thecvf.com.invalid"),
        ].map((url) => link(url, item.data.title)),
    }),
  });
  const verify = async (candidate) => candidate.url === page;
  const direct = await finder.find(item, true, verify, [pdf + "#page=1"]);
  assert.equal(direct.candidates[0].url, page);
  assert.deepEqual(requests, []);
  const listed = await finder.find(item, true, verify, [
    pdf.replace("Yuan_", "Other_"),
    pdf,
  ]);
  assert.deepEqual(requests, [
    "https://openaccess.thecvf.com/CVPR2026?day=all",
  ]);
  assert.deepEqual(
    listed.candidates.map((c) => c.url),
    [page],
  );
  assert.equal(listed.candidates[0].venue, "CVPR 2026");
});
