import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import sharp from "sharp";
import { parseLiveRosterUpdate } from "@endfield/data";
import { loadDefaultCatalog } from "@endfield/data/node";

import type {
  EffectModifier,
  FacilityKind,
  ImageAsset,
  LiveRosterUpdateDocument,
  OperatorDefinition,
  OperatorPromotionOverride,
  ProductKind,
  RecipeDefinition,
  SourceRef,
} from "@endfield/domain";

import {
  buildSkportRoster,
  fetchSkportRosterSource,
  SKPORT_WIKI_URL,
  type SkportRefreshContext,
  type SkportRosterSourceData,
} from "./sync-skport-roster";
import { evaluateLiveRosterDeployment } from "./evaluate-live-roster-update";
import {
  fetchOfficialGameVersion,
  resolveCurrentGameVersion,
  type GameVersionInfo,
  type GameVersionPolicy,
  type OfficialGameVersion,
} from "./official-game-version.mjs";

const DEFAULT_SOURCE_BASE_URL = "https://endfieldtools.dev";
const DEFAULT_OUTPUT_PATH = path.resolve("apps", "web", "public", "roster", "latest.json");
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LIVE_SYNC_POLICY_PATH = path.join(REPO_ROOT, "catalogs", "live-sync-policy.json");
const EXCLUDED_CHARACTER_IDS = new Set(["chr_0002_endminm", "chr_0003_endminf", "chr_9000_endmin"]);
const RETRY_ATTEMPTS = 3;
const LIVE_PORTRAIT_WIDTH = 256;
const LIVE_PORTRAIT_WEBP_QUALITY = 84;

export function createLiveCatalogContentHash(content: {
  gameVersion?: string;
  operators: OperatorDefinition[];
  promotionOverrides: OperatorPromotionOverride[];
  recipes: RecipeDefinition[];
  assets: ImageAsset[];
}): string {
  const canonicalContent = {
    gameVersion: content.gameVersion,
    operators: [...content.operators].sort((left, right) => left.id.localeCompare(right.id)),
    promotionOverrides: [...content.promotionOverrides].sort((left, right) => (
      `${left.operatorId}:${left.promotionTier}`.localeCompare(`${right.operatorId}:${right.promotionTier}`)
    )),
    recipes: [...content.recipes].sort((left, right) => left.id.localeCompare(right.id)),
    assets: [...content.assets].sort((left, right) => left.id.localeCompare(right.id)),
  };
  const serialized = JSON.stringify(canonicalContent, (key, value) => {
    if (key === "retrievedOn") {
      return undefined;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).sort(([left], [right]) => left.localeCompare(right)),
      );
    }
    return value;
  });
  return createHash("sha256").update(serialized).digest("hex");
}

async function readCurrentGameVersion(
  official: OfficialGameVersion | undefined,
  previous: LiveRosterUpdateDocument | undefined,
): Promise<GameVersionInfo | undefined> {
  const policy = JSON.parse(await fs.readFile(LIVE_SYNC_POLICY_PATH, "utf8")) as GameVersionPolicy;
  return resolveCurrentGameVersion(official, previous, policy);
}

export function applyLiveGameVersion(
  update: LiveRosterUpdateDocument,
  version: GameVersionInfo | undefined,
): LiveRosterUpdateDocument {
  if (!version) return update;
  return {
    ...update,
    ...version,
    contentHash: createLiveCatalogContentHash({ ...update, gameVersion: version.gameVersion }),
  };
}

const PROFESSION_NAMES: Record<number, string> = {
  0: "Guard",
  2: "Defender",
  4: "Supporter",
  5: "Caster",
  7: "Vanguard",
  8: "Striker",
};

const ROOM_KINDS: Record<number, FacilityKind> = {
  0: "control_nexus",
  1: "manufacturing_cabin",
  2: "growth_chamber",
  5: "reception_room",
};

const PROMOTION_ITEM_IDS: Record<string, string> = {
  item_char_skill_specialize_1: "metadiastima-photoemission-tube",
  item_char_skill_specialize_2: "d96-steel-sample-4",
  item_char_skill_specialize_3: "tachyon-screening-lattice",
  item_char_skill_specialize_4: "quadrant-fitting-fluid",
  item_char_skill_specialize_5: "triphasic-nanoflake",
  item_plant_mushroom_2_1: "bloodcap",
  item_plant_mushroom_2_2: "cosmagaric",
  item_plant_mushroom_2_3: "talos-cap",
};
const BUNDLED_RARE_RESOURCE_ITEM_IDS = new Set([
  "item_plant_mushroom_2_1",
  "item_plant_mushroom_2_2",
  "item_plant_crylplant_2_1",
  "item_plant_crylplant_2_2",
  "item_plant_spcstone_2_1",
  "item_plant_spcstone_2_2",
]);
const RARE_RESOURCE_FAMILIES: Record<string, { productKind: ProductKind; outputAmount: number }> = {
  mushroom: { productKind: "fungal", outputAmount: 1 },
  crylplant: { productKind: "vitrified_plant", outputAmount: 3 },
  spcstone: { productKind: "rare_mineral", outputAmount: 1 },
};

type TranslationTable = Record<string, string>;

interface RemoteCharacterSummary {
  charId: string;
  engName: string;
  rarity: number;
  profession: number;
  slug?: string;
}

interface RemoteParameter {
  valueFloatList?: Array<number | string> | null;
  valueIntList?: number[] | null;
  valueStringList?: string[] | null;
}

interface RemoteFactorySkill {
  desc?: { id?: string | number };
  effectType: number;
  icon: string;
  id: string;
  level: number;
  name?: { id?: string | number };
  parameters: RemoteParameter[];
  roomType: number;
  sortId: number;
}

interface RemoteCharacterDetail extends RemoteCharacterSummary {
  factorySkills?: {
    skills: Record<string, RemoteFactorySkill>;
    skillList: Array<{
      skillId: string;
      skillIndex: number;
    }>;
  };
  talents?: {
    charBreakCostMap?: {
      charBreak70?: {
        requiredItem?: Array<{
          count: number;
          id: string;
        }>;
      };
    };
  };
}

interface RemoteFactoryItem {
  id: string;
  name?: { id?: string | number };
  rarity?: number;
}

interface RemoteFactoryData {
  items?: Record<string, RemoteFactoryItem>;
}

export interface LiveRosterSourceData {
  summaries: RemoteCharacterSummary[];
  details: RemoteCharacterDetail[];
  characterTranslations: TranslationTable;
  factoryTranslations: TranslationTable;
  factoryItems: RemoteFactoryItem[];
  sourceUpdatedAt?: string;
}

export interface LiveRareResourceSourceData {
  characterTranslations: TranslationTable;
  factoryTranslations: TranslationTable;
  factoryItems: RemoteFactoryItem[];
  sourceUpdatedAt?: string;
}

interface LiveRareResourceBuildResult {
  recipes: RecipeDefinition[];
  assets: ImageAsset[];
  warnings: string[];
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function readOutputArgument(argv: string[]): string {
  const outputIndex = argv.indexOf("--output");
  if (outputIndex < 0) {
    return DEFAULT_OUTPUT_PATH;
  }
  const output = argv[outputIndex + 1];
  if (!output) {
    throw new Error("--output requires a file path.");
  }
  return path.resolve(output);
}

function translate(
  id: string | number | undefined,
  characterTranslations: TranslationTable,
  factoryTranslations: TranslationTable,
): string | undefined {
  if (id === undefined) {
    return undefined;
  }
  const value = characterTranslations[String(id)] ?? factoryTranslations[String(id)];
  if (!value || !/[ÃÅÎ]/.test(value)) {
    return value;
  }
  return Buffer.from(value, "latin1").toString("utf8");
}

function getParameterNumber(skill: RemoteFactorySkill, parameterIndex: number): number {
  const parameter = skill.parameters[parameterIndex];
  const raw = parameter?.valueStringList?.[0]
    ?? parameter?.valueFloatList?.[0]
    ?? parameter?.valueIntList?.[0];
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`Factory skill '${skill.id}' has no numeric parameter at index ${parameterIndex}.`);
  }
  return value;
}

function toPercent(value: number): number {
  return Math.round(value * 10_000) / 100;
}

export function mapFactorySkillModifier(skill: RemoteFactorySkill): EffectModifier {
  switch (skill.effectType) {
    case 0:
      return {
        metric: "mood_regen",
        appliesTo: "all",
        value: toPercent(getParameterNumber(skill, 0)),
        unit: "percent",
      };
    case 1:
      return {
        metric: "mood_drop_reduction",
        appliesTo: "all",
        value: toPercent(getParameterNumber(skill, 0)),
        unit: "percent",
      };
    case 3: {
      const target = {
        1: "fungal",
        2: "vitrified_plant",
        3: "rare_mineral",
      }[getParameterNumber(skill, 1)] as EffectModifier["appliesTo"] | undefined;
      if (!target) {
        throw new Error(`Factory skill '${skill.id}' has an unsupported Growth Chamber target.`);
      }
      return {
        metric: "growth_rate",
        appliesTo: target,
        value: toPercent(getParameterNumber(skill, 0)),
        unit: "percent",
      };
    }
    case 4:
      return {
        metric: "clue_collection_efficiency",
        appliesTo: "all",
        value: toPercent(getParameterNumber(skill, 0)),
        unit: "percent",
      };
    case 6: {
      const clueNumber = getParameterNumber(skill, 0);
      if (!Number.isInteger(clueNumber) || clueNumber < 1 || clueNumber > 7) {
        throw new Error(`Factory skill '${skill.id}' has an unsupported clue target.`);
      }
      const strength = getParameterNumber(skill, 1);
      if (strength !== 1 && strength !== 2) {
        throw new Error(`Factory skill '${skill.id}' has an unsupported clue strength.`);
      }
      return {
        metric: "clue_rate_up",
        appliesTo: `clue_${clueNumber}` as EffectModifier["appliesTo"],
        value: strength,
        unit: "tier",
      };
    }
    case 7: {
      const productKind = {
        1: "operator_exp",
        2: "weapon_exp",
      }[getParameterNumber(skill, 1)] as EffectModifier["appliesTo"] | undefined;
      if (!productKind) {
        throw new Error(`Factory skill '${skill.id}' has an unsupported Manufacturing Cabin target.`);
      }
      return {
        metric: "production_efficiency",
        appliesTo: productKind,
        value: toPercent(getParameterNumber(skill, 0)),
        unit: "percent",
      };
    }
    default:
      throw new Error(`Factory skill '${skill.id}' uses unsupported effect type ${skill.effectType}.`);
  }
}

function parseSkillName(translatedName: string): {
  name: string;
  label: "alpha" | "beta" | "gamma";
} {
  const match = translatedName.trim().match(/^(.*?)\s+([αβγ])$/u);
  const [, name, greekLabel] = match ?? [];
  if (!name || !greekLabel) {
    throw new Error(`Could not parse Base Skill name and rank from '${translatedName}'.`);
  }
  const label = ({ α: "alpha", β: "beta", γ: "gamma" } as const)[greekLabel as "α" | "β" | "γ"];
  return { name, label };
}

export function createLiveRosterOperator(
  detail: RemoteCharacterDetail,
  characterTranslations: TranslationTable,
  factoryTranslations: TranslationTable,
  source: SourceRef,
  sourceBaseUrl = DEFAULT_SOURCE_BASE_URL,
): OperatorDefinition {
  const operatorId = slugify(detail.engName);
  const className = PROFESSION_NAMES[detail.profession];
  if (!className) {
    throw new Error(`Operator '${detail.engName}' uses unsupported profession ${detail.profession}.`);
  }
  if (![4, 5, 6].includes(detail.rarity)) {
    throw new Error(`Operator '${detail.engName}' uses unsupported rarity ${detail.rarity}.`);
  }
  const factorySkills = detail.factorySkills;
  if (!factorySkills) {
    throw new Error(`Operator '${detail.engName}' has no factorySkills payload.`);
  }

  const skillIndexById = new Map(factorySkills.skillList.map((entry) => [entry.skillId, entry.skillIndex]));
  const rawSkills = Object.values(factorySkills.skills).sort((left, right) => left.sortId - right.sortId);
  const skillsByIndex = new Map<number, RemoteFactorySkill[]>();
  for (const rawSkill of rawSkills) {
    const skillIndex = skillIndexById.get(rawSkill.id);
    if (skillIndex === undefined) {
      throw new Error(`Factory skill '${rawSkill.id}' has no skillList entry.`);
    }
    const current = skillsByIndex.get(skillIndex) ?? [];
    current.push(rawSkill);
    skillsByIndex.set(skillIndex, current);
  }
  if (skillsByIndex.size !== 2) {
    throw new Error(`Operator '${detail.engName}' must have exactly two Base Skill slots.`);
  }

  const operatorSource: SourceRef = {
    ...source,
    id: `endfieldtools-${operatorId}`,
    label: `EndfieldTools ${detail.engName} character data`,
    url: `${sourceBaseUrl}/characters/${detail.slug ?? operatorId}/`,
    notes: "Automatically normalized from EndfieldTools' extracted character and Dijiang factory-skill data.",
  };

  const baseSkills = [0, 1].map((skillIndex) => {
    const ranks = [...(skillsByIndex.get(skillIndex) ?? [])].sort((left, right) => left.level - right.level);
    if (ranks.length !== 2 || ranks[0]?.level !== 1 || ranks[1]?.level !== 2) {
      throw new Error(`Operator '${detail.engName}' Base Skill slot ${skillIndex + 1} must have levels 1 and 2.`);
    }
    const parsedRanks = ranks.map((rank) => {
      const translatedName = translate(rank.name?.id, characterTranslations, factoryTranslations);
      if (!translatedName) {
        throw new Error(`Factory skill '${rank.id}' has no English name translation.`);
      }
      return { rank, ...parseSkillName(translatedName) };
    });
    const [firstRank, secondRank] = parsedRanks;
    if (!firstRank || !secondRank || firstRank.name !== secondRank.name) {
      throw new Error(`Operator '${detail.engName}' Base Skill slot ${skillIndex + 1} has inconsistent names.`);
    }
    const facilityKind = ROOM_KINDS[firstRank.rank.roomType];
    if (!facilityKind || secondRank.rank.roomType !== firstRank.rank.roomType) {
      throw new Error(`Operator '${detail.engName}' Base Skill '${firstRank.name}' has an unsupported room mapping.`);
    }
    const skillId = slugify(firstRank.name);
    const iconPath = `${sourceBaseUrl}/assets/images/endfield/facskillicon/${firstRank.rank.icon}.png`;
    return {
      id: skillId,
      name: firstRank.name,
      facilityKind,
      icon: {
        id: `skill-${operatorId}-${skillId}-live-icon`,
        kind: "icon" as const,
        path: iconPath,
        attribution: `Factory-skill icon served by EndfieldTools (${iconPath}).`,
      },
      ranks: parsedRanks.map(({ rank, label }) => ({
        rank: rank.level as 1 | 2,
        label,
        modifiers: [mapFactorySkillModifier(rank)],
        materialCosts: [],
        sourceRefs: [operatorSource],
        dataConfidence: "verified" as const,
      })),
      sourceRefs: [operatorSource],
      dataConfidence: "verified" as const,
    };
  });

  const portraitPath = `${sourceBaseUrl}/assets/images/endfield/charremoteicon/icon_${detail.charId}.png`;
  return {
    id: operatorId,
    name: detail.engName,
    rarity: detail.rarity as 4 | 5 | 6,
    className,
    images: [{
      id: `operator-${operatorId}-live-portrait`,
      kind: "portrait",
      path: portraitPath,
      attribution: `Character portrait served by EndfieldTools (${portraitPath}).`,
    }],
    baseSkills,
    sourceRefs: [operatorSource],
    dataConfidence: "verified",
  };
}

export function createPromotionOverride(
  operator: OperatorDefinition,
  detail: RemoteCharacterDetail,
  source: SourceRef,
): OperatorPromotionOverride | undefined {
  const requiredItems = detail.talents?.charBreakCostMap?.charBreak70?.requiredItem;
  if (!requiredItems) {
    return undefined;
  }
  const additionalMaterialCosts = requiredItems
    .filter((item) => PROMOTION_ITEM_IDS[item.id])
    .map((item) => ({
      itemId: PROMOTION_ITEM_IDS[item.id]!,
      quantity: item.count,
    }));
  if (additionalMaterialCosts.length !== 2) {
    throw new Error(`Operator '${operator.name}' has unsupported Elite IV material IDs.`);
  }
  return {
    operatorId: operator.id,
    promotionTier: 4,
    additionalMaterialCosts,
    sourceRefs: operator.sourceRefs.length > 0 ? operator.sourceRefs : [source],
  };
}

export function createLiveRareResource(
  item: RemoteFactoryItem,
  characterTranslations: TranslationTable,
  factoryTranslations: TranslationTable,
  generatedAt: string,
  sourceBaseUrl = DEFAULT_SOURCE_BASE_URL,
): { recipe: RecipeDefinition; asset: ImageAsset } | undefined {
  if (item.rarity !== 5 || BUNDLED_RARE_RESOURCE_ITEM_IDS.has(item.id)) {
    return undefined;
  }
  const match = item.id.match(/^item_plant_(mushroom|crylplant|spcstone)_2_\d+$/);
  const family = match?.[1] ? RARE_RESOURCE_FAMILIES[match[1]] : undefined;
  if (!family) {
    return undefined;
  }
  const name = translate(item.name?.id, characterTranslations, factoryTranslations);
  if (!name) {
    throw new Error(`Rare Growth Chamber item '${item.id}' has no English name translation.`);
  }
  const recipeId = slugify(name);
  const source: SourceRef = {
    id: `endfieldtools-live-resource-${recipeId}`,
    label: `EndfieldTools ${name} item data`,
    url: `${sourceBaseUrl}/localdb/optimized/factory/factory-data.json`,
    retrievedOn: generatedAt.slice(0, 10),
    confidence: "inferred",
    notes: "The item identity and Growth Chamber family come from the extracted game database. Level, duration, and output inherit the bundled verified values for other rarity-5 resources in the same family pending direct in-game verification.",
  };
  const iconPath = `${sourceBaseUrl}/assets/images/endfield/itemicon/${item.id}.png`;
  return {
    recipe: {
      id: recipeId,
      name,
      facilityKind: "growth_chamber",
      productKind: family.productKind,
      roomLevel: 3,
      baseDurationMinutes: 7500,
      outputAmount: family.outputAmount,
      sourceRefs: [source],
      dataConfidence: "provisional",
    },
    asset: {
      id: `material-${recipeId}-icon`,
      kind: "icon",
      path: iconPath,
      attribution: `Item icon served by EndfieldTools (${iconPath}).`,
    },
  };
}

async function fetchWithRetry(url: string): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": "endfield-dijiang-optimizer-roster-sync/0.1",
        },
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`);
      }
      return response;
    } catch (error) {
      lastError = error;
      if (attempt < RETRY_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 500));
      }
    }
  }
  throw new Error(`Failed to fetch '${url}': ${lastError instanceof Error ? lastError.message : String(lastError)}`);
}

async function fetchJson<T>(url: string): Promise<T> {
  return await (await fetchWithRetry(url)).json() as T;
}

export async function fetchLiveRosterSource(sourceBaseUrl = DEFAULT_SOURCE_BASE_URL): Promise<LiveRosterSourceData> {
  const optimizedBaseUrl = `${sourceBaseUrl}/localdb/optimized`;
  const listResponse = await fetchWithRetry(`${optimizedBaseUrl}/characters/characters-list.json`);
  const summariesDocument = await listResponse.json() as Record<string, RemoteCharacterSummary>;
  const summaries = Object.values(summariesDocument).filter(
    (summary) => !EXCLUDED_CHARACTER_IDS.has(summary.charId) && summary.engName !== "Endministrator",
  );
  const [characterTranslations, coreTranslations, factoryTranslations, factoryResponse, details] = await Promise.all([
    fetchJson<TranslationTable>(`${optimizedBaseUrl}/i18n/characters/I18nTextTable_EN.json`),
    fetchJson<TranslationTable>(`${optimizedBaseUrl}/i18n/core/I18nTextTable_EN.json`),
    fetchJson<TranslationTable>(`${optimizedBaseUrl}/i18n/factory/I18nTextTable_EN.json`),
    fetchWithRetry(`${optimizedBaseUrl}/factory/factory-data.json`),
    Promise.all(summaries.map((summary) => (
      fetchJson<RemoteCharacterDetail>(`${optimizedBaseUrl}/characters/details/${summary.charId}.json`)
    ))),
  ]);
  const factoryData = await factoryResponse.json() as RemoteFactoryData;
  const sourceTimestamps = [listResponse, factoryResponse]
    .map((response) => response.headers.get("last-modified"))
    .filter((timestamp): timestamp is string => Boolean(timestamp))
    .map((timestamp) => new Date(timestamp).getTime())
    .filter(Number.isFinite);
  return {
    summaries,
    details,
    characterTranslations,
    factoryTranslations: { ...coreTranslations, ...factoryTranslations },
    factoryItems: Object.values(factoryData.items ?? {}),
    sourceUpdatedAt: sourceTimestamps.length > 0 ? new Date(Math.max(...sourceTimestamps)).toISOString() : undefined,
  };
}

export async function fetchLiveRareResourceSource(
  sourceBaseUrl = DEFAULT_SOURCE_BASE_URL,
): Promise<LiveRareResourceSourceData> {
  const optimizedBaseUrl = `${sourceBaseUrl}/localdb/optimized`;
  const [characterTranslations, coreTranslations, factoryTranslations, factoryResponse] = await Promise.all([
    fetchJson<TranslationTable>(`${optimizedBaseUrl}/i18n/characters/I18nTextTable_EN.json`),
    fetchJson<TranslationTable>(`${optimizedBaseUrl}/i18n/core/I18nTextTable_EN.json`),
    fetchJson<TranslationTable>(`${optimizedBaseUrl}/i18n/factory/I18nTextTable_EN.json`),
    fetchWithRetry(`${optimizedBaseUrl}/factory/factory-data.json`),
  ]);
  const factoryData = await factoryResponse.json() as RemoteFactoryData;
  const lastModified = factoryResponse.headers.get("last-modified");
  const sourceUpdatedAt = lastModified && Number.isFinite(new Date(lastModified).getTime())
    ? new Date(lastModified).toISOString()
    : undefined;
  return {
    characterTranslations,
    factoryTranslations: { ...coreTranslations, ...factoryTranslations },
    factoryItems: Object.values(factoryData.items ?? {}),
    sourceUpdatedAt,
  };
}

export function buildLiveRareResourceSupplement(
  data: LiveRareResourceSourceData,
  generatedAt = new Date().toISOString(),
  sourceBaseUrl = DEFAULT_SOURCE_BASE_URL,
): LiveRareResourceBuildResult {
  const recipes: RecipeDefinition[] = [];
  const assets: ImageAsset[] = [];
  const warnings: string[] = [];
  for (const item of data.factoryItems) {
    try {
      const resource = createLiveRareResource(
        item,
        data.characterTranslations,
        data.factoryTranslations,
        generatedAt,
        sourceBaseUrl,
      );
      if (resource) {
        recipes.push(resource.recipe);
        assets.push(resource.asset);
      }
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { recipes, assets, warnings };
}

export function buildLiveRosterUpdate(
  data: LiveRosterSourceData,
  generatedAt = new Date().toISOString(),
  sourceBaseUrl = DEFAULT_SOURCE_BASE_URL,
): LiveRosterUpdateDocument {
  const retrievedOn = generatedAt.slice(0, 10);
  const source: SourceRef = {
    id: "endfieldtools-live-roster",
    label: "EndfieldTools extracted character database",
    url: `${sourceBaseUrl}/characters/`,
    retrievedOn,
    confidence: "community",
    notes: "Public character, factory-skill, translation, image, and promotion data used by the automatic roster sync.",
  };
  const warnings: string[] = [];
  const operators: OperatorDefinition[] = [];
  const promotionOverrides: OperatorPromotionOverride[] = [];
  const supplement = buildLiveRareResourceSupplement(data, generatedAt, sourceBaseUrl);
  for (const detail of data.details) {
    try {
      const operator = createLiveRosterOperator(
        detail,
        data.characterTranslations,
        data.factoryTranslations,
        source,
        sourceBaseUrl,
      );
      operators.push(operator);
      try {
        const override = createPromotionOverride(operator, detail, source);
        if (override) {
          promotionOverrides.push(override);
        } else {
          warnings.push(`${operator.name}: Elite IV promotion data was unavailable.`);
        }
      } catch (error) {
        warnings.push(error instanceof Error ? error.message : String(error));
      }
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
    }
  }
  warnings.push(...supplement.warnings);
  const { recipes, assets } = supplement;
  return {
    schemaVersion: 1,
    generatedAt,
    sourceUpdatedAt: data.sourceUpdatedAt,
    contentHash: createLiveCatalogContentHash({ operators, promotionOverrides, recipes, assets }),
    source,
    operators,
    promotionOverrides,
    recipes,
    assets,
    warnings,
  };
}

export function buildOfficialPrimaryLiveRosterUpdate(
  officialData: SkportRosterSourceData,
  supplementalData: LiveRareResourceSourceData | undefined,
  generatedAt = new Date().toISOString(),
  sourceBaseUrl = DEFAULT_SOURCE_BASE_URL,
  knownOperatorIds: ReadonlySet<string> = new Set(),
  refresh?: SkportRefreshContext,
): LiveRosterUpdateDocument {
  const supplementalUpdate = supplementalData
    ? buildLiveRareResourceSupplement(supplementalData, generatedAt, sourceBaseUrl)
    : undefined;
  const official = buildSkportRoster(
    officialData,
    generatedAt,
    knownOperatorIds,
    refresh,
  );
  const operators = official.operators;
  const promotionOverrides = official.promotionOverrides;
  const recipes = supplementalUpdate?.recipes ?? [];
  const assets = supplementalUpdate?.assets ?? [];
  const warnings = [
    ...official.warnings,
    ...(refresh ? [] : supplementalUpdate?.warnings ?? []),
  ];
  supplementalUpdate?.warnings.forEach((warning) => refresh?.report(`Deferred recipe update: ${warning}`));
  return {
    schemaVersion: 1,
    generatedAt,
    sourceUpdatedAt: official.sourceUpdatedAt,
    contentHash: createLiveCatalogContentHash({ operators, promotionOverrides, recipes, assets }),
    source: official.source,
    pendingOperators: official.pendingOperators,
    operators,
    promotionOverrides,
    recipes,
    assets,
    warnings,
  };
}

function createEmptyUpdate(error: unknown, generatedAt = new Date().toISOString()): LiveRosterUpdateDocument {
  const operators: OperatorDefinition[] = [];
  const promotionOverrides: OperatorPromotionOverride[] = [];
  const recipes: RecipeDefinition[] = [];
  const assets: ImageAsset[] = [];
  return {
    schemaVersion: 1,
    generatedAt,
    contentHash: createLiveCatalogContentHash({ operators, promotionOverrides, recipes, assets }),
    source: {
      id: "skport-official-live-roster",
      label: "Official SKPORT Endfield Wiki",
      url: SKPORT_WIKI_URL,
      retrievedOn: generatedAt.slice(0, 10),
      confidence: "official",
    },
    operators,
    promotionOverrides,
    recipes,
    assets,
    warnings: [`Roster sync unavailable; the bundled catalog remains active. ${error instanceof Error ? error.message : String(error)}`],
  };
}

export async function optimizeLiveRosterPortraits(
  update: LiveRosterUpdateDocument,
  outputPath: string,
  publishedUrl?: string,
): Promise<LiveRosterUpdateDocument> {
  if (update.operators.length === 0) {
    return update;
  }
  const outputDirectory = path.dirname(outputPath);
  const portraitDirectory = path.join(outputDirectory, "portraits");
  // Content-addressed files can coexist: a failed refresh must not delete the
  // portraits belonging to the previous usable local overlay.
  await fs.mkdir(portraitDirectory, { recursive: true });

  const operators: OperatorDefinition[] = [];
  for (let index = 0; index < update.operators.length; index += 5) {
    operators.push(...await Promise.all(update.operators.slice(index, index + 5).map(async (operator) => {
      const sourcePortrait = operator.images.find((image) => image.kind === "portrait");
      if (publishedUrl && sourcePortrait?.path.startsWith("roster/portraits/")) {
        await restorePublishedPortraits([operator], portraitDirectory, publishedUrl);
        return operator;
      }
      if (!sourcePortrait?.path.startsWith("https://")) {
        throw new Error(`Operator '${operator.name}' has no remote portrait to optimize.`);
      }
      const response = await fetchWithRetry(sourcePortrait.path);
      const sourceBytes = Buffer.from(await response.arrayBuffer());
      const optimizedBytes = await sharp(sourceBytes)
        .rotate()
        .resize({ width: LIVE_PORTRAIT_WIDTH, withoutEnlargement: true })
        .webp({ quality: LIVE_PORTRAIT_WEBP_QUALITY, effort: 4, smartSubsample: true })
        .toBuffer();
      const digest = createHash("sha256").update(optimizedBytes).digest("hex").slice(0, 12);
      const fileName = `${operator.id}-${digest}.webp`;
      await fs.writeFile(path.join(portraitDirectory, fileName), optimizedBytes);
      return {
        ...operator,
        images: operator.images.map((image) => image.kind === "portrait"
          ? { ...image, path: `roster/portraits/${fileName}` }
          : image),
      };
    })));
  }

  return {
    ...update,
    operators,
    contentHash: createLiveCatalogContentHash({
      gameVersion: update.gameVersion,
      operators,
      promotionOverrides: update.promotionOverrides,
      recipes: update.recipes,
      assets: update.assets,
    }),
  };
}

interface PublicationOptions {
  published?: LiveRosterUpdateDocument;
  publishedUrl?: string;
  allowFallback?: boolean;
}

async function restorePublishedPortraits(
  operators: readonly OperatorDefinition[],
  portraitDirectory: string,
  publishedUrl: string,
): Promise<void> {
  const appRoot = new URL("../", publishedUrl);
  await fs.mkdir(portraitDirectory, { recursive: true });
  await Promise.all(operators.map(async (operator) => {
    for (const portrait of operator.images) {
      const match = /^roster\/portraits\/[a-z0-9]+(?:-[a-z0-9]+)*-([a-f0-9]{12})\.webp$/.exec(portrait.path);
      if (!match) {
        throw new Error(`Published operator '${operator.name}' has no restorable optimized portrait.`);
      }
      const response = await fetchWithRetry(new URL(portrait.path, appRoot).href);
      const bytes = Buffer.from(await response.arrayBuffer());
      const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
      if (digest !== match[1]) {
        throw new Error(`Published portrait for '${operator.name}' failed its content hash check.`);
      }
      await fs.writeFile(path.join(portraitDirectory, path.basename(portrait.path)), bytes);
    }
  }));
}

export function retainPublishedCatalogEntries(
  candidate: LiveRosterUpdateDocument,
  published: LiveRosterUpdateDocument,
  report: (message: string) => void,
): LiveRosterUpdateDocument {
  // Recipe icons use the upstream item ID in their path, which survives an English rename.
  const recipeRenames = new Map<string, string>();
  const publishedRecipeAssetIds = new Map(published.assets.map((asset) => [asset.path, asset.id]));
  const publishedRecipeIds = new Set(published.recipes.map(({ id }) => id));
  for (const recipe of candidate.recipes) {
    const asset = candidate.assets.find(({ id }) => id === `material-${recipe.id}-icon`);
    const previousId = asset && publishedRecipeAssetIds.get(asset.path)?.match(/^material-(.+)-icon$/)?.[1];
    if (previousId && previousId !== recipe.id && publishedRecipeIds.has(previousId)) {
      recipeRenames.set(recipe.id, previousId);
      report(`Preserved recipe ID '${previousId}' after upstream rename to '${recipe.name}'.`);
    }
  }
  const recipes = candidate.recipes.map((recipe) => ({ ...recipe, id: recipeRenames.get(recipe.id) ?? recipe.id }));
  const renamedAssetIds = new Map(Array.from(recipeRenames, ([from, to]) => [`material-${from}-icon`, `material-${to}-icon`]));
  const assets = candidate.assets.map((asset) => ({ ...asset, id: renamedAssetIds.get(asset.id) ?? asset.id }));
  const operatorIds = new Set(candidate.operators.map(({ id }) => id));
  const retainedOperators = published.operators.filter(({ id }) => !operatorIds.has(id));
  const retainedOperatorIds = new Set(retainedOperators.map(({ id }) => id));
  const recipeIds = new Set(recipes.map(({ id }) => id));
  const retainedRecipes = published.recipes.filter(({ id }) => !recipeIds.has(id));
  const assetIds = new Set(assets.map(({ id }) => id));
  const retainedAssets = published.assets.filter(({ id }) =>
    !assetIds.has(id) && retainedRecipes.some((recipe) => id === `material-${recipe.id}-icon`));
  const publishedIds = new Set(published.operators.map(({ id }) => id));
  for (const entry of [...retainedOperators, ...retainedRecipes]) report(`Retained published entry: ${entry.name}`);
  for (const entry of candidate.operators) {
    if (!publishedIds.has(entry.id)) report(`Added operator: ${entry.name}`);
  }
  for (const entry of recipes) {
    if (!publishedRecipeIds.has(entry.id)) report(`Added recipe: ${entry.name}`);
  }
  const next = {
    ...candidate,
    operators: [...candidate.operators, ...retainedOperators],
    promotionOverrides: [
      ...candidate.promotionOverrides,
      ...published.promotionOverrides.filter(({ operatorId }) => retainedOperatorIds.has(operatorId)),
    ],
    recipes: [...recipes, ...retainedRecipes],
    assets: [...assets, ...retainedAssets],
    pendingOperators: candidate.pendingOperators?.filter(({ id }) => !retainedOperatorIds.has(id)),
  };
  return { ...next, contentHash: createLiveCatalogContentHash(next) };
}

export async function finalizeLiveRosterUpdate(
  candidate: LiveRosterUpdateDocument,
  outputPath: string,
  options: PublicationOptions = {},
): Promise<LiveRosterUpdateDocument> {
  try {
    parseLiveRosterUpdate(candidate);
    if (options.published) {
      // Check safety before downloading any images, on push builds as well as schedules.
      evaluateLiveRosterDeployment(candidate, options.published);
    } else if (options.publishedUrl && candidate.warnings.length > 0) {
      throw new Error(`Cannot publish an initial catalog with warnings: ${candidate.warnings.join(" | ")}`);
    }
    return parseLiveRosterUpdate(await optimizeLiveRosterPortraits(candidate, outputPath, options.publishedUrl));
  } catch (error) {
    const { published, publishedUrl, allowFallback } = options;
    if (!allowFallback || !published || !publishedUrl) {
      throw error;
    }
    // Never relabel an already unhealthy document as a valid fallback.
    evaluateLiveRosterDeployment(published, published);
    console.warn(`Roster refresh rejected; retaining the published catalog: ${error instanceof Error ? error.message : String(error)}`);
    const portraitDirectory = path.join(path.dirname(outputPath), "portraits");
    await restorePublishedPortraits(published.operators, portraitDirectory, publishedUrl);
    // Keep the original dates and content hash: no successful sync took place.
    return published;
  }
}

async function readPreviousUpdate(outputPath: string, publishedUrl?: string): Promise<LiveRosterUpdateDocument | undefined> {
  if (publishedUrl) {
    const url = new URL(publishedUrl);
    url.searchParams.set("checked", String(Date.now()));
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    if (response.status === 404) {
      return undefined; // First deployment only; other failures must not erase the baseline.
    }
    if (!response.ok) {
      throw new Error(`Cannot read the published catalog baseline: HTTP ${response.status}.`);
    }
    return parseLiveRosterUpdate(await response.json());
  }
  try {
    return parseLiveRosterUpdate(JSON.parse(await fs.readFile(outputPath, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`Cannot use the local catalog as a baseline: ${error instanceof Error ? error.message : String(error)}`);
    }
    return undefined;
  }
}

async function main(): Promise<void> {
  const outputPath = readOutputArgument(process.argv.slice(2));
  const baselinePath = process.env.SYNC_LIVE_ROSTER_PIN_BASELINE === "1" ? `${outputPath}.baseline` : undefined;
  if (process.env.SYNC_LIVE_ROSTER_REUSE_EXISTING === "1") {
    const existing = parseLiveRosterUpdate(JSON.parse(await fs.readFile(outputPath, "utf8")));
    if (existing.warnings.length > 0) {
      throw new Error(`Cannot reuse live catalog with warnings at '${outputPath}'.`);
    }
    // A scheduled artifact may have waited in the Pages queue while another
    // deployment added operators. Recheck the current baseline before reusing it.
    if (process.env.PUBLISHED_CATALOG_URL) {
      const published = await readPreviousUpdate(outputPath, process.env.PUBLISHED_CATALOG_URL);
      if (baselinePath && (await fs.readFile(baselinePath, "utf8")).trim() !== (published?.contentHash ?? "none")) {
        throw new Error("Published catalog changed while this refresh was queued. Generate a fresh candidate.");
      }
      if (published) evaluateLiveRosterDeployment(existing, published);
    }
    for (const operator of existing.operators) {
      const portraitPath = operator?.images?.find((image) => image.kind === "portrait")?.path;
      if (typeof portraitPath !== "string" || !portraitPath.startsWith("roster/portraits/")) {
        throw new Error(`Cannot reuse live catalog with an unoptimized portrait for '${operator?.name ?? "unknown"}'.`);
      }
      const portraitFile = path.join(path.dirname(outputPath), "portraits", path.basename(portraitPath));
      await fs.access(portraitFile);
    }
    console.log(
      `reused validated live catalog -> ${path.relative(process.cwd(), outputPath)} (${existing.operators.length} operators)`,
    );
    if (baselinePath) await fs.unlink(baselinePath);
    return;
  }
  const disabled = process.env.SYNC_LIVE_ROSTER_DISABLE === "1";
  const publishedUrl = disabled ? undefined : process.env.PUBLISHED_CATALOG_URL;
  const previous = disabled ? undefined : await readPreviousUpdate(outputPath, publishedUrl);
  const diagnostics: string[] = [];
  const report = (message: string) => diagnostics.push(message);
  const published = previous && publishedUrl ? previous : undefined;
  const gameVersionPromise = disabled ? Promise.resolve(undefined) : fetchOfficialGameVersion();
  const bundled = await loadDefaultCatalog();
  const knownOperatorIds = new Set([
    ...bundled.operators.map((operator) => operator.id),
    ...(previous?.operators.map((operator) => operator.id) ?? []),
  ]);
  let update: LiveRosterUpdateDocument;
  if (disabled) {
    update = createEmptyUpdate(new Error("Network sync was disabled by SYNC_LIVE_ROSTER_DISABLE=1."));
  } else {
    const [officialResult, supplementalResult] = await Promise.allSettled([
      fetchSkportRosterSource(),
      fetchLiveRareResourceSource(),
    ]);
    if (officialResult.status === "fulfilled") {
      update = buildOfficialPrimaryLiveRosterUpdate(
        officialResult.value,
        supplementalResult.status === "fulfilled" ? supplementalResult.value : undefined,
        undefined,
        undefined,
        knownOperatorIds,
        published ? { previousOperators: published.operators, report } : undefined,
      );
      if (supplementalResult.status === "rejected") {
        const reason = supplementalResult.reason instanceof Error
          ? supplementalResult.reason.message
          : String(supplementalResult.reason);
        const message = `Supplemental rare Growth Chamber recipe data was unavailable. ${reason}`;
        if (published) report(message);
        else update.warnings.push(message);
      }
    } else {
      const officialReason = officialResult.reason instanceof Error
        ? officialResult.reason.message
        : String(officialResult.reason);
      if (published) {
        report(`Retaining published operators: official SKPORT source unavailable. ${officialReason}`);
        const supplemental = supplementalResult.status === "fulfilled"
          ? buildLiveRareResourceSupplement(supplementalResult.value)
          : undefined;
        supplemental?.warnings.forEach((warning) => report(`Deferred recipe update: ${warning}`));
        if (!supplemental) report("Supplemental rare Growth Chamber recipe data was also unavailable.");
        update = {
          ...published,
          generatedAt: new Date().toISOString(),
          operators: [],
          promotionOverrides: [],
          recipes: supplemental?.recipes ?? [],
          assets: supplemental?.assets ?? [],
          warnings: [],
        };
      } else {
        try {
          update = buildLiveRosterUpdate(await fetchLiveRosterSource());
          update.warnings.push(`Official SKPORT primary source was unavailable; using the community fallback. ${officialReason}`);
        } catch (fallbackError) {
          const fallbackReason = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
          update = createEmptyUpdate(
            new Error(`Official source failed: ${officialReason} Community fallback failed: ${fallbackReason}`),
          );
        }
      }
    }
  }
  if (published) update = retainPublishedCatalogEntries(update, published, report);
  if (!disabled) {
    const included = new Set(update.operators.map((operator) => operator.id));
    const missing = [...knownOperatorIds].filter((id) => !included.has(id));
    if (missing.length > 0) {
      update.warnings.push(`Previously available operators are missing from the candidate: ${missing.join(", ")}.`);
    }
  }
  const gameVersion = await readCurrentGameVersion(await gameVersionPromise, previous);
  update = applyLiveGameVersion(update, gameVersion);
  if (gameVersion) console.log(`catalog game version: ${gameVersion.gameVersion}`);
  update = await finalizeLiveRosterUpdate(update, outputPath, {
    published: previous,
    publishedUrl,
    allowFallback: process.env.SYNC_LIVE_ROSTER_FALLBACK_TO_PUBLISHED === "1",
  });
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, `${JSON.stringify(update, null, 2)}\n`, "utf8");
  if (baselinePath) await fs.writeFile(baselinePath, published?.contentHash ?? "none", "utf8");
  console.log(
    `synced live catalog -> ${path.relative(process.cwd(), outputPath)} (${update.operators.length} operators, ${update.recipes.length} rare Growth Chamber recipes, ${update.warnings.length} warnings)`,
  );
  update.warnings.forEach((warning) => console.warn(`roster sync warning: ${warning}`));
  update.pendingOperators?.forEach((operator) => console.log(`roster sync pending: ${operator.reason}`));
  diagnostics.forEach((message) => console.log(`roster sync: ${message}`));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const entries = [...diagnostics, ...(update.pendingOperators ?? []).map(({ reason }) => `Deferred operator: ${reason}`)];
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY, [
      "### Catalog refresh",
      "",
      `Generated ${update.operators.length} operators and ${update.recipes.length} recipes.`,
      ...entries.map((entry) => `- ${entry.replace(/\s+/g, " ").replace(/[<>&]/g, "")}`),
      "",
    ].join("\n"), "utf8");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
