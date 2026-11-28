import { useDeferredValue, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FocusEvent, type ReactNode } from "react";

import type {
  DemandProfilePreset,
  GameCatalog,
  LiveRosterUpdateDocument,
  MaterialCost,
  OptimizationResult,
  OptimizationScenario,
  ProductKind,
  SkillRank,
  UpgradeRecommendationResult,
  ValidationIssue,
} from "@endfield/domain";

import {
  CURRENT_CATALOG_BUNDLE_ID,
  DEMAND_PROFILE_PRESETS,
  MAX_OPERATOR_LEVEL,
  applySkportRosterImport,
  clampOperatorLevel,
  clampDemandWeight,
  createStarterScenario,
  createDefaultDemandProfile,
  fetchGameCatalog,
  fetchLiveRosterUpdate,
  getFacilityLevelCapForControlNexus,
  getGrowthSlotCap,
  getRoomSlotCap,
  getUnlockedFacilityRoomCount,
  formatShiftTime,
  hydrateScenarioForCatalog,
  mergeLiveRosterUpdate,
  migrateScenario,
  parseSkportRosterImportText,
  validateScenarioAgainstCatalog,
} from "@endfield/data";
import type { SkportRosterImportPreview } from "@endfield/data";
import {
  MAX_OPTIMIZATION_EFFORT,
  getScenarioSearchConfig,
  formatScorePoints,
  formatProjectedOutputChange,
  normalizeScenario,
} from "@endfield/optimizer";

import { createOptimizerWorker } from "./optimizer.worker.client";
import { SKPORT_CAPTURE_BOOKMARKLET } from "./skport-capture-bookmarklet";
import { ShiftRotationControls } from "./ShiftRotationControls";
import { HardAssignmentWorkTimeControls } from "./HardAssignmentWorkTimeControls";
import type { OptimizerWorkerResponse } from "./optimizer-worker-types";
import type {
  OptimizationProgressSnapshot,
  UpgradeRecommendationProgressSnapshot,
} from "@endfield/optimizer";

const DRAFT_KEY = "endfield-dijiang-optimizer:draft";
const CATALOG_SYNC_SEEN_KEY = "endfield-dijiang-optimizer:catalog-sync-seen";
const MAX_IMPORT_FILE_BYTES = 1_000_000;
const MAX_SKPORT_IMPORT_FILE_BYTES = 50_000_000;
const DEMAND_WEIGHT_ORDER: ProductKind[] = [
  "operator_exp",
  "weapon_exp",
  "fungal",
  "vitrified_plant",
  "rare_mineral",
];
const APP_BASE_PATH = import.meta.env.BASE_URL;
const LIVE_ROSTER_REFRESH_INTERVAL_MS = 60 * 60 * 1000;
const TOOLTIP_VIEWPORT_MARGIN_PX = 12;
const TOOLTIP_TRIGGER_GAP_PX = 8;

interface SeenCatalogSyncState {
  schemaVersion: 1;
  contentHash: string;
  operatorIds: string[];
  recipeIds: string[];
}

function resolveAppPath(pathname: string): string {
  return `${APP_BASE_PATH}${pathname.replace(/^\/+/, "")}`;
}

function formatLocalIsoDate(timestamp: string): string {
  const date = new Date(timestamp);
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}

interface CatalogLoadResult {
  catalog: GameCatalog;
  rosterUpdate: LiveRosterUpdateDocument | null;
}

async function loadCatalogWithLiveRoster(): Promise<CatalogLoadResult> {
  const rosterUpdatePromise = fetchLiveRosterUpdate(
    `${resolveAppPath("roster/latest.json")}?checked=${Date.now()}`,
  ).catch(() => null);
  const bundledCatalog = await fetchGameCatalog(resolveAppPath(`catalogs/${CURRENT_CATALOG_BUNDLE_ID}`));
  const rosterUpdate = await rosterUpdatePromise;
  if (!rosterUpdate || (rosterUpdate.operators.length === 0 && rosterUpdate.recipes.length === 0)) {
    return { catalog: bundledCatalog, rosterUpdate };
  }
  const merged = mergeLiveRosterUpdate(bundledCatalog, rosterUpdate);
  return {
    catalog: merged.catalog,
    rosterUpdate,
  };
}

function describeCatalogSync(
  catalog: GameCatalog,
  rosterUpdate: LiveRosterUpdateDocument,
  knownDraftOperatorIds: string[] = [],
): string[] {
  const storedValue = localStorage.getItem(CATALOG_SYNC_SEEN_KEY);
  let previousState: SeenCatalogSyncState | undefined;
  if (storedValue) {
    try {
      const parsed = JSON.parse(storedValue) as Partial<SeenCatalogSyncState>;
      if (parsed.schemaVersion === 1
        && typeof parsed.contentHash === "string"
        && Array.isArray(parsed.operatorIds)
        && parsed.operatorIds.every((operatorId) => typeof operatorId === "string")
        && Array.isArray(parsed.recipeIds)
        && parsed.recipeIds.every((recipeId) => typeof recipeId === "string")) {
        previousState = parsed as SeenCatalogSyncState;
      }
    } catch {
      // Older releases stored only a bare content hash. It is migrated below.
    }
  }
  const nextState: SeenCatalogSyncState = {
    schemaVersion: 1,
    contentHash: rosterUpdate.contentHash,
    operatorIds: rosterUpdate.operators.map((operator) => operator.id),
    recipeIds: rosterUpdate.recipes.map((recipe) => recipe.id),
  };
  if (!storedValue) {
    localStorage.setItem(CATALOG_SYNC_SEEN_KEY, JSON.stringify(nextState));
    return [];
  }
  if (previousState?.contentHash === rosterUpdate.contentHash || storedValue === rosterUpdate.contentHash) {
    localStorage.setItem(CATALOG_SYNC_SEEN_KEY, JSON.stringify(nextState));
    return [];
  }

  const priorOperatorIds = new Set(previousState?.operatorIds ?? knownDraftOperatorIds);
  const priorRecipeIds = new Set(previousState?.recipeIds ?? []);
  const addedOperatorIds = nextState.operatorIds.filter((operatorId) => !priorOperatorIds.has(operatorId));
  const addedRecipeIds = previousState
    ? nextState.recipeIds.filter((recipeId) => !priorRecipeIds.has(recipeId))
    : [];
  const messages: string[] = [];
  if (addedOperatorIds.length > 0) {
    const names = addedOperatorIds.map((operatorId) => (
      catalog.operators.find((operator) => operator.id === operatorId)?.name ?? operatorId
    ));
    messages.push(`Catalog sync added ${names.length} operator${names.length === 1 ? "" : "s"}: ${names.join(", ")}.`);
  }
  if (addedRecipeIds.length > 0) {
    const names = addedRecipeIds.map((recipeId) => (
      catalog.recipes.find((recipe) => recipe.id === recipeId)?.name ?? recipeId
    ));
    messages.push(`Catalog sync added ${names.length} Growth Chamber resource${names.length === 1 ? "" : "s"}: ${names.join(", ")}.`);
  }
  if (messages.length === 0 && previousState) {
    messages.push("Catalog sync applied updated operator or resource data.");
  }
  localStorage.setItem(CATALOG_SYNC_SEEN_KEY, JSON.stringify(nextState));
  return messages;
}

function readDraftOperatorIds(value: unknown): string[] {
  if (!value || typeof value !== "object" || !("roster" in value) || !Array.isArray(value.roster)) {
    return [];
  }
  return value.roster
    .map((entry) => entry && typeof entry === "object" && "operatorId" in entry ? entry.operatorId : undefined)
    .filter((operatorId): operatorId is string => typeof operatorId === "string");
}

function isLikelyJsonFile(file: File): boolean {
  return file.type === "application/json"
    || file.type === "text/json"
    || /\.json$/i.test(file.name);
}

function isLikelySkportImportFile(file: File): boolean {
  return isLikelyJsonFile(file) || /\.har$/i.test(file.name);
}

function getFacilityMaxLevel(catalog: GameCatalog, facilityKind: GameCatalog["facilities"][number]["kind"]): number {
  return catalog.facilities
    .find((facility) => facility.kind === facilityKind)
    ?.levels.reduce((maxLevel, level) => Math.max(maxLevel, level.level), 0) ?? 0;
}

type AppTab = "roster" | "planner" | "results";
type RosterSortMode = "default" | "alphabetical" | "level" | "skill";
type RosterOwnedFilter = "all" | "owned" | "unowned";
type RosterFacilityFilter = "all" | GameCatalog["operators"][number]["baseSkills"][number]["facilityKind"];

interface OptimizationRunState {
  runId: number;
  startedAt: number;
  completedAt?: number;
  progress: OptimizationProgressSnapshot;
}

interface RecommendationRunState {
  runId: number;
  startedAt: number;
  completedAt?: number;
  progress: UpgradeRecommendationProgressSnapshot;
}

interface PendingRunConfirmation {
  kind: "optimization" | "recommendations";
  issues: ValidationIssue[];
}

interface ValidationIssueTarget {
  elementId: string;
  tab: AppTab;
}

type HardAssignment = OptimizationScenario["facilities"]["hardAssignments"][number];
type RosterEntry = OptimizationScenario["roster"][number];
type TooltipHorizontalAlign = "start" | "end";

function getRoomControlTargetId(roomId: string, control: "enabled" | "level" | "recipe"): string {
  return `validation-target-${roomId}-${control}`;
}

function getGrowthSlotTargetId(roomId: string, slotIndex: number): string {
  return `validation-target-${roomId}-growth-slot-${slotIndex}`;
}

function getGrowthSlotsGroupTargetId(roomId: string): string {
  return `validation-target-${roomId}-growth-slots`;
}

function getHardAssignmentTargetId(operatorId: string): string {
  return `validation-target-hard-assignment-${operatorId}`;
}

function getValidationIssueTarget(issue: ValidationIssue): ValidationIssueTarget | null {
  const shiftMatch = issue.path.match(/^options\.shiftRotation\.schedules\.(.+)$/);
  if (shiftMatch) return { elementId: `validation-target-shift-${shiftMatch[1]}`, tab: "planner" };
  if (issue.path === "facilities.receptionRoom.enabled") {
    return { elementId: getRoomControlTargetId("reception-1", "enabled"), tab: "planner" };
  }
  if (issue.path === "facilities.receptionRoom.level") {
    return { elementId: getRoomControlTargetId("reception-1", "level"), tab: "planner" };
  }

  const manufacturingMatch = issue.path.match(/^facilities\.manufacturingCabins\.([^.]+)\.(enabled|level|fixedRecipeId)$/);
  if (manufacturingMatch) {
    const [, roomId, field] = manufacturingMatch;
    return {
      elementId: getRoomControlTargetId(roomId!, field === "fixedRecipeId" ? "recipe" : field as "enabled" | "level"),
      tab: "planner",
    };
  }

  const growthFieldMatch = issue.path.match(/^facilities\.growthChambers\.([^.]+)\.(enabled|level)$/);
  if (growthFieldMatch) {
    const [, roomId, field] = growthFieldMatch;
    return {
      elementId: getRoomControlTargetId(roomId!, field as "enabled" | "level"),
      tab: "planner",
    };
  }

  const growthRecipesMatch = issue.path.match(/^facilities\.growthChambers\.([^.]+)\.fixedRecipeIds(?:\.(\d+))?$/);
  if (growthRecipesMatch) {
    const [, roomId, slotIndex] = growthRecipesMatch;
    return {
      elementId: slotIndex != null ? getGrowthSlotTargetId(roomId!, Number(slotIndex)) : getGrowthSlotsGroupTargetId(roomId!),
      tab: "planner",
    };
  }

  const hardAssignmentMatch = issue.path.match(/^facilities\.hardAssignments\.([^.]+)$/);
  if (hardAssignmentMatch) {
    return {
      elementId: getHardAssignmentTargetId(hardAssignmentMatch[1]!),
      tab: "planner",
    };
  }

  return null;
}

function sanitizeScenarioForPersistence(scenario: OptimizationScenario): OptimizationScenario {
  return {
    ...scenario,
    facilities: {
      ...scenario.facilities,
      hardAssignments: scenario.facilities.hardAssignments.map((assignment) => ({
        operatorId: assignment.operatorId,
        roomId: assignment.roomId,
        ...(assignment.shift ? { shift: assignment.shift } : {}),
        ...(assignment.workTimeGoal ? { workTimeGoal: { ...assignment.workTimeGoal } } : {}),
      })),
    },
  };
}

function saveScenarioDraft(scenario: OptimizationScenario): void {
  localStorage.setItem(DRAFT_KEY, JSON.stringify(sanitizeScenarioForPersistence(scenario)));
}

function replaceRosterEntry(
  scenario: OptimizationScenario,
  operatorId: string,
  updater: (entry: OptimizationScenario["roster"][number]) => OptimizationScenario["roster"][number],
) {
  return { ...scenario, roster: scenario.roster.map((entry) => (entry.operatorId === operatorId ? updater(entry) : entry)) };
}

function formatLabel(value: string): string {
  return value.split(/[_-]/).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

function getViewportTooltipStyle(
  triggerRect: DOMRect,
  panelRect: DOMRect,
  horizontalAlign: TooltipHorizontalAlign,
): CSSProperties {
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;
  const roomAbove = triggerRect.top - TOOLTIP_TRIGGER_GAP_PX - TOOLTIP_VIEWPORT_MARGIN_PX;
  const roomBelow = viewportHeight - triggerRect.bottom - TOOLTIP_TRIGGER_GAP_PX - TOOLTIP_VIEWPORT_MARGIN_PX;
  const placeBelow = panelRect.height > roomAbove && roomBelow >= roomAbove;
  const unclampedLeft = horizontalAlign === "end"
    ? triggerRect.right - panelRect.width
    : triggerRect.left;
  const maxLeft = Math.max(TOOLTIP_VIEWPORT_MARGIN_PX, viewportWidth - TOOLTIP_VIEWPORT_MARGIN_PX - panelRect.width);
  const left = Math.max(TOOLTIP_VIEWPORT_MARGIN_PX, Math.min(unclampedLeft, maxLeft));
  const unclampedTop = placeBelow
    ? triggerRect.bottom + TOOLTIP_TRIGGER_GAP_PX
    : triggerRect.top - TOOLTIP_TRIGGER_GAP_PX - panelRect.height;
  const maxTop = Math.max(TOOLTIP_VIEWPORT_MARGIN_PX, viewportHeight - TOOLTIP_VIEWPORT_MARGIN_PX - panelRect.height);
  const top = Math.max(TOOLTIP_VIEWPORT_MARGIN_PX, Math.min(unclampedTop, maxTop));

  return {
    left: `${left}px`,
    top: `${top}px`,
    maxWidth: `min(18rem, ${Math.max(180, viewportWidth - (TOOLTIP_VIEWPORT_MARGIN_PX * 2))}px)`,
  };
}

function formatItemLabel(itemId: string): string {
  if (itemId === "t-creds") {
    return "T-Creds";
  }

  return itemId.split(/[_-]/).map((part) => {
    if (part === "insp") {
      return "INSP";
    }
    if (/^[a-z]\d+$/.test(part) || /^\d+$/.test(part) || /^[a-z]*\d+[a-z]*$/.test(part)) {
      return part.toUpperCase();
    }
    return part.charAt(0).toUpperCase() + part.slice(1);
  }).join(" ");
}

function getRecommendationExtraNotes(
  recommendation: UpgradeRecommendationResult["recommendations"][number],
  operatorName?: string,
): string[] {
  return recommendation.notes.filter((note) => {
    if (note === recommendation.action.unlockHint) {
      return false;
    }
    if (operatorName && note === `Operator: ${operatorName}`) {
      return false;
    }
    if (note.startsWith("Requires ")) {
      return false;
    }
    if (note.startsWith("Leveling materials:") || note.startsWith("Upper-bound leveling materials:")) {
      return false;
    }
    if ((note.includes("Operator EXP and") || note.includes("upper-bound Operator EXP and")) && note.endsWith("for leveling.")) {
      return false;
    }
    if (note.startsWith("Includes promotion materials:")) {
      return false;
    }
    if (note.startsWith("Includes Base Skill node materials:")) {
      return false;
    }
    return true;
  });
}

function formatDurationMinutes(value: number | undefined): string {
  return value == null ? "Duration not recorded" : `${(value / 60).toFixed(1)}h`;
}

function formatEstimatedDays(value: number | undefined): string {
  return value == null ? "N/A" : `${value.toFixed(1)}d`;
}

function getInitials(name: string): string {
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]?.toUpperCase() ?? "").join("");
}

function compareOperatorsByDefaultOrder(
  left: GameCatalog["operators"][number],
  right: GameCatalog["operators"][number],
): number {
  if (left.rarity !== right.rarity) {
    return right.rarity - left.rarity;
  }

  return left.name.localeCompare(right.name);
}

const FACILITY_SORT_ORDER: Array<GameCatalog["operators"][number]["baseSkills"][number]["facilityKind"] | "none"> = [
  "control_nexus",
  "reception_room",
  "manufacturing_cabin",
  "growth_chamber",
  "none",
];

function getFacilitySortValue(
  facilityKind: GameCatalog["operators"][number]["baseSkills"][number]["facilityKind"] | undefined,
): number {
  const index = FACILITY_SORT_ORDER.indexOf(facilityKind ?? "none");
  return index === -1 ? FACILITY_SORT_ORDER.length : index;
}

function getSkillLabelSortValue(label: string | undefined): number {
  switch (label) {
    case "gamma":
      return 3;
    case "beta":
      return 2;
    case "alpha":
      return 1;
    default:
      return 0;
  }
}

function getSkillStrengthValue(skill: GameCatalog["operators"][number]["baseSkills"][number]): number {
  return skill.ranks.reduce((best, rank) => Math.max(best, getSkillLabelSortValue(rank.label)), 0);
}

function compareSkillRows(
  left: GameCatalog["operators"][number]["baseSkills"][number],
  right: GameCatalog["operators"][number]["baseSkills"][number],
): number {
  const facilityDelta = getFacilitySortValue(left.facilityKind) - getFacilitySortValue(right.facilityKind);
  if (facilityDelta !== 0) {
    return facilityDelta;
  }

  const strengthDelta = getSkillStrengthValue(right) - getSkillStrengthValue(left);
  if (strengthDelta !== 0) {
    return strengthDelta;
  }

  return left.name.localeCompare(right.name);
}

function compareOperatorsBySkillOrder(
  left: GameCatalog["operators"][number],
  right: GameCatalog["operators"][number],
): number {
  const leftSkills = [...left.baseSkills].sort(compareSkillRows);
  const rightSkills = [...right.baseSkills].sort(compareSkillRows);

  const skillCompareLength = Math.max(leftSkills.length, rightSkills.length, 1);
  for (let index = 0; index < skillCompareLength; index += 1) {
    const leftSkill = leftSkills[index];
    const rightSkill = rightSkills[index];
    const facilityDelta = getFacilitySortValue(leftSkill?.facilityKind) - getFacilitySortValue(rightSkill?.facilityKind);
    if (facilityDelta !== 0) {
      return facilityDelta;
    }
  }

  if (leftSkills.length !== rightSkills.length) {
    return rightSkills.length - leftSkills.length;
  }

  for (let index = 0; index < skillCompareLength; index += 1) {
    const leftSkill = leftSkills[index];
    const rightSkill = rightSkills[index];
    const leftStrength = leftSkill ? getSkillStrengthValue(leftSkill) : -1;
    const rightStrength = rightSkill ? getSkillStrengthValue(rightSkill) : -1;
    if (leftStrength !== rightStrength) {
      return rightStrength - leftStrength;
    }
  }

  return compareOperatorsByDefaultOrder(left, right);
}

function getCatalogAssetUrl(catalog: GameCatalog, assetPath: string): string {
  if (/^https?:\/\//.test(assetPath)) {
    return assetPath;
  }
  if (assetPath.startsWith("roster/")) {
    return resolveAppPath(assetPath);
  }

  return resolveAppPath(`catalogs/${catalog.manifest.catalogId}/${assetPath.replace(/^\/+/, "")}`);
}

function getOperatorPortraitUrl(
  catalog: GameCatalog,
  operator: GameCatalog["operators"][number],
): string | undefined {
  const portrait = operator.images.find((image) => image.kind === "portrait");
  return portrait ? getCatalogAssetUrl(catalog, portrait.path) : undefined;
}

function getBaseSkillIconUrl(
  catalog: GameCatalog,
  skill: GameCatalog["operators"][number]["baseSkills"][number],
): string | undefined {
  return skill.icon ? getCatalogAssetUrl(catalog, skill.icon.path) : undefined;
}

function getMaterialIconUrl(
  catalog: GameCatalog,
  itemId: string,
): string | undefined {
  const asset = catalog.assets.find((entry) => entry.id === `material-${itemId}-icon`);
  return asset ? getCatalogAssetUrl(catalog, asset.path) : undefined;
}

function getPromotionTierLabel(promotionTier: 0 | 1 | 2 | 3 | 4): string {
  return promotionTier === 0 ? "Base" : `Elite ${promotionTier}`;
}

function getSkillRankLabel(
  skill: GameCatalog["operators"][number]["baseSkills"][number],
  rank: SkillRank,
): string {
  if (rank === 0) {
    return "Locked";
  }

  return skill.ranks.find((entry) => entry.rank === rank)?.label.toUpperCase() ?? `RANK ${rank}`;
}

function getSkillBadgeLabel(
  skill: GameCatalog["operators"][number]["baseSkills"][number],
  rank: SkillRank,
): string {
  if (rank === 0) {
    return "-";
  }

  const label = skill.ranks.find((entry) => entry.rank === rank)?.label;
  switch (label) {
    case "alpha":
      return "\u03b1";
    case "beta":
      return "\u03b2";
    case "gamma":
      return "\u03b3";
    default:
      return getSkillRankLabel(skill, rank).charAt(0).toLowerCase();
  }
}

function getSkillBadgeTitle(
  skill: GameCatalog["operators"][number]["baseSkills"][number],
  rank: SkillRank,
): string {
  return `${skill.name}: ${getSkillRankLabel(skill, rank)}`;
}

function SkillIconBadge(
  {
    catalog,
    skill,
    rank,
    className,
    showOverlay = true,
    hideWhenLocked = false,
  }: {
    catalog: GameCatalog;
    skill: GameCatalog["operators"][number]["baseSkills"][number];
    rank: SkillRank;
    className?: string;
    showOverlay?: boolean;
    hideWhenLocked?: boolean;
  },
) {
  if (hideWhenLocked && rank === 0) {
    return null;
  }

  const iconUrl = getBaseSkillIconUrl(catalog, skill);
  const [failed, setFailed] = useState(false);

  return (
    <HoverTooltip
      label={getSkillBadgeTitle(skill, rank)}
      className="skillTooltipWrap"
      tooltip={getSkillBadgeTitle(skill, rank)}
    >
      <span
        className={`skillBadge ${rank > 0 ? "unlocked" : "locked"} ${failed || !iconUrl ? "fallback" : "withIcon"} ${showOverlay ? "" : "plain"} ${className ?? ""}`.trim()}
      >
        {iconUrl && !failed && (
          <img
            className="skillBadgeImage"
            src={iconUrl}
            alt={`${skill.name} icon`}
            loading="lazy"
            onError={() => setFailed(true)}
          />
        )}
        {showOverlay && <span className="skillBadgeOverlay">{getSkillBadgeLabel(skill, rank)}</span>}
      </span>
    </HoverTooltip>
  );
}

function HelpPopover(
  {
    label,
    assistiveLabel,
    content,
  }: {
    label: string;
    assistiveLabel: string;
    content: string;
  },
) {
  const [open, setOpen] = useState(false);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties>({ visibility: "hidden" });
  const triggerRef = useRef<HTMLSpanElement>(null);
  const panelRef = useRef<HTMLSpanElement>(null);
  const popoverId = useId();

  const handleBlur = (event: FocusEvent<HTMLSpanElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setOpen(false);
    }
  };

  useLayoutEffect(() => {
    if (!open) {
      return undefined;
    }

    const updatePopoverStyle = () => {
      const triggerRect = triggerRef.current?.getBoundingClientRect();
      const panelRect = panelRef.current?.getBoundingClientRect();
      if (!triggerRect || !panelRect) {
        return;
      }
      setPopoverStyle(getViewportTooltipStyle(triggerRect, panelRect, "end"));
    };

    updatePopoverStyle();
    window.addEventListener("resize", updatePopoverStyle);
    window.addEventListener("scroll", updatePopoverStyle, true);

    return () => {
      window.removeEventListener("resize", updatePopoverStyle);
      window.removeEventListener("scroll", updatePopoverStyle, true);
    };
  }, [content, open]);

  return (
    <span
      ref={triggerRef}
      className="helpPopover"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocusCapture={() => setOpen(true)}
      onBlurCapture={handleBlur}
    >
      <span
        className="helpBadge"
        role="button"
        tabIndex={0}
        aria-label={assistiveLabel}
        aria-expanded={open}
        aria-describedby={open ? popoverId : undefined}
      >
        {label}
      </span>
      {open && (
        <span
          id={popoverId}
          ref={panelRef}
          role="tooltip"
          className="helpPopoverPanel"
          style={popoverStyle}
        >
          {content.split("\n\n").map((paragraph) => (
            <span key={paragraph} className="helpPopoverLine">{paragraph}</span>
          ))}
        </span>
      )}
    </span>
  );
}

function HoverTooltip(
  {
    label,
    className,
    tooltip,
    children,
  }: {
    label: string;
    className?: string;
    tooltip: string;
    children: ReactNode;
  },
) {
  const [open, setOpen] = useState(false);
  const [tooltipStyle, setTooltipStyle] = useState<CSSProperties>({ visibility: "hidden" });
  const triggerRef = useRef<HTMLSpanElement>(null);
  const panelRef = useRef<HTMLSpanElement>(null);
  const tooltipId = useId();

  const handleBlur = (event: FocusEvent<HTMLSpanElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setOpen(false);
    }
  };

  useLayoutEffect(() => {
    if (!open) {
      return undefined;
    }

    const updateTooltipStyle = () => {
      const triggerRect = triggerRef.current?.getBoundingClientRect();
      const panelRect = panelRef.current?.getBoundingClientRect();
      if (!triggerRect || !panelRect) {
        return;
      }
      setTooltipStyle(getViewportTooltipStyle(triggerRect, panelRect, "start"));
    };

    updateTooltipStyle();
    window.addEventListener("resize", updateTooltipStyle);
    window.addEventListener("scroll", updateTooltipStyle, true);

    return () => {
      window.removeEventListener("resize", updateTooltipStyle);
      window.removeEventListener("scroll", updateTooltipStyle, true);
    };
  }, [open, tooltip]);

  return (
    <span
      ref={triggerRef}
      className={`hoverTooltipWrap ${className ?? ""}`.trim()}
      aria-label={label}
      aria-describedby={open ? tooltipId : undefined}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocusCapture={() => setOpen(true)}
      onBlurCapture={handleBlur}
    >
      {children}
      {open && (
        <span
          id={tooltipId}
          ref={panelRef}
          role="tooltip"
          className="hoverTooltipPanel"
          style={tooltipStyle}
        >
          {tooltip}
        </span>
      )}
    </span>
  );
}

function OperatorPortrait(
  {
    catalog,
    operator,
    className,
  }: {
    catalog: GameCatalog;
    operator: GameCatalog["operators"][number];
    className?: string;
  },
) {
  const portraitUrl = getOperatorPortraitUrl(catalog, operator);
  const [failed, setFailed] = useState(false);

  return (
    <div className={`avatar ${className ?? ""}`.trim()} data-rarity={operator.rarity}>
      {portraitUrl && !failed
        ? (
            <img
              className="avatarImage"
              src={portraitUrl}
              alt={`${operator.name} portrait`}
              loading="lazy"
              referrerPolicy={/^https?:\/\//.test(portraitUrl) ? "no-referrer" : undefined}
              onError={() => setFailed(true)}
            />
          )
        : <span>{getInitials(operator.name)}</span>}
    </div>
  );
}

function MaterialIcon(
  {
    catalog,
    itemId,
  }: {
    catalog: GameCatalog;
    itemId: string;
  },
) {
  const iconUrl = getMaterialIconUrl(catalog, itemId);
  const itemLabel = formatItemLabel(itemId);
  const [failed, setFailed] = useState(false);

  return (
    <HoverTooltip
      label={`${itemLabel} material icon`}
      className="materialIconTooltipWrap"
      tooltip={itemLabel}
    >
      <span className={`materialIconBadge ${failed || !iconUrl ? "fallback" : "withIcon"}`}>
        {iconUrl && !failed
          ? (
              <img
                className="materialIconImage"
                src={iconUrl}
                alt={`${itemLabel} icon`}
                loading="lazy"
                onError={() => setFailed(true)}
              />
            )
          : <span className="materialIconFallbackText">{getInitials(itemLabel) || "?"}</span>}
      </span>
    </HoverTooltip>
  );
}

function MaterialCostList(
  {
    catalog,
    costs,
  }: {
    catalog: GameCatalog;
    costs: MaterialCost[];
  },
) {
  if (costs.length === 0) {
    return <p className="materialCostEmpty">No material cost recorded</p>;
  }

  return (
    <ul className="materialCostList">
      {costs.map((cost) => (
        <li className="materialCostItem" key={cost.itemId}>
          <MaterialIcon catalog={catalog} itemId={cost.itemId} />
          <span className="materialCostText">
            <strong className="materialCostQuantity">{cost.quantity}x</strong>
            <span className="materialCostName">{formatItemLabel(cost.itemId)}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function OperatorChip(
  {
    catalog,
    operator,
    fallbackLabel,
    meta,
  }: {
    catalog: GameCatalog;
    operator?: GameCatalog["operators"][number];
    fallbackLabel: string;
    meta?: ReactNode;
  },
) {
  const displayName = operator?.name ?? fallbackLabel;

  return (
    <div className="operatorChip">
      {operator
        ? <OperatorPortrait catalog={catalog} operator={operator} />
        : <div className="avatar"><span>{getInitials(displayName)}</span></div>}
      <div className="operatorChipCopy">
        <strong>{displayName}</strong>
        {meta && <div className="operatorChipMeta">{meta}</div>}
      </div>
    </div>
  );
}

function TiedOptionsPopover({ catalog, operatorIds, slotLabel }: {
  catalog: GameCatalog;
  operatorIds: string[];
  slotLabel: string;
}) {
  const [open, setOpen] = useState(false);
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" });
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const panelId = useId();
  const cancelClose = () => clearTimeout(closeTimer.current);
  const show = () => { cancelClose(); setOpen(true); };
  const hide = () => { cancelClose(); setOpen(false); };

  useEffect(() => () => clearTimeout(closeTimer.current), []);
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      if (triggerRef.current && panelRef.current) {
        setStyle(getViewportTooltipStyle(triggerRef.current.getBoundingClientRect(), panelRef.current.getBoundingClientRect(), "end"));
      }
    };
    const dismiss = (event: PointerEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) setOpen(false);
    };
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    document.addEventListener("pointerdown", dismiss);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
      document.removeEventListener("pointerdown", dismiss);
    };
  }, [open, operatorIds]);

  return (
    <div ref={wrapperRef} className="tiedOptionsPopover"
      onMouseEnter={show}
      onMouseLeave={() => { cancelClose(); closeTimer.current = setTimeout(() => setOpen(false), 150); }}
      onFocusCapture={show}
      onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) hide(); }}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); hide(); } }}
    >
      <button ref={triggerRef} type="button" className="tiedOptionsButton"
        aria-label={`Alternatives for ${slotLabel}`} aria-expanded={open}
        aria-controls={open ? panelId : undefined} aria-describedby={open ? panelId : undefined}
        onClick={show}
      ><span aria-hidden="true">⇄</span></button>
      {open && (
        <div ref={panelRef} id={panelId} role="tooltip" tabIndex={0} className="tiedOptionsPanel" style={style}>
          <strong>Equal-score alternatives</strong>
          <p>Use one alternative at a time; other slots stay fixed.</p>
          <ul>
            {operatorIds.map((id) => {
              const operator = catalog.operators.find((entry) => entry.id === id);
              return <li key={id}><OperatorChip catalog={catalog} operator={operator} fallbackLabel={id}
                meta={`${operator?.rarity ?? "?"} star`} /></li>;
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

function EmptyOperatorChip() {
  return (
    <div className="operatorChip operatorChipPlaceholder">
      <div className="avatar avatarPlaceholder" aria-label="Unstaffed slot">
        <span aria-hidden="true">×</span>
      </div>
      <div className="operatorChipCopy">
        <strong>Unstaffed</strong>
        <div className="operatorChipMeta">Open slot in this plan</div>
      </div>
    </div>
  );
}

function summarizeHydration(
  hydration: ReturnType<typeof hydrateScenarioForCatalog>,
  includeAddedOperators = true,
): string[] {
  if (!hydration.hydrated) {
    return [];
  }
  const messages: string[] = [];
  if (includeAddedOperators && hydration.stats.addedOperators > 0) {
    messages.push(`Expanded the draft with ${hydration.stats.addedOperators} missing operator entr${hydration.stats.addedOperators === 1 ? "y" : "ies"} from the active catalog.`);
  }
  if (hydration.stats.addedBaseSkillStates > 0) {
    messages.push(`Added ${hydration.stats.addedBaseSkillStates} missing Base Skill state${hydration.stats.addedBaseSkillStates === 1 ? "" : "s"} from the active catalog.`);
  }
  if (hydration.stats.preservedUnknownOperators > 0) {
    messages.push(`Preserved ${hydration.stats.preservedUnknownOperators} roster entr${hydration.stats.preservedUnknownOperators === 1 ? "y" : "ies"} that are not in the active catalog.`);
  }
  return messages;
}

function describeSkill(skill: GameCatalog["operators"][number]["baseSkills"][number]): string {
  return skill.ranks.map((rank) => {
    const modifiers = rank.modifiers.map((modifier) => modifier.metric === "clue_rate_up"
      ? `${(modifier.unit === "tier" ? modifier.value === 1 : rank.label === "alpha") ? "Small Clue Rate Up" : "Clue Rate Up"} (${formatLabel(modifier.appliesTo)}; same-type effects do not stack)`
      : `${formatLabel(modifier.metric)} +${modifier.value}% (${formatLabel(modifier.appliesTo)})`);
    return `${rank.label.toUpperCase()}: ${modifiers.join(", ") || "No active modifier"}`;
  }).join(" / ");
}

function getRankLabel(
  skill: GameCatalog["operators"][number]["baseSkills"][number],
  rank: 1 | 2,
): string {
  const label = skill.ranks.find((entry) => entry.rank === rank)?.label;
  if (!label) {
    return `Rank ${rank} (${getSkillBadgeLabel(skill, rank)})`;
  }

  return `${label.charAt(0).toUpperCase()}${label.slice(1)} (${getSkillBadgeLabel(skill, rank)})`;
}

// Old drafts and imports may carry bounded search settings. The web app always
// requests the complete assignment search, including every unlock counterfactual.
function withExactSearch(scenario: OptimizationScenario): OptimizationScenario {
  return { ...scenario, options: {
    ...scenario.options,
    optimizationProfile: "exhaustive",
    optimizationEffort: MAX_OPTIMIZATION_EFFORT,
  } };
}

function getAvailableHardAssignmentOperatorIds(
  ownedOperators: RosterEntry[],
  hardAssignments: HardAssignment[],
  currentIndex: number,
): string[] {
  const selectedElsewhere = new Set(
    hardAssignments
      .filter((_, index) => index !== currentIndex)
      .map((assignment) => assignment.operatorId)
      .filter(Boolean),
  );

  return ownedOperators
    .filter((entry) => !selectedElsewhere.has(entry.operatorId))
    .map((entry) => entry.operatorId);
}

function getNextHardAssignmentOperatorId(
  ownedOperators: RosterEntry[],
  hardAssignments: HardAssignment[],
): string | null {
  const assignedOperatorIds = new Set(hardAssignments.map((assignment) => assignment.operatorId).filter(Boolean));
  return ownedOperators.find((entry) => !assignedOperatorIds.has(entry.operatorId))?.operatorId ?? null;
}

function getAvailableHardAssignmentTarget(
  roomId: string,
  slotCap: number,
  hardAssignments: HardAssignment[],
  rotationEnabled: boolean,
  currentIndex = -1,
  preferredShift: "A" | "B" = "A",
): Pick<HardAssignment, "roomId" | "shift"> | undefined {
  const shifts = rotationEnabled ? [preferredShift, preferredShift === "A" ? "B" : "A"] as const : ["A"] as const;
  for (const shift of shifts) {
    const count = hardAssignments.filter((assignment, index) => index !== currentIndex
      && assignment.roomId === roomId && (assignment.shift ?? "A") === shift).length;
    if (count < slotCap) return { roomId, ...(rotationEnabled ? { shift } : {}) };
  }
  return undefined;
}

function formatElapsedTime(valueMs: number): string {
  const totalSeconds = Math.max(0, Math.floor(valueMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

function getUpgradeRankingModeSummary(mode: "balanced" | "roi" | "fastest"): string {
  switch (mode) {
    case "balanced":
      return "For Recommend unlocks: sort by score gain first, then ROI, then estimated time.";
    case "roi":
      return "For Recommend unlocks: sort by payoff per effort spent.";
    case "fastest":
      return "For Recommend unlocks: sort by shortest estimated unlock time, then impact.";
  }
}

function getDemandProfileSummary(preset: DemandProfilePreset): string {
  switch (preset) {
    case "balanced":
      return "General long-run value across all current output types.";
    case "operator_exp":
      return "Favor Operator EXP rooms and operator-exp recipes.";
    case "weapon_exp":
      return "Favor Weapon EXP rooms and weapon-exp recipes.";
    case "growth":
      return "Favor Growth Chamber outputs across all material families.";
    case "fungal":
      return "Favor operator-promotion fungi such as Pink, Red, Ruby, and Bloodcap.";
    case "vitrified_plant":
      return "Favor vitrified plant recipes and related Growth Chamber value.";
    case "rare_mineral":
      return "Favor rare minerals such as Kalkonyx, Auronyx, Umbronyx, Igneosite, and Wulingstone.";
    case "reception":
      return "Favor Reception Room support value and clue-driven utility.";
    case "custom":
      return "Use the sliders below to define your own objective mix.";
  }
}

function formatWeight(value: number): string {
  return `${value.toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1")}x`;
}

function App() {
  const [catalog, setCatalog] = useState<GameCatalog | null>(null);
  const [rosterUpdate, setRosterUpdate] = useState<LiveRosterUpdateDocument | null>(null);
  const [scenario, setScenario] = useState<OptimizationScenario | null>(null);
  const [result, setResult] = useState<OptimizationResult | null>(null);
  const [recommendations, setRecommendations] = useState<UpgradeRecommendationResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [rosterSort, setRosterSort] = useState<RosterSortMode>("default");
  const [rosterOwnedFilter, setRosterOwnedFilter] = useState<RosterOwnedFilter>("all");
  const [rosterFacilityFilter, setRosterFacilityFilter] = useState<RosterFacilityFilter>("all");
  const [messages, setMessages] = useState<string[]>([]);
  const [pendingRunConfirmation, setPendingRunConfirmation] = useState<PendingRunConfirmation | null>(null);
  const [optimizationRun, setOptimizationRun] = useState<OptimizationRunState | null>(null);
  const [recommendationRun, setRecommendationRun] = useState<RecommendationRunState | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [flashedValidationTargetId, setFlashedValidationTargetId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<AppTab>("roster");
  const [selectedOperatorId, setSelectedOperatorId] = useState<string | null>(null);
  const [skportImportOpen, setSkportImportOpen] = useState(false);
  const [skportImportConsent, setSkportImportConsent] = useState(false);
  const [skportImportPreview, setSkportImportPreview] = useState<SkportRosterImportPreview | null>(null);
  const [skportImportFileName, setSkportImportFileName] = useState<string | null>(null);
  const [skportImportText, setSkportImportText] = useState("");
  const [skportImportError, setSkportImportError] = useState<string | null>(null);
  const [skportBookmarkletCopied, setSkportBookmarkletCopied] = useState(false);
  const skportBookmarkletLinkRef = useRef<HTMLAnchorElement>(null);
  const workerRef = useRef<Worker | null>(null);
  const activeRunIdRef = useRef<number | null>(null);
  const activeRunKindRef = useRef<"optimization" | "recommendations" | null>(null);
  const nextRunIdRef = useRef(1);
  const flashedValidationTargetTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    if (!skportImportOpen) {
      return;
    }
    skportBookmarkletLinkRef.current?.setAttribute("href", SKPORT_CAPTURE_BOOKMARKLET);
  }, [skportImportOpen]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const catalogLoad = await loadCatalogWithLiveRoster();
        const nextCatalog = catalogLoad.catalog;
        if (cancelled) {
          return;
        }
        setRosterUpdate(catalogLoad.rosterUpdate);

        const savedDraft = localStorage.getItem(DRAFT_KEY);
        const savedDraftInput = savedDraft ? JSON.parse(savedDraft) as unknown : undefined;
        const rosterMessages = catalogLoad.rosterUpdate
          ? describeCatalogSync(
              nextCatalog,
              catalogLoad.rosterUpdate,
              readDraftOperatorIds(savedDraftInput),
            )
          : [];

        if (!savedDraft) {
          const starterScenario = createStarterScenario(nextCatalog);
          setCatalog(nextCatalog);
          const loadedScenario = withExactSearch(starterScenario);
          setScenario(loadedScenario);
          saveScenarioDraft(loadedScenario);
          setMessages(rosterMessages);
          return;
        }

        const migration = migrateScenario(savedDraftInput);
        const hydration = hydrateScenarioForCatalog(nextCatalog, migration.scenario);
        setCatalog(nextCatalog);
        const loadedScenario = withExactSearch(hydration.scenario);
        setScenario(loadedScenario);
        saveScenarioDraft(loadedScenario);
        setMessages([
          ...rosterMessages,
          ...(migration.migrated ? [`Loaded local draft and migrated it from format ${migration.fromFormatVersion} to ${migration.toFormatVersion}.`] : []),
          ...(migration.changes.some((change) => change.path.startsWith("options.shiftRotation.schedules."))
            ? ["Rounded saved shift times to whole-hour schedules. Check them under Plan base before using fixed times."] : []),
          ...summarizeHydration(hydration, false),
          ...migration.warnings.map((issue) => issue.message),
        ]);
      } catch (error) {
        if (!cancelled) {
          setMessages([error instanceof Error ? error.message : "Failed to load the bundled catalog or local draft."]);
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!catalog) {
      return;
    }

    let cancelled = false;
    const refreshLiveRoster = async () => {
      try {
        const nextUpdate = await fetchLiveRosterUpdate(
          `${resolveAppPath("roster/latest.json")}?checked=${Date.now()}`,
        );
        if (cancelled
          || (nextUpdate.operators.length === 0 && nextUpdate.recipes.length === 0)
          || nextUpdate.contentHash === rosterUpdate?.contentHash) {
          return;
        }
        const merged = mergeLiveRosterUpdate(catalog, nextUpdate);
        setCatalog(merged.catalog);
        setRosterUpdate(nextUpdate);
        const syncMessages = describeCatalogSync(
          merged.catalog,
          nextUpdate,
        );
        if (syncMessages.length > 0) {
          setMessages((current) => [
            ...syncMessages,
            ...current,
          ]);
        }
      } catch {
        // The bundled catalog remains usable while the generated update is unavailable.
      }
    };
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") {
        void refreshLiveRoster();
      }
    };
    const interval = window.setInterval(() => void refreshLiveRoster(), LIVE_ROSTER_REFRESH_INTERVAL_MS);
    window.addEventListener("online", refreshWhenVisible);
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("online", refreshWhenVisible);
      document.removeEventListener("visibilitychange", refreshWhenVisible);
    };
  }, [catalog, rosterUpdate?.generatedAt]);

  useEffect(() => {
    if (scenario) {
      saveScenarioDraft(scenario);
    }
  }, [scenario]);

  useEffect(() => () => {
    workerRef.current?.terminate();
    workerRef.current = null;
    activeRunIdRef.current = null;
    activeRunKindRef.current = null;
    if (flashedValidationTargetTimeoutRef.current != null) {
      window.clearTimeout(flashedValidationTargetTimeoutRef.current);
      flashedValidationTargetTimeoutRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!catalog || !scenario) {
      return;
    }

    const hydration = hydrateScenarioForCatalog(catalog, scenario);
    if (!hydration.hydrated) {
      return;
    }

    setScenario(withExactSearch(hydration.scenario));
    setMessages((current) => [...summarizeHydration(hydration, false), ...current]);
  }, [catalog, scenario]);

  useEffect(() => {
    setResult(null);
    setRecommendations(null);
  }, [scenario]);

  useEffect(() => {
    const activeRun = optimizationRun ?? recommendationRun;
    if (!activeRun) {
      setElapsedMs(0);
      return;
    }

    if (activeRun.completedAt != null) {
      setElapsedMs(activeRun.completedAt - activeRun.startedAt);
      return;
    }

    setElapsedMs(Date.now() - activeRun.startedAt);
    const timer = window.setInterval(() => {
      setElapsedMs(Date.now() - activeRun.startedAt);
    }, 1000);

    return () => window.clearInterval(timer);
  }, [optimizationRun, recommendationRun]);

  const deferredSearch = useDeferredValue(search);
  const defaultSortedOperators = useMemo(
    () => [...(catalog?.operators ?? [])].sort(compareOperatorsByDefaultOrder),
    [catalog],
  );
  const operatorsById = useMemo(() => new Map(catalog?.operators.map((operator) => [operator.id, operator]) ?? []), [catalog]);
  const rosterById = useMemo(() => new Map(scenario?.roster.map((entry) => [entry.operatorId, entry]) ?? []), [scenario]);
  const recipesById = useMemo(() => new Map(catalog?.recipes.map((recipe) => [recipe.id, recipe]) ?? []), [catalog]);
  const priorityRecipeOptions = useMemo(
    () => [...(catalog?.recipes ?? [])].sort((left, right) => left.name.localeCompare(right.name)),
    [catalog],
  );
  const facilitiesByKind = useMemo(() => new Map(catalog?.facilities.map((facility) => [facility.kind, facility]) ?? []), [catalog]);
  const rosterFacilityOptions = useMemo(
    () => catalog?.facilities.map((facility) => facility.kind) ?? [],
    [catalog],
  );

  useEffect(() => {
    if (defaultSortedOperators.length === 0) {
      setSelectedOperatorId(null);
      return;
    }

    setSelectedOperatorId((current) => {
      if (current && operatorsById.has(current)) {
        return current;
      }

      return defaultSortedOperators[0]?.id ?? null;
    });
  }, [defaultSortedOperators, operatorsById]);

  const filteredOperators = useMemo(() => {
    const needle = deferredSearch.trim().toLowerCase();
    const matchingOperators = defaultSortedOperators
      .filter((operator) => {
        const owned = rosterById.get(operator.id);
        const matchesSearch = !needle || operator.name.toLowerCase().includes(needle) || operator.id.includes(needle);
        const matchesOwned = rosterOwnedFilter === "all"
          || (rosterOwnedFilter === "owned" && owned?.owned)
          || (rosterOwnedFilter === "unowned" && !owned?.owned);
        const matchesFacility = rosterFacilityFilter === "all"
          || operator.baseSkills.some((skill) => skill.facilityKind === rosterFacilityFilter);
        return matchesSearch && matchesOwned && matchesFacility;
      })
      .map((operator) => ({ operator, owned: rosterById.get(operator.id) }));

    return matchingOperators.sort((left, right) => {
      switch (rosterSort) {
        case "alphabetical":
          return left.operator.name.localeCompare(right.operator.name) || compareOperatorsByDefaultOrder(left.operator, right.operator);
        case "level": {
          const levelDelta = (right.owned?.owned ? right.owned.level : 0) - (left.owned?.owned ? left.owned.level : 0);
          return levelDelta || compareOperatorsByDefaultOrder(left.operator, right.operator);
        }
        case "skill":
          return compareOperatorsBySkillOrder(left.operator, right.operator);
        case "default":
        default:
          return compareOperatorsByDefaultOrder(left.operator, right.operator);
      }
    });
  }, [defaultSortedOperators, deferredSearch, rosterById, rosterSort, rosterOwnedFilter, rosterFacilityFilter]);

  if (loading || !catalog || !scenario) {
    return <main className="shell"><p className="status">Loading catalog and checking for roster updates...</p></main>;
  }

  const validation = validateScenarioAgainstCatalog(catalog, scenario);
  const ownedOperators = scenario.roster.filter((entry) => entry.owned);
  const filteredOwnedOperatorsCount = filteredOperators.filter(({ owned }) => owned?.owned).length;
  const unlockedManufacturingRoomCount = getUnlockedFacilityRoomCount("manufacturing_cabin", scenario.facilities.controlNexus.level);
  const unlockedGrowthRoomCount = getUnlockedFacilityRoomCount("growth_chamber", scenario.facilities.controlNexus.level);
  const unlockedReceptionRoomCount = getUnlockedFacilityRoomCount("reception_room", scenario.facilities.controlNexus.level);
  const manufacturingLevelCap = getFacilityLevelCapForControlNexus("manufacturing_cabin", scenario.facilities.controlNexus.level);
  const growthLevelCap = getFacilityLevelCapForControlNexus("growth_chamber", scenario.facilities.controlNexus.level);
  const receptionLevelCap = getFacilityLevelCapForControlNexus("reception_room", scenario.facilities.controlNexus.level);
  const manufacturingMaxLevel = getFacilityMaxLevel(catalog, "manufacturing_cabin");
  const growthMaxLevel = getFacilityMaxLevel(catalog, "growth_chamber");
  const receptionMaxLevel = getFacilityMaxLevel(catalog, "reception_room");
  const roomOptions = [
    { id: "control_nexus", label: "Control Nexus" },
    ...(scenario.facilities.receptionRoom ? [{ id: scenario.facilities.receptionRoom.id, label: "Reception Room" }] : []),
    ...scenario.facilities.manufacturingCabins.map((room, index) => ({ id: room.id, label: `Manufacturing Cabin ${index + 1}` })),
    ...scenario.facilities.growthChambers.map((room, index) => ({ id: room.id, label: `Growth Chamber ${index + 1}` })),
  ];
  const nextHardAssignmentOperatorId = getNextHardAssignmentOperatorId(ownedOperators, scenario.facilities.hardAssignments);
  const hardAssignmentSlotCaps = new Map(normalizeScenario(catalog, scenario).rooms
    .map((room) => [room.physicalRoomId ?? room.roomId, room.slotCap]));
  const nextHardAssignmentTarget = roomOptions.map((room) => getAvailableHardAssignmentTarget(
    room.id, hardAssignmentSlotCaps.get(room.id) ?? 0, scenario.facilities.hardAssignments,
    Boolean(scenario.options.shiftRotation?.enabled),
  )).find((target) => target !== undefined);
  const roomLabelById = new Map(roomOptions.map((room) => [room.id, room.label]));
  const roomOrderById = new Map(roomOptions.map((room, index) => [room.id, index]));
  const orderedResultRoomPlans = result
    ? [...result.roomPlans].sort((left, right) => {
      const leftOrder = (roomOrderById.get(left.physicalRoomId ?? left.roomId) ?? Number.MAX_SAFE_INTEGER) * 2 + (left.shift === "B" ? 1 : 0);
      const rightOrder = (roomOrderById.get(right.physicalRoomId ?? right.roomId) ?? Number.MAX_SAFE_INTEGER) * 2 + (right.shift === "B" ? 1 : 0);
      return leftOrder - rightOrder;
    })
    : [];
  const projectedOutputEntries = result
    ? Object.entries(result.projectedOutputs).filter(([, value]) => value > 0)
    : [];
  const recommendationEntries = recommendations?.recommendations ?? [];
  const optimizationSearchWarning = result?.warnings.find((warning) => warning.startsWith("Optimization search stopped"));
  const secondaryResultWarnings = result?.warnings.filter((warning) => warning !== optimizationSearchWarning) ?? [];
  const selectedOperator = selectedOperatorId ? operatorsById.get(selectedOperatorId) : defaultSortedOperators[0];
  const selectedOwnedState = selectedOperator ? rosterById.get(selectedOperator.id) : undefined;
  const completedResultsCount = (result ? 1 : 0) + (recommendations ? 1 : 0);
  const demandProfile = scenario.options.demandProfile ?? createDefaultDemandProfile();
  const validationErrors = validation.issues.filter((issue) => issue.severity === "error");
  const validationWarnings = validation.issues.filter((issue) => issue.severity === "warning");
  const hardAssignmentByOperatorId = new Map(scenario.facilities.hardAssignments.map((assignment) => [assignment.operatorId, assignment]));
  const hasActiveWorkTimeGoals = scenario.facilities.hardAssignments.some((assignment) => assignment.workTimeGoal
    && assignment.workTimeGoal.mode !== "placement_only" && (assignment.shift !== "B" || scenario.options.shiftRotation?.enabled));
  const firstHardAssignmentIndexByOperatorId = new Map<string, number>();
  scenario.facilities.hardAssignments.forEach((assignment, index) => {
    if (!firstHardAssignmentIndexByOperatorId.has(assignment.operatorId)) {
      firstHardAssignmentIndexByOperatorId.set(assignment.operatorId, index);
    }
  });
  const validationWarningTargetIds = (() => {
    const targetIds = new Set<string>();

    for (const issue of validationWarnings) {
      const target = getValidationIssueTarget(issue);
      if (target) {
        targetIds.add(target.elementId);
      }
      const growthRecipesMatch = issue.path.match(/^facilities\.growthChambers\.([^.]+)\.fixedRecipeIds$/);
      if (growthRecipesMatch) {
        const room = scenario.facilities.growthChambers.find((entry) => entry.id === growthRecipesMatch[1]);
        room?.fixedRecipeIds?.forEach((_, slotIndex) => targetIds.add(getGrowthSlotTargetId(room.id, slotIndex)));
      }
      const hardAssignmentMatch = issue.path.match(/^facilities\.hardAssignments\.([^.]+)$/);
      if (hardAssignmentMatch) {
        targetIds.add(getHardAssignmentTargetId(hardAssignmentMatch[1]!));
      }
    }

    return targetIds;
  })();

  const getValidationIssueLabel = (issue: ValidationIssue): string => {
    const manufacturingMatch = issue.path.match(/^facilities\.manufacturingCabins\.([^.]+)\.(enabled|level|fixedRecipeId)$/);
    if (manufacturingMatch) {
      const roomId = manufacturingMatch[1]!;
      const field = manufacturingMatch[2]!;
      const roomLabel = roomLabelById.get(roomId) ?? "Manufacturing room";
      const room = scenario.facilities.manufacturingCabins.find((entry) => entry.id === roomId);
      if (field === "enabled") {
        return `${roomLabel} is saved for later and will stay inactive until your Control Nexus unlocks it.`;
      }
      if (field === "level") {
        return `${roomLabel} is set to level ${room?.level ?? "?"}, but your current base only supports level ${manufacturingLevelCap}. Optimize will use level ${manufacturingLevelCap} for now.`;
      }
      const recipe = room?.fixedRecipeId ? recipesById.get(room.fixedRecipeId) : undefined;
      if (issue.code === "recipe_level_too_high") {
        return `${recipe?.name ?? "This recipe"} needs room level ${recipe?.roomLevel ?? "?"}, but ${roomLabel} is only set to level ${room?.level ?? "?"}.`;
      }
      if (issue.code === "recipe_level_current_cap") {
        return `${recipe?.name ?? "This recipe"} needs room level ${recipe?.roomLevel ?? "?"}, but Optimize can only use level ${manufacturingLevelCap} in ${roomLabel} right now.`;
      }
    }

    const growthFieldMatch = issue.path.match(/^facilities\.growthChambers\.([^.]+)\.(enabled|level)$/);
    if (growthFieldMatch) {
      const roomId = growthFieldMatch[1]!;
      const field = growthFieldMatch[2]!;
      const roomLabel = roomLabelById.get(roomId) ?? "Growth Chamber";
      const room = scenario.facilities.growthChambers.find((entry) => entry.id === roomId);
      if (field === "enabled") {
        return `${roomLabel} is saved for later and will stay inactive until your Control Nexus unlocks it.`;
      }
      if (field === "level") {
        return `${roomLabel} is set to level ${room?.level ?? "?"}, but your current base only supports level ${growthLevelCap}. Optimize will use level ${growthLevelCap} for now.`;
      }
    }

    const growthRecipesMatch = issue.path.match(/^facilities\.growthChambers\.([^.]+)\.fixedRecipeIds(?:\.(\d+))?$/);
    if (growthRecipesMatch) {
      const roomId = growthRecipesMatch[1]!;
      const slotIndex = growthRecipesMatch[2] != null ? Number(growthRecipesMatch[2]) : null;
      const roomLabel = roomLabelById.get(roomId) ?? "Growth Chamber";
      const room = scenario.facilities.growthChambers.find((entry) => entry.id === roomId);
      const recipeId = slotIndex != null ? room?.fixedRecipeIds?.[slotIndex] : undefined;
      const recipe = recipeId ? recipesById.get(recipeId) : undefined;
      if (issue.code === "growth_slot_overflow") {
        return `${roomLabel} has more selected materials than this room level supports. Extra picks will be ignored until you remove them or raise the room level.`;
      }
      if (issue.code === "growth_slot_current_cap") {
        return `${roomLabel} has more selected materials than your current base can use right now. Extra picks will be ignored for this run.`;
      }
      if (issue.code === "recipe_level_too_high") {
        return `${recipe?.name ?? "This material"} needs room level ${recipe?.roomLevel ?? "?"}, but ${roomLabel} is only set to level ${room?.level ?? "?"}.`;
      }
      if (issue.code === "recipe_level_current_cap") {
        return `${recipe?.name ?? "This material"} needs room level ${recipe?.roomLevel ?? "?"}, but Optimize can only use level ${growthLevelCap} in ${roomLabel} right now.`;
      }
    }

    if (issue.path === "facilities.receptionRoom.enabled") {
      return "Reception Room is saved for later and will stay inactive until your Control Nexus unlocks it.";
    }
    if (issue.path === "facilities.receptionRoom.level") {
      return `Reception Room is set above your current base cap. Optimize will use level ${receptionLevelCap} for now.`;
    }

    const hardAssignmentMatch = issue.path.match(/^facilities\.hardAssignments\.([^.]+)$/);
    if (hardAssignmentMatch) {
      const operatorId = hardAssignmentMatch[1]!;
      const assignment = hardAssignmentByOperatorId.get(operatorId);
      const operatorName = operatorsById.get(operatorId)?.name ?? operatorId;
      const roomLabel = assignment ? (roomLabelById.get(assignment.roomId) ?? assignment.roomId) : "that room";
      if (issue.code === "hard_assignment_not_owned") {
        return `${operatorName} is pinned, but not marked as owned. This pin will be ignored.`;
      }
      if (issue.code === "hard_assignment_duplicate") {
        return `${operatorName} is pinned more than once. Only one pin can be used.`;
      }
      if (issue.code === "hard_assignment_room_overflow") {
        const shiftLabel = scenario.options.shiftRotation?.enabled ? ` · Shift ${assignment?.shift ?? "A"}` : "";
        return `${roomLabel}${shiftLabel} has more pinned operators than open slots. Extra pins will be ignored.`;
      }
      if (issue.code === "hard_assignment_inactive_room") {
        return `${operatorName} is pinned to ${roomLabel}, but that room is currently inactive. This pin will be ignored.`;
      }
    }

    return issue.message
      .replace(/Manufacturing cabin/gi, "Manufacturing Cabin")
      .replace(/Growth chamber/gi, "Growth Chamber")
      .replace(/Reception room/gi, "Reception Room")
      .replace(/Control Nexus/gi, "Control Nexus");
  };

  const focusValidationIssueTarget = (issue: ValidationIssue) => {
    const target = getValidationIssueTarget(issue);
    if (!target) {
      return;
    }

    if (activeTab !== target.tab) {
      setActiveTab(target.tab);
    }

    const scrollToTarget = (remainingAttempts: number) => {
      const element = document.getElementById(target.elementId);
      if (!element) {
        if (remainingAttempts > 0) {
          window.setTimeout(() => scrollToTarget(remainingAttempts - 1), 60);
        }
        return;
      }

      if (typeof (element as HTMLElement).scrollIntoView === "function") {
        (element as HTMLElement).scrollIntoView({ behavior: "smooth", block: "center", inline: "nearest" });
      }
      if ("focus" in element) {
        (element as HTMLElement).focus({ preventScroll: true });
      }
      if (flashedValidationTargetTimeoutRef.current != null) {
        window.clearTimeout(flashedValidationTargetTimeoutRef.current);
      }
      setFlashedValidationTargetId(target.elementId);
      flashedValidationTargetTimeoutRef.current = window.setTimeout(() => {
        setFlashedValidationTargetId((current) => current === target.elementId ? null : current);
        flashedValidationTargetTimeoutRef.current = null;
      }, 1600);
    };

    scrollToTarget(8);
  };

  const renderValidationIssueList = (
    issues: ValidationIssue[],
    tone: "warning" | "error",
    options: { dismissPendingRunConfirmation?: boolean } = {},
  ) => (
    <div className={`issueList issueList${tone === "warning" ? " issueListWarning" : " issueListError"}`}>
      {issues.map((issue) => {
        const target = getValidationIssueTarget(issue);
        const label = getValidationIssueLabel(issue);
        const key = `${issue.path}-${issue.code}-${issue.message}`;
        return target ? (
          <a
            key={key}
            href={`#${target.elementId}`}
            className="issueLink"
            onClick={(event) => {
              event.preventDefault();
              if (options.dismissPendingRunConfirmation) {
                setPendingRunConfirmation(null);
              }
              focusValidationIssueTarget(issue);
            }}
          >
            <span className="issueLinkText">{label}</span>
            <span className="issueLinkMeta">Open field</span>
          </a>
        ) : (
          <div key={key} className="issueLink issueLinkStatic">
            <span className="issueLinkText">{label}</span>
          </div>
        );
      })}
    </div>
  );

  const updateScenario = (updater: (current: OptimizationScenario) => OptimizationScenario) => {
    setScenario((current) => (current ? updater(current) : current));
  };

  const updateDemandProfile = (
    updater: (
      current: NonNullable<OptimizationScenario["options"]["demandProfile"]>,
    ) => NonNullable<OptimizationScenario["options"]["demandProfile"]>,
  ) => {
    updateScenario((current) => ({
      ...current,
      options: {
        ...current.options,
        demandProfile: updater(current.options.demandProfile ?? createDefaultDemandProfile()),
      },
    }));
  };

  const setDemandPreset = (preset: DemandProfilePreset) => {
    updateDemandProfile((current) => ({
      ...current,
      preset,
    }));
  };

  const setDemandWeight = (productKind: ProductKind, weight: number) => {
    updateDemandProfile((current) => ({
      ...current,
      productWeights: {
        ...current.productWeights,
        [productKind]: clampDemandWeight(weight),
      },
    }));
  };

  const setReceptionDemandWeight = (weight: number) => {
    updateDemandProfile((current) => ({
      ...current,
      receptionWeight: clampDemandWeight(weight),
    }));
  };

  const setPriorityRecipeId = (priorityRecipeId: string) => {
    updateDemandProfile((current) => ({
      ...current,
      priorityRecipeId: priorityRecipeId || undefined,
    }));
  };

  const stopActiveWorker = () => {
    workerRef.current?.terminate();
    workerRef.current = null;
    activeRunIdRef.current = null;
    activeRunKindRef.current = null;
  };

  const finishRecommendations = (runId: number, completedResult: UpgradeRecommendationResult) => {
    stopActiveWorker();
    const completedAt = Date.now();
    setRecommendationRun((current) => current && current.runId === runId ? {
      ...current,
      completedAt,
      progress: {
        ...current.progress,
        completedCandidates: completedResult.recommendations.length,
        totalCandidates: completedResult.recommendations.length,
        baselineScore: completedResult.baselineScore,
        bestScoreDelta: completedResult.recommendations.length
          ? Math.max(...completedResult.recommendations.map((recommendation) => recommendation.scoreDelta))
          : 0,
      },
    } : current);
    setRecommendations(completedResult);
    setMessages([]);
    setActiveTab("results");
  };

  const viewCompletedResults = () => {
    setOptimizationRun(null);
    setRecommendationRun(null);
    setActiveTab("results");
  };

  const launchOptimization = () => {
    stopActiveWorker();

    const runId = nextRunIdRef.current;
    nextRunIdRef.current += 1;
    const searchConfig = getScenarioSearchConfig(catalog, scenario);
    const worker = createOptimizerWorker();
    workerRef.current = worker;
    activeRunIdRef.current = runId;
    activeRunKindRef.current = "optimization";

    const startingProgress: OptimizationProgressSnapshot = {
      phase: "Queueing optimization",
      visitedNodes: 0,
      totalSlots: 0,
      currentDepth: 0,
      bestScore: 0,
      maxBranchCandidatesPerSlot: searchConfig.maxBranchCandidatesPerSlot,
      profileLabel: searchConfig.profileLabel,
      effort: searchConfig.effort,
      maxVisitedNodes: searchConfig.maxVisitedNodes,
    };
    setOptimizationRun({
      runId,
      startedAt: Date.now(),
      progress: startingProgress,
    });
    setRecommendationRun(null);

    worker.onmessage = (event: MessageEvent<OptimizerWorkerResponse>) => {
      const message = event.data;
      if (message.runId !== activeRunIdRef.current) {
        return;
      }

      if (message.type === "optimization-started" || message.type === "optimization-progress") {
        setOptimizationRun((current) => current && current.runId === message.runId
          ? { ...current, progress: message.progress }
          : current);
        return;
      }

      if (message.type === "optimization-completed") {
        stopActiveWorker();
        const completedAt = Date.now();
        setOptimizationRun((current) => current && current.runId === message.runId ? {
          ...current,
          completedAt,
          progress: {
            ...current.progress,
            visitedNodes: message.result.search?.visitedNodes ?? current.progress.visitedNodes,
            bestScore: message.result.totalScore,
          },
        } : current);
        setMessages(message.result.warnings);
        setResult(message.result);
        setActiveTab("results");
        return;
      }

      if (message.type === "recommendations-started" || message.type === "recommendations-progress") {
        setRecommendationRun((current) => current && current.runId === message.runId
          ? { ...current, progress: message.progress }
          : current);
        return;
      }

      if (message.type === "recommendations-completed") {
        finishRecommendations(message.runId, message.result);
        return;
      }

      if (message.type === "canceled") {
        const runKind = activeRunKindRef.current;
        stopActiveWorker();
        setOptimizationRun(null);
        setRecommendationRun(null);
        setMessages([runKind === "recommendations" ? "Recommendations canceled." : "Optimization canceled."]);
        return;
      }

      stopActiveWorker();
      setOptimizationRun(null);
      setRecommendationRun(null);
      setMessages(["message" in message ? message.message : "Optimization failed."]);
    };

    worker.postMessage({ type: "start-optimization", runId, catalog, scenario, searchConfig });
  };

  const cancelOptimization = () => {
    const runId = activeRunIdRef.current;
    const runKind = activeRunKindRef.current;
    if (runId == null) {
      return;
    }

    workerRef.current?.postMessage({ type: "cancel", runId });
    stopActiveWorker();
    setOptimizationRun(null);
    setRecommendationRun(null);
    setMessages([runKind === "recommendations" ? "Recommendations canceled." : "Optimization canceled."]);
  };

  const launchRecommendations = () => {
    stopActiveWorker();

    const runId = nextRunIdRef.current;
    nextRunIdRef.current += 1;
    const worker = createOptimizerWorker();
    workerRef.current = worker;
    activeRunIdRef.current = runId;
    activeRunKindRef.current = "recommendations";

    setRecommendationRun({
      runId,
      startedAt: Date.now(),
      progress: {
        phase: "Queueing recommendations",
        completedCandidates: 0,
        totalCandidates: 0,
        baselineScore: 0,
        bestScoreDelta: 0,
      },
    });
    setOptimizationRun(null);

    worker.onmessage = (event: MessageEvent<OptimizerWorkerResponse>) => {
      const message = event.data;
      if (message.runId !== activeRunIdRef.current) {
        return;
      }

      if (message.type === "recommendations-started" || message.type === "recommendations-progress") {
        setRecommendationRun((current) => current && current.runId === message.runId
          ? { ...current, progress: message.progress }
          : current);
        return;
      }

      if (message.type === "recommendations-completed") {
        finishRecommendations(message.runId, message.result);
        return;
      }

      if (message.type === "canceled") {
        stopActiveWorker();
        setRecommendationRun(null);
        setMessages(["Recommendations canceled."]);
        return;
      }

      if (message.type === "optimization-started" || message.type === "optimization-progress") {
        return;
      }

      stopActiveWorker();
      setRecommendationRun(null);
      setMessages(["message" in message ? message.message : "Recommendations failed."]);
    };

    worker.postMessage({ type: "start-recommendations", runId, catalog, scenario });
  };

  const requestRun = (kind: PendingRunConfirmation["kind"]) => {
    const nextValidation = validateScenarioAgainstCatalog(catalog, scenario);
    const blockingIssues = nextValidation.issues.filter((issue) => issue.severity === "error");
    const warningIssues = nextValidation.issues.filter((issue) => issue.severity === "warning");

    if (blockingIssues.length > 0) {
      setMessages([]);
      setPendingRunConfirmation(null);
      return;
    }

    if (warningIssues.length > 0) {
      setPendingRunConfirmation({ kind, issues: warningIssues });
      return;
    }

    if (kind === "optimization") {
      launchOptimization();
      return;
    }

    launchRecommendations();
  };

  const confirmPendingRun = () => {
    if (!pendingRunConfirmation) {
      return;
    }

    const { kind } = pendingRunConfirmation;
    setPendingRunConfirmation(null);
    if (kind === "optimization") {
      launchOptimization();
      return;
    }

    launchRecommendations();
  };

  const exportScenario = () => {
    const blob = new Blob([JSON.stringify(sanitizeScenarioForPersistence(scenario), null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "dijiang-scenario.json";
    anchor.click();
    URL.revokeObjectURL(url);
  };

  const openSkportImport = () => {
    setSkportImportConsent(false);
    setSkportImportPreview(null);
    setSkportImportFileName(null);
    setSkportImportText("");
    setSkportImportError(null);
    setSkportBookmarkletCopied(false);
    setSkportImportOpen(true);
  };

  const closeSkportImport = () => {
    setSkportImportOpen(false);
    setSkportImportConsent(false);
    setSkportImportPreview(null);
    setSkportImportFileName(null);
    setSkportImportText("");
    setSkportImportError(null);
    setSkportBookmarkletCopied(false);
  };

  const copySkportCaptureBookmarklet = async () => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard access is unavailable.");
      }
      await navigator.clipboard.writeText(SKPORT_CAPTURE_BOOKMARKLET);
      setSkportBookmarkletCopied(true);
      setSkportImportError(null);
    } catch {
      setSkportBookmarkletCopied(false);
      setSkportImportError("The browser could not copy the bookmarklet. Drag the capture helper to your bookmarks bar instead.");
    }
  };

  const previewSkportImport = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) {
      return;
    }
    setSkportImportPreview(null);
    setSkportImportText("");
    setSkportImportFileName(file.name);
    setSkportImportError(null);
    try {
      if (!isLikelySkportImportFile(file)) {
        throw new Error("SKPort roster import requires a .json or .har file.");
      }
      if (file.size > MAX_SKPORT_IMPORT_FILE_BYTES) {
        throw new Error(`SKPort capture is too large. Keep the file at or below ${Math.floor(MAX_SKPORT_IMPORT_FILE_BYTES / 1_000_000)} MB.`);
      }
      setSkportImportPreview(parseSkportRosterImportText(await file.text(), catalog));
    } catch (error) {
      setSkportImportError(error instanceof Error ? error.message : "Failed to read the SKPort roster capture.");
    }
  };

  const previewPastedSkportImport = () => {
    const text = skportImportText.trim();
    setSkportImportPreview(null);
    setSkportImportFileName("Pasted capture");
    setSkportImportError(null);
    try {
      if (!text) {
        throw new Error("Paste the SKPort import data before previewing or applying it.");
      }
      if (text.length > MAX_SKPORT_IMPORT_FILE_BYTES) {
        throw new Error(`SKPort capture is too large. Keep pasted data at or below ${Math.floor(MAX_SKPORT_IMPORT_FILE_BYTES / 1_000_000)} MB.`);
      }
      const preview = parseSkportRosterImportText(text, catalog);
      setSkportImportPreview(preview);
      return preview;
    } catch (error) {
      setSkportImportError(error instanceof Error ? error.message : "Failed to read the pasted SKPort roster capture.");
      return null;
    }
  };

  const confirmSkportImport = () => {
    if (!skportImportConsent) {
      return;
    }
    const preview = skportImportPreview ?? previewPastedSkportImport();
    if (!preview) {
      return;
    }
    const imported = applySkportRosterImport(scenario, preview);
    setScenario(withExactSearch(imported.scenario));
    setMessages([
      `Imported ${imported.updatedOperatorCount} matched operator${imported.updatedOperatorCount === 1 ? "" : "s"} from SKPort${imported.clearedOperatorCount > 0 ? ` and marked ${imported.clearedOperatorCount} absent operator${imported.clearedOperatorCount === 1 ? "" : "s"} unowned` : ""}.`,
      ...imported.warnings,
    ]);
    closeSkportImport();
    setActiveTab("roster");
  };

  const importScenario = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }
    try {
      if (!isLikelyJsonFile(file)) {
        throw new Error("Import requires a JSON file.");
      }
      if (file.size > MAX_IMPORT_FILE_BYTES) {
        throw new Error(`Import file is too large. Keep scenario files at or below ${Math.floor(MAX_IMPORT_FILE_BYTES / 1000)} KB.`);
      }

      const migration = migrateScenario(JSON.parse(await file.text()));
      if (!migration.ok) {
        throw new Error(migration.warnings.map((issue) => issue.message).join(" "));
      }
      const hydration = hydrateScenarioForCatalog(catalog, migration.scenario);
      const importedValidation = validateScenarioAgainstCatalog(catalog, hydration.scenario);
      if (!importedValidation.ok) {
        throw new Error(importedValidation.issues.map((issue) => issue.message).join(" "));
      }
      setScenario(withExactSearch(hydration.scenario));
      setMessages([
        migration.migrated ? `Imported scenario and migrated it from format ${migration.fromFormatVersion} to ${migration.toFormatVersion}.` : "Imported scenario.",
        ...(migration.changes.some((change) => change.path.startsWith("options.shiftRotation.schedules."))
          ? ["Rounded saved shift times to whole-hour schedules. Check them under Plan base before using fixed times."] : []),
        ...summarizeHydration(hydration),
        ...migration.warnings.map((issue) => issue.message),
      ]);
    } catch (error) {
      setMessages([error instanceof Error ? error.message : "Failed to import scenario JSON."]);
    } finally {
      event.target.value = "";
    }
  };

  const tabOptions: Array<{ id: AppTab; label: string; detail: string }> = [
    { id: "roster", label: "Edit roster", detail: `${ownedOperators.length} owned` },
    { id: "planner", label: "Plan base", detail: `${roomOptions.length} rooms` },
    { id: "results", label: "View results", detail: completedResultsCount > 0 ? `${completedResultsCount} pane${completedResultsCount === 1 ? "" : "s"} ready` : "Waiting to run" },
  ];

  return (
    <main className="shell">
      <header className="hero">
        <div className="heroCopy">
          <p className="eyebrow">Local-first optimizer</p>
          <h1>Endfield Dijiang Optimizer</h1>
          <p className="lede">Configure your roster and Dijiang facilities to find the strongest operator assignments and upgrade priorities.</p>
          <div className="heroStats">
            <article><span>Catalog sync</span><strong>{rosterUpdate ? formatLocalIsoDate(rosterUpdate.sourceUpdatedAt ?? rosterUpdate.generatedAt) : "Bundled"}</strong></article>
            <article><span>Game version</span><strong>{rosterUpdate?.gameVersion ?? catalog.manifest.gameVersion}</strong></article>
            <article><span>Operators</span><strong>{catalog.operators.length}</strong></article>
            <article><span>Roster import</span><strong>{scenario.rosterImport ? formatLocalIsoDate(scenario.rosterImport.importedAt) : "Manual"}</strong></article>
            <article>
              <span className="labelWithHelp">
                <span>Owned operators</span>
                <HelpPopover
                  label="?"
                  assistiveLabel={`${ownedOperators.length} operators are marked as owned and eligible for assignment recommendations.`}
                  content={"Number of roster entries currently marked as owned.\n\nOnly owned operators are eligible for room assignments and unlock recommendations.\nUnowned operators can still have level, promotion, and Base Skill settings prefilled before you toggle them on."}
                />
              </span>
              <strong>{ownedOperators.length}</strong>
            </article>
            <article><span>Recipes</span><strong>{catalog.recipes.length}</strong></article>
          </div>
        </div>
      </header>

      <section className="toolbar">
        <div className="toolbarGrid">
          <label className="pill toolbarField toolbarFieldDemand">
            <span className="labelWithHelp">
              <span>Demand profile</span>
              <HelpPopover
                label="?"
                assistiveLabel={`Controls which long-run outputs the score model favors. Current mode: ${formatLabel(demandProfile.preset)}.`}
                content={"Controls which long-run outputs the score model favors.\n\nBalanced keeps a general objective.\nOther presets favor a specific output family.\nCustom unlocks direct per-output weight sliders.\n\nThis changes score weighting only. Projected outputs remain raw units per hour."}
              />
            </span>
            <select value={demandProfile.preset} onChange={(event) => setDemandPreset(event.target.value as DemandProfilePreset)}>
              {DEMAND_PROFILE_PRESETS.map((preset) => <option key={preset} value={preset}>{formatLabel(preset)}</option>)}
            </select>
            <small>{getDemandProfileSummary(demandProfile.preset)}</small>
          </label>
          <label className="pill toolbarField toolbarFieldRanking">
            <span className="labelWithHelp">
              <span>Recommend Unlocks Ranking</span>
              <HelpPopover
                label="?"
                assistiveLabel={`Controls how Recommend unlocks sorts results. Balanced ranks by score gain first, then ROI, then estimated time. ROI ranks by payoff per effort. Fastest ranks by estimated unlock time first. Current mode: ${formatLabel(scenario.options.upgradeRankingMode ?? "balanced")}.`}
                content={`Controls how Recommend unlocks sorts results.\n\nBalanced: highest score gain first, then ROI, then estimated time.\nROI: best payoff per effort.\nFastest: quickest estimated unlock first, then impact.`}
              />
            </span>
            <select
              value={scenario.options.upgradeRankingMode ?? "balanced"}
              onChange={(event) => updateScenario((current) => ({
                ...current,
                options: {
                  ...current.options,
                  upgradeRankingMode: event.target.value as "fastest" | "roi" | "balanced",
                },
              }))}
            >
              <option value="balanced">Balanced</option>
              <option value="roi">ROI</option>
              <option value="fastest">Fastest</option>
            </select>
            <small>{getUpgradeRankingModeSummary(scenario.options.upgradeRankingMode ?? "balanced")}</small>
          </label>
          <label className="pill compact toolbarField toolbarFieldPriorityRecipe">
            <span className="labelWithHelp">
              <span>Priority recipe</span>
              <HelpPopover
                label="?"
                assistiveLabel={`Boost one exact recipe when you care about a specific material. Current recipe: ${demandProfile.priorityRecipeId ? (catalog.recipes.find((recipe) => recipe.id === demandProfile.priorityRecipeId)?.name ?? demandProfile.priorityRecipeId) : "None"}.`}
                content={"Boost one exact recipe when you care about a specific material.\n\nExamples: Kalkonyx, Bloodcap, Advanced Combat Record, or Arms INSP Set.\n\nThis changes score weighting only. It does not force a recipe plan or alter raw projected output rates."}
              />
            </span>
            <select
              value={demandProfile.priorityRecipeId ?? ""}
              onChange={(event) => setPriorityRecipeId(event.target.value)}
            >
              <option value="">None</option>
              {priorityRecipeOptions.map((recipe) => (
                <option key={recipe.id} value={recipe.id}>
                  {recipe.name} ({formatLabel(recipe.productKind)})
                </option>
              ))}
            </select>
            <small>Boost a single exact recipe on top of the broader demand profile.</small>
          </label>
          <label className="toggle toolbarField toolbarFieldOverlay">
            <input
              type="checkbox"
              checked={scenario.options.maxFacilities}
              onChange={(event) => updateScenario((current) => ({
                ...current,
                options: {
                  ...current.options,
                  maxFacilities: event.target.checked,
                },
              }))}
            />
            <span className="labelWithHelp">
              <span>Max facilities overlay</span>
              <HelpPopover
                label="?"
                assistiveLabel="When enabled, optimization assumes a fully built base overlay: Control Nexus level 5, all manufacturing and growth rooms enabled at level 3, and a level 3 reception room added or enabled. This affects optimization and recommend unlocks inputs, but does not rewrite the planner form."
                content={"When enabled, optimization assumes a fully built base overlay.\n\nControl Nexus is treated as level 5.\nAll manufacturing and growth rooms are treated as enabled at level 3.\nA level 3 reception room is added or enabled.\n\nThis affects Optimize and Recommend unlocks inputs, but does not rewrite the planner form."}
              />
            </span>
          </label>
          <label className="toggle toolbarField toolbarFieldOverlay">
            <input type="checkbox" checked={scenario.options.shiftRotation?.enabled ?? false}
              onChange={(event) => updateScenario((current) => ({ ...current,
                options: { ...current.options, shiftRotation: { ...current.options.shiftRotation, enabled: event.target.checked } },
              }))} />
            <span>Cabin shift rotation (A/B)</span>
          </label>
          <label className="toggle toolbarField toolbarFieldOverlay">
            <input type="checkbox" checked={scenario.options.useTransmutation ?? false}
              onChange={(event) => updateScenario((current) => ({
                ...current,
                options: { ...current.options, useTransmutation: event.target.checked },
              }))} />
            <span className="labelWithHelp">
              <span>Use Transmute for unlocks</span>
              <HelpPopover
                label="?"
                assistiveLabel="Transmute requirements and effects"
                content="Enable once you have unlocked Transmute in Arrival at Wuling. Recommend unlocks can use one higher-tier material to make two lower-tier materials at the base yield."
              />
            </span>
          </label>
        </div>
        <div className="toolbarActions">
          <button onClick={() => requestRun("optimization")} disabled={optimizationRun != null || recommendationRun != null}>Optimize</button>
          <button className="secondary" onClick={() => requestRun("recommendations")} disabled={optimizationRun != null || recommendationRun != null}>Recommend unlocks</button>
          <button className="secondary" onClick={exportScenario}>Export JSON</button>
          <label className="secondary upload">Import JSON<input type="file" accept="application/json" onChange={importScenario} /></label>
          <button className="secondary" type="button" onClick={openSkportImport}>Sync SKPort roster</button>
        </div>
      </section>

      {demandProfile.preset === "custom" && (
        <section className="objectivePanel">
          <div className="panelHeader panelHeaderWide">
            <div>
              <p className="eyebrow">Objective</p>
              <h2>Custom demand weights</h2>
            </div>
            <span className="miniStat">{DEMAND_WEIGHT_ORDER.length + 1} sliders</span>
          </div>
          <div className="objectiveGrid">
            {DEMAND_WEIGHT_ORDER.map((productKind) => (
              <label className="pill rangePill objectiveWeightField" key={productKind}>
                <span>{formatLabel(productKind)}</span>
                <input
                  type="range"
                  min={0}
                  max={4}
                  step={0.25}
                  value={demandProfile.productWeights[productKind]}
                  onChange={(event) => setDemandWeight(productKind, Number(event.target.value))}
                />
                <strong>{formatWeight(demandProfile.productWeights[productKind])}</strong>
                <small>Score weight only. Raw output rates stay unchanged.</small>
              </label>
            ))}
            <label className="pill rangePill objectiveWeightField">
              <span>Reception utility</span>
              <input
                type="range"
                min={0}
                max={4}
                step={0.25}
                value={demandProfile.receptionWeight}
                onChange={(event) => setReceptionDemandWeight(Number(event.target.value))}
              />
              <strong>{formatWeight(demandProfile.receptionWeight)}</strong>
              <small>Applies to clue-collection support scoring, not exact clue-state simulation.</small>
            </label>
          </div>
        </section>
      )}

      {optimizationRun && (
        <section className="modalBackdrop">
          <div className="modalCard" role="dialog" aria-modal="true" aria-label="Optimization progress">
            <div className="panelHeader">
              <div>
                <p className="eyebrow">Optimization progress</p>
                <h2>Best assignment</h2>
              </div>
              <span className="miniStat">{formatElapsedTime(elapsedMs)}</span>
            </div>
            <p className="status" role="status">{optimizationRun.completedAt != null
              ? "Optimization complete. Your results are ready."
              : optimizationRun.progress.phase}</p>
            <div className="heroMetaGrid modalStats">
              <div><span>{scenario.options.shiftRotation?.enabled && scenario.options.shiftRotation.scheduleMode !== "fixed" ? "Plans evaluated" : "Allocation states checked"}</span><strong>{optimizationRun.progress.visitedNodes.toLocaleString()}</strong></div>
              <div><span>{hasActiveWorkTimeGoals ? "Production score (pts)" : "Best score (pts)"}</span><strong>{formatScorePoints(optimizationRun.progress.bestScore)}</strong></div>
            </div>
            {optimizationRun.completedAt == null && <p className="status">{scenario.options.shiftRotation?.enabled && scenario.options.shiftRotation.scheduleMode !== "fixed"
              ? "Comparing teams and daily schedules for your roster, rooms, and priorities."
              : "Searching for the optimal assignment for your roster, rooms, and priorities."}</p>}
            {optimizationRun.completedAt != null
              ? <button type="button" onClick={viewCompletedResults}>View results</button>
              : <button type="button" onClick={cancelOptimization}>Cancel</button>}
          </div>
        </section>
      )}

      {recommendationRun && (
        <section className="modalBackdrop">
          <div className="modalCard recommendationProgress" role="dialog" aria-modal="true" aria-label="Recommendation progress">
            <div className="panelHeader">
              <div>
                <p className="eyebrow">Recommendation progress</p>
                <h2>Unlock ranking</h2>
              </div>
              <span className="miniStat">{formatElapsedTime(elapsedMs)}</span>
            </div>
            <p className="status" role="status">{recommendationRun.completedAt != null
              ? "Recommendations complete. Your results are ready."
              : recommendationRun.progress.phase}</p>
            <div className="heroMetaGrid modalStats">
              <div><span>Candidates</span><strong>{recommendationRun.progress.completedCandidates} / {recommendationRun.progress.totalCandidates}</strong></div>
              <div><span>Baseline score (pts)</span><strong>{formatScorePoints(recommendationRun.progress.baselineScore)}</strong></div>
              <div><span>Best score gain (pts)</span><strong>{formatScorePoints(recommendationRun.progress.bestScoreDelta, true)}</strong></div>
            </div>
            {recommendationRun.completedAt != null
              ? <button type="button" onClick={viewCompletedResults}>View results</button>
              : <button type="button" onClick={cancelOptimization}>Cancel</button>}
          </div>
        </section>
      )}

      {pendingRunConfirmation && (
        <section className="modalBackdrop">
          <div className="modalCard" role="dialog" aria-modal="true" aria-label="Proceed with warnings">
            <div className="panelHeader">
              <div>
                <p className="eyebrow">Run check</p>
                <h2>Proceed with warnings?</h2>
              </div>
              <span className="miniStat">{pendingRunConfirmation.issues.length} warning{pendingRunConfirmation.issues.length === 1 ? "" : "s"}</span>
            </div>
            <p className="status">
              {pendingRunConfirmation.kind === "optimization"
                ? "Optimization can continue, but some saved settings do not match the current base state."
                : "Recommendations can continue, but some saved settings do not match the current base state."}
            </p>
            <div className="messageBar warning runConfirmationList">
              {renderValidationIssueList(pendingRunConfirmation.issues, "warning", { dismissPendingRunConfirmation: true })}
            </div>
            <div className="toolbarActions">
              <button type="button" onClick={confirmPendingRun}>Proceed</button>
              <button type="button" className="secondary" onClick={() => setPendingRunConfirmation(null)}>Cancel</button>
            </div>
          </div>
        </section>
      )}

      {skportImportOpen && (
        <section className="modalBackdrop">
          <div className="modalCard syncModal" role="dialog" aria-modal="true" aria-label="Sync SKPort roster">
            <div className="panelHeader panelHeaderWide">
              <div>
                <p className="eyebrow">Optional one-time import</p>
                <h2>Sync SKPort roster</h2>
              </div>
              <span className="miniStat">Local processing</span>
            </div>
            <div className="syncWarning">
              <strong>Back up your current scenario first.</strong>
              <p>This unofficial third-party use is at your own volition. Applying a complete capture replaces saved ownership, operator levels, promotions, and equipped loadout snapshots, plus Base Skill unlocks and materials when the calculator reports them. Use Export JSON before continuing.</p>
              <p>HAR files can contain sensitive session tokens even though this importer ignores them. Keep the capture private and delete it when you no longer need it.</p>
            </div>
            <p className="status">
              The capture helper uses SKPort's loaded request client to capture the roster, loadouts, and calculator materials and Base Skill unlocks when available. It does not read or save request headers, cookies, passwords, or account tokens.
            </p>
            <ol className="syncInstructions">
              <li>Drag the capture helper below to your browser's bookmarks bar once. Copying its address into a new bookmark also works.</li>
              <li>On the <a href="https://www.skport.com/game/endfield" target="_blank" rel="noreferrer">official SKPort Endfield page</a>, open <strong>Team Picks</strong> from the yellow Game Tools panel.</li>
              <li>On Team Picks, activate the saved bookmarklet. If <strong>Sync Data</strong> is off, approve or enable it; if capture does not begin while it is on, toggle it off and on once.</li>
              <li>Wait while the helper captures every owned operator, then click <strong>Copy import data</strong>. Return here, paste it below, check the confirmation box, and apply the import. You can preview it first if desired. JSON download remains available as a fallback.</li>
            </ol>
            <div className="bookmarkletSetup">
              <div>
                <strong>SKPort roster capture</strong>
                <p>Drag this link to the bookmarks bar; clicking it inside the optimizer does nothing.</p>
              </div>
              <a
                ref={skportBookmarkletLinkRef}
                className="bookmarkletLink"
                aria-label="SKPort roster capture bookmarklet"
                onClick={(event) => event.preventDefault()}
              >
                Drag capture helper
              </a>
              <button type="button" className="secondary" onClick={copySkportCaptureBookmarklet}>
                {skportBookmarkletCopied ? "Bookmarklet copied" : "Copy bookmarklet"}
              </button>
            </div>
            <details className="syncFallback">
              <summary>Manual Network-panel fallback</summary>
              <p>Record the Network panel while enabling Sync Data in Team Picks or the Progression Calculator, then save a HAR with response content. Include <code>search-chars</code>, <code>calculate/user-game-data</code>, and <code>calculate/material-list</code> for Base Skill unlocks and material inventory. Older <code>card/detail</code> captures are also supported.</p>
            </details>
            <div className="syncScopeGrid">
              <div><span>Imported</span><strong>Ownership, level, promotion</strong></div>
              <div><span>Imported when reported</span><strong>Base Skill unlocks, material inventory, combat skills, equipped loadouts</strong></div>
              <div><span>Not available</span><strong>Partial level EXP, essences, item enhancement rolls</strong></div>
            </div>
            <div className="syncPaste">
              <label htmlFor="skport-capture-text">Paste captured import data</label>
              <textarea
                id="skport-capture-text"
                value={skportImportText}
                onChange={(event) => {
                  setSkportImportText(event.target.value);
                  setSkportImportPreview(null);
                  setSkportImportFileName(null);
                  setSkportImportError(null);
                }}
                placeholder="Paste the data copied by the SKPort capture helper"
                rows={4}
                spellCheck={false}
              />
              <button type="button" className="secondary" onClick={previewPastedSkportImport} disabled={!skportImportText.trim()}>
                Preview pasted capture
              </button>
            </div>
            <div className="toolbarActions syncActions">
              <button type="button" className="secondary" onClick={exportScenario}>Export backup JSON</button>
              <label className="secondary upload">Choose JSON/HAR fallback<input type="file" accept="application/json,.json,.har" onChange={previewSkportImport} /></label>
            </div>
            {skportImportFileName && <p className="syncFileName">Selected: {skportImportFileName}</p>}
            {skportImportError && <div className="messageBar error"><p>{skportImportError}</p></div>}
            {skportImportPreview && (
              <div className="syncPreview" aria-label="SKPort import preview">
                <div className="panelHeader panelHeaderWide">
                  <div>
                    <p className="eyebrow">Preview</p>
                    <h3>{skportImportPreview.completeRoster ? "Complete roster capture" : "Partial roster capture"}</h3>
                  </div>
                  <span className="miniStat">{skportImportPreview.matchedOperatorCount} matched</span>
                </div>
                <div className="syncPreviewStats">
                  <div><span>Operators in file</span><strong>{skportImportPreview.sourceOperatorCount}{skportImportPreview.reportedOperatorCount != null ? ` / ${skportImportPreview.reportedOperatorCount} reported` : ""}</strong></div>
                  <div><span>Loadouts captured</span><strong>{skportImportPreview.loadoutOperatorCount} / {skportImportPreview.matchedOperatorCount}</strong></div>
                  <div><span>Weapons reported</span><strong>{skportImportPreview.weaponCount}</strong></div>
                  <div><span>Gear quantity</span><strong>{skportImportPreview.gearCount}</strong></div>
                  <div><span>Tactical quantity</span><strong>{skportImportPreview.tacticalItemCount}</strong></div>
                  <div><span>Material types</span><strong>{skportImportPreview.inventorySnapshot?.materials?.length ?? 0}</strong></div>
                  <div><span>Base Skills synced</span><strong>{skportImportPreview.characters.filter((character) => character.baseSkillStates).length} operators</strong></div>
                </div>
                <div className="messageBar warning syncPreviewWarnings">
                  {skportImportPreview.warnings.map((warning) => <p key={warning}>{warning}</p>)}
                </div>
              </div>
            )}
            <label className="toggle syncConsent">
              <input type="checkbox" checked={skportImportConsent} onChange={(event) => setSkportImportConsent(event.target.checked)} />
              <span>I understand this is unofficial, have made any backup I need, and want to overwrite the fields listed above.</span>
            </label>
            <div className="toolbarActions syncActions">
              <button type="button" onClick={confirmSkportImport} disabled={!skportImportConsent || (!skportImportPreview && !skportImportText.trim())}>Apply one-time import</button>
              <button type="button" className="secondary" onClick={closeSkportImport}>Cancel</button>
            </div>
          </div>
        </section>
      )}

      {messages.length > 0 && <section className="messageBar">{messages.map((message) => <p key={message}>{message}</p>)}</section>}
      {validationWarnings.length > 0 && (
        <section className="messageBar warning">
          {renderValidationIssueList(validationWarnings, "warning")}
        </section>
      )}
      {validationErrors.length > 0 && (
        <section className="messageBar error">
          {renderValidationIssueList(validationErrors, "error")}
        </section>
      )}

      <section className="tabShell">
        <div className="tabBar" role="tablist" aria-label="Workspace sections">
          {tabOptions.map((tab) => (
            <button
              key={tab.id}
              id={`${tab.id}-tab`}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              aria-controls={`${tab.id}-panel`}
              className={`tabButton ${activeTab === tab.id ? "active" : ""}`}
              onClick={() => setActiveTab(tab.id)}
            >
              <span>{tab.label}</span>
              <small>{tab.detail}</small>
            </button>
          ))}
        </div>

        {activeTab === "roster" && selectedOperator && (
          <section id="roster-panel" role="tabpanel" aria-labelledby="roster-tab" className="workspacePanel">
            <div className="panelHeader panelHeaderWide">
              <div>
                <p className="eyebrow">Roster</p>
                <h2>Operator portraits</h2>
              </div>
              <span>{ownedOperators.length} owned / {catalog.operators.length} bundled</span>
            </div>

            <div className="rosterWorkspace">
              <div className="rosterBrowser">
                <div className="rosterToolbar">
                  <label className="pill grow rosterSearchField">
                    <span>Search roster</span>
                    <input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search by operator name or id" />
                  </label>
                  <label className="pill rosterFilterField">
                    <span>Owned state</span>
                    <select value={rosterOwnedFilter} onChange={(event) => setRosterOwnedFilter(event.target.value as RosterOwnedFilter)}>
                      <option value="all">All operators</option>
                      <option value="owned">Owned only</option>
                      <option value="unowned">Unowned only</option>
                    </select>
                  </label>
                  <label className="pill rosterFilterField">
                    <span>Facility focus</span>
                    <select value={rosterFacilityFilter} onChange={(event) => setRosterFacilityFilter(event.target.value as RosterFacilityFilter)}>
                      <option value="all">Any room</option>
                      {rosterFacilityOptions.map((facilityKind) => (
                        <option key={facilityKind} value={facilityKind}>{formatLabel(facilityKind)}</option>
                      ))}
                    </select>
                  </label>
                  <label className="pill rosterSortField">
                    <span>Sort roster</span>
                    <select value={rosterSort} onChange={(event) => setRosterSort(event.target.value as RosterSortMode)}>
                      <option value="default">Default</option>
                      <option value="alphabetical">Alphabetical</option>
                      <option value="level">Level</option>
                      <option value="skill">Skill</option>
                    </select>
                  </label>
                </div>

                <div className="rosterStats">
                  <article><span>Showing</span><strong>{filteredOperators.length}</strong></article>
                  {rosterOwnedFilter === "all" && <article><span>Matching owned</span><strong>{filteredOwnedOperatorsCount}</strong></article>}
                  <article><span>Selected</span><strong>{selectedOperator.name}</strong></article>
                </div>

                <div className="rosterGridScroller">
                  {filteredOperators.length > 0 ? (
                    <div className="portraitGrid">
                      {filteredOperators.map(({ operator, owned }) => (
                        <button
                          key={operator.id}
                          type="button"
                          className={`portraitTile ${selectedOperator.id === operator.id ? "active" : ""} ${owned?.owned ? "owned" : "unowned"}`}
                          onClick={() => setSelectedOperatorId(operator.id)}
                        >
                          <div className="portraitFrame">
                            <OperatorPortrait catalog={catalog} operator={operator} className="portraitAvatar" />
                            <HoverTooltip
                              label={owned?.owned ? `Owned operator, level ${owned.level}` : "Unowned operator"}
                              className={`portraitCorner portraitStatus ${owned?.owned ? "level" : "locked"}`}
                              tooltip={owned?.owned
                                ? "Marked as owned. This operator can be assigned in optimization and considered for unlock recommendations."
                                : "Not marked as owned. Saved level, promotion, and skill settings remain, but this operator is excluded from optimization until Owned is enabled."}
                            >
                              {owned?.owned
                                ? <><span className="portraitStatusLabel">Lv</span><strong>{owned.level}</strong></>
                                : <span className="portraitStatusLabel">Unowned</span>}
                            </HoverTooltip>
                            <span className="portraitCorner portraitSkills">
                              {operator.baseSkills.map((skill) => {
                                const skillRank = owned?.baseSkillStates.find((entry) => entry.skillId === skill.id)?.unlockedRank ?? 0;
                                return (
                                  <SkillIconBadge
                                    key={`${operator.id}-${skill.id}`}
                                    catalog={catalog}
                                    skill={skill}
                                    rank={skillRank}
                                    hideWhenLocked
                                  />
                                );
                              })}
                            </span>
                          </div>
                          <span className="portraitLabel">{operator.name}</span>
                          <span className="portraitMeta">{operator.className} | {getPromotionTierLabel(owned?.promotionTier ?? 0)}</span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="status rosterEmptyState">No operators match the current search and filters.</p>
                  )}
                </div>
              </div>

              <aside className="operatorEditor">
                <div className="operatorEditorHeader">
                  <div className="operatorEditorIdentity">
                    <OperatorPortrait catalog={catalog} operator={selectedOperator} className="detailAvatar" />
                    <div>
                      <p className="operatorName">{selectedOperator.name}</p>
                      <p className="operatorMeta">{selectedOperator.className} | {selectedOperator.rarity} star | {selectedOperator.dataConfidence ?? "verified"}</p>
                    </div>
                  </div>
                  <label className="toggle editorToggle">
                    <input
                      type="checkbox"
                      checked={selectedOwnedState?.owned ?? false}
                      onChange={(event) => updateScenario((current) => replaceRosterEntry(current, selectedOperator.id, (entry) => ({
                        ...entry,
                        owned: event.target.checked,
                      })))}
                    />
                    <span>Owned</span>
                  </label>
                </div>

                <div className="editorStats">
                  <article><span>Status</span><strong>{selectedOwnedState?.owned ? "Owned" : "Unowned"}</strong></article>
                  <article><span>Promotion</span><strong>{getPromotionTierLabel(selectedOwnedState?.promotionTier ?? 0)}</strong></article>
                  <article><span>Unlocked skills</span><strong>{selectedOwnedState?.baseSkillStates.filter((entry) => entry.unlockedRank > 0).length ?? 0}/{selectedOperator.baseSkills.length}</strong></article>
                </div>

                {!selectedOwnedState?.owned && (
                  <p className="editorHint">You can preconfigure level, promotion, and Base Skills before marking this operator as owned. These values stay saved for planning, but the operator does not count as owned until you enable the toggle.</p>
                )}

                <div className="numericRow">
                  <label>
                    <span>Level</span>
                    <input
                      type="number"
                      min={1}
                      max={MAX_OPERATOR_LEVEL}
                      value={selectedOwnedState?.level ?? 1}
                      onChange={(event) => updateScenario((current) => replaceRosterEntry(current, selectedOperator.id, (entry) => ({
                        ...entry,
                        level: clampOperatorLevel(Number(event.target.value)),
                      })))}
                    />
                  </label>
                  <label>
                    <span>Promotion</span>
                    <select
                      value={selectedOwnedState?.promotionTier ?? 0}
                      onChange={(event) => updateScenario((current) => replaceRosterEntry(current, selectedOperator.id, (entry) => ({
                        ...entry,
                        promotionTier: Number(event.target.value) as 0 | 1 | 2 | 3 | 4,
                      })))}
                    >
                      <option value={0}>Base</option>
                      <option value={1}>Elite 1</option>
                      <option value={2}>Elite 2</option>
                      <option value={3}>Elite 3</option>
                      <option value={4}>Elite 4</option>
                    </select>
                  </label>
                </div>

                <p className="editorHint editorHintSubtle">Level and promotion are used to estimate what it takes to unlock the next Base Skill rank. Base Skill unlocks depend on meeting the prerequisite level, reaching the required Elite tier, and then unlocking the skill itself.</p>

                {selectedOwnedState?.skportSnapshot && (
                  <section className="syncedLoadout" aria-label={`${selectedOperator.name} SKPort loadout`}>
                    <div className="panelHeader panelHeaderWide">
                      <div>
                        <p className="eyebrow">SKPort snapshot</p>
                        <h3>Equipped loadout</h3>
                      </div>
                      {selectedOwnedState.skportSnapshot.potentialLevel != null && (
                        <span className="miniStat">Potential {selectedOwnedState.skportSnapshot.potentialLevel}</span>
                      )}
                    </div>
                    <div className="syncedLoadoutGrid">
                      <div>
                        <span>Weapon</span>
                        <strong>{selectedOwnedState.skportSnapshot.weapon?.name ?? selectedOwnedState.skportSnapshot.weapon?.id ?? "Not reported"}</strong>
                        {selectedOwnedState.skportSnapshot.weapon?.level != null && <small>Level {selectedOwnedState.skportSnapshot.weapon.level}</small>}
                      </div>
                      <div>
                        <span>Gear</span>
                        <strong>{selectedOwnedState.skportSnapshot.gear.length} equipped piece{selectedOwnedState.skportSnapshot.gear.length === 1 ? "" : "s"}</strong>
                        <small>{selectedOwnedState.skportSnapshot.gear.map((gear) => gear.name ?? gear.id).join(", ") || "Not reported"}</small>
                      </div>
                      <div>
                        <span>Tactical item</span>
                        <strong>{selectedOwnedState.skportSnapshot.tacticalItem?.name ?? selectedOwnedState.skportSnapshot.tacticalItem?.id ?? "Not reported"}</strong>
                      </div>
                      <div>
                        <span>Combat skills</span>
                        <strong>{selectedOwnedState.skportSnapshot.combatSkills.length} reported</strong>
                      </div>
                    </div>
                    <p className="editorHint editorHintSubtle">Reference only. Equipped loadout data is preserved in JSON exports but is not currently used by Dijiang assignment scoring.</p>
                  </section>
                )}

                <div className="skillGrid editorSkillGrid">
                  {selectedOperator.baseSkills.map((skill) => {
                    const state = selectedOwnedState?.baseSkillStates.find((entry) => entry.skillId === skill.id);
                    return (
                      <article key={skill.id} className="skillCard">
                        <div className="skillHeader">
                          <div className="skillSummary">
                            <SkillIconBadge
                              catalog={catalog}
                              skill={skill}
                              rank={state?.unlockedRank ?? 0}
                              className="skillBadgeLarge skillBadgePlain"
                              showOverlay={false}
                            />
                            <div>
                              <strong>{skill.name}</strong>
                              <p>{formatLabel(skill.facilityKind)} | {skill.dataConfidence ?? "verified"}</p>
                            </div>
                          </div>
                          <select
                            value={state?.unlockedRank ?? 0}
                            onChange={(event) => updateScenario((current) => replaceRosterEntry(current, selectedOperator.id, (entry) => ({
                              ...entry,
                              baseSkillStates: entry.baseSkillStates.map((baseSkill) => baseSkill.skillId === skill.id
                                ? { ...baseSkill, unlockedRank: Number(event.target.value) as 0 | 1 | 2 }
                                : baseSkill),
                            })))}
                          >
                            <option value={0}>Locked (-)</option>
                            <option value={1}>{getRankLabel(skill, 1)}</option>
                            <option value={2}>{getRankLabel(skill, 2)}</option>
                          </select>
                        </div>
                        <p className="skillBody">{describeSkill(skill)}</p>
                      </article>
                    );
                  })}
                </div>
              </aside>
            </div>
          </section>
        )}

        {activeTab === "planner" && (
          <section id="planner-panel" role="tabpanel" aria-labelledby="planner-tab" className="workspacePanel plannerPanel">
            <div className="panelHeader panelHeaderWide">
              <div>
                <p className="eyebrow">Planner</p>
                <h2>Dijiang layout</h2>
              </div>
              <span>{scenario.facilities.hardAssignments.length} hard assignment{scenario.facilities.hardAssignments.length === 1 ? "" : "s"}</span>
            </div>

            {scenario.options.shiftRotation?.enabled && <ShiftRotationControls scenario={scenario} rooms={roomOptions}
              onModeChange={(scheduleMode) => updateScenario((current) => ({ ...current,
                options: { ...current.options, shiftRotation: { ...current.options.shiftRotation!, scheduleMode } },
              }))}
              onChange={(roomId, schedule) => updateScenario((current) => ({ ...current,
                options: { ...current.options, shiftRotation: { ...current.options.shiftRotation, enabled: true,
                  schedules: { ...current.options.shiftRotation?.schedules, [roomId]: schedule },
                } },
              }))} />}
            <div className="plannerGrid">
              <article className="roomCard plannerRoomCard plannerRoomCardWide">
                <div className="plannerRoomBody">
                  <div className="plannerRoomIntro">
                    <div className="facilityHeader">
                      <div>
                        <h3>Control Nexus</h3>
                        <p>{facilitiesByKind.get("control_nexus")?.unlockHint}</p>
                      </div>
                      <span className="miniStat">{getRoomSlotCap(catalog, "control_nexus", scenario.facilities.controlNexus.level, scenario.facilities.controlNexus.level)} slots</span>
                    </div>
                    <div className="plannerStatRow">
                      <div className="plannerStatCell">
                        <span>Unlocks online</span>
                        <strong>{roomOptions.length - 1} rooms</strong>
                      </div>
                    </div>
                  </div>
                  <div className="plannerCellGrid plannerCellGridCompact">
                    <label className="plannerCell">
                      <span>Level</span>
                      <input
                        type="number"
                        min={1}
                        max={5}
                        value={scenario.facilities.controlNexus.level}
                        onChange={(event) => updateScenario((current) => ({
                          ...current,
                          facilities: {
                            ...current.facilities,
                            controlNexus: { level: Number(event.target.value) as 1 | 2 | 3 | 4 | 5 },
                          },
                        }))}
                      />
                    </label>
                    <div className="plannerCell plannerInfoCell">
                      <span>Manufacturing unlocks</span>
                      <strong>{unlockedManufacturingRoomCount} / {scenario.facilities.manufacturingCabins.length}</strong>
                    </div>
                    <div className="plannerCell plannerInfoCell">
                      <span>Growth unlocks</span>
                      <strong>{unlockedGrowthRoomCount} / {scenario.facilities.growthChambers.length}</strong>
                    </div>
                    <div className="plannerCell plannerInfoCell">
                      <span>Reception</span>
                      <strong>{unlockedReceptionRoomCount > 0 ? "Available" : "Locked"}</strong>
                    </div>
                  </div>
                </div>
              </article>

              {scenario.facilities.receptionRoom && (
                <article className="roomCard plannerRoomCard">
                  {(() => {
                    const roomLocked = unlockedReceptionRoomCount === 0;
                    return (
                      <div className="plannerRoomBody">
                        <div className="plannerRoomIntro">
                          <div className="facilityHeader">
                            <div>
                              <h3>Reception Room</h3>
                              <p>{facilitiesByKind.get("reception_room")?.unlockHint}</p>
                            </div>
                            <span className="miniStat">{getRoomSlotCap(catalog, "reception_room", scenario.facilities.receptionRoom.level, scenario.facilities.controlNexus.level)} slots</span>
                          </div>
                        {roomLocked && (
                          <p className="roomMeta">
                            {scenario.facilities.receptionRoom.enabled
                              ? "Saved as enabled for later. The room stays inactive until Control Nexus level 3."
                              : "You can preconfigure this room now. It stays inactive until Control Nexus level 3."}
                          </p>
                        )}
                        <div className="plannerStatRow">
                          <div className="plannerStatCell">
                            <span>Status</span>
                            <strong>{roomLocked ? "Locked" : scenario.facilities.receptionRoom.enabled ? "Enabled" : "Disabled"}</strong>
                            </div>
                            <div className="plannerStatCell">
                              <span>Level cap</span>
                              <strong>{Math.max(receptionLevelCap, 1)}</strong>
                            </div>
                          </div>
                        </div>
                        <div className="plannerCellGrid plannerConfigRow">
                          <label className="plannerCell plannerToggleCell">
                            <span>Enabled</span>
                            <input
                              id={getRoomControlTargetId("reception-1", "enabled")}
                              type="checkbox"
                              checked={scenario.facilities.receptionRoom.enabled}
                              className={validationWarningTargetIds.has(getRoomControlTargetId("reception-1", "enabled")) ? "validationTargetWarning" : ""}
                              data-warning-target={flashedValidationTargetId === getRoomControlTargetId("reception-1", "enabled") ? "flash" : undefined}
                              onChange={(event) => updateScenario((current) => current.facilities.receptionRoom ? ({
                                ...current,
                                facilities: {
                                  ...current.facilities,
                                  receptionRoom: {
                                    ...current.facilities.receptionRoom,
                                    enabled: event.target.checked,
                                  },
                                },
                              }) : current)}
                            />
                          </label>
                          <label className="plannerCell">
                            <span>Level</span>
                            <input
                              id={getRoomControlTargetId("reception-1", "level")}
                              type="number"
                              min={1}
                              max={Math.max(receptionMaxLevel, 1)}
                              value={scenario.facilities.receptionRoom.level}
                              className={validationWarningTargetIds.has(getRoomControlTargetId("reception-1", "level")) ? "validationTargetWarning" : ""}
                              data-warning-target={flashedValidationTargetId === getRoomControlTargetId("reception-1", "level") ? "flash" : undefined}
                              onChange={(event) => updateScenario((current) => current.facilities.receptionRoom ? ({
                                ...current,
                                facilities: {
                                  ...current.facilities,
                                  receptionRoom: {
                                    ...current.facilities.receptionRoom,
                                    level: Number(event.target.value) as 1 | 2 | 3,
                                  },
                                },
                              }) : current)}
                            />
                          </label>
                        </div>
                      </div>
                    );
                  })()}
                </article>
              )}

              {scenario.facilities.manufacturingCabins.map((room, index) => {
                const recipe = room.fixedRecipeId ? recipesById.get(room.fixedRecipeId) : undefined;
                const roomLocked = index >= unlockedManufacturingRoomCount;
                return (
                  <article className="roomCard plannerRoomCard" key={room.id}>
                    <div className="plannerRoomBody">
                      <div className="plannerRoomIntro">
                        <div className="facilityHeader">
                          <div>
                            <h3>Manufacturing Cabin {index + 1}</h3>
                            <p>{facilitiesByKind.get("manufacturing_cabin")?.unlockHint}</p>
                          </div>
                          <span className="miniStat">{getRoomSlotCap(catalog, "manufacturing_cabin", room.level, scenario.facilities.controlNexus.level)} slots</span>
                        </div>
                        <div className="plannerStatRow">
                          <div className="plannerStatCell">
                            <span>Status</span>
                            <strong>{roomLocked ? "Locked" : room.enabled ? "Enabled" : "Disabled"}</strong>
                          </div>
                          <div className="plannerStatCell">
                            <span>Level cap</span>
                            <strong>{manufacturingLevelCap}</strong>
                          </div>
                        </div>
                      </div>
                      {roomLocked && (
                        <p className="roomMeta">
                          {room.enabled
                            ? "Saved as enabled for later. The room stays inactive until Control Nexus level 3."
                            : "You can preconfigure this room now. It stays inactive until Control Nexus level 3."}
                        </p>
                      )}
                      <div className="plannerCellGrid plannerConfigRow">
                        <label className="plannerCell plannerToggleCell">
                          <span>Enabled</span>
                          <input
                            id={getRoomControlTargetId(room.id, "enabled")}
                            type="checkbox"
                            checked={room.enabled}
                            className={validationWarningTargetIds.has(getRoomControlTargetId(room.id, "enabled")) ? "validationTargetWarning" : ""}
                            data-warning-target={flashedValidationTargetId === getRoomControlTargetId(room.id, "enabled") ? "flash" : undefined}
                            onChange={(event) => updateScenario((current) => ({
                              ...current,
                              facilities: {
                                ...current.facilities,
                                manufacturingCabins: current.facilities.manufacturingCabins.map((entry) => entry.id === room.id ? { ...entry, enabled: event.target.checked } : entry),
                              },
                            }))}
                          />
                        </label>
                        <label className="plannerCell">
                          <span>Level</span>
                          <input
                            id={getRoomControlTargetId(room.id, "level")}
                            type="number"
                            min={1}
                            max={Math.max(manufacturingMaxLevel, 1)}
                            value={room.level}
                            className={validationWarningTargetIds.has(getRoomControlTargetId(room.id, "level")) ? "validationTargetWarning" : ""}
                            data-warning-target={flashedValidationTargetId === getRoomControlTargetId(room.id, "level") ? "flash" : undefined}
                            onChange={(event) => updateScenario((current) => ({
                              ...current,
                              facilities: {
                                ...current.facilities,
                                manufacturingCabins: current.facilities.manufacturingCabins.map((entry) => entry.id === room.id ? { ...entry, level: Number(event.target.value) as 1 | 2 | 3 } : entry),
                              },
                            }))}
                          />
                        </label>
                      </div>
                      <div className="plannerCellGrid plannerConfigRow plannerConfigRowWide">
                        <label className="plannerCell plannerCellWide">
                          <span>Recipe</span>
                          <select
                            id={getRoomControlTargetId(room.id, "recipe")}
                            value={room.fixedRecipeId ?? ""}
                            className={validationWarningTargetIds.has(getRoomControlTargetId(room.id, "recipe")) ? "validationTargetWarning" : ""}
                            data-warning-target={flashedValidationTargetId === getRoomControlTargetId(room.id, "recipe") ? "flash" : undefined}
                            onChange={(event) => updateScenario((current) => ({
                              ...current,
                              facilities: {
                                ...current.facilities,
                                manufacturingCabins: current.facilities.manufacturingCabins.map((entry) => entry.id === room.id ? { ...entry, fixedRecipeId: event.target.value || undefined } : entry),
                              },
                            }))}
                          >
                            <option value="">No recipe</option>
                            {catalog.recipes.filter((entry) => entry.facilityKind === "manufacturing_cabin").map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                          </select>
                          <small className="plannerCellNote">{roomLocked ? "Saved for later. Optimization ignores this room until Control Nexus level 3." : recipe ? `${formatLabel(recipe.productKind)} | ${formatDurationMinutes(recipe.baseDurationMinutes)} | output ${recipe.outputAmount ?? "?"}` : "No recipe selected"}</small>
                        </label>
                      </div>
                    </div>
                  </article>
                );
              })}

              {scenario.facilities.growthChambers.map((room, index) => {
                const growthSlotCap = getGrowthSlotCap(catalog, room.level);
                const roomLocked = index >= unlockedGrowthRoomCount;
                return (
                  <article className="roomCard plannerRoomCard plannerRoomCardWide" key={room.id}>
                    <div className="plannerRoomBody plannerRoomBodyWide">
                      <div className="plannerRoomIntro">
                        <div className="facilityHeader">
                          <div>
                            <h3>Growth Chamber {index + 1}</h3>
                            <p>{facilitiesByKind.get("growth_chamber")?.unlockHint}</p>
                          </div>
                          <span className="miniStat">{getRoomSlotCap(catalog, "growth_chamber", room.level, scenario.facilities.controlNexus.level)} slots</span>
                        </div>
                        {roomLocked && (
                          <p className="roomMeta">
                            {room.enabled
                              ? "Saved as enabled for later. The room stays inactive until Control Nexus level 2."
                              : "You can preconfigure this room now. It stays inactive until Control Nexus level 2."}
                          </p>
                        )}
                        <div className="plannerStatRow">
                          <div className="plannerStatCell">
                            <span>Status</span>
                            <strong>{roomLocked ? "Locked" : room.enabled ? "Enabled" : "Disabled"}</strong>
                          </div>
                          <div className="plannerStatCell">
                            <span>Growth slots</span>
                            <strong>{growthSlotCap}</strong>
                          </div>
                          <div className="plannerStatCell">
                            <span>Level cap</span>
                            <strong>{Math.max(growthLevelCap, 1)}</strong>
                          </div>
                        </div>
                      </div>
                      <div className="plannerCellGrid plannerConfigRow">
                        <label className="plannerCell plannerToggleCell">
                          <span>Enabled</span>
                          <input
                            id={getRoomControlTargetId(room.id, "enabled")}
                            type="checkbox"
                            checked={room.enabled}
                            className={validationWarningTargetIds.has(getRoomControlTargetId(room.id, "enabled")) ? "validationTargetWarning" : ""}
                            data-warning-target={flashedValidationTargetId === getRoomControlTargetId(room.id, "enabled") ? "flash" : undefined}
                            onChange={(event) => updateScenario((current) => ({
                              ...current,
                              facilities: {
                                ...current.facilities,
                                growthChambers: current.facilities.growthChambers.map((entry) => entry.id === room.id ? { ...entry, enabled: event.target.checked } : entry),
                              },
                            }))}
                          />
                        </label>
                        <label className="plannerCell">
                          <span>Level</span>
                          <input
                            id={getRoomControlTargetId(room.id, "level")}
                            type="number"
                            min={1}
                            max={Math.max(growthMaxLevel, 1)}
                            value={room.level}
                            className={validationWarningTargetIds.has(getRoomControlTargetId(room.id, "level")) ? "validationTargetWarning" : ""}
                            data-warning-target={flashedValidationTargetId === getRoomControlTargetId(room.id, "level") ? "flash" : undefined}
                            onChange={(event) => updateScenario((current) => ({
                              ...current,
                              facilities: {
                                ...current.facilities,
                                growthChambers: current.facilities.growthChambers.map((entry) => entry.id === room.id ? { ...entry, level: Number(event.target.value) as 1 | 2 | 3 } : entry),
                              },
                            }))}
                          />
                        </label>
                      </div>
                      <div
                        className={`plannerSlotGrid ${validationWarningTargetIds.has(getGrowthSlotsGroupTargetId(room.id)) ? "validationTargetWarningGroup" : ""}`}
                        id={getGrowthSlotsGroupTargetId(room.id)}
                        data-warning-target={flashedValidationTargetId === getGrowthSlotsGroupTargetId(room.id) ? "flash" : undefined}
                        tabIndex={-1}
                      >
                        {Array.from({ length: growthSlotCap }, (_, slotIndex) => {
                          const selectedRecipe = room.fixedRecipeIds?.[slotIndex]
                            ? recipesById.get(room.fixedRecipeIds[slotIndex]!)
                            : undefined;
                          return (
                            <label className="plannerCell" key={`${room.id}-growth-slot-${slotIndex}`}>
                              <span>Growth Slot {slotIndex + 1}</span>
                              <select
                                id={getGrowthSlotTargetId(room.id, slotIndex)}
                                value={room.fixedRecipeIds?.[slotIndex] ?? ""}
                                className={validationWarningTargetIds.has(getGrowthSlotTargetId(room.id, slotIndex)) ? "validationTargetWarning" : ""}
                                data-warning-target={flashedValidationTargetId === getGrowthSlotTargetId(room.id, slotIndex) ? "flash" : undefined}
                                onChange={(event) => updateScenario((current) => ({
                                  ...current,
                                  facilities: {
                                    ...current.facilities,
                                    growthChambers: current.facilities.growthChambers.map((entry) => {
                                      if (entry.id !== room.id) {
                                        return entry;
                                      }
                                      const nextRecipeIds = [...(entry.fixedRecipeIds ?? [])];
                                      if (event.target.value) {
                                        nextRecipeIds[slotIndex] = event.target.value;
                                      } else {
                                        nextRecipeIds.splice(slotIndex, 1);
                                      }
                                      return { ...entry, fixedRecipeIds: nextRecipeIds.filter(Boolean) };
                                    }),
                                  },
                                }))}
                              >
                                <option value="">Empty slot</option>
                                {catalog.recipes.filter((entry) => entry.facilityKind === "growth_chamber").map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                              </select>
                              <small className="plannerCellNote">
                                {roomLocked
                                  ? "Saved for later. Optimization ignores this room until Control Nexus level 2."
                                  : selectedRecipe
                                    ? `${formatLabel(selectedRecipe.productKind)} | ${formatDurationMinutes(selectedRecipe.baseDurationMinutes)} | output ${selectedRecipe.outputAmount ?? "?"}`
                                    : "Empty slot"}
                              </small>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>

            <article className="roomCard plannerRoomCard plannerRoomCardWide">
              <div className="plannerRoomBody plannerRoomBodyWide">
                <div className="plannerRoomIntro">
                  <div className="facilityHeader">
                    <div>
                      <h3>Hard assignments</h3>
                      <p>Optional overrides. Leave this empty to let the optimizer place everyone freely.</p>
                      {scenario.options.shiftRotation?.enabled && <p>Up to 3 operators per shift, or 6 per facility at maximum capacity. New pins use an available shift automatically.</p>}
                    </div>
                    <span className="miniStat">{scenario.facilities.hardAssignments.length} pinned</span>
                  </div>
                  <div className="plannerStatRow">
                    <div className="plannerStatCell">
                      <span>Owned operators</span>
                      <strong>{ownedOperators.length}</strong>
                    </div>
                    <div className="plannerStatCell">
                      <span>Target rooms</span>
                      <strong>{roomOptions.length}</strong>
                    </div>
                  </div>
                </div>
                <div className="hardAssignmentGrid">
                  {scenario.facilities.hardAssignments.map((assignment, index) => {
                    const currentOperatorName = operatorsById.get(assignment.operatorId)?.name ?? assignment.operatorId;
                    const operatorOptionIds = Array.from(
                      new Set([
                        assignment.operatorId,
                        ...getAvailableHardAssignmentOperatorIds(ownedOperators, scenario.facilities.hardAssignments, index),
                      ].filter(Boolean)),
                    );

                    return (
                      <div
                        className={`hardAssignmentRow ${validationWarningTargetIds.has(getHardAssignmentTargetId(assignment.operatorId)) ? "validationTargetWarningGroup" : ""}`}
                        key={index}
                        id={firstHardAssignmentIndexByOperatorId.get(assignment.operatorId) === index ? getHardAssignmentTargetId(assignment.operatorId) : undefined}
                        data-warning-target={flashedValidationTargetId === getHardAssignmentTargetId(assignment.operatorId) ? "flash" : undefined}
                        tabIndex={-1}
                      >
                        <label className="plannerCell">
                          <span>Operator</span>
                          <select
                            value={assignment.operatorId}
                            onChange={(event) => updateScenario((current) => ({
                              ...current,
                              facilities: {
                                ...current.facilities,
                                hardAssignments: current.facilities.hardAssignments.map((entry, entryIndex) => entryIndex === index ? { ...entry, operatorId: event.target.value } : entry),
                              },
                            }))}
                          >
                            {operatorOptionIds.map((operatorId) => (
                              <option key={operatorId} value={operatorId}>{operatorsById.get(operatorId)?.name ?? operatorId}</option>
                            ))}
                          </select>
                        </label>
                        <label className="plannerCell">
                          <span>Room</span>
                          <select
                            value={assignment.roomId}
                            onChange={(event) => updateScenario((current) => ({
                              ...current,
                              facilities: {
                                ...current.facilities,
                                hardAssignments: current.facilities.hardAssignments.map((entry, entryIndex) => entryIndex === index ? {
                                  ...entry,
                                  roomId: event.target.value,
                                  ...(current.options.shiftRotation?.enabled ? getAvailableHardAssignmentTarget(
                                    event.target.value, hardAssignmentSlotCaps.get(event.target.value) ?? 0,
                                    current.facilities.hardAssignments, true, index, entry.shift ?? "A",
                                  ) : {}),
                                } : entry),
                              },
                            }))}
                          >
                            {roomOptions.map((room) => <option key={room.id} value={room.id}>{room.label}</option>)}
                          </select>
                        </label>
                        {scenario.options.shiftRotation?.enabled ? <label className="plannerCell">
                          <span>Shift</span>
                          <select aria-label={`Shift for ${currentOperatorName}`} value={assignment.shift ?? "A"}
                            onChange={(event) => updateScenario((current) => ({ ...current,
                              facilities: { ...current.facilities, hardAssignments: current.facilities.hardAssignments.map((entry, entryIndex) =>
                                entryIndex === index ? { ...entry, shift: event.target.value as "A" | "B" } : entry) },
                            }))}>
                            <option value="A">Shift A</option><option value="B">Shift B</option>
                          </select>
                        </label> : assignment.shift === "B" && <small>Shift B pin saved; inactive while rotation is off.</small>}
                        <HoverTooltip
                          label={`Remove hard assignment for ${currentOperatorName}`}
                          className="hardAssignmentRemoveTooltip"
                          tooltip={`Remove hard assignment for ${currentOperatorName}`}
                        >
                        <button
                          type="button"
                          className="secondary hardAssignmentRemoveButton"
                          aria-label={`Remove hard assignment for ${currentOperatorName}`}
                          onClick={() => updateScenario((current) => ({
                            ...current,
                            facilities: {
                              ...current.facilities,
                              hardAssignments: current.facilities.hardAssignments.filter((_, entryIndex) => entryIndex !== index),
                            },
                          }))}
                        >
                          ×
                        </button>
                        </HoverTooltip>
                        <HardAssignmentWorkTimeControls operatorName={currentOperatorName} goal={assignment.workTimeGoal}
                          onChange={(workTimeGoal) => updateScenario((current) => ({ ...current,
                            facilities: { ...current.facilities, hardAssignments: current.facilities.hardAssignments.map((entry, entryIndex) =>
                              entryIndex === index ? { ...entry, workTimeGoal } : entry) },
                          }))} />
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    className="secondary hardAssignmentButton"
                    disabled={!nextHardAssignmentOperatorId || !nextHardAssignmentTarget}
                    onClick={() => updateScenario((current) => ({
                      ...current,
                      facilities: {
                        ...current.facilities,
                        hardAssignments: nextHardAssignmentOperatorId && nextHardAssignmentTarget
                          ? [
                              ...current.facilities.hardAssignments,
                              {
                                operatorId: nextHardAssignmentOperatorId,
                                ...nextHardAssignmentTarget,
                              },
                            ]
                          : current.facilities.hardAssignments,
                      },
                    }))}
                  >
                    Add hard assignment
                  </button>
                </div>
              </div>
            </article>
          </section>
        )}

        {activeTab === "results" && (
          <section id="results-panel" role="tabpanel" aria-labelledby="results-tab" className="workspacePanel resultPanel">
            <div className="panelHeader panelHeaderWide">
              <div>
                <p className="eyebrow">Results</p>
                <h2>Why this wins</h2>
              </div>
              <span>{completedResultsCount > 0 ? `${completedResultsCount} pane${completedResultsCount === 1 ? "" : "s"} ready` : "Waiting to run"}</span>
            </div>

            {result ? (
              <div className="resultWorkspace">
                <div className="resultTextNotes">
                  {result.search && <p className="status">{result.search.scheduleSearch
                    ? "Shift teams and daily schedules optimized. Best plan found; global optimality not proven."
                    : result.search.complete
                    ? "Search complete: optimal for the current modeled objective."
                    : "Best assignment found; optimality not proven. More search effort may find a better plan."} {result.search.visitedNodes.toLocaleString()} states visited.</p>}
                  <p>Unstaffed slots use no operator and add no staffing or skill effects. Each operator appears once in the plan.</p>
                  <p>Room scores exclude the shipwide gain credited to Control Nexus. Working hours and outputs include its support.</p>
                  {scenario.options.shiftRotation?.enabled && <p>Facilities rotate only when both shifts have operators. A facility with one team uses normal operation and rests when Mood is depleted.</p>}
                </div>
                {(result.workTimeGoals?.length ?? 0) > 0 && <div className="resultWorkTimeGoals">
                  <h3>Hard Assignment work-time goals</h3>
                  <p className="subtle">Minimum-hour shortfalls take priority, then combined active hours for Maximize goals, then production. Hours include Mood and recovery. Shared shifts share the same schedule. Maximum hours are the best found, not a proven limit.</p>
                  <table>
                    <thead><tr><th>Operator</th><th>Goal</th><th>Estimated work/day</th><th>Result</th></tr></thead>
                    <tbody>{result.workTimeGoals!.map((goal, index) => <tr key={`${goal.operatorId}-${index}`}>
                      <td>{operatorsById.get(goal.operatorId)?.name ?? goal.operatorId}<br />
                        <small>{roomOptions.find((room) => room.id === goal.roomId)?.label ?? goal.roomId}{goal.shift ? ` · Shift ${goal.shift}` : ""}</small></td>
                      <td>{goal.mode === "minimum" ? `At least ${goal.requestedHoursPerDay}h/day` : "Maximize active time"}</td>
                      <td>{goal.status === "inactive" ? "—" : `${goal.workingHoursPerDay.toFixed(2)}h`}</td>
                      <td>{goal.status === "met" ? "Minimum met" : goal.status === "unmet" ? "Minimum unmet" : goal.status === "inactive" ? "Inactive assignment" : "Best hours found"}</td>
                    </tr>)}</tbody>
                  </table>
                </div>}
                {(result.unassignedOperators?.length ?? 0) > 0 && <details className="resultSummary">
                  <summary>Unused owned operators ({result.unassignedOperators!.length})</summary>
                  <ul>{result.unassignedOperators!.map((entry) => <li key={entry.operatorId}>
                    <strong>{operatorsById.get(entry.operatorId)?.name ?? entry.operatorId}</strong>: {entry.reasons.join(" ")}
                  </li>)}</ul>
                </details>}
                {optimizationSearchWarning && (
                  <article className="resultSummary resultAlertSummary">
                    <div className="panelHeader panelHeaderWide">
                      <div>
                        <p className="eyebrow">Optimization</p>
                        <h3>Search stopped</h3>
                      </div>
                      <span className="miniStat">{formatScorePoints(result.totalScore)} pts</span>
                    </div>
                    <div className="resultNotesGrid">
                      <p className="warningText resultNoteCell">{optimizationSearchWarning}</p>
                    </div>
                  </article>
                )}

                <div className="resultGrid">
                  {orderedResultRoomPlans.map((room) => {
                    const recipes = (room.chosenRecipeIds ?? [])
                      .map((recipeId) => recipesById.get(recipeId))
                      .filter((recipe): recipe is NonNullable<typeof recipe> => recipe != null);
                    const nonZeroRoomOutputs = Object.entries(room.projectedOutputs).filter(([, value]) => value > 0);
                    const roomWarnings = room.warnings.filter((warning) => !warning.startsWith("Optimization search stopped"));
                    const resultSlotCap = room.slotCap ?? getRoomSlotCap(
                      catalog,
                      room.roomKind,
                      room.roomLevel,
                      scenario.facilities.controlNexus.level,
                    );
                    const openSlotCount = Math.max(0, resultSlotCap - room.assignedOperatorIds.length);
                    return (
                      <article className="resultCard" key={room.roomId}>
                        <div className="resultHeader">
                          <div>
                            <h3>{roomLabelById.get(room.physicalRoomId ?? room.roomId) ?? room.physicalRoomId ?? room.roomId}{room.shift ? ` · Shift ${room.shift}` : ""}</h3>
                            <p>Lv{room.roomLevel}</p>
                            {scenario.options.shiftRotation?.enabled && !room.shift && <p>Normal operation</p>}
                            {room.shiftSchedule && <p>{formatShiftTime(room.shiftSchedule.startMinute)}–{formatShiftTime(room.shiftSchedule.endMinute)} · {room.scheduledHoursPerDay?.toFixed(0)}h scheduled</p>}
                          </div>
                          <span className="miniStat">{room.dataConfidence}</span>
                        </div>
                        {room.workingHoursPerDay !== undefined && <p className="shiftResultSummary">
                          Estimated work {room.workingHoursPerDay.toFixed(2)}h/day · {room.shift ? "Downtime" : "Rest"} {room.downtimeHoursPerDay?.toFixed(2)}h/day
                          {room.assignedOperatorIds.length > 0 && room.estimatedWorkHoursFromFullMood !== undefined && <><br />Single stint from full Mood: {room.estimatedWorkHoursFromFullMood === null ? "no Mood drain" : `${room.estimatedWorkHoursFromFullMood.toFixed(2)}h at estimated support`}</>}
                        </p>}
                        <div className="operatorChipList operatorChipGrid">
                          {room.assignedOperatorIds.map((operatorId, slotIndex) => {
                            const operator = operatorsById.get(operatorId);
                            const alternatives = room.alternativeOperatorIdsBySlot?.[slotIndex] ?? [];
                            return (
                              <div className="resultOperatorSlot" key={`${room.roomId}-${operatorId}`}>
                                <OperatorChip
                                  catalog={catalog}
                                  operator={operator}
                                  fallbackLabel={operatorId}
                                  meta={`${operator?.className ?? "Unknown"} | ${operator?.rarity ?? "?"} star`}
                                />
                                {alternatives.length > 0 && <TiedOptionsPopover catalog={catalog} operatorIds={alternatives}
                                  slotLabel={`slot ${slotIndex + 1}: ${operator?.name ?? operatorId}`} />}
                              </div>
                            );
                          })}
                          {Array.from({ length: openSlotCount }, (_, openIndex) => {
                            const slotIndex = room.assignedOperatorIds.length + openIndex;
                            const alternatives = room.alternativeOperatorIdsBySlot?.[slotIndex] ?? [];
                            return <div className="resultOperatorSlot" key={`${room.roomId}-any-${openIndex}`}>
                              <EmptyOperatorChip />
                              {alternatives.length > 0 && <TiedOptionsPopover catalog={catalog} operatorIds={alternatives}
                                slotLabel={`slot ${slotIndex + 1}: open slot`} />}
                            </div>;
                          })}
                        </div>
                        {recipes.length > 0 && (
                          <div className="resultRecipeList">
                            {recipes.map((recipe) => (
                              <span className="resultRecipeChip" key={`${room.roomId}-${recipe.id}`}>
                                <strong>{recipe.name}</strong>
                                <small>{formatLabel(recipe.productKind)}</small>
                              </span>
                            ))}
                          </div>
                        )}
                        {nonZeroRoomOutputs.length > 0 && (
                          <div className="resultDataGrid">
                            {nonZeroRoomOutputs.map(([productKind, value]) => (
                              <div className="resultDataCell" key={`${room.roomId}-${productKind}`}>
                                <span>{formatLabel(productKind)}</span>
                                <strong>{value.toFixed(2)}/hr</strong>
                              </div>
                            ))}
                          </div>
                        )}
                        <div className="resultMetricGrid resultMetricGridSecondary">
                          <div className="resultMetric">
                            <span>Total (pts)</span>
                            <strong>{formatScorePoints(room.projectedScore)}</strong>
                          </div>
                          <div className="resultMetric">
                            <span>Direct (pts)</span>
                            <strong>{formatScorePoints(room.scoreBreakdown.directProductionScore)}</strong>
                          </div>
                          <div className="resultMetric">
                            <span>Support (pts)</span>
                            <strong>{formatScorePoints(room.scoreBreakdown.supportRoomScore)}</strong>
                          </div>
                          <div className="resultMetric">
                            <span>Cross-room (pts)</span>
                            <strong>{formatScorePoints(room.scoreBreakdown.crossRoomBonusContribution)}</strong>
                          </div>
                        </div>
                        {(room.usedFallbackHeuristics || roomWarnings.length > 0) && (
                          <div className="resultNotesGrid">
                            {room.usedFallbackHeuristics && <p className="warningText resultNoteCell">Fallback heuristics were used for part of this room score.</p>}
                            {roomWarnings.map((warning) => <p className="warningText resultNoteCell" key={`${room.roomId}-${warning}`}>{warning}</p>)}
                          </div>
                        )}
                      </article>
                    );
                  })}
                </div>

                <article className="resultSummary">
                  <div className="panelHeader panelHeaderWide">
                    <div>
                      <p className="eyebrow">Optimization</p>
                      <h3>Scenario snapshot</h3>
                    </div>
                    <span className="miniStat">{result.roomPlans.some((room) => room.shift) && result.roomPlans.some((room) => !room.shift)
                      ? `${result.roomPlans.filter((room) => !room.shift).length} normal · ${result.roomPlans.filter((room) => room.shift).length} shifts planned`
                      : `${orderedResultRoomPlans.length} ${result.roomPlans.some((room) => room.shift) ? "shifts" : "rooms"} planned`}</span>
                  </div>
                  <div className="resultSummaryGrid">
                    <div className="resultMetric resultMetricHighlight">
                      <span>Total score (pts)</span>
                      <strong>{formatScorePoints(result.totalScore)}</strong>
                    </div>
                    <div className="resultMetric">
                      <span>Score model</span>
                      <strong>{result.supportWeightsVersion}</strong>
                    </div>
                    <div className="resultMetric">
                      <span>Warnings</span>
                      <strong>{result.warnings.length}</strong>
                    </div>
                    <div className="resultMetric">
                      <span>Tracked outputs</span>
                      <strong>{projectedOutputEntries.length}</strong>
                    </div>
                  </div>
                  <div className="summaryOutputs">
                    {projectedOutputEntries.map(([productKind, value]) => <span key={productKind}>{formatLabel(productKind)} {value.toFixed(2)}/hr</span>)}
                  </div>
                  {secondaryResultWarnings.length > 0 && (
                    <div className="resultNotesGrid">
                      {secondaryResultWarnings.map((warning) => <p className="warningText resultNoteCell" key={warning}>{warning}</p>)}
                    </div>
                  )}
                </article>
              </div>
            ) : (
              <p className="status">Run optimize to generate assignments, confidence, and recipe-backed output.</p>
            )}

            {recommendations && (
              <div className="recommendationStack">
                <div className="resultTextNotes">
                  {recommendations.searchComplete != null && <p className="status">{recommendations.searchComplete
                    ? "All unlocks evaluated individually. Best plans proven optimal for the modeled objective."
                    : "All unlocks evaluated individually. Gains compare the best plans found; global optimality is not proven."}</p>}
                  {recommendations.warnings?.map((warning) => <p className="warningText" key={warning}>{warning}</p>)}
                </div>
                <div className="panelHeader panelHeaderWide">
                  <div>
                    <p className="eyebrow">Recommendations</p>
                    <h3>Next unlocks</h3>
                  </div>
                  <span className="miniStat">{recommendationEntries.length} candidates</span>
                </div>
                <div className="resultSummaryGrid recommendationSummaryGrid">
                  <div className="resultMetric">
                    <span>Baseline score (pts)</span>
                    <strong>{formatScorePoints(recommendations.baselineScore)}</strong>
                  </div>
                  <div className="resultMetric">
                    <span>Ranking mode</span>
                    <strong>{formatLabel(recommendations.rankingMode)}</strong>
                  </div>
                </div>
                <div className="recommendationGrid">
                  {recommendationEntries.map((recommendation) => {
                  const operator = operatorsById.get(recommendation.action.operatorId);
                  const skill = operator?.baseSkills.find((entry) => entry.id === recommendation.action.skillId);
                  const extraNotes = getRecommendationExtraNotes(recommendation, operator?.name);
                  const transmutationPlan = recommendation.action.transmutationPlan;
                  const materialsToAcquire = transmutationPlan?.materialsToAcquire ?? recommendation.action.remainingMaterialCosts;
                  return (
                    <article className="resultCard recommendationCard" key={`${recommendation.action.operatorId}-${recommendation.action.skillId}`}>
                      <div className="resultHeader">
                        <div>
                          <OperatorChip
                            catalog={catalog}
                            operator={operator}
                            fallbackLabel={recommendation.action.operatorId}
                            meta={skill
                              ? (
                                  <span className="recommendationSkill">
                                    <SkillIconBadge
                                      catalog={catalog}
                                      skill={skill}
                                      rank={recommendation.action.targetRank}
                                      className="skillBadgeInline"
                                    />
                                    <span>{skill.name}</span>
                                  </span>
                                )
                              : recommendation.action.skillId}
                          />
                        </div>
                        <span className="miniStat">{formatScorePoints(recommendation.scoreDelta, true)} pts</span>
                      </div>
                      <div className="resultMetricGrid">
                        <div className="resultMetric">
                          <span>Score gain (pts)</span>
                          <strong>{formatScorePoints(recommendation.scoreDelta, true)}</strong>
                        </div>
                        {recommendation.effortScore != null && (
                          <div className="resultMetric">
                            <span>Effort score</span>
                            <strong>{recommendation.effortScore.toFixed(1)}</strong>
                          </div>
                        )}
                        <div className="resultMetric">
                          <span>ROI (pts/effort)</span>
                          <strong>{formatScorePoints(recommendation.roi)}</strong>
                        </div>
                        <div className="resultMetric">
                          <span>ETA</span>
                          <strong>{formatEstimatedDays(recommendation.estimatedDaysToUnlock)}</strong>
                        </div>
                      </div>
                      {(recommendation.projectedOutputChanges?.length ?? 0) > 0 && (
                        <div className="resultNotesGrid">
                          {recommendation.projectedOutputChanges?.map((change) => (
                            <p className="resultLine resultNoteCell" key={change.productKind}>{formatProjectedOutputChange(change)}</p>
                          ))}
                        </div>
                      )}
                      {recommendation.action.unlockHint && (
                        <div className="resultNotesGrid recommendationInfoGrid">
                          <p className="resultLine resultNoteCell">{recommendation.action.unlockHint}</p>
                        </div>
                      )}
                      <div className="resultDataGrid">
                        <div className="resultDataCell">
                          <span>Leveling</span>
                          <MaterialCostList catalog={catalog} costs={recommendation.action.levelMaterialCosts} />
                        </div>
                        <div className="resultDataCell">
                          <span>Promotion</span>
                          <MaterialCostList catalog={catalog} costs={recommendation.action.promotionMaterialCosts} />
                        </div>
                        <div className="resultDataCell">
                          <span>Skill</span>
                          <MaterialCostList catalog={catalog} costs={recommendation.action.skillMaterialCosts} />
                        </div>
                        {materialsToAcquire && (
                          <div className="resultDataCell">
                            <span>{transmutationPlan ? "Still needed with Transmute" : "Still needed after inventory"}</span>
                            {materialsToAcquire.length > 0
                              ? <MaterialCostList catalog={catalog} costs={materialsToAcquire} />
                              : <p>{transmutationPlan ? "Covered by inventory with Transmute" : "Covered by imported inventory"}</p>}
                          </div>
                        )}
                      </div>
                      {extraNotes.length > 0 && (
                        <div className="resultNotesGrid">
                          {extraNotes.map((note) => (
                            <p
                              className={`${note.includes("does not improve") || note.includes("No bundled upgrade cost") ? "warningText" : "resultLine"} resultNoteCell`}
                              key={`${recommendation.action.operatorId}-${recommendation.action.skillId}-${note}`}
                            >
                              {note}
                            </p>
                          ))}
                        </div>
                      )}
                    </article>
                  );
                  })}
                </div>
              </div>
            )}
          </section>
        )}
      </section>
    </main>
  );
}

export { App };
