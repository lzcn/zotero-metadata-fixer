import { readArticle, pdfURL, intermediate, publisherPDF } from "./article.js";

const [port, token] = location.hash.slice(1).split("/");
history.replaceState(null, "", location.pathname);
const api = globalThis.browser || chrome;
const status = document.getElementById("status");
const source = document.getElementById("source");
const allow = document.getElementById("allow");
const skip = document.getElementById("skip");
const tr = (en, zh) => (navigator.language.startsWith("zh") ? zh : en);
skip.textContent = tr("Skip paper", "跳过此篇");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const maxBytes = 100 * 1024 * 1024;
let current;
let controller;
let articleTab;
let working = false;
let closed = false;
let requests = 0;
let permissionHost;

async function send(data, bytes) {
  const headers = {
    "Zotero-Allowed-Request": token,
    "Content-Type": bytes ? "application/pdf" : "application/json",
  };
  if (bytes) headers["X-Metadata-Job"] = data.id;
  const response = await fetch(
    "http://127.0.0.1:" + port + "/metadata-fixer/transfer",
    {
      method: "POST",
      headers,
      body: bytes || JSON.stringify(data),
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(bytes ? 60000 : 9000),
    },
  );
  if (!response.ok || !response.headers.get("x-zotero-version"))
    throw new Error("No active transfer");
  return response.status === 204 ? {} : response.json();
}

// A task owns just the tab it created. Leave a sign-in tab alone if the user
// navigated away from the publisher or verification did not finish.
async function closeArticle() {
  const tab = articleTab;
  articleTab = undefined;
  if (tab == null) return;
  try {
    const info = await api.tabs.get(tab);
    if (
      info.url === current?.article ||
      (!info.active &&
        (info.url === current?.lastURL || info.url === current?.url))
    )
      await api.tabs.remove(tab);
  } catch {
    /* The user may have closed it. */
  }
}
function cancel() {
  controller?.abort();
  allow.hidden = true;
  skip.hidden = true;
}
async function finish() {
  if (closed) return;
  closed = true;
  cancel();
  await closeArticle();
  const tab = await api.tabs.getCurrent();
  if (tab?.id != null) await api.tabs.remove(tab.id);
}
window.addEventListener("pagehide", cancel);
skip.onclick = () => controller?.abort();
allow.onclick = async () => {
  if (!permissionHost) return;
  try {
    if (await api.permissions.request({ origins: [permissionHost] }))
      allow.hidden = true;
    else controller?.abort();
  } catch {
    controller?.abort();
  }
};

// A second fetch of the viewer URL can return HTML even when the browser
// has loaded the PDF. Let the browser save its own verified document.
async function saveArticle(job, page, signal) {
  const collected = async () => {
    signal.throwIfAborted();
    return (await send({ action: "saved", id: job.id })).saved;
  };
  if (await collected()) return;
  const tab = await api.tabs.get(articleTab);
  signal.throwIfAborted();
  if (tab.url !== page.url) throw new Error("Article changed");
  await api.tabs.update(tab.id, { url: page.accessLink });
  job.lastURL = page.accessLink;
  for (let i = 0; i < 60; i++) {
    await delay(500);
    signal.throwIfAborted();
    const { url, status, title } = await api.tabs.get(tab.id);
    if (
      status !== "complete" ||
      !url ||
      url === page.url ||
      url === page.accessLink
    )
      continue;
    if (publisherPDF(page, url) !== "file")
      throw new Error("Unexpected PDF redirect");
    job.article = url;
    // Chrome may mark navigation complete before the PDF viewer has initialized.
    if (!title || title.startsWith(new URL(url).hostname + "/")) continue;
    const [result] = await api.scripting.executeScript({
      target: { tabId: tab.id },
      args: [url, new URL(page.accessLink).searchParams.get("pid")],
      func: (expected, name) => {
        if (
          document.contentType !== "application/pdf" ||
          location.href !== expected
        )
          return false;
        const link = document.createElement("a");
        link.href = location.href;
        link.download = name;
        link.click();
        return true;
      },
    });
    if (!result?.result) throw new Error("No PDF");
    for (let attempt = 0; attempt < 90; attempt++) {
      await delay(1000);
      if (await collected()) return;
    }
    throw new Error("PDF not saved");
  }
  throw new Error("Publisher PDF timed out");
}

async function getPDF(page, signal) {
  const candidates = [
    ...new Set(
      page.links
        .map((value) => pdfURL(value, page.url, page.doi))
        .filter(Boolean),
    ),
  ];
  const seen = new Set();
  for (let url of candidates.slice(0, 3)) {
    for (let hop = 0; url && hop < 3 && !seen.has(url); hop++) {
      seen.add(url);
      signal.throwIfAborted();
      const response = await fetch(url, {
        credentials: "include",
        signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
      });
      if ([401, 403, 429].includes(response.status))
        throw new Error("Access unavailable");
      if (!response.ok || !pdfURL(response.url, page.url, page.doi)) break;
      const length = Number(response.headers.get("content-length"));
      if (length > maxBytes) throw new Error("PDF too large");
      const reader = response.body.getReader();
      let size = 0;
      const chunks = [];
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new Error("PDF too large");
        }
        chunks.push(value);
      }
      const blob = new Blob(chunks, { type: "application/pdf" });
      if (
        /^\s*%PDF-\d+\.\d+/.test(await blob.slice(0, 64).text()) &&
        /%%EOF\s*$/.test(await blob.slice(-4096).text())
      )
        return blob;
      if (size > 2000000) break;
      const doc = new DOMParser().parseFromString(
        await blob.text(),
        "text/html",
      );
      const next = intermediate(doc);
      url = next && pdfURL(next, response.url, page.doi);
    }
  }
  throw new Error("No PDF");
}

async function transfer(job, signal) {
  const start = new URL(job.url);
  if (start.protocol !== "https:" || start.username || start.password)
    throw new Error("Invalid article URL");
  status.textContent = tr("Looking for the article PDF…", "正在查找论文 PDF…");
  source.textContent = start.hostname;
  skip.hidden = false;
  const tab = await api.tabs.create({ url: job.url, active: false });
  articleTab = tab.id;
  let samePage = 0;
  let previous;
  while (!signal.aborted) {
    await delay(850);
    signal.throwIfAborted();
    const info = await api.tabs.get(tab.id);
    if (
      info.status !== "complete" ||
      !info.url ||
      !info.url.startsWith("https://")
    )
      continue;
    if (info.url !== previous) {
      previous = info.url;
      samePage = 0;
      allow.hidden = true;
    }
    samePage++;
    const target = new URL(info.url);
    job.lastURL = info.url;
    if (
      /^(?:login|sso|auth|idp|accounts)\./i.test(target.hostname) ||
      /\/(?:login|signin|sign-in|sso)(?:\/|$)/i.test(target.pathname)
    ) {
      if (samePage >= 12) throw new Error("Sign-in required");
      continue;
    }
    if (
      target.hostname === "doi.org" ||
      target.hostname === "linkinghub.elsevier.com"
    ) {
      if (samePage >= 12) throw new Error("Publisher redirect stalled");
      continue;
    }
    source.textContent = target.hostname;
    const host = "https://" + target.hostname + "/*";
    if (!(await api.permissions.contains({ origins: [host] }))) {
      if (samePage < 2) continue;
      permissionHost = host;
      status.textContent = tr(
        "Allow access to this publisher to continue.",
        "授权访问这个出版网站后即可继续。",
      );
      allow.textContent = tr("Allow ", "允许访问 ") + target.hostname;
      allow.hidden = false;
      continue;
    }
    let page;
    try {
      const result = await api.scripting.executeScript({
        target: { tabId: tab.id },
        func: readArticle,
      });
      page = result[0]?.result;
    } catch {
      if (samePage > 5) throw new Error("Cannot read article");
      continue;
    }
    if (!page || page.url !== info.url) continue;
    if (page.challenge || !page.titles.length) {
      if (samePage >= 12) throw new Error("No accessible article");
      continue;
    }
    if (!page.links.length && samePage < 6) continue;
    signal.throwIfAborted();
    const { matched, native } = await send({
      action: "check",
      id: job.id,
      url: page.url.split(/[?#]/)[0],
      doi: page.doi,
      titles: page.titles.slice(0, 8),
      authors: page.authors.slice(0, 100),
    });
    if (!matched) {
      if (samePage < 5) continue;
      throw new Error("Article mismatch");
    }
    job.article = info.url;
    status.textContent = tr("Downloading PDF…", "正在下载 PDF…");
    if (
      native &&
      page.accessLink &&
      publisherPDF(page, page.accessLink) === "entry"
    ) {
      await saveArticle(job, page, signal);
      return;
    }
    const blob = await getPDF(page, signal);
    signal.throwIfAborted();
    const latest = await api.tabs.get(tab.id);
    if (latest.url !== job.article) throw new Error("Article changed");
    status.textContent = tr(
      "Sending PDF to Zotero…",
      "正在将 PDF 传回 Zotero…",
    );
    skip.hidden = true;
    await send(job, blob);
    return;
  }
  throw new Error("Cancelled");
}

async function run(job) {
  working = true;
  current = job;
  controller = new AbortController();
  try {
    await transfer(job, controller.signal);
  } catch {
    if (!closed) await send({ action: "failed", id: job.id }).catch(() => {});
  } finally {
    cancel();
    await closeArticle();
    current = undefined;
    working = false;
    status.textContent = tr("Waiting for Zotero…", "等待 Zotero…");
    source.textContent = "";
  }
}
async function poll() {
  if (closed) return;
  try {
    const job = await send({ action: "next" });
    requests = 0;
    if (working && current?.id !== job.id) controller?.abort();
    if (!working && job.id) void run(job);
  } catch {
    if (++requests >= 2) return finish();
  }
  if (!closed) setTimeout(poll, 1200);
}
if (/^\d{1,5}$/.test(port) && /^[a-f0-9-]{36}$/i.test(token)) void poll();
