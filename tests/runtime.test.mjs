import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { FakeItem, hostFor, published } from "./helpers.mjs";

globalThis.Zotero = {
  locale: "en-US",
  Libraries: { get: () => ({ filesEditable: true }) },
  logError() {},
};
globalThis.MLRootURI = "file:///test/";
const { Runtime } = await import("../.tests-build/runtime.js");
const { CONFERENCE_SETTINGS_PREF, DEFAULT_CONFERENCE_RULES } = await import(
  "../.tests-build/conferences.js"
);

function runFixture(item) {
  const runtime = new Runtime();
  runtime.updatePDF = async () => "skipped";
  runtime.host = (token) => ({
    ...hostFor(item),
    active: () => runtime.alive && runtime.generation === token,
  });
  runtime.retriever = {
    retrieve: async () => ({ ...published, publicationEvidence: "identifier" }),
  };
  const state = { previews: 0, progress: null };
  runtime.open = (_, data) => {
    if (data.kind === "progress") {
      state.progress = data;
      return {
        window: {
          closed: false,
          renderProgress() {},
          close() {
            this.closed = true;
          },
        },
        result: new Promise(() => {}),
      };
    }
    state.previews++;
    throw new Error("Unexpected confirmation dialog: " + data.kind);
  };
  const win = {
    ZoteroPane: {
      getSelectedItems: () => [item],
      selectItem: (itemID) => {
        win.selectedItemID = itemID;
      },
    },
    focus() {
      win.focused = true;
    },
  };
  return { runtime, state, win };
}

function fixFixture(item = new FakeItem()) {
  const fixture = runFixture(item);
  const { runtime, state } = fixture;
  const calls = [];
  item.data.title = published.title;
  runtime.finder = {
    find: async () => {
      calls.push("find");
      return {
        candidates: [
          {
            source: "Crossref",
            publicationEvidence: "index",
            title: published.title,
            doi: published.DOI,
            venue: published.publicationTitle,
            authors: ["Zhi Lu"],
            year: 2026,
          },
        ],
        warnings: [],
        answered: 1,
      };
    },
  };
  runtime.retriever = {
    candidate: async () => {
      calls.push("published metadata");
      return { ...published, publicationEvidence: "identifier" };
    },
    retrieveCurrent: async () => {
      calls.push("current metadata");
      return {
        metadata: {
          ...item.toJSON(),
          abstractNote: "Current version abstract",
        },
        source: "arXiv",
        warnings: [],
      };
    },
  };
  return { ...fixture, calls, item };
}

test("Update Metadata checks preprint status and uses published metadata and updates in place without prompting", async () => {
  const { runtime, win, state, calls, item } = fixFixture();
  await runtime.run(win, "update");
  assert.deepEqual(calls, ["find", "published metadata"]);
  assert.equal(item.id, 42);
  assert.equal(item.itemType, "journalArticle");
  assert.deepEqual(item.data.attachments, [7]);
  assert.match(item.data.extra, /Preprint URL:/);
});

test("Update Metadata falls back to current preprint metadata when no publication is found", async () => {
  const { runtime, win, state, calls, item } = fixFixture();
  runtime.finder.find = async () => {
    calls.push("find");
    return { candidates: [], warnings: [], answered: 5 };
  };
  await runtime.run(win, "update");
  assert.deepEqual(calls, ["find", "current metadata"]);
  assert.equal(item.itemType, "preprint");
  assert.equal(item.getField("abstractNote"), "Current version abstract");
  assert.match(state.progress.rows[0].detail, /No publication/);
});

test("Update Metadata directly retrieves metadata for a published item without publication discovery", async () => {
  const item = new FakeItem();
  Object.assign(item.data, published);
  item.itemTypeID = 2;
  const { runtime, win, calls, state } = fixFixture(item);
  await runtime.run(win, "update");
  assert.deepEqual(calls, ["current metadata"]);
  assert.equal(item.itemType, "journalArticle");
  assert.doesNotMatch(item.data.extra, /Preprint URL:/);
});

test("Update Metadata enriches a missing published DOI without changing item identity", async () => {
  const item = new FakeItem();
  Object.assign(item.data, published);
  delete item.data.DOI;
  item.data.url = "https://publisher.example/paper";
  item.itemTypeID = 2;
  const { runtime, win, state } = fixFixture(item);
  const find = runtime.finder.find;
  runtime.finder.find = (selected, usePreprintLinks) => {
    assert.equal(usePreprintLinks, false);
    return find(selected);
  };
  await runtime.run(win, "update");
  assert.equal(item.getField("DOI"), published.DOI);
  assert.equal(item.id, 42);
  assert.deepEqual(item.data.attachments, [7]);
  assert.doesNotMatch(item.data.extra, /Preprint URL:/);
});

test("DOI-free conference metadata is accepted and an absent DOI does not erase user data", async () => {
  const item = new FakeItem();
  Object.assign(item.data, {
    itemType: "conferencePaper",
    proceedingsTitle: "ICLR 2026",
    url: "https://openreview.net/forum?id=accepted",
  });
  item.itemTypeID = 3;
  const { runtime, win, state } = fixFixture(item);
  runtime.finder.find = async () => ({
    candidates: [
      {
        source: "OpenReview",
        publicationEvidence: "index",
        title: item.getField("title"),
        authors: ["Zhi Lu"],
        venue: "ICLR 2026",
        url: item.getField("url"),
      },
    ],
    warnings: [],
    answered: 1,
  });
  runtime.retriever.candidate = async () => ({
    ...item.toJSON(),
    abstractNote: "Accepted conference paper",
  });
  await runtime.run(win, "update");
  assert.equal(item.getField("DOI"), "");
  assert.equal(item.getField("abstractNote"), "Accepted conference paper");
  assert.equal(state.progress.rows[0].status, "Updated");
  assert.deepEqual(item.data.notes, [8]);
});

test("no matching DOI remains a normal no-change result when a publication has no retrieval identifier", async () => {
  const item = new FakeItem();
  Object.assign(item.data, {
    itemType: "conferencePaper",
    proceedingsTitle: "NeurIPS",
    conferenceName: "Conference on Neural Information Processing Systems",
    url: "",
    archiveID: "",
  });
  item.itemTypeID = 3;
  const { runtime, win, state } = fixFixture(item);
  runtime.finder.find = async () => ({
    candidates: [],
    warnings: [],
    answered: 5,
  });
  runtime.retriever.retrieveCurrent = async () => {
    throw new Error("Item has no valid metadata identifier");
  };
  await runtime.run(win, "update");
  assert.equal(item.saved, 0);
  assert.equal(state.progress.rows[0].status, "No changes");
  assert.match(state.progress.rows[0].detail, /No DOI/);
});

test("Update Metadata preserves discovery warnings when current metadata succeeds", async () => {
  const { runtime, win, state, item } = fixFixture();
  runtime.finder.find = async () => ({
    candidates: [],
    warnings: ["Crossref: 429"],
    answered: 4,
  });
  await runtime.run(win, "update");
  assert.equal(item.saved, 1);
  assert.match(state.progress.rows[0].detail, /429/);
  assert.match(state.progress.rows[0].detail, /No match/);
});

test("source access warnings do not mark a successful update as a problem", async () => {
  const { runtime, win, state, item } = fixFixture();
  runtime.finder.find = async () => ({
    candidates: [
      {
        source: "Crossref",
        title: published.title,
        doi: published.DOI,
        venue: published.publicationTitle,
        authors: ["Zhi Lu"],
        year: 2026,
      },
    ],
    warnings: ["DBLP: Error: Access blocked"],
    answered: 5,
  });
  await runtime.run(win, "update");
  assert.equal(item.getField("DOI"), published.DOI);
  assert.equal(state.progress.rows[0].status, "Updated");
  assert.equal(state.progress.rows[0].problem, "");
  assert.match(state.progress.rows[0].detail, /Access blocked/);
});

test("source access warnings mark an unchanged lookup as incomplete", async () => {
  const item = new FakeItem();
  Object.assign(item.data, {
    itemType: "conferencePaper",
    proceedingsTitle: "NeurIPS",
    conferenceName: "Conference on Neural Information Processing Systems",
    url: "",
    archiveID: "",
  });
  item.itemTypeID = 3;
  const { runtime, win, state } = fixFixture(item);
  runtime.finder.find = async () => ({
    candidates: [],
    warnings: ["DBLP: Error: Access blocked"],
    answered: 5,
  });
  runtime.retriever.retrieveCurrent = async () => {
    throw new Error("Item has no valid metadata identifier");
  };
  await runtime.run(win, "update");
  assert.equal(state.progress.rows[0].status, "Incomplete");
  assert.equal(state.progress.rows[0].problem, "Access blocked");
});

test("result rows can select their item in the owner window", async () => {
  const { runtime, win, state } = fixFixture();
  await runtime.run(win, "update");
  state.progress.selectItem(42);
  assert.equal(win.selectedItemID, 42);
  assert.equal(win.focused, true);
});

test("ambiguous published matches are skipped automatically without fallback or writing", async () => {
  const { runtime, win, state, calls, item } = fixFixture();
  runtime.finder.find = async () => {
    calls.push("find");
    return {
      candidates: [
        {
          source: "Crossref",
          title: item.getField("title"),
          authors: ["Zhi Lu"],
          doi: "10.1000/one",
          venue: "Conference One",
        },
        {
          source: "DBLP",
          title: item.getField("title"),
          authors: ["Zhi Lu"],
          doi: "10.1000/two",
          venue: "Conference Two",
        },
      ],
      warnings: [],
      answered: 2,
    };
  };
  await runtime.run(win, "update");
  assert.deepEqual(calls, ["find"]);
  assert.equal(item.saved, 0);
  assert.equal(state.progress.rows[0].status, "Skipped");
  assert.match(state.progress.rows[0].detail, /No match/);
});

test("cancelling publication discovery prevents current-metadata fallback and all writes", async () => {
  const { runtime, win, calls, item } = fixFixture();
  runtime.finder.find = async () => {
    calls.push("find");
    runtime.cancel();
    return { candidates: [], warnings: [], answered: 1 };
  };
  await runtime.run(win, "update");
  assert.deepEqual(calls, ["find"]);
  assert.equal(item.saved, 0);
});

test("invalid published metadata cannot silently trigger a different update", async () => {
  const { runtime, win, calls, item, state } = fixFixture();
  runtime.retriever.candidate = async () => {
    calls.push("published metadata");
    return { ...published, itemType: "preprint" };
  };
  await runtime.run(win, "update");
  assert.deepEqual(calls, ["find", "published metadata"]);
  assert.equal(item.saved, 0);
  assert.equal(state.progress.rows[0].status, "Failed");
});

test("Update Metadata corrects an existing ECCV book section locally when metadata retrieval fails", async () => {
  const item = new FakeItem();
  Object.assign(item.data, {
    itemType: "bookSection",
    bookTitle: "Computer Vision – ECCV 2024",
    url: "",
    archiveID: "",
    creators: [
      ...item.getCreators(),
      { firstName: "Volume", lastName: "Editor", creatorType: "editor" },
    ],
  });
  item.itemTypeID = 4;
  const { runtime, win, state } = runFixture(item);
  runtime.retriever = {
    retrieveCurrent: async () => {
      throw new Error("No metadata identifier");
    },
  };
  await runtime.run(win, "update");
  assert.equal(item.itemType, "conferencePaper");
  assert.equal(
    item.getField("proceedingsTitle"),
    "Computer Vision – ECCV 2024",
  );
  assert.ok(
    item.getCreators().every((creator) => creator.creatorType !== "editor"),
  );
  assert.match(state.progress.rows[0].detail, /No metadata identifier/);
  assert.equal(item.id, 42);
  assert.deepEqual(item.data.attachments, [7]);
});

test("Update Metadata applies the Publication switch to a matched ECCV publication and preserves the preprint item", async () => {
  const { runtime, win, state, item } = fixFixture();
  runtime.retriever.candidate = async () => ({
    ...published,
    itemType: "bookSection",
    publicationTitle: undefined,
    bookTitle: "18th European Conference on Computer Vision, ECCV 2024",
    creators: [
      ...published.creators,
      { firstName: "Volume", lastName: "Editor", creatorType: "editor" },
    ],
  });
  globalThis.Zotero.Prefs = {
    get: () =>
      JSON.stringify({
        rules: DEFAULT_CONFERENCE_RULES,
        formatPublication: true,
      }),
  };
  try {
    await runtime.run(win, "update");
    assert.equal(item.itemType, "conferencePaper");
    assert.equal(
      item.getField("proceedingsTitle"),
      "European Conference on Computer Vision",
    );
    assert.ok(
      item.getCreators().every((creator) => creator.creatorType !== "editor"),
    );
    assert.match(item.data.extra, /Preprint URL:/);
    assert.equal(item.key, "OLDKEY42");
  } finally {
    delete globalThis.Zotero.Prefs;
  }
});

test("preferences keep public settings separate from internal conference rules", async () => {
  const runtime = new Runtime();
  const saved = [];
  const ids = [
    "ml-find-full-text",
    "ml-browser-label",
    "ml-browser-pdf",
    "ml-browser-off",
    "ml-browser-default",
    "ml-browser-chrome",
    "ml-open-blocked",
    "ml-publication-style",
    "ml-title-math",
    "ml-replace-publication",
    "ml-publication-label",
    "ml-retrieved-names",
    "ml-standard-names",
    "ml-short-names",
  ];
  const elements = Object.fromEntries(
    ids.map((id) => [
      id,
      {
        textContent: "",
        addEventListener: () => {},
        setAttribute(name, value) {
          this[name] = value;
        },
      },
    ]),
  );
  const settings = {
    rules: DEFAULT_CONFERENCE_RULES,
    formatPublication: false,
    publicationStyle: "original",
  };
  settings.rules = settings.rules.map((rule) =>
    rule.id === "eccv" ? { ...rule, name: "Maintained ECCV name" } : rule,
  );
  globalThis.Zotero.Prefs = {
    get: () => JSON.stringify(settings),
    set: (...args) => saved.push(args),
  };
  try {
    runtime.initializePreferences({
      getElementById: (id) => {
        assert.ok(
          elements[id],
          "Unexpected advanced configuration control: " + id,
        );
        return elements[id];
      },
    });
    assert.equal(
      elements["ml-replace-publication"].tooltiptext,
      runtime.s.replacePublicationHelp,
    );
    runtime.setPublicationStyle("short");
    const stored = JSON.parse(saved[0][1]);
    assert.equal(saved[0][0], CONFERENCE_SETTINGS_PREF);
    assert.equal(stored.publicationStyle, "short");
    assert.equal(stored.rules.length, DEFAULT_CONFERENCE_RULES.length);
    assert.equal(
      stored.rules.find((rule) => rule.id === "eccv").name,
      "Maintained ECCV name",
    );
    const markup = await readFile(
      new URL("../content/preferences.xhtml", import.meta.url),
      "utf8",
    );
    assert.doesNotMatch(markup, /type="password"|ml-.*key/);
    assert.doesNotMatch(markup, /ml-conference-rules|ml-default|button/);
  } finally {
    delete globalThis.Zotero.Prefs;
  }
});

test("conference settings are cached and refresh when the stored preference changes", () => {
  const runtime = new Runtime();
  let stored;
  globalThis.Zotero.Prefs = {
    get: () => stored,
    set: (_key, value) => {
      stored = value;
    },
  };
  try {
    const first = runtime.conferenceSettings();
    assert.equal(first.publicationStyle, "original");
    assert.equal(runtime.conferenceSettings(), first);
    runtime.setPublicationStyle("short");
    assert.equal(runtime.conferenceSettings().publicationStyle, "short");
  } finally {
    delete globalThis.Zotero.Prefs;
  }
});

test("runtime directly applies retrieval without confirmation and reports completion", async () => {
  const item = new FakeItem();
  const { runtime, win, state } = runFixture(item);
  await runtime.run(win, "DOI");
  assert.equal(state.previews, 0);
  assert.equal(item.saved, 1);
  assert.equal(state.progress.finished, true);
  assert.equal(state.progress.rows[0].status, "Updated");
  assert.equal(runtime.busy, false);
});

test("cancelling during retrieval prevents preview and writing after the result arrives", async () => {
  const item = new FakeItem();
  const { runtime, win, state } = runFixture(item);
  runtime.retriever.retrieve = async () => {
    runtime.cancel();
    return published;
  };
  await runtime.run(win, "DOI");
  assert.equal(item.saved, 0);
  assert.equal(state.previews, 0);
  assert.equal(state.progress.cancelled, true);
});

test("a linked DOI cannot bypass verification of translated title and authors", async () => {
  const { runtime, win, item, state } = fixFixture();
  runtime.finder.find = async () => ({
    candidates: [
      { source: "arXiv", title: "", linked: true, doi: "10.1000/wrong" },
    ],
    warnings: [],
    answered: 1,
  });
  runtime.retriever.candidate = async () => ({
    ...published,
    title: "Completely unrelated publication",
  });
  await runtime.run(win, "update");
  assert.equal(item.saved, 0);
  assert.equal(state.progress.rows[0].status, "Failed");
});

test("cancelled discovery does not dispatch new fallback requests", async () => {
  const runtime = new Runtime();
  runtime.busy = true;
  runtime.operationGeneration = 1;
  runtime.generation = 1;
  runtime.cancel();
  await assert.rejects(
    runtime.request("https://dblp.org/search/publ/api"),
    /Cancelled/,
  );
});

test("menu injection and removal are idempotent and stop removes all windows", () => {
  const runtime = new Runtime();
  const popup = {
    children: [],
    listeners: new Set(),
    appendChild(node) {
      this.children.push(node);
      node.parent = this;
    },
    insertBefore(node, reference) {
      this.children = this.children.filter((child) => child !== node);
      this.children.splice(this.children.indexOf(reference), 0, node);
      node.parent = this;
    },
    addEventListener(_, fn) {
      this.listeners.add(fn);
    },
    removeEventListener(_, fn) {
      this.listeners.delete(fn);
    },
  };
  const doc = {
    getElementById: () => popup,
    createXULElement: (tagName) => ({
      tagName,
      attributes: {},
      children: [],
      setAttribute(name, value) {
        this.attributes[name] = value;
      },
      addEventListener() {},
      replaceChildren(...nodes) {
        this.children = nodes;
      },
      appendChild(node) {
        this.children.push(node);
      },
      remove() {
        if (!this.parent) return;
        this.parent.children = this.parent.children.filter(
          (node) => node !== this,
        );
      },
    }),
  };
  const win = { document: doc };
  runtime.inject(win);
  runtime.inject(win);
  assert.equal(popup.children.length, 3);
  assert.equal(popup.children[0].tagName, "menuseparator");
  assert.equal(popup.children[1].tagName, "menuitem");
  assert.equal(popup.children[1].id, "metadata-linter-update");
  assert.equal(popup.children[1].attributes.label, runtime.s.update);
  assert.equal(popup.children[1].attributes.tooltiptext, runtime.s.updateHelp);
  assert.equal(
    popup.children[1].attributes.image,
    "chrome://zotero/skin/16/universal/refresh.svg",
  );
  const pdf = popup.children[2];
  assert.equal(pdf.id, "metadata-linter-pdf");
  assert.equal(pdf.attributes.label, runtime.s.updatePDF);
  assert.equal(pdf.attributes.tooltiptext, runtime.s.updatePDFHelp);
  const paper = new FakeItem();
  win.ZoteroPane = { getSelectedItems: () => [paper] };
  const show = () => [...popup.listeners][0]({ target: popup });
  show();
  assert.equal(pdf.disabled, false);
  runtime.queued.set("pdf", new Set([paper.id]));
  show();
  assert.equal(pdf.disabled, true);
  assert.equal(popup.children[1].disabled, false);
  runtime.queued.clear();
  paper.data.archiveID = paper.data.url = "";
  show();
  assert.equal(pdf.disabled, true);
  assert.equal(popup.listeners.size, 1);
  runtime.stop();
  runtime.stop();
  assert.equal(popup.children.length, 0);
  assert.equal(popup.listeners.size, 0);
  runtime.inject(win);
  assert.equal(popup.children.length, 0);
});

test("bootstrap does not initialize after shutdown while Zotero startup is pending", async () => {
  const code = await readFile(
    new URL("../bootstrap.js", import.meta.url),
    "utf8",
  );
  let resolve;
  let registrations = 0;
  const init = new Promise((done) => {
    resolve = done;
  });
  const context = {
    Zotero: { initializationPromise: init },
    Services: {},
    setTimeout,
    clearTimeout,
    Components: {
      classes: {
        "@mozilla.org/addons/addon-manager-startup;1": {
          getService: () => {
            registrations++;
          },
        },
      },
      interfaces: {},
    },
  };
  context.ChromeUtils = {
    importESModule: () => ({
      AsyncShutdown: {
        quitApplicationGranted: { addBlocker() {}, removeBlocker() {} },
      },
    }),
  };
  runInNewContext(code, context);
  const running = context.startup({ rootURI: "file:///test/" });
  context.shutdown();
  resolve();
  await running;
  assert.equal(registrations, 0);
});

test("bootstrap repeats startup safely and releases chrome registration on shutdown", async () => {
  const code = await readFile(
    new URL("../bootstrap.js", import.meta.url),
    "utf8",
  );
  let starts = 0,
    stopped = 0,
    removed = 0;
  const context = {
    setTimeout,
    clearTimeout,
    Zotero: {
      initializationPromise: Promise.resolve(),
      logError: (error) => {
        throw error;
      },
    },
    Components: {
      classes: {
        "@mozilla.org/addons/addon-manager-startup;1": {
          getService: () => ({
            registerChrome: () => ({ destruct: () => removed++ }),
          }),
        },
      },
      interfaces: {},
    },
    Services: {
      io: { newURI: (uri) => uri },
      scriptloader: {
        loadSubScript: (_, scope) => {
          scope.MetadataLinter = {
            start: () => {
              starts++;
              return { stop: () => stopped++ };
            },
          };
        },
      },
    },
  };
  context.ChromeUtils = {
    importESModule: () => ({
      AsyncShutdown: {
        quitApplicationGranted: { addBlocker() {}, removeBlocker() {} },
      },
    }),
  };
  runInNewContext(code, context);
  await context.startup({ rootURI: "file:///test/" });
  await context.startup({ rootURI: "file:///test/" });
  context.shutdown();
  context.shutdown();
  assert.equal(starts, 1);
  assert.equal(stopped, 1);
  assert.equal(removed, 1);
});

test("dialog loading does not cancel an operation; only unloading the real dialog resolves it", async () => {
  const runtime = new Runtime();
  let unload;
  const document = {
    documentURI: "chrome://metadata-linter/content/dialog.xhtml",
  };
  const dialog = {
    document,
    addEventListener: (name, run) => {
      if (name === "unload") unload = run;
    },
  };
  const opened = runtime.open(
    { openDialog: () => dialog },
    { kind: "progress" },
  );
  let resolved = false;
  opened.result.then(() => {
    resolved = true;
  });
  unload({ target: { documentURI: "about:blank" } });
  await Promise.resolve();
  assert.equal(resolved, false);
  unload({ target: document });
  await Promise.resolve();
  assert.equal(resolved, true);
});

test("repeating the action while busy does not cancel; explicit cancellation clears running row statuses", async () => {
  const item = new FakeItem();
  const { runtime, win, state } = fixFixture(item);
  let finish;
  runtime.finder.find = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const running = runtime.run(win, "update");
  await runtime.run(win, "update");
  assert.equal(runtime.generation, 1);
  assert.equal(state.progress.rows[0].status, "Updating…");
  runtime.cancel();
  assert.equal(state.progress.rows[0].status, "Cancelled");
  finish({ candidates: [], warnings: [] });
  await running;
  assert.equal(state.progress.cancelled, true);
  assert.equal(item.saved, 0);
});

test("exact source records with missing authors are checked against the translated authors before writing", async () => {
  const { runtime, win, item, state } = fixFixture();
  runtime.finder.find = async () => ({
    candidates: [
      {
        source: "Crossref",
        title: item.getField("title"),
        doi: published.DOI,
        venue: published.publicationTitle,
      },
    ],
    warnings: [],
    answered: 1,
  });
  runtime.retriever.candidate = async () => ({
    ...published,
    creators: [{ lastName: "Other", creatorType: "author" }],
  });
  await runtime.run(win, "update");
  assert.equal(item.saved, 0);
  assert.equal(state.progress.rows[0].status, "Failed");
});
test("Update Metadata preserves populated fields from an unconfirmed source and fixes a known incorrect conference while naming is off", async () => {
  const item = new FakeItem();
  Object.assign(item.data, {
    itemType: "conferencePaper",
    title: published.title,
    DOI: "10.1000/actual",
    proceedingsTitle: "ECCV 2024",
    conferenceName: "ECCV",
    publisher: "My Custom Publisher",
    abstractNote: "My Custom Abstract",
  });
  item.itemTypeID = 3;
  const { runtime, win } = runFixture(item);
  runtime.retriever.retrieveCurrent = async () => ({
    metadata: {
      ...item.toJSON(),
      proceedingsTitle: "CVPR 2024",
      conferenceName: "CVPR",
      publisher: "IEEE",
      abstractNote: "Source abstract",
    },
    source: "DOI",
    warnings: [],
  });
  await runtime.run(win, "update");
  assert.equal(item.getField("proceedingsTitle"), "CVPR 2024");
  assert.equal(item.getField("publisher"), "My Custom Publisher");
  assert.equal(item.getField("abstractNote"), "My Custom Abstract");
});

test("cancel releases the busy operation while its translator is still pending", async () => {
  const item = new FakeItem();
  const { runtime, win } = runFixture(item);
  let finish;
  runtime.retriever.retrieve = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const running = runtime.run(win, "DOI");
  runtime.cancel();
  await running;
  assert.equal(runtime.busy, false);
  runtime.retriever.retrieve = async () => published;
  runtime.host = (token) => ({
    ...hostFor(item),
    active: () => runtime.alive && runtime.generation === token,
  });
  await runtime.run(win, "DOI");
  assert.equal(item.saved, 1);
  const savedTitle = item.getField("title");
  finish({ ...published, title: "Late stale result" });
  await Promise.resolve();
  assert.equal(item.getField("title"), savedTitle);
  assert.equal(item.saved, 1);
});

test("closing the owning main window cancels its task, but another window does not", async () => {
  const item = new FakeItem();
  const { runtime, win } = runFixture(item);
  runtime.retriever.retrieve = () => new Promise(() => {});
  const running = runtime.run(win, "DOI");
  runtime.remove({});
  assert.equal(runtime.operation.active(), true);
  runtime.remove(win);
  await running;
  assert.equal(runtime.busy, false);
  assert.equal(item.saved, 0);
});

test("network cancellation invokes Zotero's request canceller and refuses late fallback requests", async () => {
  const { runtime } = runFixture(new FakeItem());
  const { Operation } = await import("../.tests-build/operation.js");
  const operation = new Operation();
  runtime.busy = true;
  runtime.operationGeneration = runtime.generation;
  let cancelled = 0;
  globalThis.Zotero.HTTP = {
    request: (_, __, options) => {
      options.cancellerReceiver(() => cancelled++);
      return new Promise(() => {});
    },
  };
  try {
    const request = runtime.request("https://example.test", operation);
    const shared = runtime.request("https://example.test", operation);
    const rejected = Promise.all([
      assert.rejects(request, /cancelled/),
      assert.rejects(shared, /cancelled/),
    ]);
    for (let i = 0; i < 12 && !cancelled; i++) await Promise.resolve();
    operation.cancel();
    await rejected;
    assert.equal(cancelled, 1);
    await assert.rejects(
      runtime.request("https://example.test/fallback", operation),
      /Cancelled/,
    );
    assert.equal(cancelled, 1);
  } finally {
    delete globalThis.Zotero.HTTP;
  }
});

test("failed progress-window creation does not leave the operation busy", async () => {
  const { runtime, win } = runFixture(new FakeItem());
  runtime.open = () => {
    throw new Error("Window closed");
  };
  await runtime.run(win, "DOI");
  assert.equal(runtime.busy, false);
  assert.equal(runtime.operation, undefined);
});

test("stop finishes cleanup even if one window fails to remove its menu", () => {
  const runtime = new Runtime();
  let removed = 0;
  runtime.windows.set({}, () => {
    throw new Error("Window disappeared");
  });
  runtime.windows.set({}, () => removed++);
  runtime.stop();
  assert.equal(removed, 1);
  assert.equal(runtime.windows.size, 0);
});

test("bootstrap deduplicates pending startup and quit cancels readiness immediately", async () => {
  const code = await readFile(
    new URL("../bootstrap.js", import.meta.url),
    "utf8",
  );
  let observer,
    removed = 0;
  const context = {
    setTimeout,
    clearTimeout,
    Zotero: { initializationPromise: new Promise(() => {}), logError() {} },
    Services: {
      obs: {
        addObserver: (value) => {
          observer = value;
        },
        removeObserver: () => removed++,
      },
    },
  };
  context.ChromeUtils = {
    importESModule: () => ({
      AsyncShutdown: {
        quitApplicationGranted: { addBlocker() {}, removeBlocker() {} },
      },
    }),
  };
  runInNewContext(code, context);
  const blockers = new Set();
  context.ChromeUtils.importESModule = () => ({
    AsyncShutdown: {
      quitApplicationGranted: {
        addBlocker: (_name, callback) => blockers.add(callback),
        removeBlocker: (callback) => blockers.delete(callback),
      },
    },
  });
  const first = context.startup({ rootURI: "file:///test/" });
  assert.equal(context.startup({ rootURI: "file:///test/" }), first);
  assert.equal(blockers.size, 1);
  for (const finish of blockers) finish();
  observer.observe();
  await first;
  assert.equal(blockers.size, 0);
  assert.equal(removed, 1);
  assert.equal(context.MLRuntime, null);
  assert.equal(context.MLStartup, null);
});

test("pending preference registration is deduplicated and unregistered after stop", async () => {
  const runtime = new Runtime();
  let resolve,
    registrations = 0;
  const removed = [];
  globalThis.Zotero.PreferencePanes = {
    register: () => {
      registrations++;
      return new Promise((done) => {
        resolve = done;
      });
    },
    unregister: (id) => removed.push(id),
  };
  try {
    runtime.registerPreferences();
    runtime.registerPreferences();
    runtime.stop();
    resolve("late-pane");
    await Promise.resolve();
    assert.equal(registrations, 1);
    assert.deepEqual(removed, ["late-pane"]);
    assert.equal(globalThis.Zotero.MetadataLinter, undefined);
  } finally {
    delete globalThis.Zotero.PreferencePanes;
  }
});

test("one batch updates selected editable papers and continues after an item fails", async () => {
  const items = Array.from({ length: 4 }, (_, index) => {
    const item = new FakeItem();
    item.id = index + 1;
    item.key = `BATCH${index}`;
    Object.assign(item.data, published);
    item.itemTypeID = 2;
    delete item.data.abstractNote;
    return item;
  });
  items[3].editable = false;
  const { runtime, win, state } = runFixture(items[0]);
  win.ZoteroPane.getSelectedItems = () => items;
  const calls = [];
  runtime.retriever = {
    retrieveCurrent: async (item) => {
      calls.push(item.id);
      if (item.id === 2) throw new Error("Offline");
      return {
        metadata: { ...item.toJSON(), abstractNote: "Filled" },
        source: "DOI",
        warnings: [],
      };
    },
  };
  await runtime.run(win, "update");
  assert.deepEqual(calls, [1, 2, 3]);
  assert.deepEqual(
    items.map((item) => item.saved),
    [1, 0, 1, 0],
  );
  assert.equal(state.progress.total, 3);
  assert.deepEqual(
    state.progress.rows.map((row) => row.status),
    ["Updated", "Failed", "Updated"],
  );
  assert.equal(state.previews, 0);
  assert.equal(state.progress.finished, true);
});

test("cancelling a batch stops unstarted papers and ignores the pending result", async () => {
  const items = [new FakeItem(), new FakeItem(), new FakeItem()];
  items.forEach((item, index) => {
    item.id = index + 1;
  });
  const { runtime, win, state } = runFixture(items[0]);
  win.ZoteroPane.getSelectedItems = () => items;
  let finish,
    calls = 0;
  runtime.retriever.retrieve = () => {
    calls++;
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  const running = runtime.run(win, "DOI");
  runtime.cancel();
  await running;
  finish(published);
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.deepEqual(
    state.progress.rows.map((row) => row.status),
    ["Cancelled", "Cancelled", "Cancelled"],
  );
  assert.equal(state.progress.total, 3);
  assert.deepEqual(
    items.map((item) => item.saved),
    [0, 0, 0],
  );
  assert.equal(runtime.busy, false);
});

test("a preprint already carrying a published DOI skips title discovery and upgrades in place", async () => {
  const { runtime, win, calls, item } = fixFixture();
  item.data.DOI = published.DOI;
  runtime.retriever.candidate = async (candidate) => {
    assert.equal(candidate.doi, published.DOI);
    calls.push("DOI");
    return { ...published, publicationEvidence: "identifier" };
  };
  await runtime.run(win, "update");
  assert.deepEqual(calls, ["DOI"]);
  assert.equal(item.itemType, "journalArticle");
  assert.equal(item.id, 42);
});

test("successful retrieval still repairs a proceedings value misplaced in the old conference field", async () => {
  for (const publicationStyle of ["original", "standard", "short"]) {
    const item = new FakeItem();
    Object.assign(item.data, {
      itemType: "conferencePaper",
      DOI: published.DOI,
      proceedingsTitle:
        "Conference on computer vision and pattern recognition 2026",
      conferenceName:
        "Proceedings of the IEEE/CVF Conference on Computer Vision and Pattern Recognition",
      date: "2026",
    });
    item.itemTypeID = 3;
    const { runtime, win, state } = runFixture(item);
    runtime.retriever = {
      retrieveCurrent: async () => ({
        metadata: {
          itemType: "conferencePaper",
          title: item.getField("title").toUpperCase(),
          DOI: published.DOI,
          proceedingsTitle:
            "Conference on computer vision and pattern recognition 2026",
          conferenceName: "CVPR",
          creators: item.getCreators(),
        },
        warnings: [],
        source: "DOI",
      }),
    };
    globalThis.Zotero.Prefs = {
      get: () =>
        JSON.stringify({
          rules: DEFAULT_CONFERENCE_RULES,
          formatPublication: publicationStyle !== "original",
          publicationStyle,
        }),
    };
    try {
      await runtime.run(win, "update");
      assert.equal(
        item.getField("proceedingsTitle"),
        publicationStyle === "short"
          ? "CVPR"
          : "Proceedings of the IEEE/CVF Conference on Computer Vision and Pattern Recognition",
      );
      assert.equal(
        item.getField("conferenceName"),
        "Proceedings of the IEEE/CVF Conference on Computer Vision and Pattern Recognition",
      );
      assert.equal(item.getField("title"), "Learning useful representations");
      assert.equal(state.progress.rows[0].status, "Updated");
    } finally {
      delete globalThis.Zotero.Prefs;
    }
  }
});

test("official DOI-free publication metadata updates in place without broad search", async () => {
  const item = new FakeItem();
  item.data.url = "https://openreview.net/forum?id=accepted";
  const { runtime, win, state } = fixFixture(item);
  const { PublicationFinder } = await import("../.tests-build/providers.js");
  runtime.finder = new PublicationFinder({});
  runtime.finder.openreview = async () => [
    {
      source: "OpenReview",
      publicationEvidence: "index",
      title: item.getField("title"),
      authors: ["Zhi Lu"],
      venue: "ICLR 2026",
      url: item.getField("url"),
      bibtex: "@inproceedings{accepted}",
    },
  ];
  runtime.finder.googleScholar = async () => {
    throw new Error("Must not search");
  };
  let translated = 0;
  runtime.retriever.candidate = async () => {
    translated++;
    return {
      ...published,
      publicationEvidence: "index",
      itemType: "conferencePaper",
      DOI: undefined,
      proceedingsTitle: "ICLR 2026",
    };
  };
  await runtime.run(win, "update");
  assert.equal(translated, 1);
  assert.equal(item.itemType, "conferencePaper");
  assert.equal(item.getField("DOI"), "");
  assert.equal(item.id, 42);
  assert.equal(state.progress.rows[0].status, "Updated");
});

test("an exact PMID is retrieved before title search when DOI is missing", async () => {
  const { runtime, win, item, calls } = fixFixture();
  item.data.extra += "\nPMID: 123456";
  runtime.retriever.retrieve = async (_, source) => {
    calls.push(source);
    return { ...published, publicationEvidence: "index" };
  };
  await runtime.run(win, "update");
  assert.deepEqual(calls, ["PMID"]);
  assert.equal(item.getField("DOI"), published.DOI);
  assert.equal(item.itemType, "journalArticle");
});

test("unaccepted or mismatched official records cannot bypass publication validation", async () => {
  for (const change of [
    { proceedingsTitle: "Submitted to ICLR 2026", publicationTitle: "" },
    { creators: [{ lastName: "Smith", creatorType: "author" }] },
    { title: "Unrelated official paper" },
  ]) {
    const item = new FakeItem();
    item.data.url = "https://ieeexplore.ieee.org/document/12345678";
    const { runtime, win } = fixFixture(item);
    const { PublicationFinder } = await import("../.tests-build/providers.js");
    const finder = new PublicationFinder({});
    finder.related = async () => [];
    finder.googleScholar = async () => [];
    finder.crossref =
      finder.openAlex =
      finder.dblp =
      finder.pubmed =
      finder.openreview =
      finder.semanticScholar =
        async () => [];
    runtime.finder = finder;
    runtime.retriever.candidate = async () => ({
      ...published,
      DOI: undefined,
      itemType: "conferencePaper",
      proceedingsTitle: "ICLR 2026",
      ...change,
    });
    await runtime.run(win, "update");
    assert.equal(item.itemType, "preprint");
    assert.equal(item.getField("DOI"), "");
  }
});

test("repeated Update Metadata requests for the same item queue once and share the batch finder", async () => {
  const { runtime, state, win, item } = fixFixture();
  const calls = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const finder = runtime.finder;
  const retrieve = runtime.retriever.candidate;
  runtime.retriever.candidate = async (...args) => {
    calls.push("metadata");
    await gate;
    return retrieve(...args);
  };
  runtime.updatePDF = async (paper, _operation, _cache, passedFinder) => {
    assert.equal(paper.id, item.id);
    assert.equal(passedFinder, finder);
    calls.push("pdf");
    return "added";
  };
  const running = runtime.run(win, "update");
  await runtime.run(win, "update");
  await runtime.run(win, "update");
  assert.deepEqual(
    state.progress.rows.map((row) => row.action),
    ["Update Metadata"],
  );
  release();
  await running;
  assert.deepEqual(calls, ["metadata", "pdf"]);
  assert.equal(state.progress.rows[0].pdfStatus, "PDF updated");
});

test("new selections share one queue and completed results remain until the window closes", async () => {
  const items = [new FakeItem(), new FakeItem(), new FakeItem()];
  items.forEach((item, index) => {
    item.id = index + 1;
    Object.assign(item.data, published);
    item.itemTypeID = 2;
    delete item.data.abstractNote;
  });
  const { runtime, win, state } = runFixture(items[0]);
  runtime.host = (token) => ({
    ...hostFor(items[0]),
    active: () => runtime.alive && runtime.generation === token,
  });
  let opened = 0,
    dialog,
    release;
  const originalOpen = runtime.open;
  runtime.open = (...args) => {
    opened++;
    const result = originalOpen(...args);
    dialog = result.window;
    let resolveClose;
    result.result = new Promise((resolve) => {
      resolveClose = resolve;
    });
    result.window.close = () => {
      result.window.closed = true;
      resolveClose();
    };
    return result;
  };
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const calls = [];
  runtime.retriever = {
    retrieveCurrent: async (item) => {
      calls.push(item.id);
      if (item.id === 1) await gate;
      if (item.id === 3) {
        assert.deepEqual(
          state.progress.rows.map((row) => row.status),
          ["Updated", "Updated", "Updating…"],
        );
        assert.equal(dialog.closed, false);
      }
      return {
        metadata: { ...item.toJSON(), abstractNote: "Filled" },
        source: "DOI",
        warnings: [],
      };
    },
  };
  const running = runtime.run(win, "update");
  const otherWindow = { ZoteroPane: { getSelectedItems: () => items } };
  await runtime.run(otherWindow, "update");
  await runtime.run(otherWindow, "update");
  assert.equal(opened, 1);
  assert.equal(state.progress.total, 3);
  assert.deepEqual(
    state.progress.rows.map((row) => row.status),
    ["Updating…", "Waiting", "Waiting"],
  );
  release();
  await running;
  assert.deepEqual(calls, [1, 2, 3]);
  assert.equal(dialog.closed, false);
  assert.equal(runtime.progressWindow, dialog);
  await runtime.run(win, "update");
  assert.equal(opened, 1);
  assert.equal(dialog.closed, false);
  assert.equal(state.progress.rows.length, 4);
  assert.equal(state.progress.rows[3].status, "No changes");
  assert.deepEqual(
    state.progress.rows.slice(0, 3).map((row) => row.status),
    ["Updated", "Updated", "Updated"],
  );
  dialog.close();
  await runtime.run(win, "update");
  assert.equal(opened, 2);
  assert.equal(state.progress.rows.length, 1);
  runtime.retriever.retrieveCurrent = () => new Promise(() => {});
  const cancelling = runtime.run(win, "update");
  assert.equal(opened, 2);
  dialog.close();
  await cancelling;
  assert.equal(state.progress.rows[1].status, "Cancelled");
  assert.equal(runtime.busy, false);
  assert.equal(runtime.progressWindow, undefined);
});

test("DMLNet official IEEE metadata fills DOI despite compound-word title differences", async () => {
  const paper = new FakeItem();
  Object.assign(paper.data, {
    itemType: "journalArticle",
    title:
      "DMLNet: Differential Saliency with Multi-Domain Learning Network for Moving Infrared Small Target Detection",
    date: "2026-00-00 2026",
    url: "https://ieeexplore.ieee.org/abstract/document/11592444/",
    archiveID: "",
    extra: "",
    publicationTitle: "IEEE Geoscience and Remote Sensing Letters",
    creators: [
      { firstName: "Zhenming", lastName: "Peng", creatorType: "author" },
    ],
  });
  paper.itemTypeID = 2;
  const originalTitle = paper.data.title;
  const { runtime, win, state } = runFixture(paper);
  runtime.finder = {
    find: async (item, preprint, resolve) => {
      const candidate = {
        source: "URL",
        title: item.getField("title"),
        url: item.getField("url"),
      };
      assert.equal(await resolve(candidate), true);
      return { candidates: [candidate], warnings: [], answered: 1 };
    },
  };
  runtime.retriever = {
    candidate: async () => ({
      itemType: "journalArticle",
      title:
        "DMLNet: Differential Saliency With Multidomain Learning Network for Moving Infrared Small-Target Detection",
      DOI: "10.1109/LGRS.2026.3708839",
      publicationTitle: paper.data.publicationTitle,
      creators: [
        { firstName: "Yi", lastName: "Rong", creatorType: "author" },
        ...paper.getCreators(),
      ],
    }),
  };
  await runtime.run(win, "update");
  assert.equal(paper.getField("DOI"), "10.1109/LGRS.2026.3708839");
  assert.equal(paper.getField("title"), originalTitle);
  assert.equal(state.progress.rows[0].status, "Updated");
});

test("a batch shares pending and completed text responses but isolates documents and later batches", async () => {
  const { runtime } = runFixture(new FakeItem());
  const { Operation } = await import("../.tests-build/operation.js");
  const operation = new Operation();
  runtime.busy = true;
  runtime.operationGeneration = runtime.generation;
  let calls = 0;
  let resolve;
  globalThis.Zotero.HTTP = {
    request: () => {
      calls++;
      return new Promise((done) => {
        resolve = done;
      });
    },
    wrapDocument: (doc) => doc,
  };
  try {
    const first = runtime.request("https://example.test", operation);
    const second = runtime.request("https://example.test", operation);
    for (let i = 0; i < 12 && !calls; i++) await Promise.resolve();
    assert.equal(calls, 1);
    resolve({ responseText: "metadata" });
    assert.deepEqual(await Promise.all([first, second]), [
      "metadata",
      "metadata",
    ]);
    assert.equal(
      await runtime.request("https://example.test", operation),
      "metadata",
    );
    assert.equal(calls, 1);
    globalThis.Zotero.HTTP.request = async () => {
      calls++;
      return { responseText: "fresh", response: {} };
    };
    await runtime.request("https://example.test", new Operation());
    assert.equal(calls, 2);
    await runtime.request("https://example.test", operation, "document");
    await runtime.request("https://example.test", operation, "document");
    assert.equal(calls, 4);
    operation.cancel();
    await assert.rejects(
      runtime.request("https://example.test", operation),
      /Cancelled/,
    );
  } finally {
    delete globalThis.Zotero.HTTP;
  }
});

test("different Accept headers do not share a cached text response", async () => {
  const { runtime } = runFixture(new FakeItem());
  const { Operation } = await import("../.tests-build/operation.js");
  const operation = new Operation();
  runtime.busy = true;
  runtime.operationGeneration = runtime.generation;
  let calls = 0;
  globalThis.Zotero.HTTP = {
    request: async (_, __, options) => {
      calls++;
      return { responseText: options.headers.Accept };
    },
    wrapDocument: (doc) => doc,
  };
  try {
    const [html, bibtex] = await Promise.all([
      runtime.request("https://example.test/doi", operation, "text", 20000, {
        Accept: "text/html",
      }),
      runtime.request("https://example.test/doi", operation, "text", 20000, {
        Accept: "application/x-bibtex",
      }),
    ]);
    assert.equal(html, "text/html");
    assert.equal(bibtex, "application/x-bibtex");
    assert.equal(calls, 2);
  } finally {
    delete globalThis.Zotero.HTTP;
    operation.cancel();
  }
});

test("failed text responses are retried within a batch", async () => {
  const { runtime } = runFixture(new FakeItem());
  const { Operation } = await import("../.tests-build/operation.js");
  const operation = new Operation();
  runtime.busy = true;
  runtime.operationGeneration = runtime.generation;
  let calls = 0;
  globalThis.Zotero.HTTP = {
    request: async () => {
      if (++calls === 1) throw new Error("Temporary failure");
      return { responseText: "recovered" };
    },
  };
  try {
    await assert.rejects(
      runtime.request("https://example.test", operation),
      /Temporary/,
    );
    assert.equal(
      await runtime.request("https://example.test", operation),
      "recovered",
    );
    assert.equal(calls, 2);
  } finally {
    delete globalThis.Zotero.HTTP;
  }
});

test("publication initialization creates no custom column and cancels deferred loading on stop", async () => {
  const previousManager = Zotero.ItemTreeManager;
  const previousFile = Zotero.File;
  const previousCite = Zotero.Cite;
  let loads = 0;
  Zotero.ItemTreeManager = {
    registerColumn() {
      throw new Error("Unexpected custom column");
    },
  };
  Zotero.File = {
    getContentsFromURL() {
      throw new Error("Citation abbreviations must not supply display names");
    },
  };
  Zotero.Cite = {
    getAbbreviation(_style, abbreviations, _jurisdiction, _category, name) {
      if (name !== "Nature Communications") return;
      loads++;
      abbreviations.default["container-title"][name] = "Nat. Commun.";
    },
  };
  const runtime = new Runtime();
  try {
    runtime.configurePublicationDisplay();
    runtime.configurePublicationDisplay();
    assert.equal(loads, 0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(loads, 1);
    runtime.configurePublicationDisplay();
    const cancelled = new Runtime();
    cancelled.configurePublicationDisplay();
    cancelled.stop();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(loads, 1);
  } finally {
    runtime.stop();
    Zotero.ItemTreeManager = previousManager;
    Zotero.File = previousFile;
    Zotero.Cite = previousCite;
  }
});

test("response reuse stays bounded and does not retain oversized text bodies", async () => {
  const { runtime } = runFixture(new FakeItem());
  const { Operation } = await import("../.tests-build/operation.js");
  const operation = new Operation();
  runtime.busy = true;
  runtime.operationGeneration = runtime.generation;
  let calls = 0;
  globalThis.Zotero.HTTP = {
    request: async (_method, url) => {
      calls++;
      return {
        responseText: url.endsWith("large")
          ? "x".repeat(1024 * 1024 + 1)
          : "metadata",
      };
    },
  };
  try {
    for (let index = 0; index < 140; index++)
      await runtime.request(`https://cache.test/${index}`, operation);
    assert.equal(runtime.responses.get(operation).size, 128);
    const before = calls;
    await runtime.request("https://cache.test/139", operation);
    assert.equal(calls, before);
    await runtime.request("https://cache.test/large", operation);
    await runtime.request("https://cache.test/large", operation);
    assert.equal(calls, before + 2);
    operation.cancel();
    assert.equal(runtime.responses.get(operation).size, 0);
  } finally {
    delete globalThis.Zotero.HTTP;
  }
});

test("lint repairs arXiv documents locally when retrieval is unavailable", async () => {
  const item = new FakeItem();
  item.data.itemType = "document";
  const { runtime, state, win } = runFixture(item);
  runtime.finder = {
    find: async () => ({ candidates: [], warnings: [], answered: 1 }),
  };
  runtime.retriever = {
    retrieveCurrent: async () => {
      throw new Error("Offline");
    },
  };
  await runtime.run(win, "update");
  assert.equal(item.itemType, "preprint");
  assert.equal(item.id, 42);
  assert.equal(item.getField("url"), "https://arxiv.org/abs/2501.01234v1");
  assert.equal(state.progress.rows[0].status, "Updated");
});

test("lint repairs mislabeled conference journals locally without replacing user fields", async () => {
  const item = new FakeItem();
  Object.assign(item.data, {
    itemType: "journalArticle",
    url: "",
    archiveID: "",
    publicationTitle:
      "Proceedings of the AAAI Conference on Artificial Intelligence",
    DOI: "10.1609/aaai.host",
  });
  item.itemTypeID = 2;
  const { runtime, state, win } = runFixture(item);
  runtime.retriever = {
    retrieveCurrent: async () => {
      throw new Error("Offline");
    },
  };
  await runtime.run(win, "update");
  assert.equal(item.itemType, "conferencePaper");
  assert.equal(
    item.getField("proceedingsTitle"),
    "Proceedings of the AAAI Conference on Artificial Intelligence",
  );
  assert.equal(item.getField("DOI"), "10.1609/aaai.host");
  assert.equal(state.progress.rows[0].status, "Updated");
});

test("structured JSON requests have a short timeout while article requests retain their budget", async () => {
  const { runtime } = runFixture(new FakeItem());
  const { Operation } = await import("../.tests-build/operation.js");
  const operation = new Operation();
  runtime.busy = true;
  runtime.operationGeneration = runtime.generation;
  const timeouts = [];
  const originalHTTP = globalThis.Zotero.HTTP;
  globalThis.Zotero.HTTP = {
    request: async (_, __, options) => {
      timeouts.push(options.timeout);
      return {
        responseText: '{"notes":[]}',
        response: {},
        responseURL: "https://example.test/article",
      };
    },
    wrapDocument: (doc) => doc,
  };
  try {
    await runtime.network(operation).json("https://example.test/api");
    await runtime.request(
      "https://example.test/article",
      operation,
      "document",
    );
    assert.deepEqual(timeouts, [8000, 20000]);
    assert.equal(operation.active(), true);
  } finally {
    globalThis.Zotero.HTTP = originalHTTP;
    operation.cancel();
  }
});

test("per-source headers reach the host request", async () => {
  const { runtime } = runFixture(new FakeItem());
  const { Operation } = await import("../.tests-build/operation.js");
  const operation = new Operation();
  runtime.busy = true;
  runtime.operationGeneration = runtime.generation;
  const headers = [];
  const originalHTTP = globalThis.Zotero.HTTP;
  globalThis.Zotero.HTTP = {
    request: async (_, __, options) => {
      headers.push(options.headers);
      return { responseText: '{"notes":[]}', response: {} };
    },
    wrapDocument: (doc) => doc,
  };
  try {
    await runtime
      .network(operation)
      .json("https://example.test/api", { "x-api-key": "secret" });
    assert.equal(headers[0]["x-api-key"], "secret");
    assert.match(headers[0].Accept, /application\/json/);
  } finally {
    globalThis.Zotero.HTTP = originalHTTP;
    operation.cancel();
  }
});

test("validated JSON is reused across batches without sharing mutable objects", async () => {
  const { runtime } = runFixture(new FakeItem());
  const { Operation } = await import("../.tests-build/operation.js");
  runtime.busy = true;
  runtime.operationGeneration = runtime.generation;
  let calls = 0;
  const old = globalThis.Zotero.HTTP;
  globalThis.Zotero.HTTP = {
    request: async () => {
      calls++;
      return { responseText: '{"notes":[{"id":"original"}]}' };
    },
  };
  try {
    const first = new Operation();
    const value = await runtime
      .network(first)
      .json("https://example.test/json");
    value.notes[0].id = "modified";
    first.cancel();
    const second = new Operation();
    assert.equal(
      (await runtime.network(second).json("https://example.test/json")).notes[0]
        .id,
      "original",
    );
    assert.equal(calls, 1);
    second.cancel();
  } finally {
    globalThis.Zotero.HTTP = old;
  }
});

test("PDF errors do not alter metadata and are reported separately", async () => {
  const item = new FakeItem();
  const { runtime, state, win } = runFixture(item);
  const before = item.toJSON();
  runtime.updatePDF = async () => {
    throw new Error("HTTP 403");
  };
  await runtime.run(win, "pdf");
  assert.deepEqual(item.toJSON(), before);
  assert.equal(item.saved, 0);
  assert.equal(state.progress.rows[0].status, "Failed");
  assert.equal(state.progress.rows[0].pdfStatus, "PDF: Access blocked");
});

test("edits made during metadata retrieval are retained without applying stale fields or PDFs", async () => {
  for (const source of ["publication", "DOI", "update"]) {
    const item = new FakeItem();
    if (source !== "publication") {
      Object.assign(item.data, published);
      item.itemTypeID = 2;
    }
    const { runtime, win, state } =
      source === "publication" ? fixFixture(item) : runFixture(item);
    let pdfs = 0;
    runtime.updatePDF = async () => {
      pdfs++;
      return "added";
    };
    const retrieve = async () => {
      item.setField("abstractNote", "My edit while searching");
      return { ...published, abstractNote: "Stale source text" };
    };
    runtime.retriever = {
      candidate: retrieve,
      retrieve,
      retrieveCurrent: async () => ({
        metadata: await retrieve(),
        warnings: [],
      }),
    };
    await runtime.run(win, source === "publication" ? "update" : source);
    assert.equal(
      item.getField("abstractNote"),
      "My edit while searching",
      source,
    );
    assert.equal(item.saved, 0);
    assert.equal(item.reloaded, 0);
    assert.equal(pdfs, 0);
    assert.equal(state.progress.rows[0].status, "Failed");
    assert.match(state.progress.rows[0].detail, /Item changed/);
  }
});

test("HTTP-200 challenges cool down a source before another batch reaches the network", async () => {
  const { runtime } = runFixture(new FakeItem());
  const { Operation } = await import("../.tests-build/operation.js");
  runtime.busy = true;
  runtime.operationGeneration = runtime.generation;
  const old = globalThis.Zotero.HTTP;
  let calls = 0;
  globalThis.Zotero.HTTP = {
    request: async () => {
      calls++;
      return { responseText: "<html>Making sure you are not a bot</html>" };
    },
  };
  try {
    await assert.rejects(
      runtime.network(new Operation()).json("https://example.test/api"),
      /Access blocked/,
    );
    await assert.rejects(
      runtime.network(new Operation()).text("https://example.test/other"),
      /access blocked/,
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.Zotero.HTTP = old;
  }
});

test("PDF cancellation retains metadata already saved", async () => {
  const { runtime, state, win, item } = fixFixture();
  runtime.updatePDF = async () => {
    runtime.cancel();
    throw new Error("Operation cancelled");
  };
  await runtime.run(win, "update");
  assert.equal(item.getField("DOI"), published.DOI);
  assert.equal(state.progress.rows[0].status, "Updated");
  await runtime.run(win, "pdf");
  assert.equal(state.progress.rows.at(-1).pdfStatus, "PDF cancelled");
  assert.equal(item.getField("DOI"), published.DOI);
  assert.equal(state.progress.cancelled, true);
});

test("a verified unchanged record is not marked incomplete by a failed alternate source", async () => {
  const item = new FakeItem();
  Object.assign(item.data, published);
  const { runtime, win, state } = runFixture(item);
  runtime.retriever = {
    retrieveCurrent: async () => ({
      source: "DOI",
      metadata: { ...published, publicationEvidence: "identifier" },
      warnings: ["Alternate source: HTTP 403"],
    }),
  };
  await runtime.run(win, "update");
  assert.equal(state.progress.rows[0].status, "No changes");
  assert.equal(state.progress.rows[0].problem, "");
  assert.match(state.progress.rows[0].detail, /403/);
});

test("an existing DOI repairs a wrong title before any title discovery", async () => {
  for (const itemType of ["journalArticle", "preprint"]) {
    const item = new FakeItem();
    Object.assign(item.data, {
      itemType,
      DOI: published.DOI,
      title: "Damaged imported title",
    });
    const { runtime, win, state } = runFixture(item);
    let searches = 0;
    runtime.finder = {
      find: async () => {
        searches++;
        throw new Error("Unexpected title search");
      },
    };
    const metadata = { ...published, publicationEvidence: "identifier" };
    runtime.retriever = {
      retrieveCurrent: async () => ({ metadata, source: "DOI", warnings: [] }),
      candidate: async () => metadata,
    };
    await runtime.run(win, "update");
    assert.equal(searches, 0);
    assert.equal(item.getField("title"), published.title);
    assert.equal(item.id, 42);
    assert.equal(state.progress.rows[0].status, "Updated");
  }
});

test("DOI title repair still rejects wrong identifiers and conflicting authors", async () => {
  for (const change of [
    { DOI: "10.1234/different" },
    {
      creators: [
        { firstName: "Other", lastName: "Person", creatorType: "author" },
      ],
    },
    { publicationEvidence: undefined },
  ]) {
    const item = new FakeItem();
    Object.assign(item.data, {
      itemType: "journalArticle",
      DOI: published.DOI,
      title: "Damaged imported title",
    });
    const { runtime, win } = runFixture(item);
    runtime.retriever = {
      retrieveCurrent: async () => ({
        metadata: {
          ...published,
          publicationEvidence: "identifier",
          ...change,
        },
        source: "DOI",
        warnings: [],
      }),
    };
    await runtime.run(win, "update");
    assert.equal(item.saved, 0);
    assert.equal(item.getField("title"), "Damaged imported title");
  }
});

test("Update Metadata overwrites populated bibliographic fields and authors while preserving user data", async () => {
  const item = new FakeItem();
  Object.assign(item.data, published, {
    title: published.title,
    creators: [
      { firstName: "Wrong", lastName: "Author", creatorType: "author" },
    ],
    date: "1999",
    pages: "1-2",
    volume: "1",
    issue: "1",
    archiveID: "",
    publisher: "Wrong publisher",
    publicationTitle: "Wrong journal",
    abstractNote: "My abstract",
    language: "zh",
    ISSN: "0000-0000",
    url: "https://example.org/my-link",
    shortTitle: "My short title",
  });
  delete item.data.ISBN;
  item.itemTypeID = 2;
  const before = structuredClone(item.data);
  const { runtime, win, state } = runFixture(item);
  const metadata = {
    ...published,
    date: "2026-11-17",
    pages: "100-112",
    volume: "9",
    issue: "3",
    publisher: "Correct publisher",
    abstractNote: "Source abstract",
    language: "en",
    ISSN: "1234-5678",
    ISBN: "9781234567890",
    url: "https://example.org/source",
    shortTitle: "",
    publicationEvidence: "identifier",
  };
  runtime.finder = {
    find: async () => {
      throw new Error("DOI must come first");
    },
  };
  runtime.retriever = {
    retrieveCurrent: async () => ({ metadata, source: "DOI", warnings: [] }),
  };
  let pdfs = 0;
  runtime.updatePDF = async () => {
    pdfs++;
    return "skipped";
  };
  await runtime.run(win, "update");
  for (const field of [
    "date",
    "pages",
    "volume",
    "issue",
    "publisher",
    "publicationTitle",
    "abstractNote",
    "language",
    "ISSN",
    "url",
    "creators",
  ])
    assert.deepEqual(item.data[field], metadata[field], field);
  assert.equal(item.getField("ISBN"), metadata.ISBN);
  assert.equal(item.getField("shortTitle"), "My short title");
  for (const field of [
    "extra",
    "collections",
    "tags",
    "relations",
    "attachments",
    "notes",
    "dateAdded",
  ])
    assert.deepEqual(item.data[field], before[field], field);
  assert.equal(pdfs, 0);
  assert.equal(state.progress.rows[0].status, "Updated");
});

test("Update Metadata upgrades a verified arXiv record and rewrites its metadata", async () => {
  const { runtime, win, item, state } = fixFixture();
  item.data.abstractNote = "My notes";
  item.data.DOI = "10.48550/arXiv.2501.01234";
  const retrieve = runtime.retriever.candidate;
  runtime.retriever.candidate = async (...args) => ({
    ...(await retrieve(...args)),
    abstractNote: "New abstract",
    creators: [
      ...published.creators,
      { firstName: "Mei", lastName: "Wu", creatorType: "author" },
    ],
  });
  runtime.updatePDF = async (paper) => {
    assert.equal(paper.getField("DOI"), published.DOI);
    return "added";
  };
  await runtime.run(win, "update");
  assert.equal(item.itemType, published.itemType);
  assert.equal(item.getField("title"), published.title);
  assert.equal(item.getField("abstractNote"), "New abstract");
  assert.deepEqual(
    item.getCreators().map((creator) => creator.lastName),
    ["Lu", "Wu"],
  );
  assert.equal(item.getField("date"), published.date);
  assert.equal(item.getField("url"), published.url);
  assert.match(
    item.getField("extra"),
    /Preprint DOI: 10.48550\/arXiv.2501.01234/,
  );
  assert.equal(state.progress.rows[0].pdfStatus, "PDF updated");
});

test("Update Metadata refreshes arXiv metadata when no publication is found and keeps metadata when PDF access fails", async () => {
  const { runtime, win, item, state } = fixFixture();
  runtime.finder.find = async () => ({
    candidates: [],
    warnings: [],
    answered: 1,
  });
  runtime.updatePDF = async () => {
    throw new Error("HTTP 403");
  };
  await runtime.run(win, "update");
  assert.equal(item.itemType, "preprint");
  assert.equal(item.data.abstractNote, "Current version abstract");
  assert.equal(state.progress.rows[0].status, "Updated");
  assert.equal(state.progress.rows[0].pdfStatus, "PDF: Access blocked");
});

test("Update PDF leaves item metadata untouched", async () => {
  const item = new FakeItem();
  const { runtime, win, state } = runFixture(item);
  const before = item.toJSON();
  runtime.finder = {
    find: async () => {
      throw new Error("No metadata lookup");
    },
  };
  runtime.retriever = {
    retrieveCurrent: async () => {
      throw new Error("No metadata lookup");
    },
  };
  let calls = 0;
  runtime.updatePDF = async (...args) => {
    assert.equal(args.at(-1), true);
    calls++;
    return "added";
  };
  await runtime.run(win, "pdf");
  assert.equal(state.progress.rows[0].action, "Update PDF");
  assert.equal(calls, 1);
  assert.equal(item.saved, 0);
  assert.deepEqual(item.toJSON(), before);
  assert.equal(state.progress.rows[0].pdfStatus, "PDF updated");
});

test("Zotero viewer handoff opens one trusted article on request, never a whole batch", async () => {
  const original = globalThis.Zotero;
  try {
    for (const count of [1, 2]) {
      const items = Array.from({ length: count }, (_, i) => {
        const paper = new FakeItem();
        paper.id += i;
        Object.assign(paper.data, published, {
          archiveID: "",
          DOI: published.DOI + i,
        });
        return paper;
      });
      const opened = [];
      globalThis.Zotero = {
        ...original,
        Prefs: {
          get: (key) => (key.endsWith(".openBlocked") ? true : undefined),
        },
        launchURL: () => {
          throw new Error("Must open in Zotero");
        },
        openInViewer: (url, options) => {
          assert.equal(options.allowJavaScript, true);
          opened.push(url);
          return { focus() {} };
        },
      };
      const { runtime, win, state } = runFixture(items[0]);
      win.ZoteroPane.getSelectedItems = () => items;
      let clears = 0;
      runtime.sourcePolicy.clearAccessBlocks = () => clears++;
      runtime.updatePDF = async () => {
        throw new Error("HTTP 418\nOpen access: timeout");
      };
      await runtime.run(win, "pdf");
      assert.deepEqual(
        opened,
        count === 1 ? ["https://doi.org/" + published.DOI + "0"] : [],
      );
      const row = state.progress.rows.at(-1);
      assert.equal(
        row.articleURL,
        "https://doi.org/" + published.DOI + (count - 1),
      );
      const clearsBefore = clears;
      state.progress.openArticle(row);
      assert.equal(opened.at(-1), row.articleURL);
      assert.equal(clears, clearsBefore);
      const before = opened.length;
      state.progress.openArticle({ articleURL: "javascript:alert(1)" });
      assert.equal(opened.length, before);
      assert.equal(clears, clearsBefore);
    }
  } finally {
    globalThis.Zotero = original;
  }
});

test("verified metadata triggers full text search only when available on ordinary articles", async () => {
  const original = globalThis.Zotero;
  try {
    for (const missing of [true, false]) {
      const paper = new FakeItem();
      Object.assign(paper.data, published, { archiveID: "" });
      paper.itemTypeID = 2;
      globalThis.Zotero = {
        ...original,
        Attachments: { canFindFileForItem: () => missing },
      };
      const { runtime, win } = runFixture(paper);
      runtime.retriever.retrieveCurrent = async () => ({
        source: "DOI",
        metadata: { ...published, publicationEvidence: "identifier" },
        warnings: [],
      });
      let checks = 0;
      runtime.updatePDF = async () => {
        checks++;
        return "added";
      };
      await runtime.run(win, "update");
      assert.equal(checks, Number(missing));
    }
  } finally {
    globalThis.Zotero = original;
  }
});

test("one verified file retries earlier failures on the same site once and preserves result rows", async () => {
  const original = globalThis.Zotero;
  try {
    globalThis.Zotero = {
      ...original,
      Attachments: { canFindFileForItem: () => true },
      BrowserRequest: { downloadPDFViaViewer: () => {} },
    };
    const items = Array.from({ length: 4 }, (_, i) => {
      const item = new FakeItem();
      item.id = i + 1;
      Object.assign(item.data, published, {
        archiveID: "",
        DOI: published.DOI + i,
      });
      return item;
    });
    const { runtime, win, state } = runFixture(items[0]);
    const calls = [];
    runtime.updatePDF = async (
      item,
      operation,
      cache,
      finder,
      publication,
      retry,
    ) => {
      calls.push(item.id);
      if (retry) return "added";
      const page =
        item.id === 3
          ? "https://other.test/article"
          : "https://publisher.test/article";
      const url = page + "/" + item.id + ".pdf";
      throw Object.assign(new Error("HTTP 403"), {
        blockedURL: url,
        blockedPDF: { page, url },
      });
    };
    await runtime.run(win, "pdf", { items, batch: true });
    const rows = [...state.progress.rows];
    assert.equal(rows[0].action, "Find Full Text");
    items[3].data.title = "Changed while waiting";
    state.progress.openArticle(rows[1]);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [1, 2, 3, 4, 2, 1]);
    assert.equal(state.progress.rows.length, 4);
    assert.equal(rows[0].pdfStatus, "PDF updated");
    assert.equal(rows[1].pdfStatus, "PDF updated");
    assert.equal(rows[2].pdfStatus, "PDF: Access blocked");
    assert.match(rows[3].pdfStatus, /Item changed/);
    assert.equal(runtime.retries.size, 1);
  } finally {
    globalThis.Zotero = original;
  }
});

test("blocked ScienceDirect articles go straight to the external browser on click, never to another challenge", async () => {
  const original = globalThis.Zotero;
  try {
    for (const [doi, blockedURL, viewerPDF] of [
      ["10.1016/j.sigpro.2026.110687"],
      ["10.1000/article", "https://linkinghub.elsevier.com/retrieve/pii/S123"],
      [
        "10.1000/article",
        "https://www.sciencedirect.com/science/article/pii/S123?challenge=abc",
      ],
      [
        "10.1000/article",
        undefined,
        {
          page: "https://publisher.example/paper",
          url: "https://pdf.sciencedirectassets.com/file.pdf?token=abc",
        },
      ],
    ]) {
      const launched = [];
      const item = new FakeItem();
      Object.assign(item.data, published, { DOI: doi });
      item.getAttachments = () => [];
      globalThis.Zotero = {
        ...original,
        Prefs: { get: (key) => key.endsWith(".openBlocked") },
        Items: { get: () => [] },
        launchURL: (url) => launched.push(url),
        openInViewer: () => assert.fail("Unexpected viewer"),
      };
      const { runtime, state, win } = runFixture(item);
      runtime.updatePDF = async () => {
        throw Object.assign(new Error("HTTP 403"), {
          blockedURL,
          blockedPDF: viewerPDF,
        });
      };
      await runtime.run(win, "pdf");
      const row = state.progress.rows[0];
      assert.ok(row.external && row.canDrop && !row.canRetry);
      assert.deepEqual(launched, []);
      state.progress.openArticle(row);
      assert.deepEqual(launched, ["https://doi.org/" + doi]);
      runtime.cancel();
      assert.equal(row.canDrop, false);
    }
  } finally {
    globalThis.Zotero = original;
  }
});

test("automatic browser downloads leave no manual open or verification action on failure", async () => {
  const original = globalThis.Zotero;
  try {
    for (const DOI of ["10.1016/j.trc.2025.105083", "10.1000/test"]) {
      const item = new FakeItem();
      Object.assign(item.data, published, { DOI });
      item.getAttachments = () => [];
      globalThis.Zotero = {
        ...original,
        Prefs: {
          get: (key) =>
            key.endsWith(".browserPDF")
              ? "chrome"
              : key.endsWith(".openBlocked"),
        },
        Items: { get: () => [] },
        launchURL: () => assert.fail("Unexpected manual action"),
        openInViewer: () => assert.fail("Unexpected viewer"),
      };
      const { runtime, state, win } = runFixture(item);
      runtime.updatePDF = async () => {
        throw new Error("HTTP 403");
      };
      await runtime.run(win, "pdf");
      const row = state.progress.rows[0];
      assert.equal(row.pdfStatus, "PDF: Access blocked");
      assert.ok(!row.articleURL && !row.canRetry && !row.canDrop);
      assert.equal(runtime.retries.size, 0);
    }
  } finally {
    globalThis.Zotero = original;
  }
});
