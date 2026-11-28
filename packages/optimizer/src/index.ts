export {
  DEFAULT_SOLVER_STRATEGY,
  DEFAULT_UPGRADE_STRATEGY,
  DEFAULT_OPTIMIZATION_EFFORT,
  DEFAULT_OPTIMIZATION_PROFILE,
  MAX_OPTIMIZATION_EFFORT,
  MIN_OPTIMIZATION_EFFORT,
  OPTIMIZATION_PROFILE_EFFORTS,
  SUPPORT_WEIGHTS,
  clampOptimizationEffort,
  getOptimizationSearchConfig,
} from "./config.js";
export { formatOptimizationResultText, formatUpgradeRecommendationsText, formatOutputRateDelta, formatProjectedOutputChange } from "./format.js";
export { formatScorePoints, SCORE_POINTS_PER_UNIT } from "./score-format.js";
export {
  applyMaxFacilitiesOverlay,
  OptimizationCancelledError,
  normalizeScenario,
  getOptimizationSearchLimits,
  getScenarioSearchConfig,
  solveNormalizedScenario,
  solveScenario,
} from "./solver.js";
export { recommendUpgrades, UpgradeRecommendationsCancelledError } from "./upgrade.js";
export type {
  AssignmentSolver,
  OptimizationProgressSnapshot,
  OptimizationSearchConfig,
  RecommendUpgradesOptions,
  SolveScenarioOptions,
  SolverStrategy,
  UpgradeRecommendationProgressSnapshot,
  UpgradeAdvisor,
} from "./types.js";
