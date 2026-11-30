import type { GameCatalog, OptimizationScenario, OwnedOperatorState, RecipeDefinition, SkillRank } from "@endfield/domain";
import { getGrowthSlotCap, listSelectableRecipes, MAX_OPERATOR_LEVEL } from "@endfield/data";
import { applyMaxFacilitiesOverlay } from "@endfield/optimizer";

type Operator = GameCatalog["operators"][number];

export function getMaxSkillRank(skill: Operator["baseSkills"][number]): SkillRank {
  return skill.ranks.reduce<SkillRank>((highest, { rank }) => rank > highest ? rank : highest, 0);
}

export function maxOperator(operator: Operator, saved?: OwnedOperatorState): OwnedOperatorState {
  return {
    ...saved,
    operatorId: operator.id,
    owned: true,
    level: MAX_OPERATOR_LEVEL,
    promotionTier: 4,
    baseSkillStates: operator.baseSkills.map((skill) => ({ skillId: skill.id, unlockedRank: getMaxSkillRank(skill) })),
  };
}

function preferHigherLevel(left: RecipeDefinition, right: RecipeDefinition): number {
  return right.roomLevel - left.roomLevel;
}

export function createMaxedSetup(catalog: GameCatalog, scenario: OptimizationScenario): OptimizationScenario {
  const setup = applyMaxFacilitiesOverlay(scenario);
  const savedRoster = new Map(setup.roster.map((entry) => [entry.operatorId, entry]));
  setup.roster = catalog.operators.map((operator) => maxOperator(operator, savedRoster.get(operator.id)));
  const maxedOperators = new Set(setup.facilities.hardAssignments.filter((pin) => pin.maxedOnly
    && (pin.shift !== "B" || setup.options.shiftRotation?.enabled)).map((pin) => pin.operatorId));
  setup.facilities.hardAssignments = setup.facilities.hardAssignments
    .filter((pin) => pin.maxedOnly || !maxedOperators.has(pin.operatorId))
    .map(({ maxedOnly: _, ...assignment }) => assignment);
  const manufacturingRecipes = new Map(catalog.recipes.filter((recipe) => recipe.facilityKind === "manufacturing_cabin")
    .map((recipe) => [recipe.id, recipe]));
  const savedManufacturing = new Map(scenario.facilities.manufacturingCabins.map((room) => [room.id, room.fixedRecipeId]));
  const configuredProducts = new Set(setup.facilities.manufacturingCabins.map((room) => {
    const recipe = manufacturingRecipes.get(savedManufacturing.get(room.id) ?? "");
    return recipe && recipe.roomLevel <= room.level ? recipe.productKind : undefined;
  }));
  for (const room of setup.facilities.manufacturingCabins) {
    const recipes = listSelectableRecipes(catalog, "manufacturing_cabin", room.level).sort(preferHigherLevel);
    const saved = savedManufacturing.get(room.id);
    if (recipes.some((recipe) => recipe.id === saved)) continue;
    const preferredProduct = configuredProducts.has("operator_exp") ? "weapon_exp" : "operator_exp";
    const defaults = recipes.filter((recipe) => recipe.productKind === preferredProduct);
    const selected = defaults.find((recipe) => recipe.id === setup.options.demandProfile?.priorityRecipeId) ?? defaults[0] ?? recipes[0];
    room.fixedRecipeId = selected?.id;
    configuredProducts.add(selected?.productKind);
  }
  for (const room of setup.facilities.growthChambers) {
    const recipes = listSelectableRecipes(catalog, "growth_chamber", room.level).sort(preferHigherLevel);
    const saved = new Set(room.fixedRecipeIds ?? []);
    const valid = [...saved].filter((id) => recipes.some((recipe) => recipe.id === id));
    const representativeIds = ["fungal", "vitrified_plant", "rare_mineral"].flatMap((product) => {
      const recipe = recipes.find((entry) => entry.productKind === product);
      return recipe ? [recipe.id] : [];
    });
    const priorityRecipe = recipes.find((recipe) => recipe.id === setup.options.demandProfile?.priorityRecipeId);
    const defaults = [...new Set([
      ...(priorityRecipe ? [priorityRecipe.id] : []),
      ...representativeIds,
      ...recipes.map((recipe) => recipe.id),
    ])];
    room.fixedRecipeIds = (valid.length ? valid : defaults).slice(0, getGrowthSlotCap(catalog, room.level));
  }
  return setup;
}
