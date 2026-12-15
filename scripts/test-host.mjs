// Exercise the packaged plugin in the real Zotero host using disposable data.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipSync, unzipSync, strToU8, strFromU8 } from "fflate";

let abortedRequests = 0;
let metadataRequests = 0;
let cachedJSONRequests = 0;
const failedRequests = { "/throttled": 0, "/unavailable": 0 };
let pdfDownloads = 0;
let pdfAborts = 0;
let pdfRevision = 1;
let pdfVersionChecks = 0;
let arxivDownloads = 0;
const pdfTitle =
  "Unified Metric Learning for Personalized Fashion Recommendations with Fast User Adaptation";
const pdfDOI = "10.1109/TMM.2026.3694502";
const genericTitle = "Generic DOI-Free Host Paper";
const genericConferenceTitle = "Generic DOI-Free Conference Host Paper";
const openReviewFixture = JSON.parse(
  await readFile(
    new URL("../tests/fixtures/openreview-rbfm-2024.json", import.meta.url),
    "utf8",
  ),
);
const conferenceFixtures = await Promise.all(
  [
    {
      conference: "NeurIPS",
      host: "neurips.cc",
      id: "151663",
      file: "neurips-beyond-selection.html",
    },
    {
      conference: "NeurIPS",
      host: "neurips.cc",
      id: "151793",
      file: "neurips-eventprune.html",
      arxivID: "2605.19506",
      extra: "Conference: NeurIPS 2026",
    },
    {
      conference: "ICML",
      host: "icml.cc",
      id: "66328",
      file: "icml-2026.html",
    },
    {
      conference: "ICLR",
      host: "iclr.cc",
      id: "10006831",
      file: "iclr-2026.html",
    },
  ].map(async (paper) => {
    const html = await readFile(
      new URL(`../tests/fixtures/${paper.file}`, import.meta.url),
      "utf8",
    );
    const record = JSON.parse(
      html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1],
    );
    return {
      ...paper,
      html,
      title: record.name,
      authors: record.author.map((author) => author.name),
    };
  }),
);
function pdfFixture(label) {
  const stream = `BT /F1 12 Tf 40 100 Td (${label}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let content = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(content.length);
    content += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = content.length;
  content += `xref\n0 6\n0000000000 65535 f \n${offsets
    .slice(1)
    .map((offset) => String(offset).padStart(10, "0") + " 00000 n \n")
    .join("")}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return content;
}
const server = createServer((request, response) => {
  if (
    [
      "/generic-journal",
      "/generic-conference",
      "/generic-unconfirmed",
      "/generic-wrong-author",
    ].includes(request.url)
  ) {
    const conference = request.url === "/generic-conference";
    const title =
      request.url === "/generic-unconfirmed"
        ? "Unconfirmed Publication Host Paper"
        : request.url === "/generic-wrong-author"
          ? "Different Author Host Paper"
          : conference
            ? genericConferenceTitle
            : genericTitle;
    const author =
      request.url === "/generic-wrong-author" ? "Lu, Wei" : "Lu, Zhi";
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(`<!doctype html><html><head>
      <meta name="citation_title" content="${title}">
      <meta name="citation_author" content="${author}">
      <meta name="${conference ? "citation_conference_title" : "citation_journal_title"}" content="${conference ? "Unlisted Systems Meeting" : "Regional Methods Journal"}">
      <meta name="citation_publication_date" content="2026">
      <meta name="citation_volume" content="7">
      <meta name="citation_firstpage" content="11">
      <meta name="citation_lastpage" content="19">
    </head><body>${conference ? `<pre>@inproceedings{generic,title={${title}},author={Lu, Zhi},booktitle={Proceedings of the Unlisted Systems Meeting},year={2026},volume={7},pages={11--19}}</pre>` : ""}</body></html>`);
    return;
  }
  if (request.url === "/verify-entry" || request.url === "/verify-direct.pdf") {
    const next =
      request.url === "/verify-entry" ? "/verify-ready" : "/verified-file.pdf";
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    response.end(
      `  <!doctype html><title>安全验证</title><script>setTimeout(()=>location.href='${next}',800)</script>`,
    );
    return;
  }
  if (request.url === "/verify-ready") {
    response.writeHead(200, {
      "Content-Type": "text/html",
      "Set-Cookie": "ml_paper_ready=1; Path=/; SameSite=Lax",
    });
    response.end(
      '<meta name="citation_title" content="Verified viewer paper"><meta name="citation_doi" content="10.1000/viewer-test"><meta name="citation_pdf_url" content="/verified-file.pdf">',
    );
    return;
  }
  if (request.url === "/verified-file.pdf") {
    const allowed = request.headers.cookie?.includes("ml_paper_ready=1");
    response.writeHead(allowed ? 200 : 403, {
      "Content-Type": allowed ? "application/pdf" : "text/html",
    });
    response.end(
      allowed ? pdfFixture("Verified viewer paper") : "Access denied",
    );
    return;
  }
  if (request.url === "/viewer-session") {
    // Delay so the viewer attaches its pageshow listener before the local page finishes.
    setTimeout(() => {
      response.writeHead(200, {
        "Content-Type": "text/html",
        "Set-Cookie":
          "ml_viewer_cookie=verified; Path=/; Max-Age=3600; SameSite=Lax",
      });
      response.end("<!doctype html><title>Verified</title>ok");
    }, 100);
    return;
  }
  if (request.url === "/viewer-check") {
    const cookie = String(request.headers.cookie || "");
    response.writeHead(200, { "Content-Type": "text/plain" });
    response.end(
      cookie.includes("ml_viewer_cookie=verified")
        ? "cookie-shared"
        : "cookie-missing",
    );
    return;
  }
  if (request.url === "/pdf-article" || request.url === "/pdf-slow-article") {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(
      `<html><head><meta name="citation_title" content="${pdfTitle}"><meta name="citation_doi" content="${pdfDOI}"><meta name="citation_pdf_url" content="http://127.0.0.1:${server.address().port}/${request.url === "/pdf-article" ? "pdf-current" : "pdf-pending"}"></head></html>`,
    );
    return;
  }
  if (request.url === "/pdf-current") {
    const etag = `"published-${pdfRevision}"`;
    if (request.method === "HEAD") pdfVersionChecks++;
    if (request.headers["if-none-match"] === etag) {
      response.writeHead(304, { ETag: etag });
      response.end();
      return;
    }
    if (request.method === "HEAD") {
      response.writeHead(200, {
        "Content-Type": "application/pdf",
        ETag: etag,
      });
      response.end();
      return;
    }
    pdfDownloads++;
    response.writeHead(200, { "Content-Type": "application/pdf", ETag: etag });
    response.end(pdfFixture(`Published PDF ${pdfRevision}`));
    return;
  }
  if (request.url === "/pdf-revise") {
    pdfRevision++;
    response.end("revised");
    return;
  }
  if (request.url === "/pdf-pending") {
    request.on("aborted", () => pdfAborts++);
    return;
  }
  if (Object.hasOwn(failedRequests, request.url)) {
    failedRequests[request.url]++;
    response.writeHead(request.url === "/throttled" ? 429 : 503, {
      "Retry-After": "120",
      "Content-Type": "application/json",
    });
    response.end('{"error":"Temporarily unavailable"}');
    return;
  }
  if (request.url === "/citation-article") {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(`<!doctype html><html><head>
      <meta name="citation_title" content="Host Conference Paper">
      <meta name="citation_author" content="Lu, Zhi">
      <meta name="citation_journal_title" content="International Conference on Learning Representations">
      <meta name="citation_publication_date" content="2025-05-01">
    </head><body><a href="/citation-bibliography">Bibtex</a></body></html>`);
    return;
  }
  if (request.url === "/citation-bibliography") {
    response.writeHead(200, { "Content-Type": "text/plain" });
    response.end(
      "@inproceedings{host,title={Host Conference Paper},author={Lu, Zhi},booktitle={International Conference on Learning Representations},year={2025},pages={1--8}}",
    );
    return;
  }
  if (request.url === "/cached-json") {
    cachedJSONRequests++;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end('{"record":"cached"}');
    return;
  }
  if (request.url === "/arxiv-feed") {
    response.writeHead(200, { "Content-Type": "application/atom+xml" });
    response.end(
      '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2501.01234v3</id><title>Arxiv Version Host Paper</title><author><name>Zhi Lu</name></author><published>2025-01-02T00:00:00Z</published></entry></feed>',
    );
    return;
  }
  if (request.url === "/arxiv-pdf") {
    arxivDownloads++;
    response.writeHead(200, { "Content-Type": "application/pdf" });
    response.end(pdfFixture("arXiv:2501.01234v3"));
    return;
  }
  if (request.url === "/metadata") {
    metadataRequests++;
    response.end("shared metadata");
    return;
  }
  if (request.url.startsWith("/publication")) {
    response.writeHead(200, { "Content-Type": "text/html" });
    const withDOI = request.url.includes("with-doi");
    response.end(`<!doctype html><html><head>
      <meta name="citation_title" content="Official Host Test Paper">
    </head><body><h1>Official Host Test Paper</h1>
      ${withDOI ? '<h2>DOI</h2><p><a href="https://doi.org/10.52202/host-publication">10.52202/host-publication</a></p>' : ""}
      <p>References: <a href="https://doi.org/10.1000/unrelated">Another paper</a></p>
    </body></html>`);
    return;
  }
  if (request.url === "/scholar") {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(`<!doctype html><html><div id="gs_res_ccl">
      <div class="gs_r" data-cid="arxiv"><h3 class="gs_rt"><a href="https://arxiv.org/abs/2501.01234">[PDF] Scholar Host Test Paper</a></h3><div class="gs_a">Z Lu - arXiv preprint, 2025 - arxiv.org</div></div>
      <div class="gs_r" data-cid="published"><h3 class="gs_rt"><a href="https://doi.org/10.1000/host-scholar">Scholar Host Test Paper</a></h3><div class="gs_a">Z Lu - CVPR, 2026 - IEEE</div></div>
      <div class="gs_r" data-cid="other"><h3 class="gs_rt"><a href="https://dl.acm.org/doi/10.1145/9999">A Different Paper</a></h3><div class="gs_a">A Smith - ACM, 2026 - ACM</div></div>
    </div></html>`);
    return;
  }
  if (request.url === "/blocked") {
    response.writeHead(200, { "Content-Type": "text/html" });
    response.end(
      "<!doctype html><html><title>Making sure you are not a bot!</title></html>",
    );
    return;
  }
  request.on("aborted", () => abortedRequests++);
});
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
server.unref();
const slowURL = `http://127.0.0.1:${server.address().port}/pending`;
const root = await mkdtemp(join(tmpdir(), "metadata-linter-host-"));
const profile = join(root, "profile"),
  data = join(root, "data");
const marker = join(root, "result.json");
await mkdir(join(profile, "extensions"), { recursive: true });
await mkdir(data);
const prefs = {
  "intl.locale.requested": process.env.ML_HOST_LOCALE || "en-US",
  "extensions.zotero.dataDir": data,
  "extensions.zotero.useDataDir": true,
  "extensions.zotero.firstRun2": false,
  "extensions.zotero.firstRun.skipFirefoxProfileAccessCheck": true,
  "extensions.autoDisableScopes": 0,
  "extensions.enabledScopes": 15,
  "app.update.auto": false,
  "extensions.update.enabled": false,
  "extensions.zotero.automaticScraperUpdates": false,
  "extensions.zoteroMacWordIntegration.skipInstallation": true,
  "extensions.zoteroOpenOfficeIntegration.skipInstallation": true,
};
if (process.env.ML_HOST_COLOR_SCHEME) {
  prefs["ui.systemUsesDarkTheme"] =
    process.env.ML_HOST_COLOR_SCHEME === "dark" ? 1 : 0;
}
await writeFile(
  join(profile, "user.js"),
  Object.entries(prefs)
    .map(
      ([key, value]) =>
        `user_pref(${JSON.stringify(key)}, ${JSON.stringify(value)});`,
    )
    .join("\n"),
);
const catalog = JSON.parse(
  await readFile(new URL("../data/conferences.json", import.meta.url), "utf8"),
);
const supplements = JSON.parse(
  await readFile(
    new URL("../data/conference-supplements.json", import.meta.url),
    "utf8",
  ),
);
const expectedConferenceCount = catalog.length + supplements.additions.length;
const files = unzipSync(
  await readFile(new URL("../dist/zotero-metadata-fixer.xpi", import.meta.url)),
);
files["bootstrap.js"] = strToU8(
  strFromU8(files["bootstrap.js"]).replace(
    "MLRuntime = scope.MetadataLinter.start();",
    "MLHostNativeRenderer = Zotero.getMainWindow()?.ZoteroPane?.itemsView?._renderCell; MLRuntime = scope.MetadataLinter.start();",
  ) +
    `
var MLHostNativeRenderer;
var MLOriginalStartup = startup;
startup = async function(data) {
  await MLOriginalStartup(data);
  setTimeout(async () => {
    const result = {};
    const wait = async (check) => {
      for (let i = 0; i < 100; i++) {
        const value = check();
        if (value) return value;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error('Host UI did not become ready');
    };
    try {
      if (!MLRuntime) throw new Error('Runtime failed to start');
      const win = await wait(() => Zotero.getMainWindow()?.ZoteroPane?.itemsView && Zotero.getMainWindow());
      const doc = win.document;
      const auditUI=(view,scope=view.document)=>{
        for(const control of scope.querySelectorAll('button, toolbarbutton, menulist, checkbox')) {
          const box=control.getBoundingClientRect();
          if(!box.width || !box.height || view.getComputedStyle(control).visibility==='hidden')continue;
          const native=control.namespaceURI==='http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul';
          const text=(control.getAttribute('label') || control.textContent || '').trim();
          if(!text && !control.getAttribute('aria-label') && !control.getAttribute('tooltiptext') && !control.getAttribute('title') && !control.getAttribute('image') && control.localName!=='menulist')throw new Error('Unnamed control: '+control.id);
          const label=native && control.shadowRoot?.querySelector('.button-text, .toolbarbutton-text, .menulist-label, .checkbox-label');
          if(label && text) {
            const bounds=label.getBoundingClientRect();
            if(bounds.height && (bounds.top<box.top-2 || bounds.bottom>box.bottom+2))throw new Error('Clipped native control text: '+control.id+': '+text);
            if(control.localName==='button' && bounds.width && (bounds.left<box.left-2 || bounds.right>box.right+2 || label.scrollWidth>label.clientWidth+2))throw new Error('Clipped native button label: '+control.id+': '+text);
          }
          if(!native && text) {
            const line=parseFloat(view.getComputedStyle(control).lineHeight);
            if(Number.isFinite(line) && control.clientHeight+2<line)throw new Error('Control is shorter than its text: '+control.id+': '+text);
          }
        }
      };
      const checkFixedStyle = (view, surface) => {
        const root = view.document.documentElement;
        const originalAttribute = root.hasAttribute('data-plugin-bear');
        const originalFont = root.style.getPropertyValue('--ui-font');
        const originalAccent = root.style.getPropertyValue('--ui-accent');
        try {
          root.style.setProperty('--ui-font', '"Avenir Next"');
          root.style.setProperty('--ui-accent', '#123456');
          for (const bear of [true, false]) {
            Zotero.Prefs.set('extensions.zotero.plugin-ui.bear', bear, true);
            root.toggleAttribute('data-plugin-bear', bear);
            const style = view.getComputedStyle(surface);
            const accent = view.matchMedia('(prefers-color-scheme: dark)').matches ? '#d58e97' : '#aa5962';
            if (style.getPropertyValue('--ui-accent').trim() !== accent || style.fontFamily.includes('Avenir Next')) throw new Error('Task appearance changed with the shared preference or host styles');
          }
        } finally {
          root.toggleAttribute('data-plugin-bear', originalAttribute);
          if (originalFont) root.style.setProperty('--ui-font', originalFont); else root.style.removeProperty('--ui-font');
          if (originalAccent) root.style.setProperty('--ui-accent', originalAccent); else root.style.removeProperty('--ui-accent');
        }
      };
      const capture = async (name, window, rect, scale = 1) => {
        for(const root of window.document.querySelectorAll('.plugin-preferences, .progress-dialog'))auditUI(window,root);
        const folder = ${JSON.stringify(process.env.ML_HOST_SCREENSHOTS || "")};
        if (!folder) return;
        await IOUtils.makeDirectory(folder, {ignoreExisting:true});
        const image = await window.browsingContext.currentWindowGlobal.drawSnapshot(rect,scale,"white");
        const canvas = window.document.createElementNS("http://www.w3.org/1999/xhtml","canvas");
        canvas.width=image.width;canvas.height=image.height;canvas.getContext('2d').drawImage(image,0,0);image.close();
        const blob=await new Promise(resolve=>canvas.toBlob(resolve));
        await IOUtils.write(PathUtils.join(folder,name+'.png'),new Uint8Array(await blob.arrayBuffer()));
      };
      const strings = MLRuntime.preferenceData().strings;
      const view = win.ZoteroPane.itemsView;
      const viewerURL = ${JSON.stringify(slowURL.replace("/pending", "/viewer-session"))};
      const viewerCheckURL = ${JSON.stringify(slowURL.replace("/pending", "/viewer-check"))};
      const viewerWindow = Zotero.openInViewer(viewerURL, { allowJavaScript: true });
      await wait(() => viewerWindow.document.title === 'Verified');
      const cookieResponse = await Zotero.HTTP.request('GET', viewerCheckURL);
      viewerWindow.close();
      if (cookieResponse.responseText !== 'cookie-shared') throw new Error('Zotero viewer cookie was not reused: ' + cookieResponse.responseText);
      result.zoteroViewerCookie = true;
      MLRuntime.configurePublicationDisplay();
      if (Zotero.ItemTreeManager.getCustomColumns().some(col => col.pluginID === 'metadata-linter@lzcn')) throw new Error('Unexpected duplicate column');
      if (view._renderCell === MLHostNativeRenderer) throw new Error('Startup did not decorate native renderer');
      result.nativePublicationOnly = true;
      const renderPublication = async entry => {
        await win.ZoteroPane.selectItem(entry.id);
        const index = view.getRowIndexByID(entry.id);
        const column = view._getColumns().find(col => col.dataKey === 'publicationTitle');
        return view._renderCell(index, view.getCellText(index, 'publicationTitle'), column, false).textContent;
      };
      const mathItem = new Zotero.Item('journalArticle');
      const mathTitle = 'Transformed $\\\\ell_1$ Regularizations for <i>Robust</i> PCA with $\\\\alpha^2$';
      mathItem.setField('title',mathTitle);
      await mathItem.saveTx();
      await win.ZoteroPane.selectItem(mathItem.id);
      const renderTitle = () => {
        const index = view.getRowIndexByID(mathItem.id);
        return view._renderCell(index,view.getCellText(index,'title'),view._getColumns().find(col => col.dataKey === 'title'),true);
      };
      const titleCell = renderTitle();
      if (titleCell.querySelector('msub')?.textContent !== 'ℓ1' || titleCell.querySelector('msup')?.textContent !== 'α2' || !titleCell.querySelector('.item-icon') || titleCell.textContent.includes('$') || !titleCell.textContent.includes('Robust') || mathItem.getField('title') !== mathTitle) throw new Error('Title math failed: '+titleCell.outerHTML);
      const visibleFormula = await wait(() => doc.querySelector('.cell-text math msub'));
      const mathBox = visibleFormula.getBoundingClientRect();
      const rowBox = visibleFormula.closest('.row').getBoundingClientRect();
      if (!mathBox.width || mathBox.top < rowBox.top - 1 || mathBox.bottom > rowBox.bottom + 1) throw new Error('Clipped title math ' + JSON.stringify({mathBox,rowBox}));
      await capture('title-math',win, new win.DOMRect(rowBox.x,rowBox.y-32,rowBox.width,rowBox.height+36),2);
      result.titleMath = {width:mathBox.width,height:mathBox.height,rowHeight:rowBox.height};
      result.publicationColumn = [];
      for (const [type, field, title, expected, abbreviation] of [
        ['conferencePaper', 'proceedingsTitle', '2025 IEEE/CVF Conference on Computer Vision and Pattern Recognition (CVPR)', 'CVPR'],
        ['conferencePaper', 'proceedingsTitle', 'European Conference on Computer Vision', 'ECCV'],
        ['journalArticle', 'publicationTitle', 'IEEE Transactions on Multimedia', 'TMM'],
        ['journalArticle', 'publicationTitle', 'IEEE Transactions on Pattern Analysis and Machine Intelligence', 'TPAMI'],
        ['journalArticle', 'publicationTitle', 'Uncommon Host Journal', 'Uncommon Host Journal'],
        ['journalArticle', 'publicationTitle', 'IEEE Transactions on Mobile Computing', 'TMC'],
        ['journalArticle', 'publicationTitle', 'IEEE Transactions on Geoscience and Remote Sensing', 'TGRS'],
        ['journalArticle', 'publicationTitle', 'IEEE Geoscience and Remote Sensing Letters', 'GRSL'],
        ['journalArticle', 'publicationTitle', 'IEEE Trans. Mobile Comput.', 'TMC'],
        ['preprint', 'repository', 'arXiv', 'arXiv'],
        ['preprint', 'repository', 'Uncommon Repository Name', 'Uncommon Repository Name'],
        ['report', 'institution', 'Massachusetts Institute of Technology', 'Massachusetts Institute of Technology'],
        ['book', 'publisher', 'Cambridge University Press', 'Cambridge University Press'],
        ['thesis', 'university', 'Stanford University', 'Stanford University'],
        ['dataset', 'repository', 'Zenodo', 'Zenodo'],
        ['computerProgram', 'company', 'Software Publisher', 'Software Publisher'],
        ['webpage', 'websiteTitle', 'Example Website', 'Example Website'],
        ['blogPost', 'blogTitle', 'Example Blog', 'Example Blog'],
        ['journalArticle', 'publicationTitle', 'Nature Communications', 'Nature Communications'],
        ['journalArticle', 'publicationTitle', 'Nature Communications', 'Nature Communications', 'Nat. Comm'],
        ['journalArticle', 'publicationTitle', 'Nature Communications', 'Nature Communications', 'Nat. Commun.'],
        ['journalArticle', 'publicationTitle', 'Neural Computation', 'Neural Computation', 'Neural Comput.'],
        ['journalArticle', 'publicationTitle', 'Uncommon Host Journal', 'Uncommon Host Journal', 'Uncommon Host J.'],
        ['preprint', 'url', 'https://arxiv.org/abs/2601.01234', 'arXiv'],
        ['journalArticle', 'url', 'https://arxiv.org/abs/2601.01234', 'arXiv'],
        ['bookSection', 'bookTitle', 'European Conference on Computer Vision', 'ECCV'],
        ['conferencePaper', 'proceedingsTitle', 'ECCV 2026 Workshop AICity', 'ECCV 2026 Workshop AICity'],
      ]) {
        const entry = new Zotero.Item(type);
        entry.setField('title', 'Column Host Fixture');
        entry.setField(field, title);
        if (abbreviation) entry.setField('journalAbbreviation', abbreviation);
        await entry.saveTx();
        const before = JSON.stringify(entry.toJSON());
        const value = await renderPublication(entry);
        if (value !== expected || JSON.stringify(entry.toJSON()) !== before) throw new Error('Publication column failed: ' + title + ' => ' + value);
        result.publicationColumn.push(value);
        if (expected === 'CVPR') {
          await win.ZoteroPane.selectItem(entry.id);
          const columns = view._getColumns();
          const index = columns.findIndex(col => col.dataKey === 'publicationTitle');
          if (columns[index].hidden) view.tree._columns.toggleHidden(index);
          await wait(() => [...doc.querySelectorAll('.cell')].some(cell => cell.textContent === 'CVPR'));
          if (view._getColumns().filter(col => col.dataKey === 'publicationTitle').length !== 1) throw new Error('Duplicate native publication column');
          result.publicationColumnRendered = true;
        }
        if (type === 'journalArticle' && field === 'publicationTitle') {
          entry.setField(field, 'IEEE Transactions on Image Processing');
          await entry.saveTx();
          if (await renderPublication(entry) !== 'TIP') throw new Error('Column did not reflect edited publication');
        }
      }
      const toggleEntry = new Zotero.Item('journalArticle');
      toggleEntry.setField('title', 'Native Column Toggle Fixture');
      toggleEntry.setField('publicationTitle', 'IEEE Transactions on Mobile Computing');
      await toggleEntry.saveTx();

      const menu = doc.getElementById('metadata-linter-update');
      const pdfMenu = doc.getElementById('metadata-linter-pdf');
      const actionNodes = () => [...doc.querySelectorAll('#zotero-itemmenu menuitem[id^="metadata-linter-"]')];
      if (!menu || !pdfMenu || actionNodes().length !== 2 || doc.getElementById('metadata-linter-more') || actionNodes().some(node => !node.getAttribute('image')?.endsWith('.svg'))) throw new Error('Expected metadata and PDF actions');
      if (menu.getAttribute('label') !== strings.update || menu.getAttribute('tooltiptext') !== strings.updateHelp || pdfMenu.getAttribute('label') !== strings.updatePDF || pdfMenu.getAttribute('tooltiptext') !== strings.updatePDFHelp) throw new Error('Action label or tip is incorrect');
      result.menu = {labels:actionNodes().map(node => node.getAttribute('label'))};
      await win.ZoteroPane.selectItem(toggleEntry.id);
      await win.ZoteroPane.buildItemContextMenu();
      const savedMenuRun = MLRuntime.run;
      const menuActions = [];
      MLRuntime.run = async (_win, mode) => {menuActions.push(mode);};
      try {
        if (doc.getElementById('metadata-linter-default') || doc.getElementById('metadata-linter-fill') || doc.getElementById('metadata-linter-fix')) throw new Error('Duplicate or obsolete plugin entry');
        const listenerService = Cc['@mozilla.org/eventlistenerservice;1'].getService(Ci.nsIEventListenerService);
        for (const action of [menu, pdfMenu]) {
          const listeners = listenerService.getListenerInfoFor(action).filter(info => info.type === 'command');
          if (listeners.length !== 1) throw new Error('Expected one command handler on ' + action.id);
          listeners[0].listenerObject.call(action, new win.Event('command'));
        }
        if (JSON.stringify(menuActions) !== JSON.stringify(['update','pdf'])) throw new Error('Action routing failed: ' + JSON.stringify(menuActions));
        result.menuActions = menuActions;
      } finally { MLRuntime.run = savedMenuRun; }

      const item = new Zotero.Item('conferencePaper');
      item.setField('title', 'Disposable host test paper');
      item.setField('proceedingsTitle', 'ICLR 2026');
      await item.saveTx();
      await win.ZoteroPane.selectItem(item.id);
      await win.ZoteroPane.buildItemContextMenu();
      doc.getElementById('zotero-itemmenu').dispatchEvent(new win.Event('popupshowing'));
      if (menu.disabled || menu.hidden || !pdfMenu.disabled) throw new Error('Only metadata should be enabled without a PDF source');
      const originalOpen = MLRuntime.open.bind(MLRuntime);
      let progressState;
      MLRuntime.open = (owner, state) => {
        const opened = originalOpen(owner, state);
        if (state.kind === 'progress') progressState = state;
        if (state.kind !== 'progress') throw new Error('Unexpected confirmation dialog');
        return opened;
      };
      MLRuntime.finder = {find: async () => {
        await new Promise(resolve => setTimeout(resolve, 800));
        return {candidates: [], warnings: []};
      }};
      MLRuntime.retriever = {retrieveCurrent: async () => ({metadata: {...item.toJSON(), title: item.getField('title').toUpperCase(), proceedingsTitle: 'International Conference on Learning Representations 2026', abstractNote:'Updated without confirmation'}, source: 'host fixture', warnings: []})};
      const running = MLRuntime.run(win, 'update');
      await new Promise(resolve => setTimeout(resolve, 400));
      if (progressState?.cancelled || !MLRuntime.busy) throw new Error('Operation cancelled during initial dialog loading');
      const generation = MLRuntime.generation;
      await MLRuntime.run(win, 'update');
      if (generation !== MLRuntime.generation) throw new Error('Duplicate invocation cancelled an operation');
      await running;
      result.operation = {finished: progressState.finished, cancelled: progressState.cancelled, status: progressState.rows[0].status};
      if (result.operation.cancelled || item.getField('abstractNote') !== 'Updated without confirmation') throw new Error('Automatic update did not succeed');
      if (item.getField('title') !== 'Disposable host test paper' || item.getField('proceedingsTitle') !== 'ICLR 2026') throw new Error('Published repair overwrote populated fields');
      for (const dialog of [...MLRuntime.dialogs]) dialog.close();

      const beforeConcurrentRetriever = MLRuntime.retriever;
      const concurrentItem = new Zotero.Item('conferencePaper');
      concurrentItem.setField('title', 'Concurrent host metadata test');
      concurrentItem.setField('proceedingsTitle', 'ICLR 2026');
      await concurrentItem.saveTx();
      await win.ZoteroPane.selectItem(concurrentItem.id);
      MLRuntime.retriever = {retrieveCurrent: async current => {
        const metadata = {...current.toJSON(), DOI: '10.1000/stale-host-metadata'};
        current.setField('abstractNote', 'User edit during lookup');
        await current.saveTx();
        return {metadata, source: 'host fixture', warnings: []};
      }};
      await MLRuntime.run(win, 'update');
      if (concurrentItem.getField('abstractNote') !== 'User edit during lookup' || concurrentItem.getField('DOI') || progressState.rows[0].status !== strings.failed || !progressState.rows[0].problem.includes(strings.itemChanged)) throw new Error('Concurrent native edit was not protected across retrieval');
      result.concurrentRetrievalEdit = true;
      for (const dialog of [...MLRuntime.dialogs]) dialog.close();
      MLRuntime.retriever = beforeConcurrentRetriever;
      await win.ZoteroPane.selectItem(item.id);

      const cancelling = MLRuntime.run(win, 'update');
      const progressDialog = await wait(() => [...MLRuntime.dialogs].find(window => !window.closed && window.arguments?.[0]?.kind === 'progress' && window.document?.getElementById('actions')?.children.length));
      progressDialog.close();
      await cancelling;
      result.cancellation = {cancelled: progressState.cancelled, status: progressState.rows[0].status};
      if (!result.cancellation.cancelled || result.cancellation.status !== strings.cancelled) throw new Error('Closing a running dialog did not cancel');
      const buttonCancelling = MLRuntime.run(win, 'update');
      const cancelDialog = await wait(() => [...MLRuntime.dialogs].find(window => !window.closed && window.arguments?.[0] === progressState && window.document?.getElementById('actions')?.children.length));
      cancelDialog.document.getElementById('actions').firstElementChild.dispatchEvent(new cancelDialog.Event('command'));
      await buttonCancelling;
      result.nativeCancellation = progressState.cancelled && !cancelDialog.closed;
      if (!result.nativeCancellation) throw new Error('Native Cancel command did not retain cancelled results');
      const cancelledSummary = strings.progressCancelled.replace('{completed}', '0').replace('{total}', '1').replace('{pending}', '1');
      const compactCancelled = strings.progressCancelledCompact.replace('{completed}', '0').replace('{total}', '1');
      await wait(() => cancelDialog.document.getElementById('summary').textContent === compactCancelled && cancelDialog.document.getElementById('summary').title === cancelledSummary);
      if (!cancelDialog.document.getElementById('progress').hidden) throw new Error('Cancelled progress summary lost pending work');
      cancelDialog.document.getElementById('actions').firstElementChild.dispatchEvent(new cancelDialog.Event('command'));
      await wait(() => cancelDialog.closed);
      const preprint = new Zotero.Item('preprint');
      preprint.setField('title', 'Host Test Preprint');
      preprint.setField('DOI', '10.48550/arXiv.2501.01234');
      preprint.setField('url', 'https://arxiv.org/abs/2501.01234');
      preprint.setCreators([{firstName:'ZHI',lastName:'LU',creatorType:'author'}]);
      await preprint.saveTx();
      const originalID = preprint.id, originalKey = preprint.key;
      await win.ZoteroPane.selectItem(preprint.id);
      MLRuntime.finder = {find:async () => ({candidates:[{source:'OpenReview',publicationEvidence:'index',title:'Host Test Preprint',authors:['Zhi Lu'],venue:'ICLR 2026',url:'https://openreview.net/forum?id=fixture'}],warnings:[],answered:1})};
      MLRuntime.retriever = {candidate:async () => ({itemType:'conferencePaper',title:'HOST TEST PREPRINT',proceedingsTitle:'ICLR 2026',url:'https://openreview.net/forum?id=fixture',creators:[{firstName:'Zhi',lastName:'Lu',creatorType:'author'}]})};
      const realPDFUpdate = MLRuntime.updatePDF;
      // Keep metadata fixtures offline. Native PDF scenarios below exercise downloads.
      MLRuntime.updatePDF = async () => "skipped";
      await MLRuntime.run(win, 'update');
      result.upgrade = {id:preprint.id, key:preprint.key, type:preprint.itemType, title:preprint.getField('title'), DOI:preprint.getField('DOI')};
      if (preprint.id !== originalID || preprint.key !== originalKey || preprint.itemType !== 'conferencePaper' || preprint.getField('title') !== 'Host Test Preprint' || preprint.getField('DOI') || !preprint.getField('extra').includes('Preprint DOI: 10.48550/arXiv.2501.01234') || preprint.getCreators()[0].lastName !== 'LU') throw new Error('In-place DOI-free upgrade did not preserve user values');
      for (const window of [...MLRuntime.dialogs]) window.close();
      MLRuntime.open = originalOpen;
      const settings = Zotero.Utilities.Internal.openPreferences('metadata-linter-preferences');
      const select = await wait(() => {
        const element = settings.document.getElementById('ml-publication-style');
        return element?.querySelector('menuitem')?.label && element;
      });
      result.settings = [...select.querySelectorAll('menuitem')].map(option => option.label);
      if (${JSON.stringify(process.env.ML_HOST_SCREENSHOT || "")}) {
        const image = await settings.browsingContext.currentWindowGlobal.drawSnapshot(undefined, 1, "white");
        const canvas = settings.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
        canvas.width = image.width; canvas.height = image.height;
        canvas.getContext("2d").drawImage(image, 0, 0); image.close();
        const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
        await IOUtils.write(${JSON.stringify(process.env.ML_HOST_SCREENSHOT || "")}, new Uint8Array(await blob.arrayBuffer()));
      }
      await capture('settings',settings);
      if (settings.getComputedStyle(select).fontFamily.includes('Avenir Next')) throw new Error('Settings inherited the Bear font');
      if([...settings.document.styleSheets].some(sheet=>sheet.href?.includes('metadata-linter/content/ui.css')))throw new Error('Settings loaded the operational theme stylesheet');
      if (settings.document.getElementById('ml-ui-style')) throw new Error('Settings expose an appearance picker');
      if (settings.document.getElementById('ml-update-pdfs')) throw new Error('Obsolete automatic PDF setting');
      const replace = settings.document.getElementById('ml-replace-publication');
      if (replace.getAttribute('tooltiptext') !== MLRuntime.preferenceData().strings.replacePublicationHelp) throw new Error('Missing localized Zotero Style compatibility reminder');
      if (!replace.checked || replace.getAttribute('native') !== 'true') throw new Error('Missing native replacement setting');
      const originalTitlePrefs = JSON.stringify(win.ZoteroPane.itemsView._getColumnPrefs().title);
      replace.checked = false;
      replace.dispatchEvent(new settings.Event('command'));
      if (!renderTitle().querySelector('msub') || await renderPublication(toggleEntry) !== 'IEEE Transactions on Mobile Computing') throw new Error('Publication toggle affected title math');
      const mathToggle = settings.document.getElementById('ml-title-math');
      if (!mathToggle.checked) throw new Error('Title math must be enabled by default');
      mathToggle.checked = false;
      mathToggle.dispatchEvent(new settings.Event('command'));
      if (view._renderCell !== MLHostNativeRenderer || !renderTitle().textContent.includes('$')) throw new Error('Disabling both displays did not restore native rendering');
      mathToggle.checked = true;
      mathToggle.dispatchEvent(new settings.Event('command'));
      if (!renderTitle().querySelector('msub')) throw new Error('Title math toggle did not redraw');
      const nativeVisibility = view._getColumns().find(col => col.dataKey === 'publicationTitle').hidden;
      replace.checked = true;
      replace.dispatchEvent(new settings.Event('command'));
      if (await renderPublication(toggleEntry) !== 'TMC') throw new Error('Reenabling did not abbreviate native Publication');
      if (view._getColumns().find(col => col.dataKey === 'publicationTitle').hidden !== nativeVisibility) throw new Error('Toggle changed native visibility');
      if (JSON.stringify(view._getColumnPrefs().title) !== originalTitlePrefs) throw new Error('Replacement changed another column');
      result.replacementSetting = {disabledRestored:true,enabledReplaced:true};
      select.value = 'standard';
      select.dispatchEvent(new settings.Event('command'));
      if (!MLRuntime.preferenceData().settings.formatPublication) throw new Error('Concise setting was not saved');
      const cvpr = new Zotero.Item('conferencePaper');
      cvpr.setField('title', 'My Hand Edited CVPR TITLE');
      cvpr.setField('DOI', '10.1000/host-cvpr');
      cvpr.setField('proceedingsTitle', 'Conference on computer vision and pattern recognition 2026 .');
      cvpr.setField('date', '2026');
      cvpr.setField('conferenceName', 'My existing CVPR event');
      await cvpr.saveTx();
      await win.ZoteroPane.selectItem(cvpr.id);
      MLRuntime.open = (owner, state) => {
        const opened = originalOpen(owner, state);
        if (state.kind === 'progress') progressState = state;
        return opened;
      };
      MLRuntime.retriever = {retrieveCurrent:async () => {
        await MLRuntime.network(MLRuntime.operation).json(${JSON.stringify(slowURL.replace("/pending", "/blocked"))});
        throw new Error('Expected a blocked JSON response');
      }};
      await MLRuntime.run(win, 'update');
      result.cvpr = {publication:cvpr.getField('proceedingsTitle'),conference:cvpr.getField('conferenceName'),date:cvpr.getField('date')};
      if (result.cvpr.publication !== 'Proceedings of the IEEE/CVF Conference on Computer Vision and Pattern Recognition' || result.cvpr.conference !== 'My existing CVPR event' || result.cvpr.date !== '2026' || cvpr.getField('title') !== 'My Hand Edited CVPR TITLE') throw new Error('CVPR full-name normalization failed');
      if (!progressState.rows[0].detail.includes(strings.apiBlocked)) throw new Error('Native HTML API response was not classified as blocked');
      result.blockedResponse = true;
      // The following unrelated providers share this fixture's loopback hostname.
      MLRuntime.sourcePolicy.clear();
      const identity = {id:cvpr.id,key:cvpr.key};
      for (const venue of ["2026 IEEE 37 Conference for Computer Vision & Pattern Recognition", "Proc. of the XXXVII Annual Conference on Computer Vision and Pattern Recognition (CVPR'26)"]) {
        cvpr.setField('proceedingsTitle', venue);
        await cvpr.saveTx();
        MLRuntime.retriever = {retrieveCurrent:async () => ({metadata:cvpr.toJSON(),source:'DOI',warnings:[]})};
        await MLRuntime.run(win, 'update');
        if (cvpr.getField('proceedingsTitle') !== result.cvpr.publication || cvpr.getField('conferenceName') !== result.cvpr.conference || cvpr.getField('date') !== '2026' || cvpr.id !== identity.id || cvpr.key !== identity.key) throw new Error('Generic venue normalization changed the event, date or identity');
      }
      result.venueVariants = true;
      const exporting = new Zotero.Translate.Export();
      exporting.setItems([cvpr]);
      const exporter = (await exporting.getTranslators()).find(translator => translator.label === 'BibTeX');
      if (!exporter) throw new Error('Native BibTeX translator is missing');
      exporting.setTranslator(exporter);
      await exporting.translate();
      const bibtex = exporting.string.replace(/[{}]/g, '');
      result.bibtex = bibtex.includes('booktitle') && bibtex.includes(result.cvpr.publication) && !bibtex.includes('My existing CVPR event');
      if (!result.bibtex) throw new Error('Native BibTeX export did not use Proceedings Title: ' + exporting.string);

      select.value = 'original';
      select.dispatchEvent(new settings.Event('command'));
      cvpr.setField('conferenceName', 'Proceedings of the IEEE/CVF Conference on Computer Vision and Pattern Recognition');
      cvpr.setField('proceedingsTitle', 'Conference on computer vision and pattern recognition 2026');
      await cvpr.saveTx();
      MLRuntime.retriever = {retrieveCurrent:async () => ({metadata:{itemType:'conferencePaper',title:cvpr.getField('title').toLowerCase(),DOI:cvpr.getField('DOI'),proceedingsTitle:'Conference on computer vision and pattern recognition 2026',conferenceName:'CVPR'},source:'DOI',warnings:[]})};
      await MLRuntime.run(win, 'update');
      result.proceedingsRepair = cvpr.getField('proceedingsTitle') === cvpr.getField('conferenceName');
      if (!result.proceedingsRepair) throw new Error('Misplaced proceedings value did not repair the publication field');
      for (const window of [...MLRuntime.dialogs]) window.close();
      const scholarItem = new Zotero.Item('preprint');
      scholarItem.setField('title', 'Scholar Host Test Paper');
      scholarItem.setCreators([{firstName:'Zhi',lastName:'Lu',creatorType:'author'}]);
      await scholarItem.saveTx();
      const scholarID = scholarItem.id;
      await win.ZoteroPane.selectItem(scholarID);
      const scholarRequest = MLRuntime.request.bind(MLRuntime);
      const scholarCalls = [];
      MLRuntime.request = (url, ...args) => {
        scholarCalls.push(url);
        if (url.startsWith('https://scholar.google.com/')) return scholarRequest(${JSON.stringify(slowURL.replace("/pending", "/scholar"))}, ...args);
        throw new Error('Unexpected fallback request: ' + url);
      };
      MLRuntime.finder = undefined;
      MLRuntime.retriever = {candidate:async candidate => {
        if (candidate.source !== 'Google Scholar' || candidate.doi !== '10.1000/host-scholar') throw new Error('Scholar did not resolve the published DOI');
        return {itemType:'conferencePaper',publicationEvidence:'identifier',title:'SCHOLAR HOST TEST PAPER',DOI:candidate.doi,proceedingsTitle:'CVPR 2026',creators:scholarItem.getCreators()};
      }};
      await MLRuntime.run(win, 'update');
      result.scholar = {requests:scholarCalls.filter(url => url.startsWith('https://scholar.google.com/')).length,type:scholarItem.itemType,DOI:scholarItem.getField('DOI'),id:scholarItem.id};
      if (result.scholar.requests !== 1 || result.scholar.type !== 'conferencePaper' || result.scholar.DOI !== '10.1000/host-scholar' || scholarItem.id !== scholarID || scholarItem.getField('title') !== 'Scholar Host Test Paper') throw new Error('Native Scholar discovery or in-place DOI upgrade failed');
      MLRuntime.request = scholarRequest;
      for (const window of [...MLRuntime.dialogs]) window.close();

      // Real web and BibTeX translators for known and uncatalogued article origins.
      for (const genericPublisher of [false, true]) {
        const mislabeled = new Zotero.Item('journalArticle');
        mislabeled.setField('title', 'Host Conference Paper');
        mislabeled.setField('publicationTitle', 'International Conference on Learning Representations');
        mislabeled.setField('url', genericPublisher ? ${JSON.stringify(slowURL.replace("/pending", "/citation-article"))} : 'https://proceedings.iclr.cc/paper_files/paper/2025/hash/host-Abstract-Conference.html');
        mislabeled.setCreators([{firstName:'Zhi',lastName:'Lu',creatorType:'author'}]);
        await mislabeled.saveTx();
        const mislabeledIdentity = {id:mislabeled.id,key:mislabeled.key};
        await win.ZoteroPane.selectItem(mislabeled.id);
        const bibliographyCalls = [];
        MLRuntime.request = (url, ...args) => {
          bibliographyCalls.push(url);
          if (url === mislabeled.getField('url')) return scholarRequest(${JSON.stringify(slowURL.replace("/pending", "/citation-article"))}, ...args);
          if (url === new URL('/citation-bibliography', mislabeled.getField('url')).href) return scholarRequest(${JSON.stringify(slowURL.replace("/pending", "/citation-bibliography"))}, ...args);
          throw new Error('Unexpected online request: ' + url);
        };
        MLRuntime.finder = genericPublisher ? {find:async()=>({candidates:[],warnings:[],answered:1})} : undefined;
        MLRuntime.retriever = undefined;
        await MLRuntime.run(win, 'update');
        const repairKey = genericPublisher ? 'genericBibliographyTypeRepair' : 'bibliographyTypeRepair';
        result[repairKey] = {type:mislabeled.itemType,venue:mislabeled.getField('proceedingsTitle'),requests:bibliographyCalls.length,status:MLRuntime.progressState.rows.at(-1).status};
        if (mislabeled.itemType !== 'conferencePaper' || mislabeled.getField('proceedingsTitle') !== 'International Conference on Learning Representations' || mislabeled.id !== mislabeledIdentity.id || mislabeled.key !== mislabeledIdentity.key || result[repairKey].status !== strings.updated || bibliographyCalls.length !== 2) throw new Error('Native linked-bibliography type correction failed: ' + JSON.stringify(result[repairKey]));
        MLRuntime.request = scholarRequest;
        for (const window of [...MLRuntime.dialogs]) window.close();

      }
      MLRuntime.finder = undefined;
      // Reproduce both imports of the reported CVPR paper without a live publisher.
      try {
        const title = 'Seeing Through the Noise: Improving Infrared Small Target Detection and Segmentation from Noise Suppression Perspective';
        const page = 'https://openaccess.thecvf.com/content/CVPR2026/html/Yuan_Seeing_Through_the_Noise_Improving_Infrared_Small_Target_Detection_and_CVPR_2026_paper.html';
        const pdf = page.replace('/html/', '/papers/').replace('.html', '.pdf');
        const venue = 'Proceedings of the IEEE/CVF Conference on Computer Vision and Pattern Recognition (CVPR)';
        const authors = 'Yuan, Maoxun and Meng, Duanni and Xi, Ziteng and Zhao, Tianyi and Zhao, Shiji and Dai, Yimian and Wei, Xingxing';
        const html = '<meta name="citation_title" content="' + title + '"><meta name="citation_author" content="Yuan, Maoxun"><meta name="citation_pdf_url" content="' + ${JSON.stringify(slowURL.replace("/pending", "/pdf-current"))} + '"><div class="bibref pre-white-space">@InProceedings{Yuan_2026_CVPR,author={' + authors + '},title={' + title + '},booktitle={' + venue + '},month={June},year={2026},pages={27783-27792}}</div>';
        MLRuntime.updatePDF = realPDFUpdate;
        MLRuntime.request = async (url, operation, type) => {
          if (url === page && type === 'document') return Zotero.HTTP.wrapDocument(new win.DOMParser().parseFromString(html,'text/html'),page);
          if (url === 'https://openaccess.thecvf.com/CVPR2026?day=all') return '<dt class="ptitle"><a href="' + page + '">' + title + '</a></dt>';
          throw new Error('Offline source: ' + url);
        };
        result.cvprImports = [];
        const paper = new Zotero.Item('preprint');
        paper.setField('title', title);
        paper.setCreators([{firstName:'Maoxun',lastName:'Yuan',creatorType:'author'}]);
        paper.setField('date','2026-02-24');
        paper.setField('url','https://arxiv.org/abs/2508.06878');
        paper.setField('DOI','10.48550/arXiv.2508.06878');
        paper.setField('repository','arXiv');
        paper.setField('extra','arXiv:2508.06878 [cs.CV]');
        await paper.saveTx();
        await win.ZoteroPane.selectItem(paper.id);
        await MLRuntime.run(win,'update');
        const row = MLRuntime.progressState.rows.at(-1);
        if (row.status !== strings.updated || row.pdfStatus !== strings.pdfUpdated || paper.getAttachments().length !== 1 ||
            paper.itemType !== 'conferencePaper' || paper.getField('url') !== page || paper.getField('publisher') === 'arXiv' ||
            paper.getField('DOI') || !paper.getField('proceedingsTitle').includes('Computer Vision') ||
            paper.getField('pages') !== '27783-27792' || paper.getCreators().length !== 7) throw new Error('CVPR update failed: ' + JSON.stringify([row,paper.toJSON()]));
        result.cvprImports.push('update');
        for (const window of [...MLRuntime.dialogs]) window.close();
      } finally {
        MLRuntime.request = scholarRequest;
        MLRuntime.updatePDF = async () => "skipped";
      }
      // Use official conference records when DOI and OpenReview lookup cannot help.
      const conferenceRequest = MLRuntime.request;
      result.conferenceOfficialFallback = [];
      for (const fixture of ${JSON.stringify(conferenceFixtures)}) try {
        const preprint = fixture.conference === 'NeurIPS';
        const paper = new Zotero.Item(preprint ? 'preprint' : 'conferencePaper');
        paper.setField('title', fixture.title);
        paper.setField('date', '2026');
        if (preprint) {
          const arxivID = fixture.arxivID || '2609.35232';
          paper.setField('url', 'http://arxiv.org/abs/' + arxivID);
          paper.setField('DOI', '10.48550/arXiv.' + arxivID);
          paper.setField('archiveID', 'arXiv:' + arxivID);
          if (fixture.extra) paper.setField('extra', fixture.extra);
        } else paper.setField('proceedingsTitle', fixture.conference);
        const words = fixture.authors[0].split(' ');
        paper.setCreators([{firstName:words.slice(0,-1).join(' '),lastName:words.at(-1),creatorType:'author'}]);
        paper.addTag('keep-conference-tag');
        await paper.saveTx();
        const identity = {id:paper.id,key:paper.key};
        const note = new Zotero.Item('note');
        note.parentID = paper.id;
        note.setNote('<p>Keep this note</p>');
        await note.saveTx();
        const requests = [];
        const pageURL = 'https://' + fixture.host + '/virtual/2026/poster/' + fixture.id;
        MLRuntime.request = async (url, operation, responseType) => {
          requests.push(url);
          if (fixture.extra && url.includes('arxiv.org/')) throw new Error('HTTP 429: arXiv rate-limited');
          if (url.startsWith('https://export.arxiv.org/api/query?')) return '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom"><entry><id>http://arxiv.org/abs/2609.35232v2</id><title>' + fixture.title + '</title><author><name>Rui Zhong</name></author><arxiv:comment>Accepted at NeurIPS 2026 (Spotlight)</arxiv:comment></entry></feed>';
          if (url === 'https://' + fixture.host + '/virtual/2026/papers.html') return '<a href="/virtual/2026/poster/' + fixture.id + '">' + fixture.title + '</a>';
          if (url === pageURL && responseType === 'document') return new win.DOMParser().parseFromString(fixture.html, 'text/html');
          if (url.startsWith('https://api.crossref.org/')) return '{"message":{"items":[]}}';
          if (url.startsWith('https://api.openalex.org/')) return '{"results":[]}';
          if (url.startsWith('https://api2.openreview.net/')) throw new Error('HTTP 403: private forum');
          if (url.startsWith('https://dblp.org/') || url.startsWith('https://sparql.dblp.org/')) return '{"result":{"hits":{"hit":[]}},"results":{"bindings":[]}}';
          throw new Error('Unexpected conference request: ' + url);
        };
        MLRuntime.finder = undefined;
        MLRuntime.retriever = undefined;
        await win.ZoteroPane.selectItem(paper.id);
        await MLRuntime.run(win, 'update');
        const row = MLRuntime.progressState.rows.at(-1);
        const expectedVenue = fixture.conference + ' 2026';
        if (row.status !== strings.updated || paper.itemType !== 'conferencePaper' || paper.getField('proceedingsTitle') !== expectedVenue || paper.getField('url') !== pageURL || paper.getField('DOI') || paper.getCreators().length !== fixture.authors.length || paper.id !== identity.id || paper.key !== identity.key || !paper.hasTag('keep-conference-tag') || !paper.getNotes().includes(note.id)) throw new Error(fixture.conference + ' official fallback failed: ' + JSON.stringify(row));
        if (fixture.extra && requests.some(url => url !== pageURL && url !== 'https://' + fixture.host + '/virtual/2026/papers.html')) throw new Error('Local conference hint contacted unnecessary sources: ' + JSON.stringify(requests));
        for (const window of [...MLRuntime.dialogs]) window.close();
        requests.length = 0;
        await MLRuntime.run(win, 'update');
        if (MLRuntime.progressState.rows.at(-1).status !== strings.noChanges || requests.some(url => url !== pageURL && url !== 'https://' + fixture.host + '/virtual/2026/papers.html')) throw new Error(fixture.conference + ' repeat lookup changed the item or searched again');
        result.conferenceOfficialFallback.push({conference:fixture.conference,updated:true,repeated:true,identityPreserved:true,noteAndTagPreserved:true});
        for (const window of [...MLRuntime.dialogs]) window.close();
      } finally {
        MLRuntime.request = conferenceRequest;
        MLRuntime.finder = undefined;
        MLRuntime.retriever = undefined;
      }
      // Search can expose accepted workshop BibTeX while the forum API is blocked.
      try {
        const fixture = ${JSON.stringify(openReviewFixture)};
        const paper = new Zotero.Item('preprint');
        paper.setField('title', fixture.content.title.value);
        paper.setField('url', 'http://arxiv.org/abs/2408.12637');
        paper.setField('DOI', '10.48550/arXiv.2408.12637');
        paper.setCreators(fixture.content.authors.value.map(name => {
          const words = name.split(' ');
          return {firstName:words.slice(0,-1).join(' '),lastName:words.at(-1),creatorType:'author'};
        }));
        paper.addTag('keep-workshop-tag');
        await paper.saveTx();
        const identity = {id:paper.id,key:paper.key};
        const requests = [];
        MLRuntime.request = async url => {
          requests.push(url);
          if (url.startsWith('https://api2.openreview.net/notes/search?')) return JSON.stringify({notes:[fixture]});
          if (url.startsWith('https://api2.openreview.net/notes?id=')) throw new Error('HTTP 403: forum lookup blocked');
          if (url.startsWith('https://api.crossref.org/')) return '{"message":{"items":[]}}';
          if (url.startsWith('https://api.openalex.org/')) return '{"results":[]}';
          if (url.startsWith('https://dblp.org/')) return '{"result":{"hits":{"hit":[]}}}';
          throw new Error('HTTP 429: unavailable source');
        };
        await win.ZoteroPane.selectItem(paper.id);
        await MLRuntime.run(win, 'update');
        const row = MLRuntime.progressState.rows.at(-1);
        if (row.status !== strings.updated || paper.itemType !== 'conferencePaper' || paper.getField('proceedingsTitle') !== 'NeurIPS 2024 Workshop RBFM' || paper.getField('url') !== 'https://openreview.net/forum?id=iSL0FHZStr' || paper.getField('DOI') || paper.getCreators().length !== 4 || paper.id !== identity.id || paper.key !== identity.key || !paper.hasTag('keep-workshop-tag') || requests.some(url => url.includes('/notes?id='))) throw new Error('RBFM search BibTeX fallback failed: ' + JSON.stringify(row));
        result.openReviewSearchBibtex = {updated:true,identityPreserved:true,forumRequests:0,authors:paper.getCreators().length};
        for (const window of [...MLRuntime.dialogs]) window.close();
      } finally {
        MLRuntime.request = conferenceRequest;
        MLRuntime.finder = undefined;
        MLRuntime.retriever = undefined;
      }
      const genericRequest = MLRuntime.request;
      result.genericDOIFree = [];
      for (const type of ['journalArticle', 'conferencePaper']) try {
        const journal = type === 'journalArticle';
        const title = journal ? ${JSON.stringify(genericTitle)} : ${JSON.stringify(genericConferenceTitle)};
        const pageURL = journal ? 'https://uncatalogued-publisher.test/articles/paper' : 'https://unlisted-meeting.test/proceedings/17';
        const paper = new Zotero.Item('preprint');
        paper.setField('title', title);
        paper.setField('url', journal ? 'https://arxiv.org/abs/2601.12345' : pageURL);
        if (journal) paper.setField('archiveID', 'arXiv:2601.12345');
        paper.setCreators([{firstName:'Zhi',lastName:'Lu',creatorType:'author'}]);
        paper.addTag('keep-generic-tag');
        await paper.saveTx();
        const identity = {id:paper.id,key:paper.key};
        const note = new Zotero.Item('note');
        note.parentID = paper.id;
        note.setNote('<p>Keep generic paper note</p>');
        await note.saveTx();
        const requests = [];
        MLRuntime.request = async (url, ...args) => {
          requests.push(url);
          if (url === pageURL) {
            const document = await genericRequest.call(MLRuntime, ${JSON.stringify(slowURL.replace("/pending", "/generic-journal"))}.replace('/generic-journal', journal ? '/generic-journal' : '/generic-conference'), ...args);
            return Zotero.HTTP.wrapDocument(new win.DOMParser().parseFromString(document.documentElement.outerHTML, 'text/html'), pageURL);
          }
          if (url.startsWith('https://export.arxiv.org/api/query?')) return '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2601.12345v1</id><title>' + ${JSON.stringify(genericTitle)} + '</title><author><name>Zhi Lu</name></author></entry></feed>';
          if (url.startsWith('https://api.crossref.org/')) return '{"message":{"items":[]}}';
          if (url.startsWith('https://api.openalex.org/')) return JSON.stringify({results:[{display_name:title,type:journal?'article':'conference-paper',doi:null,primary_location:{version:'publishedVersion',landing_page_url:pageURL,source:{display_name:journal?'Regional Methods Journal':'Proceedings of the Unlisted Systems Meeting',type:journal?'journal':'conference'}},authorships:[{author:{display_name:'Zhi Lu'}}]}]});
          throw new Error('Unexpected generic request: ' + url);
        };
        MLRuntime.finder = undefined;
        MLRuntime.retriever = undefined;
        await win.ZoteroPane.selectItem(paper.id);
        await MLRuntime.run(win, 'update');
        const row = MLRuntime.progressState.rows.at(-1);
        const venue = paper.getField(journal ? 'publicationTitle' : 'proceedingsTitle');
        if (row.status !== strings.updated || paper.itemType !== type || venue !== (journal ? 'Regional Methods Journal' : 'Proceedings of the Unlisted Systems Meeting') || paper.getField('url') !== pageURL || paper.getField('DOI') || paper.getField('volume') !== '7' || !/^11[-–]19$/.test(paper.getField('pages')) || paper.id !== identity.id || paper.key !== identity.key || !paper.hasTag('keep-generic-tag') || !paper.getNotes().includes(note.id)) throw new Error('Generic DOI-free update failed: ' + JSON.stringify({type,venue,row,paper:paper.toJSON()}));
        for (const window of [...MLRuntime.dialogs]) window.close();
        requests.length = 0;
        await MLRuntime.run(win, 'update');
        if (MLRuntime.progressState.rows.at(-1).status !== strings.noChanges || requests.some(url => url !== paper.getField('url') && !url.startsWith('https://export.arxiv.org/api/query?') && !url.startsWith('https://api.crossref.org/') && !url.startsWith('https://api.openalex.org/'))) throw new Error('Generic DOI-free repeat lookup changed the item or searched again: ' + JSON.stringify(requests));
        result.genericDOIFree.push({type,venue,repeated:true,identityPreserved:true,noteAndTagPreserved:true});
        for (const window of [...MLRuntime.dialogs]) window.close();
      } finally {
        MLRuntime.request = genericRequest;
        MLRuntime.finder = undefined;
        MLRuntime.retriever = undefined;
      }
      const evidenceRequest = MLRuntime.request;
      result.publicationEvidenceGuards = [];
      for (const kind of ['unconfirmed', 'wrong-author']) try {
        const title = kind === 'unconfirmed' ? 'Unconfirmed Publication Host Paper' : 'Different Author Host Paper';
        const pageURL = 'https://personal-paper.test/' + kind;
        const paper = new Zotero.Item('preprint');
        paper.setField('title', title);
        paper.setField('url', pageURL);
        paper.setCreators([{firstName:'Zhi',lastName:'Lu',creatorType:'author'}]);
        await paper.saveTx();
        const baseline = JSON.stringify(paper.toJSON());
        MLRuntime.request = async (url, ...args) => {
          if (url === pageURL) {
            const document = await evidenceRequest.call(MLRuntime, ${JSON.stringify(slowURL.replace("/pending", "/generic-unconfirmed"))}.replace('/generic-unconfirmed', kind === 'unconfirmed' ? '/generic-unconfirmed' : '/generic-wrong-author'), ...args);
            return Zotero.HTTP.wrapDocument(new win.DOMParser().parseFromString(document.documentElement.outerHTML, 'text/html'), pageURL);
          }
          if (url.startsWith('https://api.crossref.org/')) return '{"message":{"items":[]}}';
          if (url.startsWith('https://api.openalex.org/')) return JSON.stringify({results:kind === 'unconfirmed' ? [] : [{display_name:title,type:'article',primary_location:{version:'publishedVersion',landing_page_url:pageURL,source:{display_name:'Regional Methods Journal',type:'journal'}},authorships:[{author:{display_name:'Zhi Lu'}}]}]});
          throw new Error('No other publication source in evidence fixture');
        };
        MLRuntime.finder = undefined;
        MLRuntime.retriever = undefined;
        await win.ZoteroPane.selectItem(paper.id);
        await MLRuntime.run(win, 'update');
        if (JSON.stringify(paper.toJSON()) !== baseline || paper.itemType !== 'preprint') throw new Error('Publication evidence or given-name guard wrote an unverified item');
        result.publicationEvidenceGuards.push(kind);
        for (const window of [...MLRuntime.dialogs]) window.close();
      } finally {
        MLRuntime.request = evidenceRequest;
        MLRuntime.finder = undefined;
        MLRuntime.retriever = undefined;
      }
      result.localTypeRepairs = [];
      for (const [type, venue, url, doi, expected] of [
        ['document', '', 'https://arxiv.org/abs/2401.01234', '', 'preprint'],
        ['journalArticle', 'Proceedings of the AAAI Conference on Artificial Intelligence', '', '10.1609/aaai.host', 'conferencePaper'],
        ['journalArticle', 'Proceedings of the ACM on Management of Data', '', '10.1145/host-journal', 'journalArticle'],
        ['journalArticle', 'Journal of Artificial Intelligence Research', 'https://arxiv.org/abs/2401.01234', '10.1613/host-journal', 'journalArticle'],
      ]) {
        const paper = new Zotero.Item(type);
        paper.setField('title', 'Local Type Host Paper');
        if (venue) paper.setField('publicationTitle', venue);
        if (url) paper.setField('url', url);
        if (doi) paper.setField('DOI', doi);
        paper.setCreators([{firstName:'Zhi',lastName:'Lu',creatorType:'author'}]);
        await paper.saveTx();
        const identity = {id:paper.id,key:paper.key};
        await win.ZoteroPane.selectItem(paper.id);
        MLRuntime.finder = {find:async () => ({candidates:[],warnings:[],answered:1})};
        MLRuntime.retriever = {retrieveCurrent:async () => {throw new Error('Offline fixture');}};
        await MLRuntime.run(win, 'update');
        if (paper.itemType !== expected || paper.id !== identity.id || paper.key !== identity.key || paper.getField('title') !== 'Local Type Host Paper') throw new Error('Local type repair failed: ' + type + ' -> ' + paper.itemType);
        if (expected === 'conferencePaper' && paper.getField('proceedingsTitle') !== venue) throw new Error('Conference container was lost');
        if (url && paper.getField('url') !== url) throw new Error('Source URL was lost');
        result.localTypeRepairs.push({before:type,after:paper.itemType,status:MLRuntime.progressState.rows.at(-1).status});
        for (const window of [...MLRuntime.dialogs]) window.close();
      }

      const originalSearch = Zotero.Translate.Search;
      const originalWeb = Zotero.Translate.Web;
      try {
        result.official = [];
        for (const withDOI of [true, false]) {
          const officialItem = new Zotero.Item('preprint');
          officialItem.setField('title', 'Official Host Test Paper');
          officialItem.setField('url', 'https://proceedings.neurips.cc/paper/2023/hash/abc-Abstract-Conference.html');
          officialItem.setCreators([{firstName:'Zhi',lastName:'Lu',creatorType:'author'}]);
          await officialItem.saveTx();
          const id = officialItem.id, key = officialItem.key;
          await win.ZoteroPane.selectItem(id);
          const officialCalls = [];
          MLRuntime.request = (url, ...args) => {
            officialCalls.push(url);
            if (url !== officialItem.getField('url')) throw new Error('Unexpected broad search: ' + url);
            return scholarRequest(${JSON.stringify(slowURL.replace("/pending", "/publication"))} + (withDOI ? '?with-doi' : ''), ...args);
          };
          const metadata = {itemType:'conferencePaper',title:'OFFICIAL HOST TEST PAPER',proceedingsTitle:'Advances in Neural Information Processing Systems',date:'2023',creators:officialItem.getCreators(),abstractNote:'From official publication'};
          class FixtureTranslation {
            setIdentifier(ids) {
              if (!withDOI || ids.DOI !== '10.52202/host-publication') throw new Error('Incorrect article DOI');
              this.doi = ids.DOI;
            }
            setDocument(document) { this.document = document; }
            async getTranslators() { return ['host-fixture']; }
            setTranslator() {}
            setHandler() {}
            async translate(options) {
              if (options.libraryID !== false || options.saveAttachments !== false) throw new Error('Translator tried to create a new item');
              return [{...metadata,DOI:this.doi}];
            }
          }
          Zotero.Translate.Search = FixtureTranslation;
          Zotero.Translate.Web = FixtureTranslation;
          MLRuntime.finder = undefined;
          MLRuntime.retriever = undefined;
          await MLRuntime.run(win, 'update');
          if (officialCalls.length !== 1 || officialItem.id !== id || officialItem.key !== key || officialItem.itemType !== 'conferencePaper' || officialItem.getField('title') !== 'Official Host Test Paper' || officialItem.getField('DOI') !== (withDOI ? '10.52202/host-publication' : '') || officialItem.getField('abstractNote') !== metadata.abstractNote) throw new Error('Official source shortcut or DOI-free update failed');
          result.official.push({withDOI,requests:officialCalls.length,type:officialItem.itemType,DOI:officialItem.getField('DOI')});
          for (const window of [...MLRuntime.dialogs]) window.close();
        }
        const revised = new Zotero.Item('preprint');
        revised.setField('title', 'Revision Host Paper');
        revised.setField('date', '2025-10-21');
        revised.setField('url', 'https://arxiv.org/abs/2409.04730');
        revised.setField('DOI', '10.48550/arXiv.2409.04730');
        revised.setCreators([{firstName:'Zhi',lastName:'Lu',creatorType:'author'}]);
        await revised.saveTx();
        const revisedIdentity = {id:revised.id,key:revised.key};
        await win.ZoteroPane.selectItem(revised.id);
        MLRuntime.request = async url => {
          if (url.startsWith('https://api.crossref.org/works?')) return JSON.stringify({message:{items:[{type:'proceedings-article',title:['Revision Host Paper'],DOI:'10.1000/revision-host',author:[{given:'Zhi',family:'Lu'}],issued:{'date-parts':[[2024]]},'container-title':['2024 IEEE/RSJ International Conference on Intelligent Robots and Systems (IROS)']}]}});
          throw new Error('Offline source: ' + url);
        };
        class RevisionIdentifier extends Zotero.Translate.Import {
          setIdentifier(ids) {
            if (ids.DOI !== '10.1000/revision-host') throw new Error('Incorrect selected DOI');
            this.setString('@inproceedings{host,title={Revision Host Paper},author={Lu, Zhi},booktitle={2024 IEEE/RSJ International Conference on Intelligent Robots and Systems (IROS)},year={2024},doi={10.1000/revision-host}}');
          }
        }
        Zotero.Translate.Search = RevisionIdentifier;
        Zotero.Translate.Web = originalWeb;
        MLRuntime.finder = undefined;
        MLRuntime.retriever = undefined;
        await MLRuntime.run(win, 'update');
        result.revisionDateUpgrade = {type:revised.itemType,date:revised.getField('date'),DOI:revised.getField('DOI'),venue:revised.getField('proceedingsTitle'),status:MLRuntime.progressState.rows.at(-1).status};
        if (revised.itemType !== 'conferencePaper' || revised.getField('date') !== '2024' || revised.getField('DOI') !== '10.1000/revision-host' || revised.id !== revisedIdentity.id || revised.key !== revisedIdentity.key || result.revisionDateUpgrade.status !== strings.updated) throw new Error('Revision date blocked an earlier publication: ' + JSON.stringify(result.revisionDateUpgrade));
        for (const window of [...MLRuntime.dialogs]) window.close();
      } finally {
        Zotero.Translate.Search = originalSearch;
        Zotero.Translate.Web = originalWeb;
        MLRuntime.request = scholarRequest;
      }

      const ror = new Zotero.Item('conferencePaper');
      const rorTitle = 'Reason or Recite: Complementary Specialists with an LLM Judge for Traffic Anomaly Reasoning';
      ror.setField('title', rorTitle);
      ror.setField('proceedingsTitle', 'NeurIPS');
      ror.setField('url', 'https://openreview.net/forum?id=kPcY8AfCgk');
      ror.setCreators([{firstName:'Mayur',lastName:'Kulkarni',creatorType:'author'}]);
      await ror.saveTx();
      const rorIdentity = {id:ror.id,key:ror.key};
      await win.ZoteroPane.selectItem(ror.id);
      const rorRequest = MLRuntime.request;
      try {
        MLRuntime.finder = undefined;
        MLRuntime.retriever = undefined;
        MLRuntime.request = async url => {
          if (url === 'https://api2.openreview.net/notes?id=kPcY8AfCgk') return JSON.stringify({notes:[{id:'kPcY8AfCgk',content:{title:{value:rorTitle},authors:{value:['Mayur Kulkarni']},venue:{value:'AICity Oral'},venueid:{value:'thecvf.com/ECCV/2026/Workshop/AICity'},_bibtex:{value:'@inproceedings{ror,title={' + rorTitle + '},author={Kulkarni, Mayur},booktitle={AICity Oral},year={2026}}'}}}]});
          throw new Error('Offline workshop fixture: ' + url);
        };
        await MLRuntime.run(win, 'update');
        result.rorWorkshop = {venue:ror.getField('proceedingsTitle'),display:await renderPublication(ror),status:MLRuntime.progressState.rows.at(-1).status};
        if (result.rorWorkshop.venue !== 'ECCV 2026 Workshop AICity' || result.rorWorkshop.display !== 'ECCV 2026 Workshop AICity' || result.rorWorkshop.status !== strings.updated || ror.id !== rorIdentity.id || ror.key !== rorIdentity.key || ror.getField('title') !== rorTitle || ror.getCreators()[0].lastName !== 'Kulkarni') throw new Error('OpenReview workshop repair failed: ' + JSON.stringify(result.rorWorkshop));
        for (const window of [...MLRuntime.dialogs]) window.close();
      } finally {
        MLRuntime.request = rorRequest;
      }

      MLRuntime.updatePDF = realPDFUpdate;
      const pdfItem = new Zotero.Item('journalArticle');
      pdfItem.setField('title', ${JSON.stringify(pdfTitle)});
      pdfItem.setField('DOI', ${JSON.stringify(pdfDOI)});
      pdfItem.setField('publicationTitle', 'IEEE Transactions on Multimedia');
      pdfItem.setField('url', 'https://ieeexplore.ieee.org/document/11523638/');
      await pdfItem.saveTx();
      const findSetting = settings.document.getElementById('ml-find-full-text');
      const browserSetting = settings.document.getElementById('ml-open-blocked');
      const transferSetting = settings.document.getElementById('ml-browser-pdf');
      if (transferSetting.value !== 'off') throw new Error('Browser transfer should require the companion extension');
      for (const mode of ['default','off']) {
        transferSetting.value=mode;
        transferSetting.dispatchEvent(new settings.Event('command'));
        if(Zotero.Prefs.get('extensions.zotero.metadata-linter.browserPDF',true)!==mode) throw new Error('Browser transfer mode was not saved');
      }
      result.browserPreference=true;
      if (!findSetting.checked || browserSetting.checked) throw new Error('Unexpected full text defaults');
      const findCommand = doc.querySelector('#zotero-itemmenu .zotero-menuitem-find-file');
      const originalFind = win.ZoteroPane.findFilesForSelectedItems;
      const originalLaunch = Zotero.launchURL;
      const originalOpenViewer = Zotero.openInViewer;
      const originalOA = Zotero.Utilities.Internal.getOpenAccessPDFURLs;
      const originalNativeFiles = Zotero.Attachments.addAvailableFiles;
      const beforeFullTextRequest = MLRuntime.request;
      try {
        const opened = [];
        let nativeCalls = 0;
        Zotero.launchURL = () => { throw new Error('Must open article in Zotero'); };
        Zotero.openInViewer = (url, options) => { if (!options?.allowJavaScript) throw new Error('Viewer requires JavaScript'); opened.push(url); return { focus(){}, addEventListener(){}, removeEventListener(){}, closed:true }; };
        win.ZoteroPane.findFilesForSelectedItems = () => {nativeCalls++};
        Zotero.Utilities.Internal.getOpenAccessPDFURLs = async () => [];
        MLRuntime.request = async () => { throw new Error('HTTP 403'); };
        await win.ZoteroPane.selectItem(pdfItem.id);
        await win.ZoteroPane.buildItemContextMenu();
        findSetting.checked = false;
        findSetting.dispatchEvent(new settings.Event('command'));
        findCommand.doCommand();
        await wait(() => nativeCalls || MLRuntime.busy);
        if (nativeCalls !== 1 || MLRuntime.busy) throw new Error('Find Full Text did not return to Zotero: ' + JSON.stringify({nativeCalls,busy:MLRuntime.busy,pref:Zotero.Prefs.get('extensions.zotero.metadata-linter.findFullText',true),menu:findCommand.outerHTML}));
        findSetting.checked = true;
        findSetting.dispatchEvent(new settings.Event('command'));
        findCommand.doCommand();
        await wait(() => MLRuntime.progressWindow?.document.querySelector('.open-article') || nativeCalls>1);
        if (nativeCalls !== 1) throw new Error('Native full text command was not intercepted');
        const button = await wait(() => MLRuntime.progressWindow?.document.querySelector('.open-article'));
        if (opened.length || !button.getBoundingClientRect().width) throw new Error('Zotero viewer fallback was not manual by default');
        button.click();
        if (opened.length !== 1 || opened[0] !== 'https://doi.org/' + pdfItem.getField('DOI')) throw new Error('Wrong Zotero viewer link: ' + JSON.stringify(opened));
        for (const window of [...MLRuntime.dialogs]) window.close();
        browserSetting.checked = true;
        browserSetting.dispatchEvent(new settings.Event('command'));
        await MLRuntime.run(win,'pdf');
        if (opened.length !== 2 || opened[0] !== opened[1]) throw new Error('Single-item Zotero viewer handoff failed');
        for (const window of [...MLRuntime.dialogs]) window.close();
        const pmcItem = new Zotero.Item("journalArticle");
        pmcItem.setField("title", "PMCID-only host test");
        pmcItem.setField("PMCID", "PMC1234567");
        await pmcItem.saveTx();
        const nativeItems = [];
        Zotero.Attachments.addAvailableFiles = async items => nativeItems.push(...items.map(item => item.id));
        await win.ZoteroPane.itemsView.selectItems([pdfItem.id,pmcItem.id]);
        await win.ZoteroPane.buildItemContextMenu();
        findCommand.doCommand();
        await wait(() => MLRuntime.progressWindow?.document.querySelector('.open-article') || nativeCalls > 1);
        const mixedRows = MLRuntime.progressState?.rows;
        if (nativeCalls !== 1 || nativeItems.length !== 1 || nativeItems[0] !== pmcItem.id || mixedRows?.length !== 1 || mixedRows[0].itemID !== pdfItem.id || opened.length !== 2) throw new Error('Mixed Find Full Text selection was not partitioned: ' + JSON.stringify({nativeCalls,nativeItems,mixedRows,opened}));
        for (const window of [...MLRuntime.dialogs]) window.close();
        await win.ZoteroPane.selectItem(pmcItem.id);
        await win.ZoteroPane.buildItemContextMenu();
        findCommand.doCommand();
        await wait(() => nativeCalls === 2);
        browserSetting.checked = false;
        browserSetting.dispatchEvent(new settings.Event('command'));
        const openItem = new Zotero.Item("journalArticle");
        openItem.setField("title", "Open access fallback host test");
        openItem.setField("DOI", "10.1000/open-host");
        await openItem.saveTx();
        await win.ZoteroPane.selectItem(openItem.id);
        const openURL = ${JSON.stringify(slowURL.replace("/pending", "/pdf-current"))};
        Zotero.Utilities.Internal.getOpenAccessPDFURLs = async doi => doi === openItem.getField("DOI") ? [{url:openURL,version:"acceptedVersion"}] : [];
        await win.ZoteroPane.buildItemContextMenu();
        findCommand.doCommand();
        await wait(() => MLRuntime.progressState?.rows.at(-1)?.itemID === openItem.id && !MLRuntime.busy);
        const [openFile] = Zotero.Items.get(openItem.getAttachments());
        if (openItem.getAttachments().length !== 1 || openFile.getField("url") !== openURL || !await openFile.fileExists() || opened.length !== 2) throw new Error("Failed to attach open copy: " + JSON.stringify(MLRuntime.progressState.rows.at(-1)));
        for (const window of [...MLRuntime.dialogs]) window.close();
        result.fullText = {nativeRestored:true,intercepted:true,manual:true,automatic:true,mixed:true,openCopy:true,zoteroViewer:true};
      } finally {
        win.ZoteroPane.findFilesForSelectedItems = originalFind;
        Zotero.launchURL = originalLaunch;
        Zotero.openInViewer = originalOpenViewer;
        Zotero.Utilities.Internal.getOpenAccessPDFURLs = originalOA;
        Zotero.Attachments.addAvailableFiles = originalNativeFiles;
        MLRuntime.request = beforeFullTextRequest;
      }
      const entryURL = ${JSON.stringify(slowURL.replace("/pending", "/verify-entry"))};
      let articleViewer;
      try {
        Zotero.Utilities.Internal.getOpenAccessPDFURLs = async () => [];
        for (const direct of [false, true]) {
          const paper = new Zotero.Item('journalArticle');
          paper.setField('title','Verified viewer paper');
          paper.setField('DOI','10.1000/viewer-test');
          await paper.saveTx();
          MLRuntime.sourcePolicy.clear();
          if (direct) {
            Zotero.openInViewer = originalOpenViewer;
            const markup = '<meta name="citation_title" content="Verified viewer paper"><meta name="citation_doi" content="10.1000/viewer-test"><meta name="citation_pdf_url" content="/verify-direct.pdf">';
            MLRuntime.request = async () => Zotero.HTTP.wrapDocument(new win.DOMParser().parseFromString(markup,'text/html'),entryURL);
          } else {
            MLRuntime.request = async () => { throw Object.assign(new Error("HTTP 403"), {status:403,xmlhttp:{responseURL:entryURL}}); };
            Zotero.openInViewer = (_, options) => articleViewer = originalOpenViewer.call(Zotero, entryURL, options);
          }
          await MLRuntime.run(win,'pdf',{items:[paper],batch:true});
          const row = MLRuntime.progressState.rows.at(-1);
          if (!row.canRetry || paper.getAttachments().length) throw new Error('Challenge mistaken for PDF: '+JSON.stringify(row));
          const button = await wait(() => MLRuntime.progressWindow?.document.querySelector('.open-article'));
          button.click();
          if (!direct) {
            let launched;
            Zotero.launchURL = url => { launched = url; };
            const external = await wait(() => [...MLRuntime.progressWindow.document.querySelectorAll('.open-article')].find(node => node.textContent === strings.openBrowser));
            if (launched) throw new Error('Unexpected external launch');
            external.click();
            Zotero.launchURL = originalLaunch;
            if (launched !== row.articleURL) throw new Error('Missing browser fallback');
          }
          try {
            await wait(() => !MLRuntime.busy && paper.getAttachments().length);
          } catch {
            throw new Error('Verification failed: '+JSON.stringify({direct,row,busy:MLRuntime.busy,viewers:MLRuntime.viewers.size}));
          }
          if (MLRuntime.progressState.rows.length !== 1 || MLRuntime.progressState.rows[0] !== row || row.status !== strings.updated || MLRuntime.viewers.size || !await (await paper.getBestAttachment()).fileExists()) throw new Error("Verification did not update original row: "+JSON.stringify(row));
          articleViewer?.close();
          MLRuntime.progressWindow.close();
          await wait(() => !MLRuntime.progressWindow);
        }
        result.fullText.verifiedArticle = result.fullText.verifiedFile = true;
      } finally {
        articleViewer?.close();
        Zotero.launchURL = originalLaunch;
        Zotero.openInViewer = originalOpenViewer;
        Zotero.Utilities.Internal.getOpenAccessPDFURLs = originalOA;
        MLRuntime.request = beforeFullTextRequest;
        MLRuntime.sourcePolicy.clear();
      }
      const oldPDFPath = ${JSON.stringify(join(root, "old.pdf"))};
      await IOUtils.writeUTF8(oldPDFPath, ${JSON.stringify(pdfFixture("Original PDF"))});
      const oldPDF = await Zotero.Attachments.importFromFile({file:oldPDFPath,parentItemID:pdfItem.id,contentType:'application/pdf'});
      const annotation = new Zotero.Item('annotation');
      annotation.libraryID = pdfItem.libraryID;
      annotation.parentID = oldPDF.id;
      annotation.annotationType = 'highlight';
      annotation.annotationText = 'Keep this annotation';
      annotation.annotationComment = 'Original PDF';
      annotation.annotationColor = '#ffd400';
      annotation.annotationPageLabel = '1';
      annotation.annotationSortIndex = '00000|000000|00000';
      annotation.annotationPosition = JSON.stringify({pageIndex:0,rects:[[40,90,150,110]]});
      await annotation.saveTx();
      const originalPDFHash = await oldPDF.attachmentHash;
      const supplement = await Zotero.Attachments.importFromFile({file:oldPDFPath,parentItemID:pdfItem.id,contentType:'application/pdf',title:'Supplementary material'});
      const pdfRequest = MLRuntime.request.bind(MLRuntime);
      let slowPDF = false;
      let pdfRequests = 0;
      try {
        MLRuntime.request = (url, ...args) => { pdfRequests++; return pdfRequest(url.startsWith('https://doi.org/') || url.startsWith('https://ieeexplore.ieee.org/') ? ${JSON.stringify(slowURL.replace("/pending", "/pdf-article"))}.replace('/pdf-article', slowPDF ? '/pdf-slow-article' : '/pdf-article') : url, ...args); };
        MLRuntime.retriever = {retrieveCurrent:async () => ({metadata:pdfItem.toJSON(),warnings:[]})};
        await win.ZoteroPane.selectItem(pdfItem.id);
        await MLRuntime.run(win, 'pdf');
        if (MLRuntime.progressState.rows.at(-1).status !== strings.noChanges || pdfItem.getAttachments().length !== 2 || oldPDF.deleted || await oldPDF.attachmentHash !== originalPDFHash || oldPDF.getAnnotations()[0]?.annotationText !== 'Keep this annotation') throw new Error('Annotated PDF was not skipped');
        if (pdfRequests !== 0) throw new Error('Annotated PDF triggered a network request');
        for (const window of [...MLRuntime.dialogs]) window.close();
        await annotation.eraseTx();
        const metadataBeforePDF = JSON.stringify(pdfItem.toJSON());
        await win.ZoteroPane.buildItemContextMenu();
        doc.getElementById('zotero-itemmenu').dispatchEvent(new win.Event('popupshowing'));
        if (pdfMenu.disabled || pdfMenu.hidden) throw new Error('Update PDF unavailable for existing attachment');
        const previousPDFRow = MLRuntime.progressState?.rows.at(-1);
        pdfMenu.doCommand();
        await wait(() => {
          const row = MLRuntime.progressState?.rows.at(-1);
          return !MLRuntime.busy && row !== previousPDFRow && row?.action === strings.updatePDF;
        });
        if (JSON.stringify(pdfItem.toJSON()) !== metadataBeforePDF) throw new Error('Update PDF changed parent metadata');
        result.pdfMenu = true;
        if (MLRuntime.progressState.rows.at(-1).pdfStatus !== strings.pdfUpdated || pdfItem.getAttachments().length !== 2) throw new Error('PDF-only update failed: ' + JSON.stringify(MLRuntime.progressState.rows.at(-1)));
        for (const window of [...MLRuntime.dialogs]) window.close();
        await MLRuntime.run(win, 'pdf');
        if (pdfItem.getAttachments().length !== 2 || MLRuntime.progressState.rows.at(-1).status !== strings.noChanges) throw new Error('Identical PDF was duplicated');
        for (const window of [...MLRuntime.dialogs]) window.close();
        const nativeUpdatePDF = MLRuntime.updatePDF;
        try {
          MLRuntime.updatePDF = async () => { throw new Error('HTTP 403'); };
          await MLRuntime.run(win, 'pdf');
          const row = MLRuntime.progressState.rows.at(-1);
          if (row.status !== strings.failed || row.pdfStatus !== strings.pdfUnavailableReason.replace('{reason}', strings.sourceBlocked)) throw new Error('PDF access error hid a successful metadata result: ' + JSON.stringify(row));
          await wait(() => MLRuntime.progressWindow?.document.getElementById('content')?.textContent.includes(row.pdfStatus));
          await capture('pdf-access-blocked', MLRuntime.progressWindow);
          result.separatePDFStatus = true;
          for (const window of [...MLRuntime.dialogs]) window.close();
        } finally { MLRuntime.updatePDF = nativeUpdatePDF; }
        const firstPublished = Zotero.Items.get(pdfItem.getAttachments()).find(entry => entry.id !== oldPDF.id && entry.id !== supplement.id);
        await Zotero.HTTP.request('GET', ${JSON.stringify(slowURL.replace("/pending", "/pdf-revise"))});
        await MLRuntime.run(win, 'pdf');
        if (!firstPublished.deleted || pdfItem.getAttachments().length !== 2 || !oldPDF.deleted || supplement.deleted) throw new Error('Unannotated old PDF was not trashed or protected attachments changed');
        const currentPublished = Zotero.Items.get(pdfItem.getAttachments()).find(entry => entry.id !== oldPDF.id && entry.id !== supplement.id);
        for (const window of [...MLRuntime.dialogs]) window.close();
        await Zotero.HTTP.request('GET', ${JSON.stringify(slowURL.replace("/pending", "/pdf-revise"))});
        const originalSave = currentPublished.save;
        currentPublished.save = async function(...args) {
          const value = await originalSave.apply(this, args);
          if (this.deleted) MLRuntime.cancel();
          return value;
        };
        try {
          await MLRuntime.run(win, 'pdf');
          if (currentPublished.deleted || pdfItem.getAttachments().length !== 2 || MLRuntime.progressState.rows.at(-1).pdfStatus !== strings.pdfCancelled) throw new Error('Cancellation during replacement did not roll back');
        } finally { currentPublished.save = originalSave; }
        for (const window of [...MLRuntime.dialogs]) window.close();
        slowPDF = true;
        let pdfStarted = false;
        const nativeDownload = Zotero.HTTP.download;
        Zotero.HTTP.download = (...args) => { pdfStarted = true; return nativeDownload.apply(Zotero.HTTP, args); };
        try {
          const pendingPDF = MLRuntime.run(win, 'pdf');
          await wait(() => pdfStarted);
          await new Promise(resolve => setTimeout(resolve, 150));
          MLRuntime.cancel();
          await pendingPDF;
          if (pdfItem.getAttachments().length !== 2 || MLRuntime.progressState.rows.at(-1).pdfStatus !== strings.pdfCancelled) throw new Error('PDF cancellation wrote an attachment');
        } finally { Zotero.HTTP.download = nativeDownload; }
        for (const window of [...MLRuntime.dialogs]) window.close();
        slowPDF = false;
        for (const publishedType of ['conferencePaper','journalArticle']) for (const annotated of [true,false]) {
          const paper = new Zotero.Item('preprint');
          paper.setField('title', ${JSON.stringify(pdfTitle)});
          paper.setField('url', 'https://arxiv.org/abs/2501.01234');
          paper.setCreators([{firstName:'Zhi',lastName:'Lu',creatorType:'author'}]);
          await paper.saveTx();
          const identity = {id:paper.id,key:paper.key};
          const manuscript = await Zotero.Attachments.importFromFile({file:oldPDFPath,parentItemID:paper.id,contentType:'application/pdf'});
          if (annotated) {
            const note = new Zotero.Item('annotation');
            note.libraryID = paper.libraryID;
            note.parentID = manuscript.id;
            for (const name of ['annotationType','annotationText','annotationComment','annotationColor','annotationPageLabel','annotationSortIndex','annotationPosition']) note[name] = annotation[name];
            await note.saveTx();
          }
          const requestsBefore = pdfRequests;
          MLRuntime.finder = {find:async () => ({candidates:[{source:'arXiv',publicationEvidence:'identifier',title:paper.getField('title'),doi:${JSON.stringify(pdfDOI)},linked:true}],warnings:[],answered:1})};
          MLRuntime.retriever = {candidate:async () => ({itemType:publishedType,title:paper.getField('title'),DOI:${JSON.stringify(pdfDOI)},url:'https://ieeexplore.ieee.org/document/11523638/',publicationTitle:publishedType==='journalArticle'?'IEEE Transactions on Multimedia':undefined,proceedingsTitle:publishedType==='conferencePaper'?'ICLR 2026':undefined,creators:paper.getCreators()})};
          await win.ZoteroPane.selectItem(paper.id);
          await MLRuntime.run(win, 'update');
          if (paper.itemType !== publishedType || paper.id !== identity.id || paper.key !== identity.key || manuscript.deleted === annotated || paper.getAttachments().length !== 1 || ((await paper.getBestAttachment()).id === manuscript.id) !== annotated || MLRuntime.progressState.rows.at(-1).status !== strings.updated || (!annotated && MLRuntime.progressState.rows.at(-1).pdfStatus !== strings.pdfUpdated) || (annotated && pdfRequests !== requestsBefore)) throw new Error('Formal publication did not replace the manuscript: ' + JSON.stringify(MLRuntime.progressState.rows.at(-1)));
          for (const window of [...MLRuntime.dialogs]) window.close();
        }
        result.formalPDFReplacesPreprint = true;
        result.pdfUpdate = {added:true,unchangedBodySkipped:true,annotatedPDFSkipped:true,unannotatedPDFTrashed:true,supplementPreserved:true,cancelled:true,replacementRollback:true};
      } finally {
        MLRuntime.request = pdfRequest;
      }
      // An embedded ScienceDirect challenge may loop even after a user confirms.
      // Exercise the menu, the external handoff and a real local PDF drop.
      const beforeBlockedRequest = MLRuntime.request;
      try {
        const blockedPaper = new Zotero.Item('journalArticle');
        blockedPaper.setField('title','Exact recovery of tensors with arbitrarily located corruptions through convolution principal component pursuit');
        blockedPaper.setField('DOI','10.1016/j.sigpro.2026.110687');
        await blockedPaper.saveTx();
        const launches = [];
        let viewerCalls = 0;
        Zotero.openInViewer = () => { viewerCalls++; throw new Error("Looping viewer"); };
        Zotero.launchURL = url => launches.push(url);
        Zotero.Utilities.Internal.getOpenAccessPDFURLs = async () => [];
        MLRuntime.request = async () => {throw Object.assign(new Error("HTTP 403"),{status:403});};
        await MLRuntime.run(win,'pdf',{items:[blockedPaper],batch:true});
        const dialog = MLRuntime.progressWindow;
        const row = MLRuntime.progressState.rows.at(-1);
        const open = await wait(() => [...dialog.document.querySelectorAll('.open-article')].find(node=>node.textContent===strings.openBrowser));
        if (launches.length || viewerCalls || !row.canDrop) throw new Error('Unexpected ScienceDirect handoff: '+JSON.stringify(row));
        open.click();
        if (launches.length !== 1 || launches[0] !== 'https://doi.org/'+blockedPaper.getField('DOI') || viewerCalls) throw new Error('Expected browser handoff');
        const transfer = new dialog.DataTransfer();
        transfer.mozSetDataAt("application/x-moz-file",Zotero.File.pathToFile(oldPDFPath),0);
        const target = dialog.document.querySelector('.open-article').closest('.row');
        target.dispatchEvent(new dialog.DragEvent('dragover',{dataTransfer:transfer,bubbles:true,cancelable:true}));
        if (!target.classList.contains('pdf-drop')) throw new Error('Local PDF drop was not available: '+JSON.stringify({types:[...transfer.types],handler:!!target.ondragover,classes:target.className}));
        target.dispatchEvent(new dialog.DragEvent('drop',{dataTransfer:transfer,bubbles:true,cancelable:true}));
        await wait(() => !MLRuntime.busy);
        const [attachment] = Zotero.Items.get(blockedPaper.getAttachments());
        if (row.pdfStatus !== strings.pdfUpdated || row.canDrop || !attachment || await attachment.attachmentHash !== originalPDFHash || !await IOUtils.exists(oldPDFPath) || viewerCalls) throw new Error('Browser PDF import failed: '+JSON.stringify(row));
        result.scienceDirectBrowser = {viewerCalls,launches:launches.length,drop:true};
        dialog.close();
        await wait(() => !MLRuntime.progressWindow);
      } finally {
        MLRuntime.request = beforeBlockedRequest;
        Zotero.openInViewer = originalOpenViewer;
        Zotero.launchURL = originalLaunch;
        Zotero.Utilities.Internal.getOpenAccessPDFURLs = originalOA;
      }
      const scienceDirectRequest = MLRuntime.request;
      const nativeFileResolver = Zotero.Utilities.Internal.getFileFromDocument;
      try {
        const paper = new Zotero.Item('journalArticle');
        paper.setField('title', ${JSON.stringify(pdfTitle)});
        paper.setField('DOI', ${JSON.stringify(pdfDOI)});
        await paper.saveTx();
        const pageURL = 'https://www.sciencedirect.com/science/article/pii/S1569843222003296';
        MLRuntime.request = async (url, ...args) => {
          const doc = await scienceDirectRequest.call(MLRuntime, url.startsWith('https://doi.org/') ? ${JSON.stringify(slowURL.replace("/pending", "/pdf-article"))} : url, ...args);
          return args[1] === 'document' ? Zotero.HTTP.wrapDocument(new win.DOMParser().parseFromString(doc.documentElement.outerHTML, 'text/html'), pageURL) : doc;
        };
        let translatorCalls = 0;
        Zotero.Utilities.Internal.getFileFromDocument = async doc => {
          if (doc.location.href !== pageURL) throw new Error('Wrong publisher document');
          translatorCalls++;
          return {url:${JSON.stringify(slowURL.replace("/pending", "/pdf-current"))}};
        };
        MLRuntime.retriever = {retrieveCurrent:async () => ({metadata:paper.toJSON(),warnings:[]})};
        await win.ZoteroPane.selectItem(paper.id);
        await MLRuntime.run(win, 'pdf');
        if (translatorCalls !== 1 || paper.getAttachments().length !== 1 || MLRuntime.progressState.rows.at(-1).pdfStatus !== strings.pdfUpdated) throw new Error('ScienceDirect skipped its PDF translator: ' + JSON.stringify(MLRuntime.progressState.rows.at(-1)));
        result.scienceDirectPDFResolution = true;
        for (const window of [...MLRuntime.dialogs]) window.close();
      } finally {
        MLRuntime.request = scienceDirectRequest;
        Zotero.Utilities.Internal.getFileFromDocument = nativeFileResolver;
      }
      const arxivRequest = MLRuntime.request;
      const arxivDownload = Zotero.HTTP.download;
      try {
        MLRuntime.finder = {find:async () => ({candidates:[],warnings:[],answered:1})};
        MLRuntime.retriever = {retrieveCurrent:async item => ({metadata:item.toJSON(),warnings:[]})};
        MLRuntime.request = (url, ...args) => arxivRequest.call(MLRuntime, url.startsWith('https://export.arxiv.org/') ? ${JSON.stringify(slowURL.replace("/pending", "/arxiv-feed"))} : url, ...args);
        Zotero.HTTP.download = function(url, ...args) { return arxivDownload.call(this, url === 'https://arxiv.org/pdf/2501.01234v3' ? ${JSON.stringify(slowURL.replace("/pending", "/arxiv-pdf"))} : url, ...args); };
        for (const annotated of [true, false]) {
          const paper = new Zotero.Item('preprint');
          paper.setField('title', 'Arxiv Version Host Paper');
          paper.setField('url', 'https://arxiv.org/abs/2501.01234v3');
          paper.setField('archiveID', 'arXiv:2501.01234v3');
          paper.setCreators([{firstName:'Zhi',lastName:'Lu',creatorType:'author'}]);
          await paper.saveTx();
          const paperIdentity = {id:paper.id,key:paper.key};
          await IOUtils.writeUTF8(oldPDFPath, ${JSON.stringify(pdfFixture("arXiv:2501.01234v1"))});
          const old = await Zotero.Attachments.importFromFile({file:oldPDFPath,parentItemID:paper.id,contentType:'application/pdf'});
          const oldHash = await old.attachmentHash;
          if (annotated) {
            const note = new Zotero.Item('annotation');
            note.libraryID = paper.libraryID;
            note.parentID = old.id;
            for (const name of ['annotationType','annotationText','annotationComment','annotationColor','annotationPageLabel','annotationSortIndex','annotationPosition']) note[name] = annotation[name];
            await note.saveTx();
          }
          await win.ZoteroPane.selectItem(paper.id);
          await MLRuntime.run(win, 'pdf');
          if (MLRuntime.progressState.rows.at(-1).status !== (annotated ? strings.noChanges : strings.updated) || (!annotated && MLRuntime.progressState.rows.at(-1).pdfStatus !== strings.pdfUpdated) || paper.getAttachments().length !== 1 || old.deleted === annotated || paper.id !== paperIdentity.id || paper.key !== paperIdentity.key) throw new Error('Native arXiv version update failed: ' + JSON.stringify(MLRuntime.progressState.rows.at(-1)));
          if (annotated && (await old.attachmentHash !== oldHash || old.getAnnotations()[0]?.annotationText !== 'Keep this annotation')) throw new Error('arXiv annotations changed');
          for (const window of [...MLRuntime.dialogs]) window.close();
          await MLRuntime.run(win, 'pdf');
          if (MLRuntime.progressState.rows.at(-1).status !== strings.noChanges || paper.getAttachments().length !== 1) throw new Error('Native arXiv cached PDF was downloaded again');
          for (const window of [...MLRuntime.dialogs]) window.close();
        }
        result.arxivPDF = {actualFirstPage:true,metadataVersionIgnored:true,annotatedSkipped:true,unannotatedRetired:true,cachedVersionReused:true};
      } finally {
        MLRuntime.request = arxivRequest;
        Zotero.HTTP.download = arxivDownload;
      }
      MLRuntime.updatePDF = async () => "skipped";
      const cachedItem = new Zotero.Item('journalArticle');
      cachedItem.setField('title', 'Native Cache Host Paper');
      cachedItem.setField('DOI', '10.1000/cache-host');
      await cachedItem.saveTx();
      await win.ZoteroPane.selectItem(cachedItem.id);
      MLRuntime.retriever = {retrieveCurrent:async () => {
        const json = await MLRuntime.network(MLRuntime.operation).json(${JSON.stringify(slowURL.replace("/pending", "/cached-json"))});
        if (json.record !== 'cached') throw new Error('Cached JSON response changed');
        return {metadata:cachedItem.toJSON(),source:'DOI',warnings:[]};
      }};
      await MLRuntime.run(win, 'update');
      for (const window of [...MLRuntime.dialogs]) window.close();
      await MLRuntime.run(win, 'update');
      for (const window of [...MLRuntime.dialogs]) window.close();
      result.nativeJSONCache = true;

      const batch = [];
      for (let i = 0; i < 3; i++) {
        const paper = new Zotero.Item('journalArticle');
        paper.setField('title', 'Batch Host Paper ' + i);
        paper.setField('DOI', '10.1000/batch-' + i);
        await paper.saveTx();
        batch.push(paper);
      }
      await win.ZoteroPane.selectItem(batch[0].id);
      MLRuntime.retriever = {retrieveCurrent:async paper => {
        await new Promise(resolve => setTimeout(resolve, 200));
        if (paper.id === batch[1].id) throw new Error('HTTP 429: Too Many Requests');
        return {metadata:{...paper.toJSON(),abstractNote:'Filled in batch'},source:'DOI',warnings:[]};
      }};
      const batchRunning = MLRuntime.run(win, 'update');
      const batchDialog = await wait(() => [...MLRuntime.dialogs].find(window => !window.closed && window.arguments?.[0] === progressState && window.document?.querySelector('.virtualized-table .row')));
      await win.ZoteroPane.itemsView.selectItems(batch.map(paper => paper.id));
      await MLRuntime.run(win, 'update');
      await MLRuntime.run(win, 'update');
      const batchDoc = batchDialog.document;
      const cancelButton = batchDoc.getElementById('actions').firstElementChild;
      result.queue = {total:progressState.total,windows:[...MLRuntime.dialogs].filter(window => !window.closed).length,waiting:progressState.rows.filter(row => row.status === strings.waiting).length,native:cancelButton.namespaceURI === 'http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul',appearance:batchDialog.getComputedStyle(cancelButton).MozAppearance};
      if (result.queue.total !== 3 || result.queue.windows !== 1 || !result.queue.waiting || !result.queue.native || cancelButton.getAttribute('label') !== strings.cancel || cancelButton.getBoundingClientRect().width < 40) throw new Error('Shared queue or native Cancel button failed');
      await wait(() => progressState.rows[0].status === strings.updated && !batchDialog.closed);
      if (batchDoc.querySelectorAll('.virtualized-table .row').length !== 3) throw new Error('Queue did not retain completed and waiting rows');
      await batchRunning;
      result.batch = {total:progressState.total,statuses:progressState.rows.map(row => row.status),closed:batchDialog.closed};
      if (result.batch.total !== 3 || result.batch.statuses.join(',') !== [strings.updated,strings.failed,strings.updated].join(',') || result.batch.closed || batch[0].getField('abstractNote') !== 'Filled in batch' || batch[1].getField('abstractNote') || batch[2].getField('abstractNote') !== 'Filled in batch') throw new Error('Native queue completion or failure isolation failed');
      await wait(() => batchDoc.getElementById('actions').firstElementChild.getAttribute('label') === strings.close);
      const finishedSummary = strings.progressFinished.replace('{completed}', '3').replace('{total}', '3').replace('{updated}', '2').replace('{failed}', '1');
      const compactSummary = strings.progressFinishedCompact.replace('{completed}', '3').replace('{total}', '3');
      if (batchDoc.getElementById('summary').textContent !== compactSummary || batchDoc.getElementById('summary').title !== finishedSummary || !batchDoc.getElementById('progress').hidden) throw new Error('Completed progress summary or tooltip is incorrect');
      const headings = [...batchDoc.querySelectorAll('.virtualized-table-header .cell')];
      const failedStatus = batchDoc.querySelectorAll('.virtualized-table .row')[1].children[2];
      if (headings.length !== 3 || failedStatus.textContent !== strings.failed || !failedStatus.title.includes(strings.rateLimited) || !failedStatus.title.includes('HTTP 429')) throw new Error('Native progress did not keep diagnostic details in the status tooltip');
      failedStatus.dispatchEvent(new batchDialog.MouseEvent('mouseover', {bubbles:true}));
      if (!failedStatus.title.includes('HTTP 429')) throw new Error('Hover replaced the diagnostic tooltip');
      const sort = heading => { heading.dispatchEvent(new batchDialog.MouseEvent('mousedown', {bubbles:true, button:0})); heading.dispatchEvent(new batchDialog.MouseEvent('mouseup', {bubbles:true, button:0})); };
      sort(headings[0]);
      await wait(() => batchDoc.querySelector('.virtualized-table-header .sort-indicator.ascending'));
      sort(headings[0]);
      await wait(() => batchDoc.querySelector('.virtualized-table-header .sort-indicator.descending') && batchDoc.querySelector('.virtualized-table .row .cell').textContent === 'Batch Host Paper 2');
      if (batchDoc.querySelector('.virtualized-table .row .cell').textContent !== 'Batch Host Paper 2' || progressState.rows[0].itemID !== batch[0].id) throw new Error('Title sorting changed the task order');
      sort(headings[2]);
      await wait(() => batchDoc.querySelector('.virtualized-table .row .cell').textContent === 'Batch Host Paper 1');
      if (batchDoc.querySelector('.virtualized-table .row .cell').textContent !== 'Batch Host Paper 1') throw new Error('Status sorting did not put the failed row first');
      const selectedRow = progressState.rows.find(row => row.title === 'Batch Host Paper 1');
      batchDoc.querySelector('.virtualized-table .row').click();
      await wait(() => win.ZoteroPane.getSelectedItems().some(selected => selected.id === selectedRow.itemID));
      result.rowSelection = true;
      const actionBounds = batchDoc.getElementById('actions').firstElementChild.getBoundingClientRect();
      const bodyBounds = batchDoc.body.getBoundingClientRect();
      if (actionBounds.right > bodyBounds.right - 12 || actionBounds.bottom > bodyBounds.bottom - 10 || actionBounds.width < 80) throw new Error('Native action has insufficient spacing');
      const gridBounds = batchDoc.querySelector('.virtualized-table').getBoundingClientRect();
      const headerBounds = batchDoc.querySelector('.virtualized-table-header').getBoundingClientRect();
      result.progressWindow = {width:batchDialog.innerWidth,height:batchDialog.innerHeight,header:headerBounds.height,row:batchDoc.querySelector('.row').getBoundingClientRect().height};
      if (batchDoc.querySelector('th,thead,table') || batchDialog.innerWidth > 800 || batchDialog.innerHeight > 300 || batchDialog.innerHeight < 150 || headerBounds.height < 18 || gridBounds.bottom > actionBounds.top || gridBounds.width < 600) throw new Error('Native table or initial window dimensions failed: ' + JSON.stringify(result.progressWindow));
      if (batchDialog.getComputedStyle(batchDoc.querySelector('.row')).borderRadius!=='0px' || headerBounds.height<28) throw new Error('Progress rows or headings are cramped');
      if (batchDialog.getComputedStyle(batchDoc.querySelector('.virtualized-table-header'), '::after').content !== 'none') throw new Error('Progress header has a duplicate divider');
      await capture('results',batchDialog);
      checkFixedStyle(batchDialog, batchDoc.body);
      const originalRAF = batchDialog.requestAnimationFrame.bind(batchDialog);
      let repaintRequests = 0;
      batchDialog.requestAnimationFrame = callback => { repaintRequests++; return originalRAF(callback); };
      batchDialog.renderProgress(); batchDialog.renderProgress(); batchDialog.renderProgress();
      batchDialog.requestAnimationFrame = originalRAF;
      if (repaintRequests > 1) throw new Error("Progress redraws were not coalesced");
      await new Promise(resolve => setTimeout(resolve, 50));
      result.coalescedProgress = true;
      result.progressProblemsAndSorting = true;
      await win.ZoteroPane.selectItem(batch[0].id);
      await MLRuntime.run(win, 'update');
      await wait(() => batchDoc.querySelectorAll('.virtualized-table .row').length === 4);
      if (batchDialog.closed || [...MLRuntime.dialogs].filter(window => !window.closed).length !== 1 || progressState.rows.length !== 4 || batchDoc.querySelectorAll('.virtualized-table .row').length !== 4) throw new Error('Completed window was not reused with history retained');
      let finishLookup;
      const lookupGate = new Promise(resolve => { finishLookup = resolve; });
      const previousRetriever = MLRuntime.retriever;
      MLRuntime.retriever = {retrieveCurrent: async paper => {await lookupGate;return previousRetriever.retrieveCurrent(paper);}};
      const queuedUpdate = MLRuntime.run(win, 'update');
      const showActions = () => doc.getElementById('zotero-itemmenu').dispatchEvent(new win.Event('popupshowing'));
      showActions();
      try {
        if (!menu.disabled) throw new Error('Busy menu did not disable an already queued item');
        menu.dispatchEvent(new win.Event('command', {bubbles:true}));
        await new Promise(resolve => setTimeout(resolve, 40));
        if (progressState.rows.length !== 5) throw new Error('Duplicate update was queued: ' + JSON.stringify({rows:progressState.rows.map(row=>row.action),selected:win.ZoteroPane.getSelectedItems().map(item=>item.id)}));
      } finally { finishLookup(); }
      await queuedUpdate;
      MLRuntime.retriever = previousRetriever;
      if (progressState.rows.at(-1).status !== strings.noChanges || progressState.rows.at(-1).action !== strings.update) throw new Error('Queued update did not settle with the current action');
      await wait(()=>batchDoc.getElementById('content').textContent.includes(strings.update));
      batchDoc.getElementById('actions').firstElementChild.dispatchEvent(new batchDialog.Event('command'));
      await wait(() => batchDialog.closed);
      const doiRepair = new Zotero.Item('journalArticle');
      doiRepair.setField('title', 'Damaged imported title');
      doiRepair.setField('DOI', '10.1109/ICCV48922.2021.00686');
      doiRepair.setCreators([{firstName:'Juhong',lastName:'Min',creatorType:'author'}]);
      await doiRepair.saveTx();
      await win.ZoteroPane.selectItem(doiRepair.id);
      MLRuntime.finder = {find:async () => {throw new Error('Unexpected title discovery');}};
      MLRuntime.retriever = {retrieveCurrent:async () => ({source:'DOI',warnings:[],metadata:{itemType:'conferencePaper',title:'Hypercorrelation Squeeze for Few-Shot Segmentation',DOI:doiRepair.getField('DOI'),proceedingsTitle:'ICCV 2021',creators:doiRepair.getCreators(),publicationEvidence:'identifier'}})};
      await MLRuntime.run(win, 'update');
      if (doiRepair.getField('title') !== 'Hypercorrelation Squeeze for Few-Shot Segmentation' || doiRepair.itemType !== 'conferencePaper') throw new Error('Exact DOI did not repair the damaged title');
      result.doiTitleRepair = true;
      doiRepair.setField('date', '1999');
      doiRepair.setField('pages', '1-2');
      doiRepair.setCreators([{firstName:'Wrong',lastName:'Author',creatorType:'author'}]);
      await doiRepair.saveTx();
      const beforeExtra = doiRepair.getField('extra');
      MLRuntime.retriever = {retrieveCurrent:async () => ({source:'DOI',warnings:[],metadata:{itemType:'conferencePaper',title:doiRepair.getField('title'),DOI:doiRepair.getField('DOI'),date:'2021',pages:'6941-6952',publisher:'IEEE',proceedingsTitle:'ICCV 2021',creators:[{firstName:'Juhong',lastName:'Min',creatorType:'author'}],publicationEvidence:'identifier'}})};
      await MLRuntime.run(win, 'update');
      await doiRepair.reload(null, true);
      if (doiRepair.getField('date') !== '2021' || doiRepair.getField('pages') !== '6941-6952' || doiRepair.getCreators()[0].lastName !== 'Min' || doiRepair.getField('extra') !== beforeExtra) throw new Error('Update did not apply full metadata while preserving user fields');
      if (settings.document.getElementById('ml-default-action') || MLRuntime.defaultAction) throw new Error('Obsolete default action control remained');
      if (actionNodes()[0] !== menu || actionNodes()[1] !== pdfMenu) throw new Error('Plugin actions reordered');

      const dmlnet = new Zotero.Item('journalArticle');
      const dmlTitle = 'DMLNet: Differential Saliency with Multi-Domain Learning Network for Moving Infrared Small Target Detection';
      dmlnet.setField('title', dmlTitle);
      dmlnet.setField('url', 'https://ieeexplore.ieee.org/abstract/document/11592444/');
      dmlnet.setField('publicationTitle', 'IEEE Geoscience and Remote Sensing Letters');
      dmlnet.setField('date', '2026');
      dmlnet.setCreators([{firstName:'Zhenming',lastName:'Peng',creatorType:'author'}]);
      await dmlnet.saveTx();
      await win.ZoteroPane.selectItem(dmlnet.id);
      MLRuntime.finder = {find:async (paper, preprint, resolve) => {
        const candidate = {source:'URL',title:dmlTitle,url:dmlnet.getField('url')};
        if (!await resolve(candidate)) throw new Error('DMLNet metadata rejected');
        return {candidates:[candidate],warnings:[],answered:1};
      }};
      MLRuntime.retriever = {candidate:async () => ({itemType:'journalArticle',title:'DMLNet: Differential Saliency With Multidomain Learning Network for Moving Infrared Small-Target Detection',DOI:'10.1109/LGRS.2026.3708839',publicationTitle:dmlnet.getField('publicationTitle'),creators:[{firstName:'Yi',lastName:'Rong',creatorType:'author'},...dmlnet.getCreators()]})};
      await MLRuntime.run(win, 'update');
      result.dmlnet = {DOI:dmlnet.getField('DOI'),titlePreserved:dmlnet.getField('title') === dmlTitle,status:progressState.rows[0].status};
      if (result.dmlnet.DOI !== '10.1109/LGRS.2026.3708839' || !result.dmlnet.titlePreserved || result.dmlnet.status !== strings.updated) throw new Error('DMLNet compound-word DOI repair failed');
      select.value = 'standard';
      select.dispatchEvent(new settings.Event('command'));
      result.supplementaryConferences = [];
      for (const [venue, expected] of [
        ['2024 IEEE International Geoscience and Remote Sensing Symposium', 'IEEE International Geoscience and Remote Sensing Symposium'],
        ['2025 IEEE/CVF Winter Conference on Applications of Computer Vision (WACV)', 'IEEE/CVF Winter Conference on Applications of Computer Vision'],
        ['2024 46th Annual International Conference of the IEEE Engineering in Medicine and Biology Society (EMBC)', 'Annual International Conference of the IEEE Engineering in Medicine and Biology Society'],
        ['CVPRW', 'IEEE/CVF Conference on Computer Vision and Pattern Recognition Workshops'],
        ['ICCV 2023 Workshops', 'IEEE/CVF International Conference on Computer Vision Workshops'],
        ['EACL', 'Conference of the European Chapter of the Association for Computational Linguistics'],
      ]) {
        const paper = new Zotero.Item('bookSection');
        paper.setField('title', 'Supplementary Conference Host Paper');
        paper.setField('bookTitle', venue);
        paper.setField('DOI', '10.1000/supplementary');
        paper.setField('date', '2024');
        paper.setCreators([{firstName:'Zhi',lastName:'Lu',creatorType:'author'},{firstName:'Volume',lastName:'Editor',creatorType:'editor'}]);
        await paper.saveTx();
        const id = paper.id, key = paper.key;
        await win.ZoteroPane.selectItem(id);
        MLRuntime.retriever = {retrieveCurrent:async () => ({metadata:paper.toJSON(),source:'DOI',warnings:[]})};
        await MLRuntime.run(win, 'update');
        if (paper.id !== id || paper.key !== key || paper.itemType !== 'conferencePaper' || paper.getField('proceedingsTitle') !== expected || paper.getCreators().some(creator => creator.creatorTypeID === Zotero.CreatorTypes.getID('editor')) || paper.getField('date') !== '2024') throw new Error('Supplementary conference repair failed: ' + venue);
        result.supplementaryConferences.push(paper.getField('proceedingsTitle'));
      }
      select.value = 'short';
      select.dispatchEvent(new settings.Event('command'));
      if (MLRuntime.preferenceData().settings.publicationStyle !== 'short') throw new Error('Short naming setting was not saved');
      select.value = 'original';
      select.dispatchEvent(new settings.Event('command'));
      if (MLRuntime.preferenceData().settings.formatPublication) throw new Error('Retrieved setting was not saved');
      const configured = MLRuntime.preferenceData().settings;
      result.conferenceRules = {count:configured.rules.length,visible:!!settings.document.getElementById('ml-conference-rules')};
      if (result.conferenceRules.count !== ${expectedConferenceCount} || result.conferenceRules.visible) throw new Error('Internal conference rules are missing or advanced configuration is exposed');
      await win.ZoteroPane.selectItem(item.id);
      const completedDialog = [...MLRuntime.dialogs].find(dialog => !dialog.closed && dialog.arguments?.[0]?.kind === "progress");
      if (Zotero.isMac) {
        completedDialog.dispatchEvent(new completedDialog.KeyboardEvent("keydown",{key:"w",metaKey:true,isComposing:true,cancelable:true}));
        completedDialog.dispatchEvent(new completedDialog.KeyboardEvent("keydown",{key:"w",ctrlKey:true,cancelable:true}));
        if (completedDialog.closed) throw new Error("IME or Control-W closed progress");
      }
      completedDialog.dispatchEvent(new completedDialog.KeyboardEvent("keydown",{key:"w",metaKey:!!Zotero.isMac,ctrlKey:!Zotero.isMac,cancelable:true}));
      await wait(() => completedDialog.closed);
      result.platformShortcuts = true;
      const originalRequest = MLRuntime.request.bind(MLRuntime);
      let requested = false;
      MLRuntime.request = (...args) => { requested = true; return originalRequest(...args); };
      MLRuntime.finder = {find:async () => ({candidates:[],warnings:[],answered:1})};
      MLRuntime.retriever = {retrieveCurrent:async () => { const metadataURL = ${JSON.stringify(slowURL.replace("/pending", "/metadata"))};
        const failureStart = Date.now();
        const failures = await Promise.allSettled([
          MLRuntime.request(${JSON.stringify(slowURL.replace("127.0.0.1", "localhost").replace("/pending", "/throttled"))}),
          MLRuntime.request(${JSON.stringify(slowURL.replace("/pending", "/unavailable"))})
        ]);
        if (failures.some(failure => failure.status !== 'rejected') || Date.now() - failureStart > 5000) throw new Error('Host retried a failed discovery source');
        const values = await Promise.all([MLRuntime.request(metadataURL), MLRuntime.request(metadataURL)]);
        values.push(await MLRuntime.request(metadataURL));
        if (values.some(value => value !== 'shared metadata')) throw new Error('Shared native response was corrupted');
        result.requestReuse = true;
        result.failedSourcesDoNotBlock = true;
        try {
          await MLRuntime.request(${JSON.stringify(slowURL.replace("127.0.0.1", "localhost").replace("/pending", "/throttled"))});
          throw new Error('Rate-limited source was queried again');
        } catch (error) {
          if (!error.cooldown || error.status !== 429) throw error;
          result.nativeSourceCooldown = true;
        }
        await Promise.all([MLRuntime.request(${JSON.stringify(slowURL)}), MLRuntime.request(${JSON.stringify(slowURL)})]); return {metadata:item.toJSON(),source:'URL',warnings:[]}; }};
      const exitingRuntime = MLRuntime;
      const pending = exitingRuntime.run(win, 'update');
      await wait(() => requested);
      await new Promise(resolve => setTimeout(resolve, 300));
      const exitStart = Date.now();
      shutdown();
      shutdown();
      await pending;
      result.shutdown = {elapsedMs:Date.now()-exitStart,busy:exitingRuntime.busy,runtimeReleased:MLRuntime === null,chromeReleased:MLChrome === null};
      if (result.shutdown.elapsedMs > 2000 || result.shutdown.busy || !result.shutdown.runtimeReleased || !result.shutdown.chromeReleased) throw new Error('Shutdown waited for remote work or left resources alive');
      if (actionNodes().length || doc.getElementById('metadata-linter-actions') || Zotero.MetadataLinter || Zotero.PreferencePanes.pluginPanes.some(pane => pane.id === 'metadata-linter-preferences')) throw new Error('Shutdown left plugin UI registered');
      if (Zotero.ItemTreeManager.getCustomColumns().some(col => col.pluginID === 'metadata-linter@lzcn')) throw new Error('Shutdown left publication column');
      if (view._renderCell !== MLHostNativeRenderer) throw new Error('Shutdown did not restore native renderer');
      await new Promise(resolve => setTimeout(resolve, 200));
      await MLOriginalStartup(data);
      await wait(() => doc.getElementById('metadata-linter-actions') && Zotero.PreferencePanes.pluginPanes.some(pane => pane.id === 'metadata-linter-preferences'));
      if (Zotero.ItemTreeManager.getCustomColumns().some(col => col.pluginID === 'metadata-linter@lzcn') || await renderPublication(toggleEntry) !== 'TMC') throw new Error('Restart did not decorate the single native Publication');
      result.restart = {menus:doc.querySelectorAll('#metadata-linter-actions').length};
      if (result.restart.menus !== 1 || actionNodes().length !== 2 || !MLRuntime) throw new Error('Restart did not restore both actions exactly once');
      shutdown();
      result.ok = true;
    } catch(error) { result.error = String(error) + '\\n' + error.stack; }
    await IOUtils.writeUTF8(${JSON.stringify(marker)}, JSON.stringify(result));
    Services.startup.quit(Components.interfaces.nsIAppStartup.eForceQuit);
  }, 3000);
};
`,
);
await writeFile(
  join(profile, "extensions/metadata-linter@lzcn.xpi"),
  zipSync(files),
);
const log = await open(join(root, "zotero.log"), "w");
const child = spawn(
  process.env.ZOTERO_BINARY || "/Applications/Zotero.app/Contents/MacOS/zotero",
  ["-no-remote", "-profile", profile, "-ZoteroDebugText"],
  { stdio: ["ignore", log.fd, log.fd] },
);
console.log(`Disposable host test: ${root}`);
let timedOut = false;
const timeout = setTimeout(() => {
  timedOut = true;
  child.kill("SIGTERM");
}, 45000);
try {
  await new Promise((resolve, reject) => {
    child.once("exit", resolve);
    child.once("error", reject);
  });
  if (timedOut) throw new Error("Zotero did not exit without being killed");
  const result = JSON.parse(await readFile(marker, "utf8"));
  if (!result.ok) throw new Error(JSON.stringify(result));
  if (cachedJSONRequests !== 1)
    throw new Error("JSON metadata was not reused across batches");
  if (arxivDownloads !== 1)
    throw new Error(`Unexpected arXiv PDF downloads: ${arxivDownloads}`);
  if (metadataRequests !== 1 || abortedRequests !== 1)
    throw new Error("Native requests were not deduplicated");
  if (Object.values(failedRequests).some((count) => count !== 1))
    throw new Error("Native HTTP retried failed discovery sources");
  if (!abortedRequests)
    throw new Error("Shutdown did not abort the pending native HTTP request");
  if (pdfDownloads !== 8 || pdfVersionChecks !== 3 || pdfAborts !== 1)
    throw new Error(
      `PDF downloads or cancellation failed: ${pdfDownloads}, ${pdfVersionChecks}, ${pdfAborts}`,
    );
  console.log(JSON.stringify({ ...result, abortedRequests }));
} finally {
  clearTimeout(timeout);
  if (child.exitCode === null && child.signalCode === null)
    child.kill("SIGTERM");
  server.closeAllConnections();
  server.close();
  await log.close();
}
