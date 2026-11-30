export type CatalogVersion = string;
export type ScenarioFormatVersion = 1;

export type FacilityKind =
  | "control_nexus"
  | "manufacturing_cabin"
  | "growth_chamber"
  | "reception_room";

export type ProductKind =
  | "operator_exp"
  | "weapon_exp"
  | "fungal"
  | "vitrified_plant"
  | "rare_mineral";

export type ClueKind =
  | "clue_1"
  | "clue_2"
  | "clue_3"
  | "clue_4"
  | "clue_5"
  | "clue_6"
  | "clue_7";

export type ModifierTarget = ProductKind | ClueKind | "all";

export type EffectMetric =
  | "production_efficiency"
  | "growth_rate"
  | "mood_regen"
  | "mood_drop_reduction"
  | "clue_collection_efficiency"
  | "clue_rate_up";

export type SourceConfidence =
  | "official"
  | "guide_site"
  | "community"
  | "manual_override"
  | "inferred";

export type DataConfidence = "verified" | "provisional" | "heuristic";
export type SkillRank = 0 | 1 | 2;
export type ValidationSeverity = "error" | "warning";
export type UpgradeRankingMode = "fastest" | "roi" | "balanced";
export type OptimizationProfile = "fast" | "balanced" | "thorough" | "exhaustive" | "custom";
export type DemandProfilePreset =
  | "balanced"
  | "operator_exp"
  | "weapon_exp"
  | "growth"
  | "fungal"
  | "vitrified_plant"
  | "rare_mineral"
  | "reception"
  | "custom";

export interface SourceRef {
  id: string;
  label: string;
  url: string;
  retrievedOn: string;
  confidence: SourceConfidence;
  notes?: string;
}

export interface ImageAsset {
  id: string;
  kind: "portrait" | "facility" | "icon";
  path: string;
  attribution?: string;
}

export interface MaterialCost {
  itemId: string;
  quantity: number;
}

export interface EffectModifier {
  metric: EffectMetric;
  appliesTo: ModifierTarget;
  value: number;
  // Clue targeting has qualitative strength tiers (1 = small, 2 = normal),
  // not a published percentage. Other effects use percent.
  unit: "percent" | "tier";
  dataConfidence?: DataConfidence;
}

export interface BaseSkillRankDefinition {
  rank: Exclude<SkillRank, 0>;
  label: "alpha" | "beta" | "gamma";
  modifiers: EffectModifier[];
  materialCosts: MaterialCost[];
  unlockHint?: string;
  sourceRefs: SourceRef[];
  dataConfidence?: DataConfidence;
}

export interface BaseSkillDefinition {
  id: string;
  name: string;
  facilityKind: FacilityKind;
  icon: ImageAsset;
  ranks: BaseSkillRankDefinition[];
  sourceRefs: SourceRef[];
  dataConfidence?: DataConfidence;
}

export interface CatalogBaseSkillRankDefinition {
  rank: Exclude<SkillRank, 0>;
  label: "alpha" | "beta" | "gamma";
  modifiers: EffectModifier[];
  materialCosts?: MaterialCost[];
  unlockHint?: string;
  sourceRefs: SourceRef[];
  dataConfidence?: DataConfidence;
}

export interface CatalogBaseSkillDefinition {
  id: string;
  name: string;
  facilityKind: FacilityKind;
  iconAssetId: string;
  ranks: CatalogBaseSkillRankDefinition[];
  sourceRefs: SourceRef[];
  dataConfidence?: DataConfidence;
}

export interface OperatorDefinition {
  id: string;
  name: string;
  rarity: 4 | 5 | 6;
  /** First featured limited banner date (YYYY-MM-DD), used only to order ties. */
  limitedBannerDebut?: string;
  className: string;
  images: ImageAsset[];
  baseSkills: BaseSkillDefinition[];
  sourceRefs: SourceRef[];
  dataConfidence?: DataConfidence;
}

export interface RecipeDefinition {
  id: string;
  name: string;
  facilityKind: Extract<FacilityKind, "manufacturing_cabin" | "growth_chamber">;
  productKind: ProductKind;
  roomLevel: number;
  baseDurationMinutes?: number;
  loadCost?: number;
  outputAmount?: number;
  sourceRefs: SourceRef[];
  unresolvedFields?: string[];
  dataConfidence?: DataConfidence;
}

export interface FacilityLevelDefinition {
  level: number;
  slotCap?: number;
  productCapacity?: number;
  growthSlotCap?: number;
  sourceRefs: SourceRef[];
  unresolvedFields?: string[];
  dataConfidence?: DataConfidence;
}

export interface FacilityDefinition {
  id: string;
  name: string;
  kind: FacilityKind;
  unlockHint?: string;
  levels: FacilityLevelDefinition[];
  sourceRefs: SourceRef[];
  dataConfidence?: DataConfidence;
}

export interface CatalogGap {
  id: string;
  summary: string;
  impact: "low" | "medium" | "high";
  mitigation: string;
  sourceRefs: SourceRef[];
}

export interface BaseSkillRankProgression {
  skillSlot: 1 | 2;
  rank: Exclude<SkillRank, 0>;
  promotionTier: 1 | 2 | 3 | 4;
  requiredLevel: 20 | 40 | 60 | 80;
  materialCosts: MaterialCost[];
  sourceRefs: SourceRef[];
}

export interface PromotionTierProgression {
  promotionTier: 1 | 2 | 3 | 4;
  requiredLevel: 20 | 40 | 60 | 80;
  materialCosts: MaterialCost[];
  sourceRefs: SourceRef[];
}

export interface OperatorPromotionOverride {
  operatorId: string;
  promotionTier: 1 | 2 | 3 | 4;
  additionalMaterialCosts: MaterialCost[];
  sourceRefs: SourceRef[];
}

export interface LevelProgressionMilestone {
  level: 20 | 40 | 60 | 80 | 90;
  cumulativeExp: number;
  cumulativeTCreds: number;
  sourceRefs: SourceRef[];
}

export interface OperatorExpItemDefinition {
  itemId: string;
  name: string;
  expValue: number;
  minLevel: 1 | 61;
  maxLevel: 60 | 90;
  sourceRefs: SourceRef[];
}

export interface CatalogManifest {
  catalogId: string;
  catalogVersion: CatalogVersion;
  gameVersion: string;
  snapshotDate: string;
  appCompatibility?: {
    minVersion: string;
    notes?: string;
  };
  files: {
    progression: string;
    operators: string;
    facilities: string;
    recipes: string;
    sources: string;
    gaps: string;
    assets: string;
  };
  counts?: Record<string, number>;
  notes?: string[];
}

export interface OperatorsDocument {
  catalogVersion: CatalogVersion;
  operators: Array<
    Omit<OperatorDefinition, "baseSkills"> & {
      baseSkills: CatalogBaseSkillDefinition[];
    }
  >;
}

export interface FacilitiesDocument {
  catalogVersion: CatalogVersion;
  facilities: FacilityDefinition[];
}

export interface RecipesDocument {
  catalogVersion: CatalogVersion;
  recipes: RecipeDefinition[];
}

export interface SourcesDocument {
  catalogVersion: CatalogVersion;
  sources: SourceRef[];
}

export interface GapsDocument {
  catalogVersion: CatalogVersion;
  gaps: CatalogGap[];
}

export interface ProgressionDocument {
  catalogVersion: CatalogVersion;
  baseSkillRanks: BaseSkillRankProgression[];
  promotionTiers: PromotionTierProgression[];
  promotionOverrides: OperatorPromotionOverride[];
  levelMilestones: LevelProgressionMilestone[];
  levelCosts?: {
    sourceRefs: SourceRef[];
    steps: Array<{ fromLevel: number; exp: number; tCreds: number }>;
  };
  expItems: OperatorExpItemDefinition[];
}

export interface AssetsDocument {
  catalogVersion: CatalogVersion;
  assets: ImageAsset[];
}

export interface CatalogBundle {
  manifest: CatalogManifest;
  progression: ProgressionDocument;
  operators: OperatorsDocument;
  facilities: FacilitiesDocument;
  recipes: RecipesDocument;
  sources: SourcesDocument;
  gaps: GapsDocument;
  assets: AssetsDocument;
}

export interface GameCatalog {
  version: CatalogVersion;
  manifest: CatalogManifest;
  progression: ProgressionDocument;
  operators: OperatorDefinition[];
  recipes: RecipeDefinition[];
  facilities: FacilityDefinition[];
  sources: SourceRef[];
  gaps: CatalogGap[];
  assets: ImageAsset[];
}

export interface LiveRosterUpdateDocument {
  schemaVersion: 1;
  generatedAt: string;
  sourceUpdatedAt?: string;
  gameVersion?: string;
  /** Effective release time and provenance, used to prevent version metadata rollbacks. */
  gameVersionReleasedAt?: string;
  gameVersionSourceUrl?: string;
  contentHash: string;
  source: SourceRef;
  operators: OperatorDefinition[];
  promotionOverrides: OperatorPromotionOverride[];
  recipes: RecipeDefinition[];
  assets: ImageAsset[];
  warnings: string[];
  /** Discovered entries awaiting wiki data; never selectable or included in the content hash. */
  pendingOperators?: Array<{ id: string; name: string; reason: string }>;
}

export interface OwnedBaseSkillState {
  skillId: string;
  unlockedRank: SkillRank;
}

export interface SkportSyncedWeapon {
  id: string;
  name?: string;
  level?: number;
  refinementLevel?: number;
  breakthroughLevel?: number;
}

export interface SkportSyncedGear {
  slot: "body" | "arm" | "accessory_1" | "accessory_2";
  id: string;
  name?: string;
  level?: string;
  rarity?: string;
  setName?: string;
}

export interface SkportSyncedTacticalItem {
  id: string;
  name?: string;
  rarity?: string;
}

export interface SkportSyncedCombatSkill {
  id: string;
  level: number;
  maxLevel?: number;
}

export interface SkportOwnedOperatorSnapshot {
  sourceOperatorId: string;
  potentialLevel?: number;
  weapon?: SkportSyncedWeapon;
  gear: SkportSyncedGear[];
  tacticalItem?: SkportSyncedTacticalItem;
  combatSkills: SkportSyncedCombatSkill[];
}

export interface SkportInventoryEntry {
  id: string;
  name?: string;
  ownedCount: number;
}

export interface SkportInventorySnapshot {
  weapons: SkportInventoryEntry[];
  gear: SkportInventoryEntry[];
  tacticalItems: SkportInventoryEntry[];
  /** Calculator material ids normalized to catalog item ids when recognized. */
  materials?: SkportInventoryEntry[];
}

export interface OwnedOperatorState {
  operatorId: string;
  owned: boolean;
  level: number;
  promotionTier: 0 | 1 | 2 | 3 | 4;
  baseSkillStates: OwnedBaseSkillState[];
  skportSnapshot?: SkportOwnedOperatorSnapshot;
}

export interface RosterImportMetadata {
  provider: "skport";
  importedAt: string;
  sourceSavedAt?: string;
  sourceOperatorCount: number;
  matchedOperatorCount: number;
  completeRoster: boolean;
  inventory?: SkportInventorySnapshot;
}

export interface OperatorBaseProgressionRequirement {
  operatorId: string;
  targetLevel: 90;
  targetPromotionTier: 4;
  levelExpCost: number;
  levelTCredCost: number;
  levelMaterialCosts: MaterialCost[];
  promotionMaterialCosts: MaterialCost[];
  skillMaterialCosts: MaterialCost[];
  materialCosts: MaterialCost[];
}

export interface ControlNexusState {
  level: 1 | 2 | 3 | 4 | 5;
}

export interface ManufacturingCabinState {
  id: string;
  enabled: boolean;
  level: 1 | 2 | 3;
  fixedRecipeId?: string;
}

export interface GrowthChamberState {
  id: string;
  enabled: boolean;
  level: 1 | 2 | 3;
  fixedRecipeIds?: string[];
}

export interface ReceptionRoomState {
  id: string;
  enabled: boolean;
  level: 1 | 2 | 3;
}

export type WorkTimeGoal =
  | { mode: "placement_only" }
  | { mode: "minimum"; hoursPerDay: number }
  | { mode: "maximize" };

export interface HardAssignment {
  operatorId: string;
  roomId: string;
  /** Reserved for the web app's maxed setup simulation. */
  maxedOnly?: boolean;
  /** Defaults to A. Shift B pins are inactive when rotation is disabled. */
  shift?: "A" | "B";
  /** Omitted means placement only. Goals use actual work after Mood/rest. */
  workTimeGoal?: WorkTimeGoal;
}

export interface ShiftSchedule {
  /** Minutes after midnight, restricted to whole hours (multiples of 60).
   * Equal endpoints are invalid; each shift lasts 1-23 hours. */
  startMinute: number;
  endMinute: number;
}

export interface ShiftRotationOptions {
  enabled: boolean;
  /** Defaults to optimized. Fixed preserves the user's cabin schedules. */
  scheduleMode?: "optimized" | "fixed";
  /** Shift A's window by physical room id; B covers the rest of each day. */
  schedules?: Record<string, ShiftSchedule>;
}

export interface FacilityState {
  controlNexus: ControlNexusState;
  manufacturingCabins: ManufacturingCabinState[];
  growthChambers: GrowthChamberState[];
  receptionRoom?: ReceptionRoomState;
  hardAssignments: HardAssignment[];
}

export interface DemandProfile {
  preset: DemandProfilePreset;
  productWeights: Record<ProductKind, number>;
  receptionWeight: number;
  priorityRecipeId?: string;
}

export interface BaseOptimizationOptions {
  maxFacilities: boolean;
  shiftRotation?: ShiftRotationOptions;
  upgradeRankingMode?: UpgradeRankingMode;
  useTransmutation?: boolean;
  optimizationProfile?: OptimizationProfile;
  optimizationEffort?: number;
  demandProfile?: DemandProfile;
}

export interface OptimizationScenario {
  scenarioFormatVersion: ScenarioFormatVersion;
  catalogVersion: CatalogVersion;
  roster: OwnedOperatorState[];
  rosterImport?: RosterImportMetadata;
  facilities: FacilityState;
  options: BaseOptimizationOptions;
}

export interface ValidationIssue {
  code: string;
  path: string;
  message: string;
  severity: ValidationSeverity;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

export interface MigrationChange {
  path: string;
  message: string;
}

export interface MigrationResult {
  ok: boolean;
  fromFormatVersion: number;
  toFormatVersion: ScenarioFormatVersion;
  migrated: boolean;
  scenario: OptimizationScenario;
  changes: MigrationChange[];
  warnings: ValidationIssue[];
}

export interface AssignmentExplanation {
  operatorId: string;
  roomId: string;
  projectedContribution: number;
  reasons: string[];
  dataConfidence: DataConfidence;
}

export interface ScoreBreakdown {
  directProductionScore: number;
  supportRoomScore: number;
  crossRoomBonusContribution: number;
  totalScore: number;
}

export interface RoomPlan {
  roomId: string;
  physicalRoomId?: string;
  shift?: "A" | "B";
  shiftSchedule?: ShiftSchedule;
  /** Daily averages over the hybrid forecast; normal operation has a 24h window. */
  scheduledHoursPerDay?: number;
  workingHoursPerDay?: number;
  downtimeHoursPerDay?: number;
  /** null means no Mood drain under the estimated support. */
  estimatedWorkHoursFromFullMood?: number | null;
  roomKind: FacilityKind;
  roomLevel: number;
  slotCap?: number;
  chosenRecipeIds?: string[];
  chosenProductKind?: ProductKind;
  assignedOperatorIds: string[];
  /** Unassigned replacements preserving work-time goals and total score with all other slots fixed.
   * Indexed by displayed slot, excluding its current worker; hard assignments have no alternatives.
   */
  alternativeOperatorIdsBySlot?: string[][];
  scoreBreakdown: ScoreBreakdown;
  projectedScore: number;
  projectedOutputs: Record<ProductKind, number>;
  warnings: string[];
  usedFallbackHeuristics: boolean;
  dataConfidence: DataConfidence;
}

export interface WorkTimeGoalResult {
  operatorId: string;
  roomId: string;
  shift?: "A" | "B";
  mode: "minimum" | "maximize";
  requestedHoursPerDay?: number;
  workingHoursPerDay: number;
  status: "met" | "unmet" | "maximized" | "inactive";
}

export interface OptimizationResult {
  /** complete certifies optimality for the modeled objective; false does not
   * necessarily mean the computation was interrupted or hit a search limit.
   * This is separate from the accuracy of game data.
   */
  search?: {
    complete: boolean;
    visitedNodes: number;
    /** null for unlimited maximum effort. */
    maxVisitedNodes: number | null;
    budgetExceeded: boolean;
    candidatesLimited: boolean;
    /** Joint schedule search is approximate, even if its seed allocation was certified. */
    scheduleSearch?: { evaluatedSchedules: number; resolutionMinutes: number };
  };
  catalogVersion: CatalogVersion;
  totalScore: number;
  projectedRecipeOutputs: Record<string, number>;
  projectedOutputs: Record<ProductKind, number>;
  roomPlans: RoomPlan[];
  workTimeGoals?: WorkTimeGoalResult[];
  explanations: AssignmentExplanation[];
  /** Open-seat gains hold all other teams and schedules fixed. */
  unassignedOperators?: Array<{ operatorId: string; reasons: string[]; bestOpenSlotScoreGain: number }>;
  warnings: string[];
  supportWeightsVersion: string;
}

export interface UpgradeAction {
  operatorId: string;
  skillId: string;
  targetRank: Exclude<SkillRank, 0>;
  currentLevel: number;
  currentPromotionTier: 0 | 1 | 2 | 3 | 4;
  requiredLevel?: number;
  requiredPromotionTier?: 1 | 2 | 3 | 4;
  levelsToGain: number;
  levelExpCost: number;
  levelTCredCost: number;
  levelMaterialCosts: MaterialCost[];
  levelCostIsUpperBound: boolean;
  promotionMaterialCosts: MaterialCost[];
  skillMaterialCosts: MaterialCost[];
  materialCosts: MaterialCost[];
  remainingMaterialCosts?: MaterialCost[];
  transmutationPlan?: {
    conversions: Array<{ input: MaterialCost; output: MaterialCost }>;
    materialsToAcquire: MaterialCost[];
  };
  unlockHint?: string;
}

export interface UpgradeRecommendation {
  action: UpgradeAction;
  scoreDelta: number;
  roi: number;
  effortScore?: number;
  projectedOutputChanges?: Array<{ productKind: ProductKind; before: number; after: number }>;
  /** Goal improvements take priority over production-only unlock rankings. */
  workTimeImprovement?: { minimumShortfallReductionHours: number; maximizedHoursGain: number };
  estimatedDaysToUnlock?: number;
  notes: string[];
}

export interface UpgradeRecommendationResult {
  /** Whether the baseline and every candidate have a modeled optimality proof,
   * not whether all candidates finished evaluation.
   */
  searchComplete?: boolean;
  warnings?: string[];
  catalogVersion: CatalogVersion;
  baselineScore: number;
  rankingMode: UpgradeRankingMode;
  recommendations: UpgradeRecommendation[];
}
