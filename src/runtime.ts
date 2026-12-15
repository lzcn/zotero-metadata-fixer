import type {
  Candidate,
  Item,
  Metadata,
  RetrievalSource,
  UpdateHost,
} from "./model";
import {
  identifiers,
  isPreprint,
  preprintDOI,
  doiURL,
  webURL,
  officialPublicationURL,
} from "./identifiers";
import { PublicationFinder, type Network } from "./providers";
import { MetadataRetriever } from "./translate";
import { applyPlan, fingerprint } from "./update";
import { Operation } from "./operation";
import {
  PDFUpdater,
  pdfArticleIdentity,
  type ViewerPDF,
  type PDFResult,
} from "./pdf";
import { BrowserTransfer, TRANSFER_PREF } from "./browser-transfer";
import { useExternalBrowser, watchArticle } from "./article-viewer";
import { PDFVersionCache } from "./pdf-cache";
import { SourcePolicy } from "./source-policy";
import { checkAccess, classifyProblem, parseJSONResponse } from "./responses";
import {
  normalizeMetadata,
  matchesExistingDOI,
  matchesPublication,
  hasPublicationEvidence,
} from "./metadata";
import { buildRepairPlan } from "./repair";
import { titleScore } from "./matching";
import { selectPublication } from "./selection";
import { en, zh } from "./strings";
import { addJournalAliases } from "./publication-short";
import {
  LibraryColumns,
  REPLACE_PUBLICATION_PREF,
  TITLE_MATH_PREF,
} from "./library-columns";
import {
  CONFERENCE_SETTINGS_PREF,
  parseConferenceSettings,
  normalizeConference,
  normalizeConferenceUpdate,
  type ConferenceSettings,
  type PublicationStyle,
} from "./conferences";

const FIND_FULL_TEXT_PREF = "extensions.zotero.metadata-linter.findFullText";
const BROWSER_PREF = "extensions.zotero.metadata-linter.openBlocked";

function articlePage(ids: ReturnType<typeof identifiers>) {
  return webURL(ids.DOI && !preprintDOI(ids.DOI) ? doiURL(ids.DOI) : ids.URL);
}

function canUpdatePDF(item: Item) {
  return (
    Zotero.Libraries.get(item.libraryID).filesEditable && supportsPDF(item)
  );
}

function canFindPDF(item: Item) {
  return Zotero.Attachments?.canFindFileForItem(item) && supportsPDF(item);
}

function supportsPDF(item: Item) {
  const ids = identifiers(item);
  return isPreprint(item) ? Boolean(ids.arXiv) : Boolean(articlePage(ids));
}

type Action = RetrievalSource | "update" | "pdf";

type PDFRetry = {
  item: Item;
  row: any;
  baseline: string;
  missingOnly: boolean;
  blockedURL?: string;
  rowURL: string;
  document?: Document;
  viewerPDF?: ViewerPDF;
  localPDF?: string;
  metadataStatus: string;
  publication?: Metadata;
};

declare const Zotero: any;
declare const MLRootURI: string;

export class Runtime {
  private alive = true;
  private generation = 0;
  private busy = false;
  private operationGeneration = 0;
  private queued = new Map<Action, Set<number>>();
  private windows = new Map<any, () => void>();
  private dialogs = new Set<any>();
  private preferencePane?: string;
  private publicationAbbreviationsTimer?: ReturnType<typeof setTimeout>;
  private publicationAbbreviationsReady = false;
  private columns = new LibraryColumns();
  private registeringPreferences = false;
  private settingsCache?: { raw?: string; value: ConferenceSettings };
  private operation?: Operation;
  private browser?: BrowserTransfer;
  private sourcePolicy = new SourcePolicy();
  private retries = new Map<any, PDFRetry>();
  private viewers = new Map<any, () => void>();
  private responses = new WeakMap<Operation, Map<string, Promise<string>>>();
  private operationWindow?: any;
  private dialogOwners = new Map<any, any>();
  private progressWindow?: any;
  private progressState?: any;
  private progressResult?: Promise<any>;
  private s = String(Zotero.locale).startsWith("zh") ? zh : en;
  private finder?: PublicationFinder;
  private retriever?: MetadataRetriever;

  private network(operation: Operation): Network {
    return {
      json: async (url, headers) => {
        const cached = this.sourcePolicy.cached(url);
        if (cached && operation.active()) return JSON.parse(cached);
        const text = await this.request(url, operation, "text", 8000, headers);
        const value = parseJSONResponse(text, {
          blocked: this.s.apiBlocked,
          invalid: this.s.apiInvalid,
        });
        this.sourcePolicy.remember(url, text);
        return value;
      },
      text: (url, headers) =>
        this.request(url, operation, "text", 20000, headers),
      html: (text) => {
        if (!operation.active()) throw new Error(this.s.cancelled);
        return new (Zotero.getMainWindow().DOMParser)().parseFromString(
          text,
          "text/html",
        );
      },
      xml: (text) => {
        if (!operation.active()) throw new Error(this.s.cancelled);
        const doc = new (Zotero.getMainWindow().DOMParser)().parseFromString(
          text,
          "text/xml",
        );
        if (doc.getElementsByTagName("parsererror").length)
          throw new Error("Invalid XML response");
        return doc;
      },
    };
  }

  private async request(
    url: string,
    operation = this.operation,
    responseType = "text",
    timeout = 20000,
    headers?: Record<string, string>,
  ): Promise<any> {
    if (
      !operation?.active() ||
      !this.alive ||
      !this.busy ||
      this.generation !== this.operationGeneration
    )
      throw new Error(this.s.cancelled);
    // Keep immutable responses within one batch; documents remain private to translators.
    if (responseType !== "text")
      return this.fetchResponse(url, operation, responseType, timeout, headers);
    // The same URL can produce different representations for different Accept
    // headers, so keep those responses apart.
    const key =
      headers && Object.keys(headers).length
        ? `${url}\n${JSON.stringify(headers)}`
        : url;
    let responses = this.responses.get(operation);
    if (!responses) {
      responses = new Map();
      this.responses.set(operation, responses);
      const batch = responses;
      operation.onCancel(() => batch.clear());
    }
    let pending = responses.get(key);
    if (pending) {
      responses.delete(key);
      responses.set(key, pending);
    }
    if (!pending) {
      pending = this.fetchResponse(
        url,
        operation,
        responseType,
        timeout,
        headers,
      ).catch((error) => {
        if (responses.get(key) === pending) responses.delete(key);
        throw error;
      });
      responses.set(key, pending);
      while (responses.size > 128)
        responses.delete(responses.keys().next().value!);
    }
    const result = await pending;
    if (result.length > 1024 * 1024 && responses.get(key) === pending)
      responses.delete(key);
    if (!operation.active() || !this.alive) throw new Error(this.s.cancelled);
    return result;
  }

  private async fetchResponse(
    url: string,
    operation: Operation,
    responseType: string,
    timeout: number,
    headers?: Record<string, string>,
  ): Promise<any> {
    if (!operation.active()) throw new Error(this.s.cancelled);
    let destination = url;
    const releaseSource = await this.sourcePolicy.acquire(url, operation);
    let release = () => {};
    try {
      const response: any = await operation.wait(
        Zotero.HTTP.request("GET", url, {
          responseType,
          headers: {
            Accept:
              responseType === "document" ||
              url.startsWith("https://scholar.google.com/")
                ? "text/html"
                : "application/json, application/xml;q=0.9, text/plain;q=0.8",
            ...(headers || {}),
          },
          timeout,
          // Host retries can outlast discovery and discard other successful sources.
          errorDelayMax: 0,
          noRetryOnThrottle: true,
          cancellerReceiver: (cancel: () => void) => {
            release();
            release = operation.onCancel(cancel);
          },
        }),
      );
      if (!operation.active()) throw new Error(this.s.cancelled);
      destination = webURL(response.responseURL) || url;
      checkAccess(
        responseType === "text"
          ? response.responseText
          : response.response?.documentElement?.outerHTML || "",
        this.s.apiBlocked,
      );
      return responseType === "document"
        ? Zotero.HTTP.wrapDocument(response.response, response.responseURL)
        : response.responseText;
    } catch (error) {
      // A publisher challenge after a redirect must not cool down all DOIs.
      destination = webURL((error as any)?.xmlhttp?.responseURL) || destination;
      this.sourcePolicy.failed(destination, error);
      if ((error as any)?.blocked)
        Object.assign(error as object, { destination });
      throw error;
    } finally {
      release();
      releaseSource();
    }
  }

  private host(token: number): UpdateHost {
    return {
      transaction: (run) => Zotero.DB.executeTransaction(run),
      typeID: (type) => Zotero.ItemTypes.getID(type),
      validField: (field, typeID) => {
        const id = Zotero.ItemFields.getID(field);
        return Boolean(id && Zotero.ItemFields.isValidForType(id, typeID));
      },
      validCreator: (type, typeID) => {
        const id = Zotero.CreatorTypes.getID(type);
        return Boolean(
          id && Zotero.CreatorTypes.isValidForItemType(id, typeID),
        );
      },
      active: () =>
        this.alive &&
        token === this.generation &&
        this.operation?.active() !== false,
      creatorTypeName: (id) => Zotero.CreatorTypes.getName(id),
    };
  }

  inject(win: any): void {
    if (!this.alive || this.windows.has(win)) return;
    const doc = win.document;
    const popup = doc.getElementById("zotero-itemmenu");
    if (!popup) return;
    const separator = doc.createXULElement("menuseparator");
    separator.id = "metadata-linter-actions";
    popup.appendChild(separator);
    const addAction = (
      source: "update" | "pdf",
      label: string,
      help: string,
      icon: string,
    ) => {
      const action = doc.createXULElement("menuitem");
      action.id = "metadata-linter-" + source;
      action.setAttribute("label", label);
      action.setAttribute("tooltiptext", help);
      action.setAttribute("class", "menuitem-iconic");
      action.setAttribute(
        "image",
        "chrome://zotero/skin/16/universal/" + icon + ".svg",
      );
      action.addEventListener(
        "command",
        () => {
          void this.run(win, source).catch((error) => Zotero.logError(error));
        },
        false,
        true,
      );
      popup.appendChild(action);
      return action;
    };
    const update = addAction(
      "update",
      this.s.update,
      this.s.updateHelp,
      "refresh",
    );
    const pdf = addAction(
      "pdf",
      this.s.updatePDF,
      this.s.updatePDFHelp,
      "attachment",
    );
    const showing = (event: Event) => {
      if (event.target !== popup) return;
      const selected: Item[] = win.ZoteroPane.getSelectedItems().filter(
        (item: Item) =>
          item.isRegularItem() && item.isEditable() && !item.deleted,
      );
      separator.hidden = update.hidden = pdf.hidden = !selected.length;
      const stopping = this.busy && !this.operation?.active();
      update.disabled =
        stopping ||
        !selected.some((item) => !this.queued.get("update")?.has(item.id));
      pdf.disabled =
        stopping ||
        !selected.some(
          (item) => !this.queued.get("pdf")?.has(item.id) && canUpdatePDF(item),
        );
    };
    // Split mixed selections once. Native-only resolvers (e.g. PMCID)
    // must not take the whole batch away from the plugin.
    const find = popup.querySelector?.(".zotero-menuitem-find-file");
    const findFullText = (event: Event) => {
      if (
        !this.alive ||
        Zotero.Prefs.get(FIND_FULL_TEXT_PREF, true) === false ||
        !win.ZoteroPane.canEdit()
      )
        return;
      const selection: Item[] = win.ZoteroPane.getSelectedItems();
      const items: Item[] = [];
      const native: Item[] = [];
      for (const item of selection) {
        if (
          !Zotero.Attachments.canFindFileForItem(item) ||
          item.deleted ||
          !item.isEditable() ||
          !Zotero.Libraries.get(item.libraryID).filesEditable
        )
          continue;
        if (supportsPDF(item)) items.push(item);
        else native.push(item);
      }
      if (!items.length) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      void this.run(win, "pdf", { items, batch: selection.length > 1 }).catch(
        (error) => Zotero.logError(error),
      );
      if (native.length)
        void Zotero.Attachments.addAvailableFiles(native).catch(
          (error: unknown) => Zotero.logError(error),
        );
    };
    find?.addEventListener("command", findFullText, true, true);
    popup.addEventListener("popupshowing", showing);
    this.windows.set(win, () => {
      find?.removeEventListener("command", findFullText, true);
      popup.removeEventListener("popupshowing", showing);
      pdf.remove();
      update.remove();
      separator.remove();
    });
    this.columns.sync(win);
  }

  remove(win: any): void {
    this.columns.restore([win]);
    if (this.operationWindow === win) this.cancel();
    for (const [dialog, owner] of this.dialogOwners)
      if (owner === win) this.cleanup(() => dialog.close());
    const remove = this.windows.get(win);
    this.windows.delete(win);
    remove?.();
  }

  private cleanup(run: () => void): void {
    try {
      run();
    } catch (error) {
      Zotero.logError(error);
    }
  }

  private open(win: any, data: any): { window: any; result: Promise<any> } {
    let resolve!: (value: any) => void;
    let settled = false;
    const result = new Promise<any>((done) => {
      resolve = done;
    });
    data.strings = this.s;
    data.onResult = (value: any) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
    const dialog = win.openDialog(
      "chrome://metadata-linter/content/dialog.xhtml",
      "_blank",
      "chrome,centerscreen,resizable,dialog=no",
      data,
    );
    this.dialogs.add(dialog);
    this.dialogOwners.set(dialog, win);
    dialog.addEventListener("unload", (event: any) => {
      // openDialog first unloads about:blank. That is navigation, not cancellation.
      if (
        event.target !== dialog.document ||
        event.target?.documentURI !==
          "chrome://metadata-linter/content/dialog.xhtml"
      )
        return;
      this.dialogs.delete(dialog);
      this.dialogOwners.delete(dialog);
      data.onResult(null);
    });
    return { window: dialog, result };
  }

  private stopViewers() {
    for (const stop of this.viewers.values()) stop();
    for (const row of this.retries.keys()) row.canRetry = row.canDrop = false;
    this.retries.clear();
  }

  cancel(): void {
    this.stopViewers();
    ++this.generation;
    this.operation?.cancel();
    if (this.progressState) {
      this.progressState.cancelled = true;
      for (const row of this.progressState.rows)
        if (row.status === this.s.working || row.status === this.s.waiting)
          row.status = this.s.cancelled;
      if (!this.progressWindow?.closed)
        this.cleanup(() => this.progressWindow?.renderProgress?.());
    }
    for (const dialog of [...this.dialogs])
      if (dialog !== this.progressWindow || !this.alive)
        this.cleanup(() => dialog.close());
  }

  stop(): void {
    if (!this.alive) return;
    this.alive = false;
    this.sourcePolicy.clear();
    this.cancelPublicationAbbreviations();
    this.cleanup(() => this.columns.restore([...this.windows.keys()]));
    this.cleanup(() => this.cancel());
    for (const win of [...this.windows.keys()])
      this.cleanup(() => this.remove(win));
    this.dialogs.clear();
    this.dialogOwners.clear();
    if (this.preferencePane) {
      this.cleanup(() =>
        Zotero.PreferencePanes.unregister(this.preferencePane),
      );
      this.preferencePane = undefined;
    }
    if (Zotero.MetadataLinter === this) delete Zotero.MetadataLinter;
  }

  configurePublicationDisplay(): void {
    if (!this.alive) return;
    for (const win of this.windows.keys()) this.columns.sync(win);
    if (
      this.columns.publicationEnabled() &&
      !this.publicationAbbreviationsReady &&
      this.publicationAbbreviationsTimer === undefined
    )
      this.publicationAbbreviationsTimer = setTimeout(() => {
        this.publicationAbbreviationsTimer = undefined;
        if (!this.alive || !this.columns.publicationEnabled()) return;
        try {
          this.loadPublicationAbbreviations();
          this.publicationAbbreviationsReady = true;
          this.columns.refresh();
        } catch (error) {
          Zotero.logError(error);
        }
      }, 0);
  }

  private loadPublicationAbbreviations(): void {
    if (Zotero.Cite?.getAbbreviation) {
      addJournalAliases((name) => {
        const abbreviations = {
          default: { "container-title": {} as Record<string, string> },
        };
        Zotero.Cite.getAbbreviation(
          "",
          abbreviations,
          "default",
          "container-title",
          name,
        );
        return abbreviations.default["container-title"][name];
      });
    }
  }

  private cancelPublicationAbbreviations(): void {
    if (this.publicationAbbreviationsTimer !== undefined)
      clearTimeout(this.publicationAbbreviationsTimer);
    this.publicationAbbreviationsTimer = undefined;
  }

  setReplacePublicationColumn(enabled: boolean): void {
    if (!this.alive) return;
    Zotero.Prefs.set(REPLACE_PUBLICATION_PREF, enabled, true);
    if (!enabled) this.cancelPublicationAbbreviations();
    this.configurePublicationDisplay();
  }

  registerPreferences(): void {
    if (!this.alive || this.registeringPreferences || this.preferencePane)
      return;
    Zotero.MetadataLinter = this;
    if (!Zotero.PreferencePanes?.register) return;
    this.registeringPreferences = true;
    void Zotero.PreferencePanes.register({
      pluginID: "metadata-linter@lzcn",
      id: "metadata-linter-preferences",
      label: this.s.name,
      image: MLRootURI + "icons/icon-20.png",
      src: MLRootURI + "content/preferences.xhtml",
      stylesheets: [MLRootURI + "content/preferences.css"],
    })
      .then((id: string) => {
        if (!this.alive) Zotero.PreferencePanes.unregister(id);
        else this.preferencePane = id;
      })
      .catch((error: unknown) => Zotero.logError(error))
      .finally(() => {
        this.registeringPreferences = false;
      });
  }

  preferenceData(): any {
    return { strings: this.s, settings: this.conferenceSettings() };
  }

  initializePreferences(doc: any): void {
    const commands: Record<string, (event: any) => void> = {
      "ml-find-full-text": (event) =>
        Zotero.Prefs.set(
          FIND_FULL_TEXT_PREF,
          Boolean(event.target.checked),
          true,
        ),
      "ml-browser-pdf": (event) =>
        Zotero.Prefs.set(TRANSFER_PREF, event.target.value, true),
      "ml-open-blocked": (event) =>
        Zotero.Prefs.set(BROWSER_PREF, Boolean(event.target.checked), true),
      "ml-publication-style": (event) =>
        this.setPublicationStyle(event.target.value),
      "ml-title-math": (event) => {
        if (!this.alive) return;
        Zotero.Prefs.set(TITLE_MATH_PREF, Boolean(event.target.checked), true);
        this.configurePublicationDisplay();
      },
      "ml-replace-publication": (event) =>
        this.setReplacePublicationColumn(Boolean(event.target.checked)),
    };
    for (const [id, listener] of Object.entries(commands))
      doc.getElementById(id).addEventListener("command", listener, false, true);
    this.refreshPreferences(doc);
  }

  refreshPreferences(doc: any): void {
    if (!this.alive) return;
    for (const [id, text] of Object.entries({
      "ml-find-full-text": this.s.findFullText,
      "ml-browser-label": this.s.browserLabel,
      "ml-browser-off": this.s.browserOff,
      "ml-browser-default": this.s.browserDefault,
      "ml-browser-chrome": "Google Chrome",
      "ml-open-blocked": this.s.openBlocked,
      "ml-title-math": this.s.titleMath,
      "ml-replace-publication": this.s.replacePublication,
      "ml-publication-label": this.s.publicationStyle,
      "ml-retrieved-names": this.s.retrievedNames,
      "ml-standard-names": this.s.standardNames,
      "ml-short-names": this.s.shortNames,
    })) {
      const element = doc.getElementById(id);
      if (["menuitem", "checkbox"].includes(element.localName))
        element.setAttribute("label", text);
      else if (element.localName === "label")
        element.setAttribute("value", text);
      else element.textContent = text;
    }
    doc
      .getElementById("ml-replace-publication")
      .setAttribute("tooltiptext", this.s.replacePublicationHelp);
    doc.getElementById("ml-title-math").checked = this.columns.mathEnabled();
    doc.getElementById("ml-replace-publication").checked =
      this.columns.publicationEnabled();
    doc.getElementById("ml-find-full-text").checked =
      Zotero.Prefs.get(FIND_FULL_TEXT_PREF, true) !== false;
    doc.getElementById("ml-browser-chrome").hidden = !Zotero.isMac;
    doc.getElementById("ml-browser-pdf").value =
      Zotero.Prefs.get(TRANSFER_PREF, true) || "off";
    doc.getElementById("ml-open-blocked").checked =
      Zotero.Prefs.get(BROWSER_PREF, true) === true;
    doc.getElementById("ml-publication-style").value =
      this.conferenceSettings().publicationStyle;
  }

  setPublicationStyle(publicationStyle: PublicationStyle | boolean): void {
    if (!this.alive) return;
    const style =
      typeof publicationStyle === "boolean"
        ? publicationStyle
          ? "standard"
          : "original"
        : publicationStyle;
    if (!["original", "standard", "short"].includes(style))
      throw new Error("Invalid conference naming style");
    Zotero.Prefs.set(
      CONFERENCE_SETTINGS_PREF,
      JSON.stringify({
        ...this.conferenceSettings(),
        publicationStyle: style,
        formatPublication: style !== "original",
      }),
      true,
    );
    this.settingsCache = undefined;
  }

  private conferenceSettings(): ConferenceSettings {
    // Parsing validates hundreds of rules, so reuse the result until the raw
    // preference changes (for example after the naming style is saved).
    const raw: string | undefined = Zotero.Prefs?.get(
      CONFERENCE_SETTINGS_PREF,
      true,
    );
    const cached = this.settingsCache;
    if (cached && cached.raw === raw) return cached.value;
    const value = parseConferenceSettings(raw);
    this.settingsCache = { raw, value };
    return value;
  }

  private validatePublication(
    item: Item,
    candidate: Candidate,
    metadata: Metadata,
  ): void {
    if (
      !matchesPublication(item, candidate, metadata) ||
      !hasPublicationEvidence(candidate, metadata)
    )
      throw new Error(this.s.unsupported);
  }

  private enqueue(
    items: Item[],
    source: Action,
    missingOnly: boolean,
    retry?: PDFRetry,
  ): void {
    const state = this.progressState;
    let queued = this.queued.get(source);
    if (!queued) {
      queued = new Set();
      this.queued.set(source, queued);
    }
    if (retry) {
      this.viewers.get(retry.row)?.();
      this.retries.delete(retry.row);
      queued.add(retry.item.id);
      Object.assign(retry.row, {
        status: this.s.waiting,
        canRetry: false,
        external: false,
        canDrop: false,
        articleURL: undefined,
        pdfStatus: "",
        problem: "",
        detail: "",
      });
      const task = {
        item: retry.item,
        source: "pdf",
        row: retry.row,
        missingOnly: retry.missingOnly,
        retry,
      };
      if (retry.document || retry.viewerPDF || retry.localPDF)
        state.tasks.splice(state.next, 0, task);
      else state.tasks.push(task);
      return;
    }
    for (const item of items) {
      if (queued.has(item.id)) continue;
      queued.add(item.id);
      const row = {
        itemID: item.id,
        action:
          source === "update"
            ? this.s.update
            : source === "pdf"
              ? missingOnly
                ? this.s.fullText
                : this.s.updatePDF
              : source,
        title: item.getField("title"),
        status: this.s.waiting,
        detail: "",
      };
      state.rows.push(row);
      state.tasks.push({ item, source, row, missingOnly });
    }
    state.total = state.rows.length;
    if (!this.progressWindow?.closed)
      this.cleanup(() => this.progressWindow?.renderProgress?.());
  }

  private async findPublication(
    item: Item,
    finder: PublicationFinder,
    retriever: MetadataRetriever,
    operation: Operation,
    active: () => boolean,
  ) {
    const preprint = isPreprint(item);
    const ids = identifiers(item);
    const warnings: string[] = [];
    const resolve = async (candidate: Candidate) => {
      const record = await operation.wait(
        retriever.candidate(candidate, active),
      );
      this.validatePublication(item, candidate, record);
      return record;
    };
    if (ids.DOI && !preprintDOI(ids.DOI)) {
      const metadata = await resolve({
        source: "DOI",
        title: item.getField("title"),
        doi: ids.DOI,
        linked: true,
      });
      return { metadata, warnings };
    }
    if (ids.PMID) {
      try {
        const metadata = await operation.wait(retriever.retrieve(item, "PMID"));
        this.validatePublication(
          item,
          { source: "PMID", title: item.getField("title") },
          metadata,
        );
        return { metadata, warnings };
      } catch (error) {
        if (!active()) throw error;
        warnings.push(`PMID: ${String(error)}`);
      }
    }
    const attachmentURLs = (item.getAttachments?.() || []).flatMap((id) => {
      const attachment = Zotero.Items.get(id);
      return attachment?.attachmentContentType === "application/pdf" &&
        !attachment.deleted
        ? [attachment.getField("url")]
        : [];
    });
    let verified: Metadata | undefined;
    const lookup = await operation.wait(
      finder.find(
        item,
        preprint,
        async (candidate) => {
          const record = await operation.wait(
            retriever.candidate(candidate, active),
          );
          if (!hasPublicationEvidence(candidate, record)) return false;
          this.validatePublication(item, candidate, record);
          verified = record;
          return true;
        },
        attachmentURLs,
      ),
    );
    warnings.push(...lookup.warnings);
    if (!lookup.candidates.length) {
      warnings.unshift(
        lookup.warnings.length
          ? this.s.partial
          : preprint
            ? this.s.noPublished
            : this.s.noDOI,
      );
      return { warnings };
    }
    const candidate = selectPublication(item, lookup.candidates);
    if (!candidate) return { warnings, ambiguous: true };
    const metadata = verified ?? (await resolve(candidate));
    return { metadata, warnings };
  }

  private updatePDF(
    item: Item,
    operation: Operation,
    cache: PDFVersionCache,
    finder: PublicationFinder,
    publication?: () => Promise<Metadata | undefined>,
    retry?: PDFRetry,
    recheck = false,
  ) {
    let article = retry?.document;
    const arxiv = async (id: string) => {
      const source =
        typeof finder.arxiv === "function"
          ? finder
          : new PublicationFinder(this.network(operation));
      return (await source.arxiv(id)).metadata;
    };
    return new PDFUpdater(
      Zotero,
      async (url) => {
        if (!article) return this.request(url, operation, "document");
        const verified = article;
        article = undefined;
        return verified;
      },
      cache,
      arxiv,
      this.sourcePolicy,
      retry ? undefined : this.browser,
    ).update(item, operation, publication, {
      viewerPDF: retry?.viewerPDF,
      localPDF: retry?.localPDF,
      recheck,
    });
  }

  private openArticle(win: any, row: any) {
    const state = this.progressState;
    const dialog = this.progressWindow;
    const url = webURL(row.articleURL);
    if (!url || !this.alive || win.closed || dialog?.closed) return;
    try {
      if (row.external) {
        Zotero.launchURL(url);
        return;
      }
      const retry = this.retries.get(row);
      const resume = (task: PDFRetry) => {
        void this.run(win, "pdf", {
          items: [task.item],
          batch: true,
          retry: task,
        }).catch((error) => Zotero.logError(error));
      };
      if (retry?.viewerPDF && Zotero.BrowserRequest?.downloadPDFViaViewer) {
        resume(retry);
        return;
      }
      // No isolated userContextId: the viewer must share Zotero's default
      // cookie jar so verification cookies are reused by HTTP downloads.
      const viewer = Zotero.openInViewer(url, { allowJavaScript: true });
      Zotero.Utilities?.Internal?.activate?.(viewer);
      if (!retry || !viewer?.addEventListener || this.viewers.has(row)) return;
      const { item, publication } = retry;
      const stop = watchArticle(
        viewer,
        Zotero,
        (doc) => {
          if (
            !this.alive ||
            win.closed ||
            dialog?.closed ||
            this.progressState !== state ||
            state.cancelled ||
            this.retries.get(row) !== retry
          )
            return true;
          if (item.deleted || fingerprint(item) !== retry.baseline) {
            this.retries.delete(row);
            row.pdfStatus = this.s.itemChanged;
            row.articleURL = undefined;
            dialog?.renderProgress?.();
            return true;
          }
          const page = doc.location.href;
          if (
            pdfArticleIdentity(
              doc,
              page,
              item,
              String(publication?.DOI || identifiers(item).DOI || ""),
              publication?.title,
            ) !== "match"
          )
            return false;
          this.sourcePolicy.clearAccessBlocks([url, page, retry.blockedURL]);
          resume({ ...retry, document: doc });
          return true;
        },
        () => {
          this.viewers.delete(row);
          row.verifying = false;
          if (!dialog?.closed) dialog?.renderProgress?.();
        },
      );
      row.verifying = true;
      row.external = true;
      this.viewers.set(row, stop);
      dialog?.renderProgress?.();
    } catch (error) {
      Zotero.logError(error);
      Zotero.alert(win, this.s.name, this.s.browserFailed);
    }
  }

  async run(
    win: any,
    source: Action,
    fullText?: { items: Item[]; batch: boolean; retry?: PDFRetry },
  ): Promise<void> {
    if (!this.alive) return;
    const missingOnly = Boolean(fullText);
    const selected: Item[] =
      fullText?.items ??
      win.ZoteroPane.getSelectedItems().filter(
        (item: Item) =>
          item.isRegularItem() &&
          item.isEditable() &&
          !item.deleted &&
          (source !== "pdf" || canUpdatePDF(item)),
      );
    if (!selected.length) {
      Zotero.alert(win, this.s.name, this.s.empty);
      return;
    }
    if (this.busy) {
      if (this.operation?.active())
        this.enqueue(selected, source, missingOnly, fullText?.retry);
      this.progressWindow?.focus?.();
      return;
    }
    this.busy = true;
    const token = ++this.generation;
    this.operationGeneration = token;
    const host = this.host(token);
    const operation = new Operation(this.s.cancelled);
    operation.onError = (error) => Zotero.logError(error);
    this.operation = operation;
    this.operationWindow = win;
    const net = this.network(operation);
    const finder = this.finder ?? new PublicationFinder(net);
    const retriever =
      this.retriever ??
      new MetadataRetriever(
        Zotero,
        finder,
        net,
        () => this.alive && operation.active(),
        (url) => this.request(url, operation, "document"),
      );
    const reuse = this.progressWindow && !this.progressWindow.closed;
    const state: any = reuse
      ? this.progressState
      : {
          kind: "progress",
          total: 0,
          rows: [],
          tasks: [],
          finished: false,
        };
    if (!reuse) this.stopViewers();
    state.finished = false;
    state.cancelled = false;
    state.tasks = [];
    state.next = 0;
    let progress: ReturnType<Runtime["open"]>;
    try {
      progress = reuse
        ? { window: this.progressWindow, result: this.progressResult! }
        : this.open(win, state);
    } catch (error) {
      operation.cancel();
      this.busy = false;
      this.operation = undefined;
      this.operationWindow = undefined;
      Zotero.logError(error);
      return;
    }
    this.progressWindow = progress.window;
    this.progressState = state;
    this.progressResult = progress.result;
    state.cancel = () => this.cancel();
    state.openArticle = (row: any) => this.openArticle(win, row);
    state.dropPDF = (row: any, path: string) => {
      const retry = this.retries.get(row);
      if (
        !retry ||
        !row.canDrop ||
        !path ||
        state.cancelled ||
        this.progressState !== state ||
        win.closed ||
        progress.window.closed
      )
        return;
      void this.run(win, "pdf", {
        items: [retry.item],
        batch: true,
        retry: { ...retry, localPDF: path },
      }).catch((error) => Zotero.logError(error));
    };
    state.selectItem = (itemID: number) => {
      if (win.closed) return;
      win.focus?.();
      win.ZoteroPane.selectItem(itemID);
    };
    this.enqueue(selected, source, missingOnly, fullText?.retry);
    // Closing the progress window is cancellation while work is running.
    if (!reuse) {
      void progress.result.then(() => {
        if (state !== this.progressState) return;
        if (!state.finished) this.cancel();
        else this.stopViewers();
        this.progressWindow = undefined;
        this.progressState = undefined;
        this.progressResult = undefined;
      });
    }
    this.progressWindow.focus?.();
    const pdfCache = new PDFVersionCache(Zotero);
    const checkedPDFs = new Map<number, PDFResult>();
    const browserMode = Zotero.Prefs?.get(TRANSFER_PREF, true);
    if (browserMode === "default" || browserMode === "chrome") {
      this.browser = new BrowserTransfer(Zotero, operation, browserMode, () => {
        const row = state.tasks[state.next - 1]?.row;
        if (row) row.pdfStatus = this.s.browserWorking;
        progress.window.renderProgress?.();
      });
    }
    try {
      while (state.next < state.tasks.length && host.active()) {
        const { item, source, row, missingOnly, retry } = state.tasks[
          state.next++
        ] as {
          retry?: PDFRetry;
          missingOnly: boolean;
          item: Item;
          source: Action;
          row: any;
        };
        row.status = this.s.working;
        row.pdfStatus = "";
        let metadataConfirmed = false;
        let metadataStatus = retry?.metadataStatus || "";
        let articleURL: string | undefined;
        let paper = retry?.publication;
        let pdfBaseline = "";
        const offerBrowser = (
          blocked: boolean,
          blockedURL?: string,
          viewerPDF?: ViewerPDF,
        ) => {
          if (this.browser || !host.active() || !articleURL) return;
          row.articleURL = articleURL;
          // Only hand a stable article URL to the browser, never a challenge
          // URL, a temporary file URL, or a publisher's signed download link.
          if (
            retry?.viewerPDF ||
            useExternalBrowser(
              articleURL,
              blockedURL,
              viewerPDF?.url,
              viewerPDF?.page,
              item.getField("url"),
            )
          ) {
            row.external = true;
            if (
              pdfBaseline &&
              !Zotero.Items.get(item.getAttachments()).some(
                (file: any) => file.attachmentContentType === "application/pdf",
              )
            ) {
              row.canDrop = true;
              this.retries.set(row, {
                item,
                row,
                baseline: pdfBaseline,
                missingOnly,
                metadataStatus,
                rowURL: articleURL,
              });
            }
            return;
          }
          if (
            pdfBaseline &&
            (blocked || viewerPDF) &&
            (!isPreprint(item) || paper)
          ) {
            row.canRetry = true;
            this.retries.set(row, {
              item,
              row,
              baseline: pdfBaseline,
              rowURL: articleURL,
              missingOnly,
              metadataStatus,
              publication: paper,
              viewerPDF,
              blockedURL: blocked ? blockedURL : undefined,
            });
          }
          if (
            !retry &&
            (!viewerPDF ||
              (viewerPDF.url.startsWith("https://") &&
                new URL(viewerPDF.url).origin ===
                  new URL(viewerPDF.page).origin)) &&
            blocked &&
            !fullText?.batch &&
            state.tasks.length === 1 &&
            Zotero.Prefs?.get(BROWSER_PREF, true) === true &&
            (articleURL.startsWith("https://doi.org/") ||
              (articleURL.startsWith("https://") &&
                officialPublicationURL(articleURL)))
          )
            state.openArticle(row);
        };
        if (!progress.window.closed)
          this.cleanup(() => progress.window.renderProgress?.());
        try {
          if (
            retry &&
            (item.deleted ||
              !item.isEditable() ||
              fingerprint(item) !== retry.baseline)
          )
            throw new Error(this.s.itemChanged);
          if (missingOnly && !canFindPDF(item)) {
            row.status = this.s.skipped;
            continue;
          }
          const automatic = source === "update";
          const baseline = fingerprint(item);
          const preprint = isPreprint(item);
          const ids = identifiers(item);
          const missingDOI = !ids.DOI || preprintDOI(ids.DOI);
          const discover = async () => {
            const result = await this.findPublication(
              item,
              finder,
              retriever,
              operation,
              host.active,
            );
            if (!host.active()) throw new Error(this.s.cancelled);
            if (fingerprint(item) !== baseline)
              throw new Error(this.s.itemChanged);
            row.detail = result.warnings.join("\n");
            return result;
          };
          const updateFile = async () => {
            pdfBaseline = fingerprint(item);
            articleURL = retry?.rowURL || articlePage(identifiers(item));
            const pdf =
              checkedPDFs.get(item.id) ??
              (await this.updatePDF(
                item,
                operation,
                pdfCache,
                finder,
                source === "pdf" && preprint && ids.arXiv
                  ? async () => {
                      if (paper) return paper;
                      const result = await discover();
                      if (result.ambiguous) throw new Error(this.s.ambiguous);
                      if (result.metadata) {
                        const record = result.metadata;
                        paper = record;
                        articleURL =
                          articlePage(
                            identifiers({
                              getField: (field) => String(record[field] || ""),
                            }),
                          ) || articleURL;
                      }
                      return result.metadata;
                    }
                  : undefined,
                retry,
                source === "pdf" && !missingOnly,
              ));
            if (!host.active()) throw new Error(this.s.cancelled);
            if (pdf === "unavailable") offerBrowser(false);
            if (pdf === "added" || pdf === "unchanged")
              checkedPDFs.set(item.id, pdf);
            row.pdfStatus =
              pdf === "added"
                ? this.s.pdfUpdated
                : pdf === "unavailable"
                  ? this.s.pdfUnavailable
                  : pdf === "annotated"
                    ? this.s.pdfAnnotated
                    : "";
            return pdf;
          };
          if (source === "pdf") {
            const pdf = await updateFile();
            row.status =
              metadataStatus ||
              (pdf === "added" ? this.s.updated : this.s.noChanges);
            // Only a successful verified download releases earlier failures on this same host.
            if (
              (retry?.document || retry?.viewerPDF) &&
              retry.blockedURL &&
              pdf === "added"
            ) {
              const origin = new URL(retry.blockedURL).origin;
              if (origin !== "https://doi.org") {
                for (const other of this.retries.values()) {
                  if (
                    other.missingOnly &&
                    other.blockedURL &&
                    new URL(other.blockedURL).origin === origin &&
                    !this.viewers.has(other.row)
                  )
                    this.enqueue([other.item], "pdf", true, {
                      ...other,
                      viewerPDF: undefined,
                    });
                }
              }
            }
            continue;
          }
          let metadata: Metadata | undefined;
          let publication = false;
          if (automatic && (preprint || missingDOI)) {
            const result = await discover();
            if (result.ambiguous) {
              row.status = this.s.skipped;
              row.detail = this.s.ambiguous;
              continue;
            }
            metadata = result.metadata;
            metadataConfirmed = Boolean(metadata);
            publication = preprint && metadataConfirmed;
          }
          if (!metadata) {
            if (automatic) {
              try {
                const current = await operation.wait(
                  retriever.retrieveCurrent(item, host.active),
                );
                metadata = current.metadata;
                metadataConfirmed =
                  matchesExistingDOI(item, metadata) ||
                  (((current.source === "arXiv" && Boolean(ids.arXiv)) ||
                    (current.source === "PMID" && Boolean(ids.PMID))) &&
                    titleScore(item.getField("title"), metadata.title) >=
                      0.9) ||
                  (matchesPublication(
                    item,
                    {
                      source: current.source,
                      title: item.getField("title"),
                      url: ids.URL,
                    },
                    metadata,
                  ) &&
                    hasPublicationEvidence(
                      {
                        source: current.source,
                        title: item.getField("title"),
                        url: ids.URL,
                      },
                      metadata,
                    ));
                if (
                  !matchesExistingDOI(item, metadata) &&
                  item.getField("title") &&
                  titleScore(item.getField("title"), metadata.title) < 0.9
                )
                  throw new Error(this.s.unsupported);
                row.detail = [row.detail, ...current.warnings]
                  .filter(Boolean)
                  .join("\n");
              } catch (error) {
                if (!host.active()) throw error;
                const settings = this.conferenceSettings();
                const local = normalizeConference(
                  item.toJSON(),
                  settings.rules,
                  settings.publicationStyle,
                );
                const current = normalizeMetadata(item.toJSON());
                const typeRepair =
                  current.itemType !== item.itemType ||
                  Boolean(
                    local.overrides?.itemType &&
                      local.overrides.itemType !== item.itemType,
                  );
                if (((!local.rule && !missingDOI) || preprint) && !typeRepair)
                  throw error;
                metadata = current;
                row.detail = [row.detail, String(error)]
                  .filter(Boolean)
                  .join("\n");
              }
            } else
              metadata = await operation.wait(retriever.retrieve(item, source));
          }
          if (!host.active()) break;
          if (fingerprint(item) !== baseline)
            throw new Error(this.s.itemChanged);
          const settings = this.conferenceSettings();
          const conference = normalizeConferenceUpdate(
            normalizeMetadata(metadata),
            item.toJSON(),
            settings.rules,
            settings.publicationStyle ?? "original",
          );
          metadata = conference.metadata;
          const plan = buildRepairPlan(
            item,
            metadata,
            host,
            conference.overrides,
            publication,
            settings.publicationStyle !== "original",
            conference.venuePolicy,
            metadataConfirmed,
          );
          await applyPlan(item, plan, host, publication);
          metadataStatus = plan.changes.length
            ? this.s.updated
            : this.s.noChanges;
          if (
            automatic &&
            (ids.arXiv || (metadataConfirmed && canFindPDF(item))) &&
            host.active() &&
            !this.queued.get("pdf")?.has(item.id) &&
            !checkedPDFs.has(item.id)
          ) {
            await updateFile();
          }
          row.status = metadataStatus;
        } catch (error) {
          // PDF failures cannot undo a committed metadata update.
          row.status =
            metadataStatus ||
            (host.active() ? this.s.failed : this.s.cancelled);
          if (retry?.localPDF && pdfBaseline && host.active()) {
            row.pdfStatus = this.s.importFailed;
            row.articleURL = retry.rowURL;
            row.external = row.canDrop = true;
            this.retries.set(row, { ...retry, localPDF: undefined });
          } else if (source === "pdf" || metadataStatus) {
            const problem = classifyProblem(String(error), this.s);
            row.pdfStatus = host.active()
              ? this.s.pdfUnavailableReason.replace("{reason}", problem.message)
              : this.s.pdfCancelled;
            if (
              host.active() &&
              (problem.incomplete || (error as any)?.blockedPDF)
            )
              offerBrowser(
                problem.message === this.s.sourceBlocked,
                webURL((error as any)?.blockedURL),
                (error as any)?.blockedPDF,
              );
          }
          row.detail += `\n${String(error)}`;
          if (host.active()) Zotero.logError(error);
        } finally {
          // A failed source does not make an applied update a failed item.
          const problem = classifyProblem(row.detail, this.s);
          row.problem =
            row.status === this.s.updated || metadataConfirmed
              ? ""
              : problem.message;
          if (
            row.status === this.s.noChanges &&
            problem.incomplete &&
            !metadataConfirmed
          )
            row.status = this.s.unchangedPartial;
          if (!progress.window.closed)
            this.cleanup(() => progress.window.renderProgress?.());
        }
      }
    } finally {
      if (!host.active()) {
        for (const row of state.rows)
          if (row.status === this.s.working || row.status === this.s.waiting)
            row.status = this.s.cancelled;
      }
      state.finished = true;
      state.cancelled = !host.active();
      if (!progress.window.closed)
        this.cleanup(() => progress.window.renderProgress?.());
      state.tasks = [];
      this.queued.clear();
      operation.cancel();
      this.browser = undefined;
      this.busy = false;
      this.operation = undefined;
      this.operationWindow = undefined;
    }
  }
}

// esbuild exports this through the named IIFE variable in loadSubScript's target.
// globalThis is the Gecko sandbox global, which can differ from that target.
export function start(): Runtime {
  const runtime = new Runtime();
  try {
    runtime.configurePublicationDisplay();
    for (const win of Zotero.getMainWindows()) runtime.inject(win);
    runtime.registerPreferences();
  } catch (error) {
    runtime.stop();
    throw error;
  }
  return runtime;
}
