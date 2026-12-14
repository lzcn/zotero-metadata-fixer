import type { Item, Metadata } from "./model";
import { resolveArxivPDF } from "./arxiv-pdf";
import {
  canonicalDOI,
  identifiers,
  isPreprint,
  preprintDOI,
  doiURL,
  arxivID,
  webURL,
} from "./identifiers";
import { articleEvidence } from "./metadata";
import { matchesAuthors, titleScore } from "./matching";
import { fingerprint } from "./update";
import type { Operation } from "./operation";
import type { SourcePolicy } from "./source-policy";
import {
  PDFVersionCache,
  PDF_RECHECK_INTERVAL,
  pdfValidators,
  unchangedPDF,
} from "./pdf-cache";

export type PDFResult =
  | "added"
  | "unchanged"
  | "unavailable"
  | "skipped"
  | "annotated";

// Stage downloads separately; only the short import transaction may change the library.
export class PDFUpdater {
  constructor(
    private zotero: any,
    private document: (url: string) => Promise<Document>,
    private cache = new PDFVersionCache(zotero),
    private arxiv?: (id: string) => Promise<Metadata | undefined>,
    private policy?: SourcePolicy,
  ) {}

  async update(
    item: Item,
    operation: Operation,
    publication?: () => Promise<Metadata | undefined>,
  ): Promise<PDFResult> {
    const z = this.zotero;
    const stored = identifiers(item);
    const manuscript = isPreprint(item);
    if (manuscript ? !stored.arXiv || !this.arxiv : !stored.DOI && !stored.URL)
      return "skipped";
    if (!z.Libraries.get(item.libraryID).filesEditable) return "skipped";
    const attachments = () => z.Items.get(item.getAttachments());
    const originalAttachments = attachments();
    const missing = !originalAttachments.some(
      (file: any) => file.attachmentContentType === "application/pdf",
    );
    const hasAnnotations = () =>
      [...new Set<any>([...originalAttachments, ...attachments()])].some(
        (attachment) =>
          attachment.attachmentContentType === "application/pdf" &&
          attachment.getAnnotations?.(true).length,
      );
    if (hasAnnotations()) return "annotated";
    const baseline = fingerprint(item);
    const check = () => {
      if (!operation.active()) throw new Error("Operation cancelled");
      if (hasAnnotations())
        throw new Error("PDF annotations changed during update");
      if (
        item.deleted ||
        !item.isEditable() ||
        !z.Libraries.get(item.libraryID).filesEditable ||
        fingerprint(item) !== baseline
      )
        throw new Error("Item changed during PDF update");
    };
    check();
    const cacheKey = `${item.libraryID}/${item.key}`;
    const previous = this.cache.get(cacheKey);
    const primary = await item.getBestAttachment();
    check();
    const tracked =
      previous &&
      originalAttachments.find(
        (entry: any) => entry.key === previous.attachmentKey,
      );
    const oldPDFs: { item: any; baseline: string; hash: string }[] = [];
    // Snapshot only potential replacements. Supplementary files need no scan.
    for (const old of new Set<any>([primary, tracked])) {
      if (
        !old ||
        old.attachmentContentType !== "application/pdf" ||
        old.deleted ||
        /\b(?:supplement(?:ary|al|s)?|supporting information|appendi(?:x|ces))\b|补充|附录/i.test(
          old.getField("title"),
        )
      )
        continue;
      const baseline = fingerprint(old);
      const hash = await old.attachmentHash;
      check();
      if (hash) oldPDFs.push({ item: old, baseline, hash });
    }
    // Resolve the preferred version only after checking for annotations.
    const formal = manuscript && publication ? await publication() : undefined;
    check();
    const ids = formal
      ? identifiers({ getField: (field) => String(formal[field] || "") })
      : stored;
    if (formal && !ids.DOI && !ids.URL) return "unavailable";
    const preprint = manuscript && !formal;
    if (
      preprint &&
      attachments().some(
        (pdf: any) =>
          pdf.attachmentContentType === "application/pdf" &&
          ((previous &&
            pdf.key === previous.attachmentKey &&
            !previous.source.startsWith("arxiv:")) ||
            (primary &&
              primary.id === pdf.id &&
              /^https?:/i.test(pdf.getField("url")) &&
              !arxivID(pdf.getField("url")))),
      )
    )
      return "skipped";
    const arxiv = preprint
      ? await resolveArxivPDF(z, item, operation, this.arxiv!, check, previous)
      : undefined;
    if (typeof arxiv === "string") return arxiv;
    if (!arxiv && ids.DOI && preprintDOI(ids.DOI)) return "skipped";
    const source =
      arxiv?.source ||
      (ids.DOI ? `doi:${canonicalDOI(ids.DOI)}` : `url:${ids.URL}`);
    const retire = async (current: any, hash: string) => {
      for (const snapshot of oldPDFs) {
        const old = snapshot.item;
        if (arxiv && arxiv.attachments.get(old.key) !== snapshot.hash) continue;
        if (old.id === current.id || snapshot.hash === hash) continue;
        const currentHash = await old.attachmentHash;
        check();
        // Recheck inside the import transaction: annotations may arrive during retrieval.
        if (
          old.deleted ||
          old.parentID !== item.id ||
          !old.isEditable() ||
          fingerprint(old) !== snapshot.baseline ||
          currentHash !== snapshot.hash ||
          old.getAnnotations(true).length ||
          old.getNotes(true).length ||
          old
            .getNote()
            .replace(/<[^>]*>/g, "")
            .trim()
        )
          continue;
        old.deleted = true;
        await old.save();
        check();
      }
    };
    const transaction = async (run: () => Promise<void>) => {
      try {
        await z.DB.executeTransaction(run);
      } catch (error) {
        for (const snapshot of oldPDFs) {
          try {
            await snapshot.item.reload(null, true);
          } catch (reloadError) {
            z.logError(reloadError);
          }
        }
        throw error;
      }
    };
    const errors: string[] = [];
    // A retained manuscript URL must not supply an older PDF for a published DOI.
    const pages = arxiv
      ? [arxiv.page]
      : (formal
          ? [ids.DOI ? doiURL(ids.DOI) : ids.URL!]
          : z.Attachments.getFileResolvers(
              item,
              ids.DOI ? ["doi"] : ["url"],
            ).map((resolver: { pageURL: string }) => resolver.pageURL)
        ).filter(
          (url: string) =>
            !isPreprint({
              itemType: "document",
              isRegularItem: () => true,
              getField: (field) => (field === "url" ? url : ""),
            }),
        );
    // Zotero's DOI resolver only reads the DOI field and Extra.
    if (!pages.length && ids.DOI && !arxiv) pages.push(doiURL(ids.DOI));
    // Ask Zotero for DOI-linked open copies only after publisher resolution
    // fails. A repository copy must never replace a user's existing PDF.
    const arxivURL = arxiv?.url;
    async function* sources() {
      for (const page of new Set<string>(pages))
        yield { page, direct: arxivURL };
      if (!missing || arxiv || !ids.DOI) return;
      check();
      let copies: { url?: string; pageURL?: string; version?: string }[];
      try {
        copies = await operation.wait(
          z.Utilities.Internal.getOpenAccessPDFURLs(ids.DOI, { timeout: 5000 }),
        );
        if (!Array.isArray(copies))
          throw new Error("Invalid open access response");
      } catch (error) {
        check();
        errors.push(`Open access: ${String(error)}`);
        return;
      }
      check();
      const seen = new Set<string>(pages);
      const preferred = copies.filter(
        (copy) => copy?.version === "publishedVersion",
      );
      const accepted = copies.filter(
        (copy) => copy?.version === "acceptedVersion",
      );
      for (const copy of [...preferred, ...accepted]) {
        const direct = webURL(copy.url);
        const page = webURL(copy.pageURL) || direct;
        if (!page || seen.has(direct || page) || arxivID(direct || page))
          continue;
        seen.add(direct || page);
        yield { page, direct };
      }
    }
    const downloads = new Set<string>();
    for await (const { page, direct } of sources()) {
      let temporary: any;
      let resolving = true;
      try {
        let url: string;
        let referer = page;
        check();
        if (direct) {
          url = direct;
        } else {
          const doc = await operation.wait(this.document(page));
          check();
          const evidence = articleEvidence(doc, doc.location?.href || page);
          if (!evidence.doi && !evidence.title) continue;
          const sameDOI = Boolean(
            evidence.doi &&
              ids.DOI &&
              canonicalDOI(evidence.doi) === canonicalDOI(ids.DOI),
          );
          const authors = Array.from(
            doc.querySelectorAll('meta[name="citation_author"]'),
            (meta) => meta.getAttribute("content") || "",
          );
          if (
            (evidence.doi &&
              ids.DOI &&
              canonicalDOI(evidence.doi) !== canonicalDOI(ids.DOI)) ||
            (evidence.title &&
              titleScore(
                formal?.title || item.getField("title"),
                evidence.title,
              ) < 0.9) ||
            (!sameDOI &&
              (!evidence.title || !matchesAuthors(item.getCreators(), authors)))
          ) {
            // Conflicting article evidence must stop lookup before trusting the DOI.
            resolving = false;
            throw new Error("No matching article identity for PDF");
          }
          const links = [
            ...new Set(
              Array.from(
                doc.querySelectorAll('meta[name="citation_pdf_url"]'),
                (meta) => meta.getAttribute("content")?.trim(),
              ).filter(Boolean),
            ),
          ];
          // ScienceDirect's citation URL can be an HTML redirect page, not the PDF.
          // Its Zotero translator resolves the publisher's current download route.
          const scienceDirect = /(^|\.)sciencedirect\.com$/i.test(
            new URL(doc.location?.href || page).hostname,
          );
          const resolved: { url?: string } | false =
            !scienceDirect && links.length === 1
              ? { url: links[0] }
              : await operation.wait<{ url?: string } | false>(
                  z.Utilities.Internal.getFileFromDocument(doc),
                );
          check();
          if (!resolved || !resolved.url) continue;
          referer = doc.location?.href || page;
          url = new URL(resolved.url, referer).href;
          if (!/^https?:\/\//i.test(url)) throw new Error("Invalid PDF URL");
        }
        if (downloads.has(url)) continue;
        downloads.add(url);
        const cached =
          previous &&
          previous.source === source &&
          previous.url === url &&
          tracked &&
          !tracked.deleted &&
          (await tracked.attachmentHash) === previous.hash
            ? previous
            : undefined;
        check();
        const headers: Record<string, string> = {
          Referer: referer,
        };
        if (cached?.etag) headers["If-None-Match"] = cached.etag;
        else if (cached?.modified)
          headers["If-Modified-Since"] = cached.modified;
        const remember = (
          current: any,
          hash: string,
          validators: ReturnType<typeof pdfValidators>,
        ) => {
          check();
          this.cache.remember(cacheKey, {
            source,
            url,
            attachmentKey: current.key,
            hash,
            checked: Date.now(),
            ...validators,
          });
        };
        const reuse = async (
          validators: ReturnType<typeof pdfValidators>,
          refresh = true,
        ) => {
          // Check again after a network wait; local files or annotations can change meanwhile.
          if (
            !tracked ||
            tracked.deleted ||
            (await tracked.attachmentHash) !== cached?.hash
          )
            return false;
          check();
          await transaction(async () => {
            check();
            await retire(tracked, cached!.hash);
            check();
          });
          if (refresh) remember(tracked, cached!.hash, validators);
          return true;
        };
        if (cached) {
          if (
            !cached.etag &&
            !cached.modified &&
            Date.now() >= cached.checked &&
            Date.now() - cached.checked < PDF_RECHECK_INTERVAL &&
            (await reuse(cached, false))
          )
            return "unchanged";
          let releaseHead = () => {};
          let head: any;
          const releaseSource = await this.policy?.acquire(url, operation);
          try {
            head = await z.HTTP.request("HEAD", url, {
              headers,
              timeout: 8000,
              errorDelayMax: 0,
              successCodes: [200, 304],
              cancellerReceiver: (cancel: () => void) => {
                releaseHead();
                releaseHead = operation.onCancel(cancel);
              },
            });
          } catch (error) {
            this.policy?.failed(url, error);
            check();
            // Publishers may reject HEAD; the conditional GET remains available.
            z.debug(`PDF version probe failed: ${String(error)}`);
          } finally {
            releaseHead();
            releaseSource?.();
          }
          check();
          if (head) {
            const validators = pdfValidators((name) =>
              head.getResponseHeader(name),
            );
            if (
              (head.status === 304 || unchangedPDF(cached, validators)) &&
              (await reuse(head.status === 304 ? cached : validators))
            )
              return "unchanged";
          }
        }
        resolving = false;
        temporary = await z.Attachments.createTemporaryStorageDirectory();
        check();
        const file = temporary.clone();
        file.append("document.pdf");
        let release = () => {};
        let response: any;
        resolving = true;
        const releaseSource = await this.policy?.acquire(url, operation);
        try {
          // Await the actual download so cleanup cannot race a late temporary write.
          response = await z.HTTP.download(url, file.path, {
            headers,
            successCodes: [200, 304],
            noCache: true,
            timeout: 20000,
            errorDelayMax: 0,
            noRetryOnThrottle: true,
            cancellerReceiver: (cancel: () => void) => {
              release();
              release = operation.onCancel(cancel);
            },
          });
        } catch (error) {
          this.policy?.failed(url, error);
          throw error;
        } finally {
          release();
          releaseSource?.();
        }
        check();
        if (response.status === 304) {
          if (cached && (await reuse(cached))) return "unchanged";
          throw new Error("Local PDF changed during version check");
        }
        const mime = await z.MIME.getMIMETypeFromFile(file);
        if (mime !== "application/pdf")
          throw new Error(
            mime === "text/html"
              ? "Downloaded file is not a PDF (HTML)"
              : "Downloaded file is not a PDF",
          );
        resolving = false;
        const hash = await z.Utilities.Internal.md5Async(file.path);
        check();
        // Re-read attachments after download to include files added concurrently.
        for (const attachment of z.Items.get(item.getAttachments())) {
          if (attachment.attachmentContentType !== "application/pdf") continue;
          if ((await attachment.attachmentHash) === hash) {
            check();
            await transaction(async () => {
              check();
              await retire(attachment, hash);
              check();
            });
            remember(
              attachment,
              hash,
              pdfValidators((name) => response.headers.get(name)),
            );
            return "unchanged";
          }
        }
        check();
        if (
          missing &&
          attachments().some(
            (file: any) => file.attachmentContentType === "application/pdf",
          )
        )
          return "skipped";
        let storage: any;
        const attachment = new z.Item("attachment");
        try {
          await transaction(async () => {
            check();
            attachment.libraryID = item.libraryID;
            attachment.parentID = item.id;
            attachment.attachmentLinkMode =
              z.Attachments.LINK_MODE_IMPORTED_URL;
            attachment.attachmentContentType = "application/pdf";
            attachment.setField("url", url);
            attachment.setField("accessDate", "CURRENT_TIMESTAMP");
            attachment.setAutoAttachmentTitle();
            await attachment.save();
            check();
            storage = z.File.pathToFile(
              await z.Attachments.createDirectoryForItem(attachment),
            );
            check();
            const name =
              z.File.getValidFileName(
                z.Attachments.getFileBaseNameFromItem(item),
              ) + ".pdf";
            const target = storage.clone();
            target.append(name);
            const copied = z.File.copyToUnique(file, target);
            attachment.attachmentPath = copied.path;
            await z.File.setNormalFilePermissions(copied.path);
            check();
            await attachment.save();
            check();
            await retire(attachment, hash);
            check();
          });
        } catch (error) {
          if (storage?.exists()) storage.remove(true);
          throw error;
        }
        remember(
          attachment,
          hash,
          pdfValidators((name) => response.headers.get(name)),
        );
        if (operation.active()) {
          try {
            await z.FullText.queueItem(attachment);
          } catch (error) {
            z.logError(error);
          }
        }
        return "added";
      } catch (error) {
        check();
        if (!resolving) throw error;
        const status =
          (error as any)?.status || (error as any)?.xmlhttp?.status;
        errors.push(
          `${page}: ${status ? "HTTP " + status + " " : ""}${String(error)}`,
        );
      } finally {
        if (temporary?.exists()) temporary.remove(true);
      }
    }
    if (errors.length) throw new Error(errors.join("\n"));
    return "unavailable";
  }
}
