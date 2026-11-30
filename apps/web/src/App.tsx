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
  formatOutputRateDelta,
  formatProjectedOutputChange,
  normalizeScenario,
} from "@endfield/optimizer";

import { createOptimizerWorker } from "./optimizer.worker.client";
import { SKPORT_CAPTURE_BOOKMARKLET } from "./skport-capture-bookmarklet";
import { ShiftRotationControls } from "./ShiftRotationControls";
import { HardAssignmentWorkTimeControls } from "./HardAssignmentWorkTimeControls";
import { createMaxedSetup, getMaxSkillRank, maxOperator } from "./maxed-setup";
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

type Notice = {
  kind?: "catalog";
  summary: string;
  details?: string[];
  tone?: "warning" | "error";
};

function MoreDetails({ children, label = "More details" }: { children: ReactNode; label?: string }) {
  return (
    <details className="moreDetails">
      <summary>{label}</summary>
      <div className="detailsBody">{children}</div>
    </details>
  );
}

function NoticeBanner({ notice }: { notice: Notice }) {
  return (
    <section className={`messageBar ${notice.tone ?? ""}`} aria-label={notice.summary}>
      <p role={notice.tone === "error" ? "alert" : "status"}>{notice.summary}</p>
      {notice.details && notice.details.length > 0 && (
        <MoreDetails>
          <ul>{[...new Set(notice.details)].map((detail) => <li key={detail}>{detail}</li>)}</ul>
        </MoreDetails>
      )}
    </section>
  );
}

function describeCatalogSync(
  catalog: GameCatalog,
  rosterUpdate: LiveRosterUpdateDocument,
  knownDraftOperatorIds: string[] = [],
): Notice[] {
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
  localStorage.setItem(CATALOG_SYNC_SEEN_KEY, JSON.stringify(nextState));
  const additions = [
    ...addedOperatorIds.map((id) => catalog.operators.find((operator) => operator.id === id)?.name ?? id),
    ...addedRecipeIds.map((id) => catalog.recipes.find((recipe) => recipe.id === id)?.name ?? id),
  ];
  if (additions.length === 0) return [];

  const labels = [
    addedOperatorIds.length > 0 && `${addedOperatorIds.length} operator${addedOperatorIds.length === 1 ? "" : "s"}`,
    addedRecipeIds.length > 0 && `${addedRecipeIds.length} Growth Chamber resource${addedRecipeIds.length === 1 ? "" : "s"}`,
  ].filter(Boolean);
  return [{ kind: "catalog", summary: `Catalog updated with ${labels.join(" and ")}.`, details: additions }];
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

type AppTab = "roster" | "planner" | "objectives" | "results";
type RosterSortMode = "default" | "alphabetical" | "level" | "skill";
type RosterOwnedFilter = "all" | "owned" | "unowned";
type RosterFacilityFilter = "all" | GameCatalog["operators"][number]["baseSkills"][number]["facilityKind"];

interface OptimizationRunState {
  runId: number;
  maxed?: boolean;
  hasWorkTimeGoals?: boolean;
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
  kind: "optimization" | "maxed" | "recommendations";
  scenario: OptimizationScenario;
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
        ...(assignment.maxedOnly ? { maxedOnly: true } : {}),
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
    inspectable,
  }: {
    catalog: GameCatalog;
    skill: GameCatalog["operators"][number]["baseSkills"][number];
    rank: SkillRank;
    className?: string;
    showOverlay?: boolean;
    hideWhenLocked?: boolean;
    inspectable?: boolean;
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
      inspectable={inspectable}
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
    inspectable,
    children,
  }: {
    label: string;
    className?: string;
    tooltip: string;
    inspectable?: boolean;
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
      role={inspectable ? "img" : undefined}
      tabIndex={inspectable ? 0 : undefined}
      onPointerDown={inspectable ? (event) => { if (event.pointerType === "touch") setOpen(true); } : undefined}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.stopPropagation();
          setOpen(false);
        }
      }}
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
      <div className="operatorChipCopy"><strong>Unstaffed</strong></div>
    </div>
  );
}

function getImportDetails(
  migration: ReturnType<typeof migrateScenario>,
  hydration: ReturnType<typeof hydrateScenarioForCatalog>,
): string[] {
  const details = migration.warnings.map((issue) => issue.message);
  if (migration.changes.some((change) => change.path.startsWith("options.shiftRotation.schedules."))) {
    details.unshift("Shift times were rounded to whole hours. Review fixed shifts in Dijiang.");
  }
  if (hydration.stats.preservedUnknownOperators > 0) {
    details.push("Operators missing from the current catalog are still saved but cannot be assigned.");
  }
  return details;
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

// Use current facilities in regular web runs and request exact assignment search.
function prepareWebScenario(scenario: OptimizationScenario): OptimizationScenario {
  return { ...scenario, options: {
    ...scenario.options,
    maxFacilities: false,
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
      return "Ranks upgrades by benefit first, then by effort and estimated time.";
    case "roi":
      return "Favors upgrades that give more benefit for the effort.";
    case "fastest":
      return "Favors upgrades you can unlock sooner.";
  }
}

function getDemandProfileSummary(preset: DemandProfilePreset): string {
  switch (preset) {
    case "balanced":
      return "Consider all output types.";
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
      return "Favor clue collection in the Reception Room.";
    case "custom":
      return "Use the sliders to set your priorities.";
  }
}

function formatWeight(value: number): string {
  return `${value.toFixed(2).replace(/\.00$/, "").replace(/(\.\d)0$/, "$1")}x`;
}

function WorkspaceDialog({ label, className = "", onDismiss, children }: {
  label: string;
  className?: string;
  onDismiss?: () => void;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = dialogRef.current!;
    const previousFocus = document.activeElement;
    if (typeof dialog.showModal === "function") {
      dialog.showModal();
    } else {
      dialog.open = true;
    }
    dialog.querySelector<HTMLElement>("h2")?.focus();
    return () => {
      if (typeof dialog.close === "function") {
        dialog.close();
      }
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className={`modalCard ${className}`}
      aria-label={label}
      aria-modal="true"
      onCancel={(event) => {
        event.preventDefault();
        onDismiss?.();
      }}
    >
      {children}
    </dialog>
  );
}

function App() {
  const [catalog, setCatalog] = useState<GameCatalog | null>(null);
  const [rosterUpdate, setRosterUpdate] = useState<LiveRosterUpdateDocument | null>(null);
  const [scenario, setScenario] = useState<OptimizationScenario | null>(null);
  const [result, setResult] = useState<OptimizationResult | null>(null);
  const [resultIsMaxed, setResultIsMaxed] = useState(false);
  const [recommendations, setRecommendations] = useState<UpgradeRecommendationResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [rosterSort, setRosterSort] = useState<RosterSortMode>("default");
  const [rosterOwnedFilter, setRosterOwnedFilter] = useState<RosterOwnedFilter>("all");
  const [rosterFacilityFilter, setRosterFacilityFilter] = useState<RosterFacilityFilter>("all");
  const [notices, setNotices] = useState<Notice[]>([]);
  const [pendingRunConfirmation, setPendingRunConfirmation] = useState<PendingRunConfirmation | null>(null);
  const [optimizationRun, setOptimizationRun] = useState<OptimizationRunState | null>(null);
  const [recommendationRun, setRecommendationRun] = useState<RecommendationRunState | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [flashedValidationTargetId, setFlashedValidationTargetId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<AppTab>("roster");
  const [selectedOperatorId, setSelectedOperatorId] = useState<string | null>(null);
  const [bulkOperatorIds, setBulkOperatorIds] = useState<Set<string> | null>(null);
  const [editMaxedPins, setEditMaxedPins] = useState(false);
  const [skportImportOpen, setSkportImportOpen] = useState(false);
  const [skportImportConsent, setSkportImportConsent] = useState(false);
  const [skportImportPreview, setSkportImportPreview] = useState<SkportRosterImportPreview | null>(null);
  const [skportImportFileName, setSkportImportFileName] = useState<string | null>(null);
  const [skportImportText, setSkportImportText] = useState("");
  const [skportImportError, setSkportImportError] = useState<Notice | null>(null);
  const [skportBookmarkletCopied, setSkportBookmarkletCopied] = useState(false);
  const skportBookmarkletLinkRef = useRef<HTMLAnchorElement>(null);
  const scenarioMenuRef = useRef<HTMLDetailsElement>(null);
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
          const loadedScenario = prepareWebScenario(starterScenario);
          setScenario(loadedScenario);
          saveScenarioDraft(loadedScenario);
          setNotices(rosterMessages);
          return;
        }

        const migration = migrateScenario(savedDraftInput);
        const hydration = hydrateScenarioForCatalog(nextCatalog, migration.scenario);
        setCatalog(nextCatalog);
        const loadedScenario = prepareWebScenario(hydration.scenario);
        setScenario(loadedScenario);
        saveScenarioDraft(loadedScenario);
        const details = getImportDetails(migration, hydration);
        setNotices([
          ...rosterMessages,
          ...(details.length ? [{ summary: "Review changes to your saved plan.", details }] : []),
        ]);
      } catch (error) {
        if (!cancelled) {
          setNotices([{
            summary: "Reload the page to try opening the planner again.",
            tone: "error",
            details: error instanceof Error ? [error.message] : undefined,
          }]);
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
          setNotices((current) => [...syncMessages, ...current.filter((notice) => notice.kind !== "catalog")]);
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

    setScenario(prepareWebScenario(hydration.scenario));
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
    return (
      <main className="shell startup">
        <h1>{loading ? "Loading optimizer" : "Could not open the planner"}</h1>
        {loading
          ? <p className="status" role="status">Loading your planner...</p>
          : notices.map((notice) => <NoticeBanner key={notice.summary} notice={notice} />)}
      </main>
    );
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
  const pinSetup = editMaxedPins ? createMaxedSetup(catalog, scenario) : scenario;
  const roomOptions = [
    { id: "control_nexus", label: "Control Nexus" },
    ...(pinSetup.facilities.receptionRoom ? [{ id: pinSetup.facilities.receptionRoom.id, label: "Reception Room" }] : []),
    ...pinSetup.facilities.manufacturingCabins.map((room, index) => ({ id: room.id, label: `Manufacturing Cabin ${index + 1}` })),
    ...pinSetup.facilities.growthChambers.map((room, index) => ({ id: room.id, label: `Growth Chamber ${index + 1}` })),
  ];
  const pinOperators = editMaxedPins ? pinSetup.roster : ownedOperators;
  const editablePins = scenario.facilities.hardAssignments.filter((assignment) => Boolean(assignment.maxedOnly) === editMaxedPins);
  const relevantPins = editMaxedPins ? pinSetup.facilities.hardAssignments : editablePins;
  const nextHardAssignmentOperatorId = getNextHardAssignmentOperatorId(pinOperators, editablePins);
  const hardAssignmentSlotCaps = new Map(normalizeScenario(catalog, pinSetup).rooms
    .map((room) => [room.physicalRoomId ?? room.roomId, room.slotCap]));
  const nextHardAssignmentTarget = roomOptions.map((room) => getAvailableHardAssignmentTarget(
    room.id, hardAssignmentSlotCaps.get(room.id) ?? 0, relevantPins,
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
  const recommendationWarnings = recommendations?.warnings ?? [];
  const optimizationSearchWarning = result?.warnings.find((warning) => warning.startsWith("Optimization search stopped"));
  const searchCaveat = optimizationSearchWarning ? "The search stopped early. This is the best plan found so far."
    : result?.search && !result.search.complete ? "This is the best plan found. A better plan may be possible." : null;
  const selectedOperator = selectedOperatorId ? operatorsById.get(selectedOperatorId) : defaultSortedOperators[0];
  const selectedOwnedState = selectedOperator ? rosterById.get(selectedOperator.id) : undefined;
  const demandProfile = scenario.options.demandProfile ?? createDefaultDemandProfile();
  const validationErrors = validation.issues.filter((issue) => issue.severity === "error");
  const validationWarnings = validation.issues.filter((issue) => issue.severity === "warning");
  const hardAssignmentByOperatorId = new Map(scenario.facilities.hardAssignments
    .filter((pin) => pendingRunConfirmation?.kind === "maxed" || !pin.maxedOnly)
    .map((assignment) => [assignment.operatorId, assignment]));
  const firstHardAssignmentIndexByOperatorId = new Map<string, number>();
  scenario.facilities.hardAssignments.forEach((assignment, index) => {
    if (Boolean(assignment.maxedOnly) !== editMaxedPins) return;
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
        return `${roomLabel} is locked. Your settings are saved for later.`;
      }
      if (field === "level") {
        return `${roomLabel} will run at level ${manufacturingLevelCap}, your current limit.`;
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
        return `${roomLabel} is locked. Your settings are saved for later.`;
      }
      if (field === "level") {
        return `${roomLabel} will run at level ${growthLevelCap}, your current limit.`;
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
      return "Reception Room is locked. Your settings are saved for later.";
    }
    if (issue.path === "facilities.receptionRoom.level") {
      return `Reception Room will run at level ${receptionLevelCap}, your current limit.`;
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
      ;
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
        (element as HTMLElement).scrollIntoView({ behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? "instant" : "smooth", block: "center", inline: "nearest" });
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

    requestAnimationFrame(() => scrollToTarget(8));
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
              const pin = hardAssignmentByOperatorId.get(issue.path.match(/^facilities\.hardAssignments\.([^.]+)$/)?.[1] ?? "");
              if (pin) setEditMaxedPins(Boolean(pin.maxedOnly));
              focusValidationIssueTarget(issue);
            }}
          >
            <span className="issueLinkText">{label}</span>
            <span className="issueLinkMeta">Review setting</span>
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

  const updateBulkOperators = (update: (operator: GameCatalog["operators"][number], entry: RosterEntry) => RosterEntry) => {
    if (!bulkOperatorIds?.size) return;
    updateScenario((current) => ({ ...current, roster: current.roster.map((entry) => {
      const operator = operatorsById.get(entry.operatorId);
      return operator && bulkOperatorIds.has(entry.operatorId) ? update(operator, entry) : entry;
    }) }));
  };

  const applyBulkFields = (fields: FormData) => {
    const ownership = String(fields.get("ownership") ?? "");
    const level = String(fields.get("level") ?? "");
    const promotion = String(fields.get("promotion") ?? "");
    const ranks = [String(fields.get("rank1") ?? ""), String(fields.get("rank2") ?? "")];
    if (!ownership && !level && !promotion && !ranks.some(Boolean)) return;
    updateBulkOperators((operator, entry) => ({
      ...entry,
      owned: ownership ? ownership === "owned" : entry.owned,
      level: level ? clampOperatorLevel(Number(level)) : entry.level,
      promotionTier: promotion ? Number(promotion) as RosterEntry["promotionTier"] : entry.promotionTier,
      baseSkillStates: entry.baseSkillStates.map((state) => {
        const index = operator.baseSkills.findIndex((skill) => skill.id === state.skillId);
        const rank = ranks[index];
        return rank ? { ...state, unlockedRank: Math.min(Number(rank), getMaxSkillRank(operator.baseSkills[index]!)) as SkillRank } : state;
      }),
    }));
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
    setNotices([]);
    setActiveTab("results");
  };

  const viewCompletedResults = () => {
    setOptimizationRun(null);
    setRecommendationRun(null);
    setActiveTab("results");
    requestAnimationFrame(() => document.getElementById("results-heading")?.focus());
  };

  const launchOptimization = (runScenario: OptimizationScenario, maxed: boolean) => {
    stopActiveWorker();

    const runId = nextRunIdRef.current;
    nextRunIdRef.current += 1;
    const searchConfig = getScenarioSearchConfig(catalog, runScenario);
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
      maxed,
      hasWorkTimeGoals: runScenario.facilities.hardAssignments.some((pin) => !pin.maxedOnly && pin.workTimeGoal
        && pin.workTimeGoal.mode !== "placement_only" && (pin.shift !== "B" || runScenario.options.shiftRotation?.enabled)),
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
        setResult(message.result);
        setResultIsMaxed(maxed);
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
        setNotices([{ summary: runKind === "recommendations" ? "Recommendations canceled." : "Optimization canceled." }]);
        return;
      }

      stopActiveWorker();
      setOptimizationRun(null);
      setRecommendationRun(null);
      setNotices([{ summary: "Could not finish optimization. Try again.", tone: "error", details: "message" in message ? [message.message] : undefined }]);
    };

    worker.postMessage({ type: "start-optimization", runId, catalog, scenario: runScenario, searchConfig });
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
    setNotices([{ summary: runKind === "recommendations" ? "Recommendations canceled." : "Optimization canceled." }]);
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
        setNotices([{ summary: "Recommendations canceled." }]);
        return;
      }

      if (message.type === "optimization-started" || message.type === "optimization-progress") {
        return;
      }

      stopActiveWorker();
      setRecommendationRun(null);
      setNotices([{ summary: "Could not finish recommendations. Try again.", tone: "error", details: "message" in message ? [message.message] : undefined }]);
    };

    worker.postMessage({ type: "start-recommendations", runId, catalog, scenario });
  };

  const requestRun = (kind: PendingRunConfirmation["kind"]) => {
    const runScenario = kind === "maxed" ? createMaxedSetup(catalog, scenario) : scenario;
    const nextValidation = validateScenarioAgainstCatalog(catalog, runScenario);
    const blockingIssues = nextValidation.issues.filter((issue) => issue.severity === "error");
    const warningIssues = nextValidation.issues.filter((issue) => issue.severity === "warning");

    if (blockingIssues.length > 0) {
      setNotices(kind === "maxed" ? [{ summary: "Review the maxed setup settings.", tone: "error", details: blockingIssues.map(getValidationIssueLabel).join(" ") }] : []);
      setPendingRunConfirmation(null);
      return;
    }

    if (warningIssues.length > 0) {
      setPendingRunConfirmation({ kind, scenario: runScenario, issues: warningIssues });
      return;
    }

    if (kind !== "recommendations") {
      launchOptimization(runScenario, kind === "maxed");
      return;
    }

    launchRecommendations();
  };

  const confirmPendingRun = () => {
    if (!pendingRunConfirmation) {
      return;
    }

    const { kind, scenario: runScenario } = pendingRunConfirmation;
    setPendingRunConfirmation(null);
    if (kind !== "recommendations") {
      launchOptimization(runScenario, kind === "maxed");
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
      setSkportImportError({ summary: "Could not copy the helper. Drag it to your bookmarks bar.", tone: "error" });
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
      setSkportImportError({
        summary: "Could not open the SKPort capture. Choose a SKPort JSON or HAR file.",
        details: error instanceof Error ? [error.message] : undefined,
        tone: "error",
      });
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
      setSkportImportError({
        summary: "Could not read the capture. Copy the import data from SKPort and paste it again.",
        details: error instanceof Error ? [error.message] : undefined,
        tone: "error",
      });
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
    setScenario(prepareWebScenario(imported.scenario));
    setNotices([{
      summary: `Imported ${imported.updatedOperatorCount} operator${imported.updatedOperatorCount === 1 ? "" : "s"} from SKPort.`,
      details: [
        ...(imported.clearedOperatorCount > 0 ? [`${imported.clearedOperatorCount} missing from the capture were marked unowned.`] : []),
        ...imported.warnings,
      ],
    }]);
    closeSkportImport();
    setActiveTab("roster");
  };

  const importScenario = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) {
      return;
    }
    if (scenarioMenuRef.current?.open) {
      scenarioMenuRef.current.open = false;
      scenarioMenuRef.current.querySelector("summary")?.focus();
    }
    try {
      if (!isLikelyJsonFile(file)) {
        setNotices([{ summary: "Choose a scenario JSON file.", tone: "error" }]);
        return;
      }
      if (file.size > MAX_IMPORT_FILE_BYTES) {
        setNotices([{ summary: `Choose a scenario file up to ${Math.floor(MAX_IMPORT_FILE_BYTES / 1000)} KB.`, tone: "error" }]);
        return;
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
      setScenario(prepareWebScenario(hydration.scenario));
      setBulkOperatorIds(null);
      setNotices([{ summary: "Imported scenario.", details: getImportDetails(migration, hydration) }]);
    } catch (error) {
      setNotices([{
        summary: "Could not import this scenario. Check the file and try again.",
        tone: "error",
        details: error instanceof Error ? [error.message] : undefined,
      }]);
    } finally {
      event.target.value = "";
    }
  };

  const tabs: { id: AppTab; label: string }[] = [
    { id: "roster", label: "Roster" },
    { id: "planner", label: "Dijiang" },
    { id: "objectives", label: "Objectives" },
    { id: "results", label: "Results" },
  ];
  const runInProgress = optimizationRun != null || recommendationRun != null;

  return (
    <div className="shell appShell">
      <header className="appHeader">
        <div className="appIdentity">
          <h1>Endfield Dijiang Optimizer</h1>
          <div className="catalogStatus">
            <span><span>Game version</span> <strong>{rosterUpdate?.gameVersion ?? catalog.manifest.gameVersion}</strong></span>
            <span><span>Catalog</span> <strong>{rosterUpdate ? `Live \u00b7 ${formatLocalIsoDate(rosterUpdate.sourceUpdatedAt ?? rosterUpdate.generatedAt)}` : "Bundled"}</strong></span>
          </div>
        </div>
        <div className="runActions">
          <button type="button" onClick={() => requestRun("optimization")} disabled={runInProgress}>Optimize</button>
          <button type="button" className="secondary" onClick={() => requestRun("maxed")} disabled={runInProgress}>Optimize maxed setup</button>
          <button type="button" className="secondary" onClick={() => requestRun("recommendations")} disabled={runInProgress}>Recommend unlocks</button>
        </div>
        <details className="scenarioMenu" ref={scenarioMenuRef} onKeyDown={(event) => {
          if (event.key === "Escape" && event.currentTarget.open) {
            event.currentTarget.open = false;
            event.currentTarget.querySelector("summary")?.focus();
          }
        }}>
          <summary>Scenario</summary>
          <div className="scenarioActions">
            <label className="secondary upload">Import JSON<input type="file" accept="application/json,.json" onChange={importScenario} /></label>
            <button type="button" className="secondary" onClick={exportScenario}>Export JSON</button>
          </div>
        </details>
      </header>

      {optimizationRun && (
        <WorkspaceDialog label="Optimization progress" onDismiss={optimizationRun.completedAt == null ? cancelOptimization : undefined}>
          <h2 tabIndex={-1}>{optimizationRun.maxed ? "Finding maxed assignments" : "Finding assignments"}</h2>
          <div className="runStatus">
            {optimizationRun.completedAt == null && <span className="runSpinner" role="progressbar" aria-label="Optimization in progress" />}
            <p className="status" role="status">{optimizationRun.completedAt != null
              ? "Your assignment plan is ready."
              : "Comparing teams for your rooms."}</p>
          </div>
          <MoreDetails>
            <p>Time elapsed: <strong>{formatElapsedTime(elapsedMs)}</strong></p>
            <div className="heroMetaGrid modalStats">
              <div><span>{scenario.options.shiftRotation?.enabled && scenario.options.shiftRotation.scheduleMode !== "fixed" ? "Plans evaluated" : "Allocation states checked"}</span><strong>{optimizationRun.progress.visitedNodes.toLocaleString()}</strong></div>
              <div><span>{optimizationRun.hasWorkTimeGoals ? "Production score (pts)" : "Best score (pts)"}</span><strong>{formatScorePoints(optimizationRun.progress.bestScore)}</strong></div>
            </div>
          </MoreDetails>
          {optimizationRun.completedAt != null
            ? <button type="button" onClick={viewCompletedResults}>View results</button>
            : <button type="button" onClick={cancelOptimization}>Cancel</button>}
        </WorkspaceDialog>
      )}

      {recommendationRun && (
        <WorkspaceDialog label="Recommendation progress" className="recommendationProgress" onDismiss={recommendationRun.completedAt == null ? cancelOptimization : undefined}>
          <h2 tabIndex={-1}>Checking upgrades</h2>
          <div className="runStatus">
            {recommendationRun.completedAt == null && <span className="runSpinner" role="progressbar" aria-label="Recommendations in progress" />}
            <p className="status" role="status">{recommendationRun.completedAt != null
              ? "Your upgrade recommendations are ready."
              : "Comparing upgrades with your current plan."}</p>
          </div>
          <MoreDetails>
            <p>Time elapsed: <strong>{formatElapsedTime(elapsedMs)}</strong></p>
            <div className="heroMetaGrid modalStats">
              <div><span>Candidates</span><strong>{recommendationRun.progress.completedCandidates} / {recommendationRun.progress.totalCandidates}</strong></div>
              <div><span>Baseline score (pts)</span><strong>{formatScorePoints(recommendationRun.progress.baselineScore)}</strong></div>
              <div><span>Best score gain (pts)</span><strong>{formatScorePoints(recommendationRun.progress.bestScoreDelta, true)}</strong></div>
            </div>
          </MoreDetails>
          {recommendationRun.completedAt != null
            ? <button type="button" onClick={viewCompletedResults}>View results</button>
            : <button type="button" onClick={cancelOptimization}>Cancel</button>}
        </WorkspaceDialog>
      )}

      {pendingRunConfirmation && (
        <WorkspaceDialog label="Proceed with warnings" onDismiss={() => setPendingRunConfirmation(null)}>
          <h2 tabIndex={-1}>Proceed with warnings?</h2>
          <p className="status">Some settings will be skipped or adjusted for this run.</p>
          <div className="runConfirmationList">
            {renderValidationIssueList(pendingRunConfirmation.issues, "warning", { dismissPendingRunConfirmation: true })}
          </div>
          <div className="toolbarActions">
            <button type="button" onClick={confirmPendingRun}>Proceed</button>
            <button type="button" className="secondary" onClick={() => setPendingRunConfirmation(null)}>Cancel</button>
          </div>
        </WorkspaceDialog>
      )}

      {skportImportOpen && (
        <WorkspaceDialog label="Sync SKPort roster" className="syncModal" onDismiss={closeSkportImport}>
          <h2 tabIndex={-1}>Sync SKPort roster</h2>
          <div className="syncWarning">
            <strong>Back up your plan before importing.</strong>
            <p>A complete capture replaces ownership, levels, promotions, and loadouts. Missing operators are marked unowned. Base Skills and materials update when available.</p>
            <p>HAR files may contain account tokens. Keep them private and delete them after use.</p>
          </div>
          <ol className="syncInstructions">
            <li>Save the capture helper to your bookmarks.</li>
            <li>Open <strong>Team Picks</strong> on <a href="https://www.skport.com/game/endfield" target="_blank" rel="noreferrer">SKPort</a>, enable <strong>Sync Data</strong>, and run the helper.</li>
            <li>Select <strong>Copy import data</strong> and paste it below.</li>
          </ol>
          <div className="bookmarkletSetup">
            <div>
              <strong>SKPort roster capture</strong>
              <p>Drag it to your bookmarks bar or copy its address into a bookmark.</p>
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
          <MoreDetails label="Import help">
            <p>This unofficial import runs in your browser and ignores account tokens. It keeps your Base Skill settings when the capture lacks them.</p>
            <p>If the helper stalls in Team Picks, turn Sync Data off and on again. You can also download the capture as JSON and open it here.</p>
            <details className="syncFallback">
              <summary>Manual HAR import</summary>
              <p>Record the Network panel while enabling Sync Data in Team Picks or the Progression Calculator, then save a HAR with response content. Include <code>search-chars</code>, <code>calculate/user-game-data</code>, and <code>calculate/material-list</code> for Base Skills and materials. Older <code>card/detail</code> captures also work.</p>
            </details>
          </MoreDetails>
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
          {skportImportError && <NoticeBanner notice={skportImportError} />}
          {skportImportPreview && (
            <div className="syncPreview" aria-label="SKPort import preview">
              <div className="panelHeader panelHeaderWide">
                <div>
                  <h3>{skportImportPreview.completeRoster ? "Complete roster capture" : "Partial roster capture"}</h3>
                </div>
                <span className="miniStat">{skportImportPreview.matchedOperatorCount} matched</span>
              </div>
              {!skportImportPreview.completeRoster && <p>Only operators in this capture will be updated.</p>}
              <MoreDetails>
                <div className="syncPreviewStats">
                  <div><span>Operators in file</span><strong>{skportImportPreview.sourceOperatorCount}{skportImportPreview.reportedOperatorCount != null ? ` / ${skportImportPreview.reportedOperatorCount} reported` : ""}</strong></div>
                  <div><span>Loadouts</span><strong>{skportImportPreview.loadoutOperatorCount}</strong></div>
                  <div><span>Material types</span><strong>{skportImportPreview.inventorySnapshot?.materials?.length ?? 0}</strong></div>
                  <div><span>Operators with Base Skills</span><strong>{skportImportPreview.characters.filter((character) => character.baseSkillStates).length}</strong></div>
                </div>
                <ul>{skportImportPreview.warnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
              </MoreDetails>
            </div>
          )}
          <label className="toggle syncConsent">
            <input type="checkbox" checked={skportImportConsent} onChange={(event) => setSkportImportConsent(event.target.checked)} />
            <span>I agree to replace the saved roster data listed above.</span>
          </label>
          <div className="toolbarActions syncActions">
            <button type="button" onClick={confirmSkportImport} disabled={!skportImportConsent || (!skportImportPreview && !skportImportText.trim())}>Apply one-time import</button>
            <button type="button" className="secondary" onClick={closeSkportImport}>Cancel</button>
          </div>
        </WorkspaceDialog>
      )}

      <div className="tabBar" role="tablist" aria-label="Workspaces">
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            id={`${tab.id}-tab`}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            aria-controls={`${tab.id}-panel`}
            className={`tabButton ${activeTab === tab.id ? "active" : ""}`}
            tabIndex={activeTab === tab.id ? 0 : -1}
            onClick={() => setActiveTab(tab.id)}
            onKeyDown={(event) => {
              const direction = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
              const nextIndex = event.key === "Home" ? 0
                : event.key === "End" ? tabs.length - 1
                : direction ? (index + direction + tabs.length) % tabs.length : null;
              if (nextIndex == null) return;
              event.preventDefault();
              const next = tabs[nextIndex]!;
              setActiveTab(next.id);
              document.getElementById(`${next.id}-tab`)?.focus();
            }}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <main className="workspaceContent">
        {notices.map((notice) => <NoticeBanner key={notice.summary} notice={notice} />)}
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

        {activeTab === "roster" && selectedOperator && (
          <section id="roster-panel" role="tabpanel" aria-labelledby="roster-tab" className="workspacePanel">
            <div className="panelHeader panelHeaderWide">
              <div>
                <h2>Operator roster</h2>
                <p className="workspaceMeta">
                  {ownedOperators.length} owned / {catalog.operators.length} operators
                  {" \u00b7 "}
                  Roster import: {scenario.rosterImport ? formatLocalIsoDate(scenario.rosterImport.importedAt) : "Manual"}
                </p>
              </div>
              <button type="button" className="secondary" onClick={openSkportImport}>Sync SKPort roster</button>
            </div>

            <div className={`rosterWorkspace${bulkOperatorIds ? " rosterWorkspaceBulk" : ""}`}>
              <div className="rosterBrowser">
                <div className="rosterToolbar">
                  <label className="pill rosterSearchField">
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
                  {!bulkOperatorIds && <article><span>Selected</span><strong>{selectedOperator.name}</strong></article>}
                </div>

                <div className="rosterSelectionActions">
                  <button type="button" className="secondary" aria-pressed={bulkOperatorIds !== null}
                    onClick={() => setBulkOperatorIds(bulkOperatorIds ? null : new Set())}>Select operators</button>
                  {bulkOperatorIds && <>
                    <button type="button" className="secondary" disabled={!filteredOperators.length}
                      onClick={() => setBulkOperatorIds(new Set([...bulkOperatorIds, ...filteredOperators.map(({ operator }) => operator.id)]))}>Select all matching</button>
                    <button type="button" className="secondary" disabled={!bulkOperatorIds.size}
                      onClick={() => setBulkOperatorIds(new Set())}>Clear selection</button>
                    <span role="status">{bulkOperatorIds.size} selected</span>
                  </>}
                </div>
                {bulkOperatorIds && <div className="rosterBulkEditor">
                  <button type="button" disabled={!bulkOperatorIds.size} onClick={() => updateBulkOperators(maxOperator)}>Max selected</button>
                  <form onSubmit={(event) => {
                    event.preventDefault();
                    applyBulkFields(new FormData(event.currentTarget));
                  }}>
                    <fieldset disabled={!bulkOperatorIds.size}>
                      <legend>Edit selected operators</legend>
                      <label>Ownership<select name="ownership"><option value="">Keep existing</option><option value="owned">Owned</option><option value="unowned">Unowned</option></select></label>
                      <label>Level<input name="level" type="number" min={1} max={MAX_OPERATOR_LEVEL} placeholder="Keep existing" /></label>
                      <label>Promotion<select name="promotion"><option value="">Keep existing</option>
                        {([0, 1, 2, 3, 4] as const).map((tier) => <option key={tier} value={tier}>{getPromotionTierLabel(tier)}</option>)}
                      </select></label>
                      {[1, 2].map((slot) => <label key={slot}>Base Skill {slot}<select name={`rank${slot}`}>
                        <option value="">Keep existing</option><option value="0">Locked</option><option value="1">Rank 1</option><option value="2">Rank 2</option>
                      </select></label>)}
                      <button type="submit" className="secondary">Apply changes</button>
                    </fieldset>
                  </form>
                </div>}

                {!bulkOperatorIds && <a className="rosterEditorJump" href="#operator-editor" onClick={(event) => {
                  event.preventDefault();
                  document.getElementById("operator-editor")?.focus();
                }}>Edit selected operator</a>}
                <div className="rosterGridScroller">
                  {filteredOperators.length > 0 ? (
                    <div className="portraitGrid">
                      {filteredOperators.map(({ operator, owned }) => (
                        <button
                          key={operator.id}
                          type="button"
                          className={`portraitTile ${(bulkOperatorIds ? bulkOperatorIds.has(operator.id) : selectedOperator.id === operator.id) ? "active" : ""} ${owned?.owned ? "owned" : "unowned"}`}
                          aria-pressed={bulkOperatorIds ? bulkOperatorIds.has(operator.id) : selectedOperator.id === operator.id}
                          onClick={() => {
                            if (!bulkOperatorIds) {
                              setSelectedOperatorId(operator.id);
                              return;
                            }
                            const selection = new Set(bulkOperatorIds);
                            if (!selection.delete(operator.id)) selection.add(operator.id);
                            setBulkOperatorIds(selection);
                          }}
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

              {!bulkOperatorIds && <aside id="operator-editor" className="operatorEditor" tabIndex={-1} aria-label="Selected operator">
                <div className="operatorEditorHeader">
                  <div className="operatorEditorIdentity">
                    <OperatorPortrait catalog={catalog} operator={selectedOperator} className="detailAvatar" />
                    <div>
                      <p className="operatorName">{selectedOperator.name}</p>
                      <p className="operatorMeta">{selectedOperator.className} | {selectedOperator.rarity} star</p>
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

                {!selectedOwnedState?.owned && (
                  <p className="editorHint">Mark this operator as owned to include them in plans. You can save their settings now.</p>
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

                <MoreDetails label="How Base Skill upgrades work">
                  <p>Level and promotion determine which upgrades you need before unlocking the next Base Skill rank.</p>
                </MoreDetails>

                {selectedOwnedState?.skportSnapshot && (
                  <section className="syncedLoadout" aria-label={`${selectedOperator.name} SKPort loadout`}>
                    <MoreDetails label="Equipped loadout">
                      <p className="editorHint">This SKPort snapshot is included in JSON exports for reference.</p>
                      {selectedOwnedState.skportSnapshot.potentialLevel != null && <p>Potential {selectedOwnedState.skportSnapshot.potentialLevel}</p>}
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
                    </MoreDetails>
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
                              inspectable
                            />
                            <div>
                              <strong>{skill.name}</strong>
                              <p>{formatLabel(skill.facilityKind)}</p>
                            </div>
                          </div>
                          <select
                            aria-label={`${skill.name} rank`}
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
                        <MoreDetails label="Skill effects">
                          <p>{describeSkill(skill)}</p>
                        </MoreDetails>
                      </article>
                    );
                  })}
                </div>
              </aside>}
            </div>
          </section>
        )}

        {activeTab === "planner" && (
          <section id="planner-panel" role="tabpanel" aria-labelledby="planner-tab" className="workspacePanel plannerPanel">
            <div className="panelHeader panelHeaderWide">
              <div>
                <h2>Dijiang layout</h2>
              </div>
              <span>{scenario.facilities.hardAssignments.filter((pin) => !pin.maxedOnly).length} current setup pins</span>
            </div>

            <div className="settingsGrid facilitySettings">
              <label className="toggle settingsToggle">
                <input type="checkbox" checked={scenario.options.shiftRotation?.enabled ?? false}
                  onChange={(event) => updateScenario((current) => ({ ...current,
                    options: { ...current.options, shiftRotation: { ...current.options.shiftRotation, enabled: event.target.checked } },
                  }))} />
                <span>Cabin shift rotation (A/B)</span>
              </label>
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
                            Opens at Control Nexus level 3. You can save settings now.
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
                          Opens at Control Nexus level 3. You can save settings now.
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
                          <small className="plannerCellNote">{recipe && formatLabel(recipe.productKind)}</small>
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
                  <article className="roomCard plannerRoomCard" key={room.id}>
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
                            Opens at Control Nexus level 2. You can save settings now.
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
                              {selectedRecipe && <small className="plannerCellNote">{formatLabel(selectedRecipe.productKind)}</small>}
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
                      <p>Pin operators to rooms you want them to work in.</p>
                    </div>
                    <span className="miniStat">{editablePins.length} pinned</span>
                  </div>
                </div>
                <label className="plannerCell pinScope">
                  <span>Hard assignment scope</span>
                  <select value={editMaxedPins ? "maxed" : "current"} onChange={(event) => setEditMaxedPins(event.target.value === "maxed")}>
                    <option value="current">Current setup</option>
                    <option value="maxed">Maxed setup only</option>
                  </select>
                  {editMaxedPins && <small>Pin any operator. These pins take precedence for the same operator in a maxed run.</small>}
                </label>
                <div className="hardAssignmentGrid">
                  {scenario.facilities.hardAssignments.map((assignment, index) => {
                    if (Boolean(assignment.maxedOnly) !== editMaxedPins) return null;
                    const currentOperatorName = operatorsById.get(assignment.operatorId)?.name ?? assignment.operatorId;
                    const operatorOptionIds = Array.from(
                      new Set([
                        assignment.operatorId,
                        ...getAvailableHardAssignmentOperatorIds(pinOperators, editablePins, editablePins.indexOf(assignment)),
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
                                    relevantPins.filter((pin) => pin.operatorId !== entry.operatorId), true, -1, entry.shift ?? "A",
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
                                ...(editMaxedPins ? { maxedOnly: true } : {}),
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

        {activeTab === "objectives" && (
          <section id="objectives-panel" role="tabpanel" aria-labelledby="objectives-tab" className="workspacePanel">
            <h2>Objectives</h2>
            <section className="objectivePanel" aria-labelledby="production-priorities">
              <h3 id="production-priorities">Production priorities</h3>
              <div className="settingsGrid">
                <label className="pill">
                  <span className="labelWithHelp">
                    <span>Demand profile</span>
                    <HelpPopover
                      label="?"
                      assistiveLabel={`Choose which outputs to prioritize. Current mode: ${formatLabel(demandProfile.preset)}.`}
                      content={"Balanced considers all outputs. Custom lets you set your own priorities."}
                    />
                  </span>
                  <select value={demandProfile.preset} onChange={(event) => setDemandPreset(event.target.value as DemandProfilePreset)}>
                    {DEMAND_PROFILE_PRESETS.map((preset) => <option key={preset} value={preset}>{formatLabel(preset)}</option>)}
                  </select>
                  <small>{getDemandProfileSummary(demandProfile.preset)}</small>
                </label>
                <label className="pill">
                  <span className="labelWithHelp">
                    <span>Priority recipe</span>
                    <HelpPopover
                      label="?"
                      assistiveLabel={`Boost one exact recipe when you care about a specific material. Current recipe: ${demandProfile.priorityRecipeId ? (catalog.recipes.find((recipe) => recipe.id === demandProfile.priorityRecipeId)?.name ?? demandProfile.priorityRecipeId) : "None"}.`}
                      content={"Give one recipe extra weight when the planner compares teams."}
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
                  <small>Give one recipe extra priority.</small>
                </label>
              </div>
              {demandProfile.preset === "custom" && (
                <section className="customWeights" aria-labelledby="custom-demand-weights">
                  <h4 id="custom-demand-weights">Custom demand weights</h4>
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
                    </label>
                  </div>
                </section>
              )}
            </section>
            <section className="objectivePanel" aria-labelledby="unlock-settings">
              <h3 id="unlock-settings">Unlock recommendations</h3>
              <div className="settingsGrid">
                <label className="pill">
                  <span className="labelWithHelp">
                    <span>Recommend Unlocks Ranking</span>
                    <HelpPopover
                      label="?"
                      assistiveLabel={`How upgrades are ranked. Current mode: ${formatLabel(scenario.options.upgradeRankingMode ?? "balanced")}.`}
                      content={`Balanced favors the biggest benefit. ROI favors the best return for the effort. Fastest favors upgrades you can unlock sooner.`}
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
                <label className="toggle settingsToggle">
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
            </section>
          </section>
        )}

        {activeTab === "results" && (
          <section id="results-panel" role="tabpanel" aria-labelledby="results-tab" className="workspacePanel resultPanel">
            <div className="panelHeader panelHeaderWide">
              <h2 id="results-heading" tabIndex={-1}>Results</h2>
            </div>

            {result ? (
              <div className="resultWorkspace">
                <article className="resultSummary">
                  <h3>{resultIsMaxed ? "Maxed setup" : "Expected production"}</h3>
                  {resultIsMaxed && <p>All operators and facilities are maxed for this run. Your saved setup is unchanged.</p>}
                  {projectedOutputEntries.length > 0 ? (
                    <div className="summaryOutputs">
                      {projectedOutputEntries.map(([productKind, value]) => <span key={productKind}>{formatLabel(productKind)} {value.toFixed(2)}/hr</span>)}
                    </div>
                  ) : <p className="status">This plan has no hourly production.</p>}
                  {searchCaveat && <p className="warningText">{searchCaveat}</p>}
                  {result.warnings.some((warning) => warning !== optimizationSearchWarning) && <p className="warningText">Some settings were skipped or adjusted. See how this plan was chosen.</p>}
                  <MoreDetails label="How this plan was chosen">
                    <p>The planner compares teams using your production priorities and any work-time goals.</p>
                    <p>Demand profile: <strong>{formatLabel(demandProfile.preset)}</strong>{demandProfile.priorityRecipeId && <> · Priority recipe: <strong>{catalog.recipes.find((recipe) => recipe.id === demandProfile.priorityRecipeId)?.name ?? demandProfile.priorityRecipeId}</strong></>}</p>
                    <p>Total score (pts): <strong>{formatScorePoints(result.totalScore)}</strong></p>
                    {result.search && <p>{result.search.complete ? "Best plan for these settings." : "Best plan found so far."} {result.search.visitedNodes.toLocaleString()} plans or search steps checked.</p>}
                    <p>Control Nexus support is included in expected work time and output.</p>
                    {result.warnings.length > 0 && <ul>{[...new Set(result.warnings)].map((warning) => <li key={warning}>{warning}</li>)}</ul>}
                  </MoreDetails>
                </article>
                {(result.workTimeGoals?.length ?? 0) > 0 && <div className="resultWorkTimeGoals">
                  <h3>Hard Assignment work-time goals</h3>
                  <MoreDetails>
                    <p>The planner tries to meet minimum hours first, then maximize work time for selected operators, then improve production. Estimates include Mood and rest.</p>
                  </MoreDetails>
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
                          {room.dataConfidence !== "verified" && <span className="miniStat">Estimated</span>}
                        </div>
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
                        {nonZeroRoomOutputs.length === 0 && room.assignedOperatorIds.length > 0 && room.roomKind === "control_nexus" && (
                          <p className="resultLine">Supports the other rooms.</p>
                        )}
                        {nonZeroRoomOutputs.length === 0 && room.assignedOperatorIds.length > 0 && room.roomKind === "reception_room" && (
                          <p className="resultLine">Helps collect clues.</p>
                        )}
                        {roomWarnings.length > 0 && <p className="warningText">This room has limits. See More details.</p>}
                        <MoreDetails>
                          {room.workingHoursPerDay !== undefined && <p className="shiftResultSummary">
                            Estimated work {room.workingHoursPerDay.toFixed(2)}h/day · {room.shift ? "Downtime" : "Rest"} {room.downtimeHoursPerDay?.toFixed(2)}h/day
                            {room.assignedOperatorIds.length > 0 && room.estimatedWorkHoursFromFullMood !== undefined && <><br />With full Mood: {room.estimatedWorkHoursFromFullMood === null ? "no Mood drain" : `${room.estimatedWorkHoursFromFullMood.toFixed(2)}h at estimated support`}</>}
                          </p>}
                          <div className="resultMetricGrid">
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
                              {room.usedFallbackHeuristics && <p className="warningText resultNoteCell">Part of this room estimate uses approximate data.</p>}
                              {roomWarnings.map((warning) => <p className="warningText resultNoteCell" key={`${room.roomId}-${warning}`}>{warning}</p>)}
                            </div>
                          )}
                        </MoreDetails>
                      </article>
                    );
                  })}
                </div>
              </div>
            ) : !recommendations && (
              <div className="emptyResults">
                <p className="status">Optimize your current roster and facilities to see assignments and projected output.</p>
                <button type="button" onClick={() => requestRun("optimization")} disabled={runInProgress}>Run optimization</button>
              </div>
            )}

            {recommendations && (
              <div className="recommendationStack">
                <h3>Next unlocks</h3>
                {recommendationEntries.length === 0 && <p className="status">No unlock recommendations for your current roster.</p>}
                {recommendations.searchComplete === false && <p className="warningText">Estimated gains use the best plans found.</p>}
                {recommendationWarnings.length > 0 && <p className="warningText">Some upgrade estimates are limited. See how upgrades were ranked.</p>}
                <MoreDetails label="How upgrades were ranked">
                  <p>Each upgrade is checked on its own against your current plan.</p>
                  <p>{getUpgradeRankingModeSummary(recommendations.rankingMode)}</p>
                  <p>Baseline score (pts): <strong>{formatScorePoints(recommendations.baselineScore)}</strong></p>
                  {recommendationWarnings.length > 0 && <ul>{recommendationWarnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>}
                </MoreDetails>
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
                        <p className="miniStat recommendationGain">
                          Score gain <strong>{formatScorePoints(recommendation.scoreDelta, true)} pts</strong>
                        </p>
                      </div>
                      {recommendation.projectedOutputChanges?.length ? (
                        <p className="resultLine">{recommendation.projectedOutputChanges.slice(0, 2).map((change) => (
                          `${formatLabel(change.productKind)} ${formatOutputRateDelta(change.after - change.before)}`
                        )).join(" / ")}</p>
                      ) : recommendation.workTimeImprovement &&
                        (recommendation.workTimeImprovement.minimumShortfallReductionHours > 0 || recommendation.workTimeImprovement.maximizedHoursGain > 0) && (
                        <p className="resultLine">Helps meet your work-time goals.</p>
                      )}
                      <p className="status">{recommendation.estimatedDaysToUnlock == null
                        ? "Unlock time unavailable."
                        : `Estimated unlock time: ${recommendation.estimatedDaysToUnlock.toFixed(1)} days.`}</p>
                      <MoreDetails>
                        <div className="resultMetricGrid">
                          {recommendation.effortScore != null && (
                            <div className="resultMetric">
                              <span>Effort score</span>
                              <strong>{recommendation.effortScore.toFixed(1)}</strong>
                            </div>
                          )}
                          <div className="resultMetric">
                            <span>Gain per effort (pts)</span>
                            <strong>{formatScorePoints(recommendation.roi)}</strong>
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
                          <p>{recommendation.action.unlockHint}</p>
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
                      </MoreDetails>
                    </article>
                  );
                  })}
                </div>
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  );
}

export { App };
