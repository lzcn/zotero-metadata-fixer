import { canonicalDOI, webURL } from "./identifiers";
import { matchesAuthors, titleScore } from "./matching";
import type { Creator } from "./model";
import { en, zh } from "./strings";
import type { Operation } from "./operation";

export const TRANSFER_PREF = "extensions.zotero.metadata-linter.browserPDF";
const START = "/metadata-fixer/start";
const API = "/metadata-fixer/transfer";
const MAX_BYTES = 100 * 1024 * 1024;

type Paper = {
  missing: boolean;
  url: string;
  doi?: string;
  title: string;
  creators: Creator[];
};
type Pending = {
  id: string;
  paper: Paper;
  path: string;
  downloadName?: string;
  awaitingDownload?: boolean;
  verified: boolean;
  writing: boolean;
  finish: (error?: Error) => void;
};

function matchesPaper(paper: Paper, evidence: any) {
  const page = webURL(evidence?.url);
  if (
    !page?.startsWith("https://") ||
    !Array.isArray(evidence.titles) ||
    !evidence.titles.some(
      (title: unknown) =>
        typeof title === "string" &&
        title.length < 4096 &&
        titleScore(paper.title, title) >= 0.9,
    )
  )
    return false;
  if (paper.doi)
    return (
      typeof evidence.doi === "string" &&
      canonicalDOI(evidence.doi) === canonicalDOI(paper.doi)
    );
  return (
    new URL(page).origin === new URL(paper.url).origin &&
    paper.creators.some((c) => c.creatorType !== "editor" && c.lastName) &&
    Array.isArray(evidence.authors) &&
    evidence.authors.some((a: unknown) => typeof a === "string" && a.trim()) &&
    evidence.authors.every((a: unknown) => typeof a === "string") &&
    matchesAuthors(paper.creators, evidence.authors)
  );
}

// Only a verified ScienceDirect record can name a native download. Never take
// a filesystem path from a web page or search the user's download directory.
function downloadName(page: string) {
  const url = new URL(page);
  if (!/(^|\.)sciencedirect\.com$/i.test(url.hostname)) return;
  const pii = url.pathname.match(
    /^\/science\/article\/pii\/(S[A-Z0-9]{16})\/?$/i,
  )?.[1];
  if (pii) return "1-s2.0-" + pii + "-main.pdf";
}

export function matchesDownloadedPDF(
  bytes: Uint8Array,
  doi: string,
  decoder: TextDecoder,
) {
  if (
    bytes.length > MAX_BYTES ||
    !/^%PDF-\d+\.\d+/.test(decoder.decode(bytes.subarray(0, 64))) ||
    !/%%EOF\s*$/.test(decoder.decode(bytes.subarray(-4096)))
  )
    return false;
  // Compare the document's own XMP DOI, never a citation in the text.
  const expected = canonicalDOI(doi);
  if (!expected) return false;
  let matched = false;
  for (let start = 0; start < bytes.length; start += 1048576) {
    const text = decoder.decode(bytes.subarray(start, start + 1048576 + 2048));
    for (const [, value] of text.matchAll(
      /<(?:prism|crossmark|pdfx):doi>\s*([^<]{1,1024})<\//gi,
    )) {
      if (canonicalDOI(value.trim()) !== expected) return false;
      matched = true;
    }
  }
  return matched;
}

// One temporary capability per user-initiated batch. The browser can only
// supply bytes to the active task, never choose an item or a local path.
export class BrowserTransfer {
  private pending?: Pending;
  private unregister?: () => void;
  private stopped = false;
  private lastSeen = 0;
  private sequence = 0;

  constructor(
    private z: any,
    private operation: Operation,
    private mode: string,
    private onStart: () => void,
  ) {
    operation.onCancel(() => this.stop());
  }

  private stop() {
    this.stopped = true;
    this.unregister?.();
    this.unregister = undefined;
    // Wait for an in-flight native write before the caller removes its staging area.
    if (!this.pending?.writing)
      this.pending?.finish(new Error("Browser disconnected"));
  }

  private async open() {
    const z = this.z;
    const port = z.Server.port;
    const endpoints = z.Server.Endpoints;
    if (!port || endpoints[START] || endpoints[API])
      throw new Error("Browser transfer unavailable");
    const token = z.getMainWindow().crypto.randomUUID();
    const owner = this;
    const Launch = class {
      supportedMethods = ["GET"];
      allowRequestsFromUnsafeWebContent = true;
      init(_request: unknown) {
        return [
          200,
          {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
            "Referrer-Policy": "no-referrer",
            "Content-Security-Policy":
              "default-src 'none'; frame-ancestors 'none'",
          },
          `<!doctype html><meta charset="utf-8"><title>Metadata Fixer</title><h2>Metadata Fixer</h2><p>${String(z.locale).startsWith("zh") ? zh.browserHelp : en.browserHelp}</p>`,
        ];
      }
    };
    const Transfer = class {
      supportedMethods = ["POST"];
      supportedDataTypes = ["application/json", "application/pdf"];
      init(request: any) {
        if (
          request.headers["zotero-allowed-request"] !== token ||
          owner.stopped
        )
          return 403;
        return owner.receive(request);
      }
    };
    endpoints[START] = Launch;
    endpoints[API] = Transfer;
    this.unregister = () => {
      if (endpoints[START] === Launch) delete endpoints[START];
      if (endpoints[API] === Transfer) delete endpoints[API];
    };
    const url = `http://127.0.0.1:${port}${START}#${token}`;
    if (this.mode === "chrome" && z.isMac)
      await z.Utilities.Internal.exec("/usr/bin/open", [
        "-a",
        "Google Chrome",
        url,
      ]);
    else z.launchURL(url);
  }

  private async collectDownload(job: Pending) {
    const win = this.z.getMainWindow();
    const { Downloads } = win.ChromeUtils.importESModule(
      "resource://gre/modules/Downloads.sys.mjs",
    );
    const path = win.PathUtils.join(
      await Downloads.getSystemDownloadsDirectory(),
      job.downloadName,
    );
    const file = this.z.File.pathToFile(path);
    if (!file.exists()) return false;
    if (
      file.isSymlink() ||
      !file.isFile() ||
      file.fileSize > MAX_BYTES ||
      (!job.paper.missing && !job.awaitingDownload)
    )
      throw new Error("Unexpected existing PDF");
    const bytes = await win.IOUtils.read(path, { maxBytes: MAX_BYTES + 1 });
    if (!matchesDownloadedPDF(bytes, job.paper.doi!, new win.TextDecoder()))
      throw new Error("Download does not match DOI");
    if (this.stopped) throw new Error("Browser disconnected");
    await win.IOUtils.write(job.path, bytes);
    return true;
  }

  private async receive({ headers, data }: any) {
    const job = this.pending;
    this.lastSeen = Date.now();
    const reply = (value: unknown) => [
      200,
      { "Content-Type": "application/json", "Cache-Control": "no-store" },
      JSON.stringify(value),
    ];
    if (headers["content-type"] === "application/pdf") {
      const size = Number(headers["content-length"]);
      if (
        !job ||
        job.writing ||
        !job.verified ||
        job.id !== headers["x-metadata-job"] ||
        !Number.isSafeInteger(size) ||
        size < 10 ||
        size > MAX_BYTES
      )
        return 400;
      job.writing = true;
      try {
        const written = await this.z.File.putNetworkStream(
          job.path,
          data,
          size,
        );
        if (written !== size || this.stopped)
          throw new Error("Incomplete browser transfer");
        job.finish();
        return 204;
      } catch (error) {
        job.finish(new Error("Browser PDF transfer failed"));
        this.z.logError(error);
        return 400;
      }
    }
    if (data?.action === "next")
      return reply(job ? { id: job.id, url: job.paper.url } : {});
    if (!job || job.id !== data?.id || job.writing) return 409;
    if (data.action === "check") {
      if (job.awaitingDownload) return 409;
      job.verified = matchesPaper(job.paper, data);
      job.downloadName =
        job.verified && job.paper.doi ? downloadName(data.url) : undefined;
      return reply({ matched: job.verified, native: !!job.downloadName });
    }
    if (data.action === "saved" && job.downloadName && job.verified) {
      job.writing = true;
      try {
        const saved = await this.collectDownload(job);
        if (this.stopped) throw new Error("Browser disconnected");
        if (saved) job.finish();
        else job.awaitingDownload = true;
        return reply({ saved });
      } catch (error) {
        job.finish(new Error("Cannot collect browser download"));
        this.z.logError(error);
        return 400;
      } finally {
        job.writing = false;
      }
    }
    if (data.action === "failed") {
      job.finish(new Error("Browser PDF unavailable"));
      return 204;
    }
    return 400;
  }

  async download(paper: Paper, path: string) {
    if (this.stopped || this.pending || !this.operation.active())
      throw new Error("Browser unavailable");
    this.onStart();
    return new Promise<void>((resolve, reject) => {
      const started = Date.now();
      let timer: ReturnType<typeof setTimeout>;
      const job: Pending = {
        id: String(++this.sequence),
        paper,
        path,
        verified: false,
        writing: false,
        finish: (error) => {
          if (this.pending !== job) return;
          clearTimeout(timer);
          this.pending = undefined;
          if (error) reject(error);
          else resolve();
        },
      };
      this.pending = job;
      const tick = () => {
        if (job.writing) {
          timer = setTimeout(tick, 1000);
          return;
        }
        const now = Date.now();
        if (now - Math.max(this.lastSeen, started) > 15000) this.stop();
        else if (now - started > 180000)
          job.finish(new Error("Browser verification timed out"));
        else timer = setTimeout(tick, 1000);
      };
      tick();
      if (!this.unregister)
        void this.open().catch((error) => {
          this.z.logError(error);
          this.stop();
        });
    });
  }
}
