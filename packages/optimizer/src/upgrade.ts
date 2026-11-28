import type {
  GameCatalog,
  MaterialCost,
  OptimizationResult,
  OptimizationScenario,
  ProductKind,
  UpgradeAction,
  UpgradeRankingMode,
  UpgradeRecommendation,
  UpgradeRecommendationResult,
} from "@endfield/domain";

import {
  estimateLevelingRequirement,
  getBaseSkillRankRequirement,
  getPromotionTierRequirement,
  resolveRankingMode,
  remainingUpgradeMaterials,
} from "@endfield/data";

import { SUPPORT_WEIGHTS } from "./config.js";
import { getScenarioSearchConfig, solveScenario } from "./solver.js";
import { planTransmutation } from "./transmutation.js";
import type { RecommendUpgradesOptions } from "./types.js";
import { hasWorkTimeGoals, resultWorkTimeObjective, WORK_TIME_TOLERANCE } from "./work-time-goals.js";

export class UpgradeRecommendationsCancelledError extends Error {
  constructor(message = "Upgrade recommendations canceled.") {
    super(message);
    this.name = "UpgradeRecommendationsCancelledError";
  }
}

function getUnlockedRank(
  ownedOperator: OptimizationScenario["roster"][number],
  skillId: string,
) {
  return ownedOperator.baseSkillStates.find((entry) => entry.skillId === skillId)?.unlockedRank ?? 0;
}

function mergeMaterialCosts(...materialCostLists: MaterialCost[][]): MaterialCost[] {
  const merged = new Map<string, number>();
  for (const materialCosts of materialCostLists) {
    for (const cost of materialCosts) {
      merged.set(cost.itemId, (merged.get(cost.itemId) ?? 0) + cost.quantity);
    }
  }

  return Array.from(merged.entries()).map(([itemId, quantity]) => ({ itemId, quantity }));
}

function formatItemId(itemId: string): string {
  return itemId
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function formatMaterialCosts(materialCosts: MaterialCost[]): string {
  return materialCosts
    .map((cost) => `${cost.quantity} ${formatItemId(cost.itemId)}`)
    .join(", ");
}

function getUpgradeActions(
  catalog: GameCatalog,
  scenario: OptimizationScenario,
): UpgradeAction[] {
  const operatorDefs = new Map(catalog.operators.map((operator) => [operator.id, operator]));
  const inventory = scenario.rosterImport?.inventory?.materials;
  const actions: UpgradeAction[] = [];

  for (const ownedOperator of scenario.roster) {
    if (!ownedOperator.owned) {
      continue;
    }

    const operatorDef = operatorDefs.get(ownedOperator.operatorId);
    if (!operatorDef) {
      continue;
    }

    for (let skillIndex = 0; skillIndex < operatorDef.baseSkills.length; skillIndex += 1) {
      const skill = operatorDef.baseSkills[skillIndex]!;
      const unlockedRank = getUnlockedRank(ownedOperator, skill.id);
      const futureRanks = [...skill.ranks]
        .sort((left, right) => left.rank - right.rank)
        .filter((rankDef) => rankDef.rank > unlockedRank);

      if (futureRanks.length === 0) {
        continue;
      }

      for (const targetRank of futureRanks) {
        const skillRequirement = getBaseSkillRankRequirement(
          catalog,
          (skillIndex + 1) as 1 | 2,
          targetRank.rank as 1 | 2,
        );
        const requiredPromotionTier = skillRequirement?.promotionTier;
        const requiredLevel = skillRequirement?.requiredLevel;
        const levelsToGain = Math.max((requiredLevel ?? ownedOperator.level) - ownedOperator.level, 0);
        const levelingRequirement = requiredLevel == null
          ? undefined
          : estimateLevelingRequirement(catalog, ownedOperator.level, requiredLevel);
        const promotionMaterialCosts = requiredPromotionTier == null
          ? []
          : mergeMaterialCosts(
            ...Array.from(
              {
                length: Math.max(requiredPromotionTier - ownedOperator.promotionTier, 0),
              },
              (_, offset) =>
                getPromotionTierRequirement(
                  catalog,
                  ownedOperator.operatorId,
                  (ownedOperator.promotionTier + offset + 1) as 1 | 2 | 3 | 4,
                )?.materialCosts ?? [],
            ),
          );
        const skillMaterialCosts = mergeMaterialCosts(
          ...futureRanks
            .filter((rankDef) => rankDef.rank <= targetRank.rank)
            .map((rankDef) => rankDef.materialCosts ?? []),
        );
        const levelMaterialCosts = levelingRequirement?.levelMaterialCosts ?? [];
        const materialCosts = mergeMaterialCosts(levelMaterialCosts, promotionMaterialCosts, skillMaterialCosts);
        const remainingMaterialCosts = inventory
          ? remainingUpgradeMaterials(catalog, materialCosts, inventory)
          : undefined;
        const transmutationPlan = scenario.options.useTransmutation === true
          ? planTransmutation(materialCosts, remainingMaterialCosts ?? materialCosts, inventory ?? [])
          : undefined;

        actions.push({
          operatorId: ownedOperator.operatorId,
          skillId: skill.id,
          targetRank: targetRank.rank,
          currentLevel: ownedOperator.level,
          currentPromotionTier: ownedOperator.promotionTier,
          requiredLevel,
          requiredPromotionTier,
          levelsToGain,
          levelExpCost: levelingRequirement?.levelExpCost ?? 0,
          levelTCredCost: levelingRequirement?.levelTCredCost ?? 0,
          levelMaterialCosts,
          levelCostIsUpperBound: levelingRequirement?.levelCostIsUpperBound ?? false,
          promotionMaterialCosts,
          skillMaterialCosts,
          materialCosts,
          remainingMaterialCosts,
          ...(transmutationPlan ? { transmutationPlan } : {}),
          unlockHint: targetRank.unlockHint,
        });
      }
    }
  }

  return actions;
}

function applyUpgradeActionToScenario(
  scenario: OptimizationScenario,
  action: UpgradeAction,
): OptimizationScenario {
  const nextScenario = JSON.parse(JSON.stringify(scenario)) as OptimizationScenario;
  const ownedOperator = nextScenario.roster.find((entry) => entry.operatorId === action.operatorId);
  if (!ownedOperator) {
    return nextScenario;
  }

  if (action.requiredLevel != null) {
    ownedOperator.level = Math.max(ownedOperator.level, action.requiredLevel);
  }
  if (action.requiredPromotionTier != null) {
    ownedOperator.promotionTier = Math.max(
      ownedOperator.promotionTier,
      action.requiredPromotionTier,
    ) as typeof ownedOperator.promotionTier;
  }

  const existing = ownedOperator.baseSkillStates.find((entry) => entry.skillId === action.skillId);
  if (existing) {
    existing.unlockedRank = action.targetRank;
  } else {
    ownedOperator.baseSkillStates.push({
      skillId: action.skillId,
      unlockedRank: action.targetRank,
    });
  }

  return nextScenario;
}

function scoreUpgradeEffort(action: UpgradeAction, catalog: GameCatalog) {
  const acquisitionCosts = action.transmutationPlan?.materialsToAcquire;
  if (action.remainingMaterialCosts) {
    const expValues = new Map(catalog.progression.expItems.map((item) => [item.itemId, item.expValue]));
    return (acquisitionCosts ?? action.remainingMaterialCosts).reduce((sum, cost) => sum + (cost.itemId === "t-creds"
      ? cost.quantity / 1000
      : expValues.has(cost.itemId) ? cost.quantity * expValues.get(cost.itemId)! / 10000 : cost.quantity * 2), 0);
  }
  if (
    action.materialCosts.length === 0 &&
    action.levelExpCost === 0 &&
    action.levelTCredCost === 0
  ) {
    return 1;
  }

  const materialEffort = (acquisitionCosts ?? action.materialCosts).reduce((sum, cost) => {
    if (cost.itemId === "t-creds") {
      return sum + cost.quantity / 1000;
    }
    if (
      cost.itemId.endsWith("combat-record") ||
      cost.itemId.endsWith("cognitive-carrier")
    ) {
      return sum;
    }
    return sum + cost.quantity * 2;
  }, 0);

  return materialEffort + action.levelExpCost / 10000;
}

function compareRecommendations(
  mode: UpgradeRankingMode,
  left: UpgradeRecommendation,
  right: UpgradeRecommendation,
): number {
  const minimumGain = (right.workTimeImprovement?.minimumShortfallReductionHours ?? 0)
    - (left.workTimeImprovement?.minimumShortfallReductionHours ?? 0);
  if (Math.abs(minimumGain) > WORK_TIME_TOLERANCE) return minimumGain;
  const maximumGain = (right.workTimeImprovement?.maximizedHoursGain ?? 0)
    - (left.workTimeImprovement?.maximizedHoursGain ?? 0);
  if (Math.abs(maximumGain) > WORK_TIME_TOLERANCE) return maximumGain;
  switch (mode) {
    case "fastest":
      if ((left.estimatedDaysToUnlock ?? Number.POSITIVE_INFINITY) !== (right.estimatedDaysToUnlock ?? Number.POSITIVE_INFINITY)) {
        return (left.estimatedDaysToUnlock ?? Number.POSITIVE_INFINITY) - (right.estimatedDaysToUnlock ?? Number.POSITIVE_INFINITY);
      }
      if (right.scoreDelta !== left.scoreDelta) {
        return right.scoreDelta - left.scoreDelta;
      }
      return right.roi - left.roi;
    case "roi":
      if (right.roi !== left.roi) {
        return right.roi - left.roi;
      }
      return right.scoreDelta - left.scoreDelta;
    case "balanced":
    default:
      if (right.scoreDelta !== left.scoreDelta) {
        return right.scoreDelta - left.scoreDelta;
      }
      if (right.roi !== left.roi) {
        return right.roi - left.roi;
      }
      return (left.estimatedDaysToUnlock ?? Number.POSITIVE_INFINITY) - (right.estimatedDaysToUnlock ?? Number.POSITIVE_INFINITY);
  }
}

export function recommendUpgrades(
  catalog: GameCatalog,
  scenario: OptimizationScenario,
  baselineResult?: OptimizationResult,
  options?: RecommendUpgradesOptions,
): UpgradeRecommendationResult {
  const shouldCancel = options?.shouldCancel;
  const maybeCancel = () => {
    if (shouldCancel?.()) {
      throw new UpgradeRecommendationsCancelledError();
    }
  };

  const rankingMode = resolveRankingMode(scenario.options.upgradeRankingMode);
  maybeCancel();
  const operatorDefs = new Map(catalog.operators.map((operator) => [operator.id, operator]));
  const actions = getUpgradeActions(catalog, scenario);
  const suppliedBaseline = options?.baselineResult ?? baselineResult;
  const requireComplete = getScenarioSearchConfig(catalog, scenario).maxVisitedNodes == null;
  // Maximum effort must not inherit uncertainty from a previously bounded run.
  const baseline = suppliedBaseline && (!requireComplete || suppliedBaseline.search?.complete)
    && (!hasWorkTimeGoals(scenario) || suppliedBaseline.workTimeGoals !== undefined)
    ? suppliedBaseline
    : solveScenario(catalog, scenario, {
      shouldCancel,
      initialAssignments: suppliedBaseline?.roomPlans,
      onProgress: (assignmentSearch) => options?.onProgress?.({
        phase: "Optimizing baseline assignments",
        completedCandidates: 0,
        totalCandidates: actions.length,
        baselineScore: assignmentSearch.bestScore,
        bestScoreDelta: 0,
        assignmentSearch,
      }),
    });
  let completedCandidates = 0;
  let bestScoreDelta = Number.NEGATIVE_INFINITY;
  let unprovenCandidates = 0;
  let limitedCandidates = 0;

  options?.onProgress?.({
    phase: "Evaluating unlock candidates",
    completedCandidates,
    totalCandidates: actions.length,
    baselineScore: baseline.totalScore,
    bestScoreDelta: 0,
  });

  const recommendations = actions
    .map((action) => {
      maybeCancel();
      const upgradedScenario = applyUpgradeActionToScenario(scenario, action);
      const upgradedResult = solveScenario(catalog, upgradedScenario, {
        shouldCancel,
        initialAssignments: baseline.roomPlans,
        onProgress: (assignmentSearch) => options?.onProgress?.({
          phase: `Searching unlock ${completedCandidates + 1} of ${actions.length}`,
          completedCandidates,
          totalCandidates: actions.length,
          baselineScore: baseline.totalScore,
          bestScoreDelta: Number.isFinite(bestScoreDelta) ? bestScoreDelta : 0,
          assignmentSearch,
        }),
      });
      const scoreDelta = upgradedResult.totalScore - baseline.totalScore;
      const projectedOutputChanges = (Object.keys(baseline.projectedOutputs) as ProductKind[])
        .map((productKind) => ({
          productKind,
          before: baseline.projectedOutputs[productKind],
          after: upgradedResult.projectedOutputs[productKind],
        }))
        .filter(({ before, after }) => Math.abs(after - before) > 1e-9 * Math.max(1, Math.abs(before), Math.abs(after)));
      const effortScore = scoreUpgradeEffort(action, catalog);
      const operatorDef = operatorDefs.get(action.operatorId);
      const estimatedDaysToUnlock = effortScore / SUPPORT_WEIGHTS.estimatedEffortPerDay;
      const notes = operatorDef ? [`Operator: ${operatorDef.name}`] : [];
      const baselineGoal = resultWorkTimeObjective(baseline);
      const upgradedGoal = resultWorkTimeObjective(upgradedResult);
      const workTimeImprovement = baseline.workTimeGoals?.some((goal) => goal.status !== "inactive") ? {
        minimumShortfallReductionHours: baselineGoal.minimumShortfallHours - upgradedGoal.minimumShortfallHours,
        maximizedHoursGain: upgradedGoal.maximizedHours - baselineGoal.maximizedHours,
      } : undefined;
      if (workTimeImprovement) {
        notes.push(`Work-time goals: minimum shortfall reduced by ${workTimeImprovement.minimumShortfallReductionHours.toFixed(2)} operator-hours/day; combined Maximize hours changed by ${workTimeImprovement.maximizedHoursGain.toFixed(2)} operator-hours/day. Goal improvements rank before production gains.`);
      }
      if (!upgradedResult.search?.complete) unprovenCandidates += 1;
      if (upgradedResult.search?.budgetExceeded || upgradedResult.search?.candidatesLimited) limitedCandidates += 1;
      completedCandidates += 1;
      bestScoreDelta = Math.max(bestScoreDelta, scoreDelta);

      if (action.unlockHint) {
        notes.push(action.unlockHint);
      }
      if (action.levelsToGain > 0 && action.requiredPromotionTier != null && action.requiredLevel != null) {
        notes.push(
          `Requires ${action.levelsToGain} level(s) of EXP progression to reach Elite ${action.requiredPromotionTier} Level ${action.requiredLevel}.`,
        );
      }
      if (action.levelExpCost > 0 || action.levelTCredCost > 0) {
        const expPrefix = action.levelCostIsUpperBound ? "At most " : "";
        notes.push(
          `${expPrefix}${action.levelExpCost.toLocaleString()} Operator EXP and ${action.levelTCredCost.toLocaleString()} T-Creds for leveling.`,
        );
      }
      if (action.levelMaterialCosts.length > 0) {
        const notePrefix = action.levelCostIsUpperBound ? "Upper-bound leveling materials" : "Leveling materials";
        notes.push(`${notePrefix}: ${formatMaterialCosts(action.levelMaterialCosts)}.`);
      }
      if (action.promotionMaterialCosts.length > 0) {
        notes.push(`Includes promotion materials: ${formatMaterialCosts(action.promotionMaterialCosts)}.`);
      }
      if (action.skillMaterialCosts.length > 0) {
        notes.push(`Includes Base Skill node materials: ${formatMaterialCosts(action.skillMaterialCosts)}.`);
      }
      for (const { input, output } of action.transmutationPlan?.conversions ?? []) {
        notes.push(`Transmute ${formatMaterialCosts([input])} into ${formatMaterialCosts([output])}.`);
      }
      const hasEffortEstimate = action.materialCosts.length > 0 || action.levelsToGain > 0;
      if (!hasEffortEstimate) {
        notes.push("No bundled upgrade cost data exists yet; ROI falls back to score delta.");
      }
      if (scoreDelta <= 0 && !(workTimeImprovement
        && (workTimeImprovement.minimumShortfallReductionHours > WORK_TIME_TOLERANCE
          || Math.abs(workTimeImprovement.minimumShortfallReductionHours) <= WORK_TIME_TOLERANCE
            && workTimeImprovement.maximizedHoursGain > WORK_TIME_TOLERANCE))) {
        notes.push("No immediate improvement was found for this unlock.");
      }

      options?.onProgress?.({
        phase: "Evaluating unlock candidates",
        completedCandidates,
        totalCandidates: actions.length,
        baselineScore: baseline.totalScore,
        bestScoreDelta: Number.isFinite(bestScoreDelta) ? bestScoreDelta : 0,
      });

      return {
        action,
        scoreDelta,
        projectedOutputChanges,
        ...(workTimeImprovement ? { workTimeImprovement } : {}),
        roi: effortScore > 0 ? scoreDelta / effortScore : scoreDelta,
        effortScore: hasEffortEstimate ? effortScore : undefined,
        estimatedDaysToUnlock,
        notes,
      } satisfies UpgradeRecommendation;
    })
    .sort((left, right) => compareRecommendations(rankingMode, left, right));

  return {
    searchComplete: Boolean(baseline.search?.complete) && unprovenCandidates === 0,
    warnings: [
      ...(baseline.search?.budgetExceeded || baseline.search?.candidatesLimited
        ? ["Baseline assignment search reached a search limit; gains use the best plan found."] : []),
      ...(limitedCandidates > 0
        ? [`${limitedCandidates} unlock candidate search${limitedCandidates === 1 ? "" : "es"} reached search limits; gains and rankings use the best plans found.`] : []),
    ],
    catalogVersion: scenario.catalogVersion,
    baselineScore: baseline.totalScore,
    rankingMode,
    recommendations,
  };
}
