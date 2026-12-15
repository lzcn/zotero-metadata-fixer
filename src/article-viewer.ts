import { webURL } from "./identifiers";

// ScienceDirect can keep returning its verification page in the embedded
// viewer. A DOI-only request may fail before exposing the publisher redirect.
export function useExternalBrowser(...sources: unknown[]) {
  return sources.some((source) => {
    const url = webURL(source);
    if (!url) return false;
    const { hostname, pathname } = new URL(url);
    return (
      /(^|\.)sciencedirect(?:assets)?\.com$/i.test(hostname) ||
      hostname === "linkinghub.elsevier.com" ||
      (hostname === "doi.org" && /^\/10\.1016\//i.test(pathname))
    );
  });
}

// Only observe the article viewer opened from a result row. The publisher's
// login and verification pages may navigate several times or update in place.
export function watchArticle(
  viewer: any,
  zotero: any,
  ready: (doc: Document) => boolean,
  done: () => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    clearTimeout(deadline);
    viewer.removeEventListener("unload", unload);
    done();
  };
  const unload = (event: Event) => {
    if (
      event.target === viewer.document &&
      viewer.document.documentURI !== "about:blank"
    )
      stop();
  };
  const inspect = async () => {
    if (stopped || viewer.closed) return stop();
    try {
      const browser = viewer.document.querySelector("browser");
      const context = browser?.browsingContext;
      const current = context?.currentWindowGlobal;
      const url = webURL(browser?.currentURI?.spec);
      if (url && current) {
        const actor = current.getActor("PageData");
        const article = await actor.sendQuery("querySelectorMatches", {
          selector:
            'meta[name="citation_title"], meta[name="citation_doi"], meta[name="dc.identifier" i]',
        });
        if (!stopped && article && current === context.currentWindowGlobal) {
          const html = await actor.sendQuery("documentHTML");
          if (
            !stopped &&
            current === context.currentWindowGlobal &&
            !viewer.closed
          ) {
            const doc = new viewer.DOMParser().parseFromString(
              html,
              "text/html",
            );
            if (ready(zotero.HTTP.wrapDocument(doc, url))) return stop();
          }
        }
      }
    } catch (error) {
      // Navigating away destroys the old page actor, even mid-query.
      if (!stopped && !viewer.closed)
        zotero.debug("Article viewer: " + String(error));
    }
    if (!stopped) timer = setTimeout(inspect, 1000);
  };
  const deadline = setTimeout(stop, 180_000);
  viewer.addEventListener("unload", unload);
  timer = setTimeout(inspect, 600);
  return stop;
}
