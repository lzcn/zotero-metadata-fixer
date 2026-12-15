# Metadata Fixer

<img src="icons/icon-256.png" width="64" height="64" alt="Metadata Fixer" />

**English** | [简体中文](README.zh-CN.md)

Find published versions and repair metadata in the original Zotero item.

## Install and use

Requires Zotero 10. Download the XPI from [Releases](https://github.com/lzcn/zotero-metadata-fixer/releases/latest) and install it through **Tools → Plugins → Install Plugin From File**.

Right-click one or more papers and choose **Update Metadata** or **Update PDF**. While it runs, you can queue more items; each item runs once per batch, in the order added. The results window shows the outcome for each row. Hover for details, or click a row to select its item. Cancel or close the window to stop pending work.

**Update Metadata** reads the current identifiers and metadata. For an arXiv preprint it first checks for a verified published version; when one is found, the original item is upgraded in place and its bibliographic fields are rewritten from the formal record. Otherwise it retrieves the authoritative record for the current identifier or title and rewrites the bibliographic fields from a verified match. Existing fields may be overwritten; missing source values do not erase user fields. Unverified or conflicting matches leave the item unchanged.

It also looks for missing PDFs on verified articles and checks for a newer PDF, including on published records that retain the arXiv ID. A failed publisher download leaves the existing PDF intact. A metadata update is kept if the PDF step fails.

**Update PDF** downloads missing PDFs and checks existing files for updates immediately. It preserves the item type and metadata. For arXiv papers, it looks for a verified published version first, then checks the latest preprint if none is found.

**Find Full Text** in the item context menu only fills missing files. The plugin tries the publisher first. For a missing PDF with a DOI, it then asks Zotero for open copies, preferring the published version over an accepted manuscript. In mixed selections, only unsupported items such as PMCID-only records go to Zotero. Its progress window may appear alongside the plugin’s results.

**Automatic browser fallback** is optional. Install the companion once. In Chrome, unzip `dist/metadata-fixer-browser.zip`, enable Developer mode in `chrome://extensions` and choose **Load unpacked** for that folder. In Zotero settings, open **Metadata Fixer** and select **Google Chrome** (macOS) or **Default browser** under **Browser PDF fallback**. Choose the browser with the extension and your institutional access. The setting defaults to **Off**.

When regular retrieval fails, **Update Metadata**, **Update PDF** and **Find Full Text** can use the browser session. The extension looks for standard PDF links on HTTPS article pages, including links through publisher viewers. It checks the article identity with Zotero before sending the PDF (up to 100 MiB) directly to the pending item. The extension never exports cookies or scans your Downloads folder.

For ScienceDirect, the browser saves the verified article under its publisher filename in the system Downloads folder. Metadata Fixer checks that exact file and its embedded DOI before copying it to Zotero. A previously downloaded copy can fill a missing PDF only. The original download is kept. For unattended operation Chrome must save to the system Downloads folder without asking for a location.

New sites may require initial permission. Automatic mode skips articles that remain behind a login or verification page. It does not open a manual retry window. Cancel the batch in Zotero or skip a paper in the transfer tab.

Without the extension, click **Verify & retry** where available to use Zotero’s session. ScienceDirect uses **Open in browser** to avoid repeated prompts in Zotero. If automatic retrieval fails and the item has no PDF, drag a single downloaded PDF onto its result row. The original file is kept.

Zotero annotations prevent PDF updates. Metadata can still be saved. **Annotations embedded in the file by external editors are no longer checked.** They may remain only in the old main PDF, which moves to Trash after a validated replacement. Notes, collections, tags, relations and supplementary files are preserved. Editing an item during retrieval stops its update.

## Settings

- Use Metadata Fixer for Find Full Text (on by default). Turn it off to restore Zotero's command.
- Optionally open the article in Zotero when a single download is blocked (off by default). Automatic opening is limited to DOI links and recognized HTTPS publication pages. This option does not open ScienceDirect in Zotero.
- Render LaTeX in the Title column (on by default). For example, `$\ell_1$` appears as ℓ₁. The column also supports `$$...$$`, `\(...\)` and `\[...\]`. Unrecognized formulas stay as typed. Editing, search and citations use the original title.
- Choose original, standard or short proceedings titles.
- Show publication abbreviations in Zotero's native column. Disable Zotero Style's Publication Column to avoid conflicts.

Lookup uses Zotero translators and scholarly metadata services. Conflicting or unverified matches are skipped. Run updates manually. Install plugin updates from XPI.

## Update flow

Existing formal DOIs are queried before title discovery. A matching DOI with a corroborating title or authors can repair incorrect metadata; capitalization and punctuation alone are preserved. Without that identifier confirmation, title matching remains required. Errors shared by the authoritative source cannot be corrected from that source alone.

Existing formal DOIs use Zotero translators, with DOI content negotiation and single-record Crossref/OpenAlex/DataCite enrichment as fallbacks. Without a formal DOI, lookup proceeds in this order:

1. Check the item URL and any unambiguous CVPR PDF attachment link for a verified publication.
2. Use venue/year hints, including `Conference:` in Extra, to check official conference paper lists.
3. Follow repository publication links and check newly discovered conference hints.
4. Search Crossref/OpenAlex, then DBLP/OpenReview, then Semantic Scholar/PubMed, and finally Google Scholar or publisher search.

A verified match stops further discovery. An unavailable or unverified source falls through; a strong conflict stops automatic updates. Each hinted conference list is attempted once per lookup. Requests share caching, pacing and cooldowns across batches; accepted arXiv records, conference lists and shared responses are reused within a batch. Blocked sources are paused.

Candidate HTTP(S) pages and single-record BibTeX are retrieved with Zotero translators and checked against the item's title, authors, publication type, venue and publication status. BibTeX supplied by a verified index is used before requesting its page. This applies to conferences and journals without requiring their names or publisher domains in a catalog. OpenAlex publisher links and PubMed records are retained without a DOI. Conflicting or unverifiable matches leave the item unchanged. Missing DOIs and other unavailable fields stay blank.

Automatic publication upgrades require a completed identifier lookup, an accepted venue record, an official proceedings page or explicit publication evidence from an index. Citation tags or an author-provided BibTeX alone do not prove publication. Author checks compare given names or initials and corroborate multiple authors when both lists provide them. A shared surname alone cannot override conflicting given names. Evidence markers are temporary and are never saved to the library.

Conference-site integrations support CVPR, NeurIPS (NIPS), ICML and ICLR. For arXiv records marked `[cs.CV]` without a conference hint, the item year can also locate a CVPR list after structured indexes fail. Hints locate records and do not prove acceptance. OpenReview submissions and main-conference/workshop identities are checked separately. Accepted OpenReview records are reused within the batch for forum verification and retrieval; contradictory event identities remain visible. Equivalent public records are tried when another source is inaccessible.

```mermaid
flowchart LR
  A[Update Metadata] --> B[Verify publication and update original item]
  B -->|arXiv or missing PDF| D{No Zotero annotations?}
  D -->|arXiv| E[Compare actual PDF version with arXiv]
  D -->|Published| F[Check publisher PDF validators and hash]
  E --> G[Replace old main PDF after validation]
  F --> G
```

arXiv versions come from the attached PDF's first page or a hash-verified download cache, not the item's metadata. Unknown local versions are checked by downloading and comparing file hashes. Published PDF checks retain conditional requests and file deduplication. Validated newer PDFs replace old main files, including arXiv manuscripts when a formal publication is found. The original item ID and supplementary files are preserved.

The results window uses a fixed Bear-inspired palette with a compact table and system fonts. Colors follow the system’s light or dark appearance. Settings use Zotero’s native controls.

## Development

Use Node.js 22.13+ (22.x) or 24+.

```sh
npm ci
npm run check
npm run build
```

Output: `dist/zotero-metadata-fixer.xpi`. `npm run test:host` uses disposable Zotero directories. `npm run release` prepares local files under `release/v<version>/` without uploading.

## Acknowledgments

Thanks to [Federico Torrielli and contributors](https://github.com/federicotorrielli/zotero-metadata-hunter) (Metadata Hunter), [AllanChain and contributors](https://github.com/AllanChain/zotero-arxiv-workflow) (arXiv Workflow), [northword and contributors](https://github.com/northword/zotero-format-metadata) (Linter for Zotero), and the [Zotero translators contributors](https://github.com/zotero/translators).

## License

Copyright © 2026 Zhi Lu. [AGPL-3.0-or-later](LICENSE). Code developed with ChatGPT and DeepSeek.
