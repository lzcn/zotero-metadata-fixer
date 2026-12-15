// Runs in the isolated world of the one article tab created for this task.
export function readArticle() {
  const content = (selector) =>
    [...document.querySelectorAll(selector)]
      .map((node) => (node.content || node.textContent || "").trim())
      .filter(Boolean);
  const meta = (name) => content('meta[name="' + name + '" i]');
  // Only use one primary scholarly record. Never mine cited works for DOIs.
  const records = [];
  for (const script of document.querySelectorAll(
    'script[type="application/ld+json"]',
  )) {
    try {
      const value = JSON.parse(script.textContent);
      for (const entry of [value["@graph"] ?? value].flat()) {
        if (
          ["ScholarlyArticle", "MedicalScholarlyArticle"].includes(
            entry?.["@type"],
          )
        )
          records.push(entry);
      }
    } catch {
      /* Malformed structured data is not evidence. */
    }
  }
  const record = records.length === 1 ? records[0] : undefined;
  const identifiers = [record?.identifier]
    .flat()
    .map((id) => (typeof id === "string" ? id : id?.value));
  const titles = [
    ...meta("citation_title"),
    ...meta("dc.title"),
    record?.headline,
    record?.name,
    ...content('meta[property="og:title"], .articleEn > h2, .articleCn > h2'),
    document.querySelector("main h1, article h1")?.textContent?.trim(),
  ];
  const doi = [
    ...meta("citation_doi"),
    ...meta("dc.identifier"),
    ...meta("dc.identifier.doi"),
    ...meta("prism.doi"),
    ...identifiers,
    ...content('meta[property="citation_doi"],meta[property="prism:doi"]'),
    document.querySelector('a.doi, a[data-testid="doi-link"]')?.href,
  ].find(
    (value) =>
      typeof value === "string" &&
      /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)?10\.\d{4,9}\//i.test(value),
  );
  const authors = [
    ...meta("citation_author"),
    ...meta("dc.creator"),
    ...[record?.author]
      .flat()
      .map((author) => (typeof author === "string" ? author : author?.name)),
  ].filter((value) => typeof value === "string" && value.trim());
  const links = [
    ...meta("citation_pdf_url"),
    ...[record?.encoding, record?.associatedMedia]
      .flat()
      .filter((media) => media?.encodingFormat === "application/pdf")
      .map((media) => media.contentUrl),
    ...content('meta[name="bepress_citation_pdf_url"]'),
    ...Array.from(
      document.querySelectorAll(
        'link[rel="alternate"][type="application/pdf"]',
      ),
      (node) => node.href,
    ),
  ];
  // Generic controls may also be present on a list of related papers.
  // Only accept a single distinct target outside peripheral sections.
  const controls = new Set();
  const buttons =
    '#pdfLink[href], .pdf-download-btn-link, .pdfview a[href], a[data-article-pdf], a[data-track-action="download pdf" i], a[aria-label^="View PDF" i], a[aria-label^="Download PDF" i], a[title="Download PDF" i], a[title="View PDF" i], a[href*="/doi/pdf/"], a[href*="/doi/epdf/"], a[href*="/stamp/stamp.jsp"]';
  for (const node of document.querySelectorAll(
    buttons + ', main a[href*=".pdf" i], article a[href*=".pdf" i]',
  )) {
    if (
      !node.href ||
      node.closest(
        "aside,footer,nav,[id*=supplement i],[class*=supplement i],[class*=reference i],[class*=related i],[class*=recommend i]",
      )
    )
      continue;
    if (
      !node.matches(buttons) &&
      !/^(?:download |view |full text )?pdf(?:\s*\(.*\))?$|^PDF下载$/i.test(
        node.textContent.trim(),
      )
    )
      continue;
    controls.add(node.href);
  }
  if (controls.size === 1) links.push(...controls);
  if (location.hostname === "ieeexplore.ieee.org") {
    const id = location.pathname.match(
      /^\/(?:abstract\/)?document\/(\d+)/,
    )?.[1];
    if (id) links.push("/stamp/stamp.jsp?tp=&arnumber=" + id);
  }
  // The access bar links to the main article. References also have View PDF controls.
  const accessLink = document.querySelector(
    'a[aria-label^="View PDF" i][href*="/pdfft"]',
  )?.href;
  return {
    url: location.href,
    accessLink,
    titles: titles.filter((t) => typeof t === "string" && t.trim()),
    doi,
    authors,
    links: links.filter((link) => typeof link === "string" && link.trim()),
    challenge:
      !!document.querySelector('input[type="password"]')?.getClientRects()
        .length ||
      !!document.querySelector(
        '#captcha-box, [name="cf-turnstile-response"], #challenge-form',
      ) ||
      /just a moment|verify (you|that)|security verification|安全验证|人机验证/i.test(
        document.title,
      ),
  };
}

export function pdfURL(value, base, doi) {
  try {
    const url = new URL(value, base);
    url.hash = "";
    const page = new URL(base);
    page.hash = "";
    const path = decodeURIComponent(url.pathname);
    const target = path.match(/\/(10\.\d{4,9}\/.+)$/i)?.[1]?.toLowerCase();
    if (target && doi) {
      const expected = doi
        .replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i, "")
        .toLowerCase();
      if (target !== expected && target !== expected + ".pdf") return;
    }
    const ieee =
      page.hostname === "ieeexplore.ieee.org" &&
      page.pathname.match(/\/document\/(\d+)/)?.[1];
    if (
      ieee &&
      url.searchParams.has("arnumber") &&
      url.searchParams.get("arnumber") !== ieee
    )
      return;
    const pii = page.pathname.match(/\/article\/pii\/(\w+)/)?.[1];
    const linked = path.match(/\/article\/pii\/(\w+)/)?.[1];
    if (pii && linked && pii !== linked) return;
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      (url.port && url.origin !== page.origin) ||
      url.href === page.href ||
      /supplement|suppl_file|appendix|\.zip$/i.test(path)
    )
      return;
    if (
      url.origin !== page.origin &&
      !(
        (/(^|\.)sciencedirect\.com$/.test(page.hostname) &&
          /(^|\.)sciencedirectassets\.com$/.test(url.hostname)) ||
        (page.hostname.endsWith(".ieee.org") &&
          url.hostname.endsWith(".ieee.org"))
      )
    )
      return;
    return url.href;
  } catch {
    return;
  }
}

// ScienceDirect issues a short-lived PDF location on navigation through its
// access bar. Keep the URL in this browser and bind both hops to the same PII.
export function publisherPDF(page, location) {
  const article = new URL(page.url);
  const pii = article.pathname.match(
    /^\/science\/article\/pii\/(\w+)\/?$/,
  )?.[1];
  if (!pii || !/(^|\.)sciencedirect\.com$/.test(article.hostname)) return;
  const safe = pdfURL(location, page.url, page.doi);
  if (!safe) return;
  const target = new URL(safe);
  if (
    target.origin === article.origin &&
    target.pathname === "/science/article/pii/" + pii + "/pdfft" &&
    target.searchParams.get("pid") === "1-s2.0-" + pii + "-main.pdf"
  )
    return "entry";
  if (
    target.hostname === "pdf.sciencedirectassets.com" &&
    target.pathname.endsWith("/1-s2.0-" + pii + "/main.pdf")
  )
    return "file";
}

export function intermediate(doc) {
  const refresh = doc
    .querySelector('meta[http-equiv="refresh" i]')
    ?.content?.match(/^\s*\d+\s*;\s*url\s*=\s*["']?([^"']+)/i)?.[1];
  return (
    refresh ||
    doc.querySelector("#redirect-message a")?.getAttribute("href") ||
    doc
      .querySelector(
        'iframe[src*=".pdf" i],iframe[src*="stampPDF"],iframe[src*="/pdf/"]',
      )
      ?.getAttribute("src") ||
    doc.querySelector('object[type="application/pdf"]')?.getAttribute("data")
  );
}
