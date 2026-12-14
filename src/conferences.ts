import type { Metadata, PlanOverrides } from "./model";
import { normalize } from "./matching";
import {
  containerField,
  containerTitle,
  isProceedingsTitle,
  matchConference,
  isConferenceContainer,
  normalizeVenue,
} from "./venues";
import ccfCatalog from "../data/conferences.json";
import supplements from "../data/conference-supplements.json";
import catalogInfo from "../data/conference-catalog.json";

const extensionsById = new Map(
  supplements.extensions.map((entry) => [entry.id, entry]),
);
const catalog = [...ccfCatalog, ...supplements.additions].map((conference) => {
  const extension = extensionsById.get(conference.id);
  return {
    ...conference,
    aliases: [
      ...new Set([...conference.aliases, ...(extension?.aliases ?? [])]),
    ],
  };
});

export type ConferenceRule = {
  id: string;
  name: string;
  aliases: string[];
  itemType: "conferencePaper" | "bookSection" | "journalArticle";
  removeEditors: boolean;
  enabled: boolean;
  excludeAliases: string[];
  publicationTitleOverride: string;
  preserveJournalArticles: boolean;
};

const catalogById = new Map(
  catalog.map((conference) => [conference.id, conference]),
);
const sourcePDFIDs = new Set(ccfCatalog.map((conference) => conference.id));
export const CONFERENCE_SETTINGS_PREF =
  "extensions.zotero.metadata-linter.conferences";
export const DEFAULT_CONFERENCE_RULES = validateConferenceRules(catalog);
export const CONFERENCE_CATALOG_VERSION = `${catalogInfo.id}+${supplements.id}`;
export function conferenceInfo(id: string) {
  const conference = catalogById.get(id);
  return conference
    ? {
        ...conference,
        sourcePDF: sourcePDFIDs.has(id) ? catalogInfo.pdfURL : undefined,
      }
    : undefined;
}
function cloneRules(rules: ConferenceRule[]): ConferenceRule[] {
  return rules.map((rule) => ({
    ...rule,
    aliases: [...rule.aliases],
    excludeAliases: [...rule.excludeAliases],
  }));
}
export type PublicationStyle = "original" | "standard" | "short";
export type ConferenceSettings = {
  publicationStyle?: PublicationStyle;
  catalogVersion?: string;
  removedRuleIDs?: string[];
  rules: ConferenceRule[];
  formatPublication: boolean;
};

export function parseConferenceSettings(stored?: string): ConferenceSettings {
  if (!stored)
    return {
      rules: cloneRules(DEFAULT_CONFERENCE_RULES),
      formatPublication: false,
      publicationStyle: "original",
      catalogVersion: CONFERENCE_CATALOG_VERSION,
      removedRuleIDs: [],
    };
  const settings = JSON.parse(stored);
  if (typeof settings.formatPublication !== "boolean")
    throw new Error("Invalid Publication formatting option");
  const publicationStyle =
    settings.publicationStyle ??
    (settings.formatPublication ? "standard" : "original");
  if (!["original", "standard", "short"].includes(publicationStyle))
    throw new Error("Invalid conference naming style");
  const rules = validateConferenceRules(settings.rules);
  const removedRuleIDs = settings.removedRuleIDs ?? [];
  if (
    !Array.isArray(removedRuleIDs) ||
    removedRuleIDs.some((id) => typeof id !== "string")
  )
    throw new Error("Invalid removed conference IDs");
  // Add new bundled conferences during upgrades, preserving edits and deletions.
  if (settings.catalogVersion !== CONFERENCE_CATALOG_VERSION) {
    for (const rule of rules) {
      const extension = extensionsById.get(rule.id);
      // Refresh untouched bundled aliases; retain explicitly customized aliases.
      if (
        extension &&
        rule.aliases.length === extension.previousAliases.length &&
        rule.aliases.every((alias) => extension.previousAliases.includes(alias))
      ) {
        rule.aliases = [...new Set([...rule.aliases, ...extension.aliases])];
      }
    }
    const existing = new Set(rules.map((rule) => rule.id));
    rules.push(
      ...cloneRules(DEFAULT_CONFERENCE_RULES).filter(
        (rule) => !existing.has(rule.id) && !removedRuleIDs.includes(rule.id),
      ),
    );
  }
  return {
    rules,
    formatPublication: publicationStyle !== "original",
    publicationStyle,
    catalogVersion: CONFERENCE_CATALOG_VERSION,
    removedRuleIDs,
  };
}

export function commonPublicationTitle(id: string): string {
  return catalogById.get(id)?.publicationTitle || "";
}

export function validateConferenceRules(value: unknown): ConferenceRule[] {
  if (!Array.isArray(value)) throw new Error("Conference rules must be a list");
  const ids = new Set<string>();
  return value.map((rule) => {
    if (
      !rule ||
      typeof rule.id !== "string" ||
      !rule.id.trim() ||
      ids.has(rule.id.trim())
    )
      throw new Error("Every conference rule needs a unique ID");
    if (typeof rule.name !== "string" || !rule.name.trim())
      throw new Error("Conference name is required");
    if (
      !Array.isArray(rule.aliases) ||
      !rule.aliases.length ||
      rule.aliases.some(
        (alias: unknown) => typeof alias !== "string" || !normalize(alias),
      )
    )
      throw new Error("Conference aliases must be non-empty names");
    if (
      !["conferencePaper", "bookSection", "journalArticle"].includes(
        rule.itemType,
      ) ||
      typeof rule.removeEditors !== "boolean" ||
      typeof rule.enabled !== "boolean"
    )
      throw new Error("Invalid conference rule options");
    if (
      rule.excludeAliases !== undefined &&
      (!Array.isArray(rule.excludeAliases) ||
        rule.excludeAliases.some(
          (alias: unknown) => typeof alias !== "string" || !normalize(alias),
        ))
    )
      throw new Error("Excluded aliases must be non-empty names");
    if (
      rule.publicationTitleOverride !== undefined &&
      typeof rule.publicationTitleOverride !== "string"
    )
      throw new Error("Invalid Publication name override");
    if (
      rule.preserveJournalArticles !== undefined &&
      typeof rule.preserveJournalArticles !== "boolean"
    )
      throw new Error("Invalid journal preservation option");
    ids.add(rule.id.trim());
    return {
      id: rule.id.trim(),
      name: rule.name.trim(),
      aliases: [
        ...new Set<string>(rule.aliases.map((alias: string) => alias.trim())),
      ],
      itemType: rule.itemType,
      removeEditors: rule.removeEditors,
      enabled: rule.enabled,
      excludeAliases: [...new Set<string>(rule.excludeAliases ?? [])].map(
        (alias) => alias.trim(),
      ),
      publicationTitleOverride: rule.publicationTitleOverride?.trim() ?? "",
      preserveJournalArticles: rule.preserveJournalArticles ?? true,
    };
  });
}

export function normalizeConference(
  metadata: Metadata,
  rules: ConferenceRule[],
  formatPublication: boolean | PublicationStyle = false,
): { metadata: Metadata; rule?: ConferenceRule; overrides?: PlanOverrides } {
  // Match venue fields, never the paper title. An entire proceedings volume is not a paper.
  if (
    !["bookSection", "conferencePaper", "journalArticle"].includes(
      metadata.itemType,
    )
  )
    return { metadata };
  const rule = matchConference(metadata, rules);
  if (!rule) return { metadata };
  // Conference events can publish in genuine journals (PACMPL, PACMMOD, PVLDB, TOG…).
  if (
    metadata.itemType === "journalArticle" &&
    rule.preserveJournalArticles &&
    !isConferenceContainer(metadata, rule)
  )
    return { metadata };
  const normalized: Metadata = { ...metadata, itemType: rule.itemType };
  const fields: Record<string, string> = {};
  const style =
    typeof formatPublication === "boolean"
      ? formatPublication
        ? "standard"
        : "original"
      : formatPublication;
  const commonTitle =
    style !== "original"
      ? rule.publicationTitleOverride ||
        (style === "short"
          ? conferenceInfo(rule.id)?.acronym || commonPublicationTitle(rule.id)
          : commonPublicationTitle(rule.id))
      : "";
  const field = containerField(rule.itemType)!;
  const title = commonTitle || containerTitle(metadata, rule.itemType);
  if (title) fields[field] = title;
  if (rule.itemType === "conferencePaper") delete normalized.bookTitle;
  Object.assign(normalized, fields);
  return {
    metadata: normalized,
    rule,
    overrides: {
      itemType: rule.itemType,
      removeEditors: rule.removeEditors,
      fields,
    },
  };
}

// Keep source/baseline comparison out of the task runner; both local and retrieved repairs use the same rules.
export function normalizeConferenceUpdate(
  metadata: Metadata,
  previous: Metadata,
  rules: ConferenceRule[],
  style: PublicationStyle,
) {
  const result = normalizeConference(metadata, rules, style);
  const existing = normalizeConference(previous, rules, "original");
  const sameConference = Boolean(
    result.rule && result.rule.id === existing.rule?.id,
  );
  // Verified event evidence can repair an unknown subevent without a catalog row.
  const sourceVenue = metadata.conferenceVenue?.title;
  const existingTitle = containerTitle(previous);
  const sourceRepair = Boolean(
    sourceVenue &&
      existingTitle &&
      normalizeVenue(sourceVenue) !== normalizeVenue(existingTitle),
  );
  if (sourceRepair && !result.rule) {
    result.overrides = {
      fields: { proceedingsTitle: sourceVenue! },
    };
  }
  if (
    style === "original" &&
    sameConference &&
    isProceedingsTitle(previous.conferenceName) &&
    result.overrides?.fields &&
    existing.overrides?.fields?.proceedingsTitle
  )
    result.overrides.fields.proceedingsTitle =
      existing.overrides.fields.proceedingsTitle;
  return {
    ...result,
    venuePolicy: {
      preserve: sameConference,
      repair:
        sourceRepair ||
        Boolean(result.rule && existing.rule && !sameConference),
    },
  };
}
