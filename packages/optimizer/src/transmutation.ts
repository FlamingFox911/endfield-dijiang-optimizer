import type { MaterialCost, UpgradeAction } from "@endfield/domain";

// Crafting > Transmute, base yields. https://endfield.gryphline.com/en-us/news/5200
// Recipe values: https://endfieldtools.dev/items/crafting-manual
const TRANSMUTE_FAMILIES = [
  { inputId: "ruby-bolete", outputIds: ["pink-bolete", "red-bolete"] },
  { inputId: "vitrodendra", outputIds: ["kalkodendra", "chrysodendra"] },
  { inputId: "umbronyx", outputIds: ["kalkonyx", "auronyx"] },
];
const OUTPUT_PER_BATCH = 2;

export function planTransmutation(
  totalCosts: MaterialCost[],
  remainingCosts: MaterialCost[],
  inventory: ReadonlyArray<{ id: string; ownedCount: number }>,
): UpgradeAction["transmutationPlan"] {
  const required = new Map(totalCosts.map(({ itemId, quantity }) => [itemId, quantity]));
  const stillNeeded = new Map(remainingCosts.map(({ itemId, quantity }) => [itemId, quantity]));
  const stock = new Map(inventory.map(({ id, ownedCount }) => [id, ownedCount]));
  const conversions = [];

  for (const { inputId, outputIds } of TRANSMUTE_FAMILIES) {
    const batches = outputIds.map((outputId) => Math.floor((stillNeeded.get(outputId) ?? 0) / OUTPUT_PER_BATCH));
    const fullBatches = batches.reduce((sum, count) => sum + count, 0);
    // Reserve higher-tier stock needed directly by this unlock, before sharing the rest across recipes.
    const spareInputs = Math.max(0, (stock.get(inputId) ?? 0) - (required.get(inputId) ?? 0));
    let inputsLeft = Math.max(0, spareInputs - fullBatches);
    const inputsToAcquire = Math.max(0, fullBatches - spareInputs);
    if (inputsToAcquire > 0) {
      stillNeeded.set(inputId, (stillNeeded.get(inputId) ?? 0) + inputsToAcquire);
    }

    for (const [index, outputId] of outputIds.entries()) {
      const needed = stillNeeded.get(outputId) ?? 0;
      let count = batches[index]!;
      // With equally weighted materials, farm the output directly for a single leftover
      // unless an owned input can cover it after all batches with two useful outputs.
      if (inputsLeft > 0 && needed % OUTPUT_PER_BATCH > 0) {
        count += 1;
        inputsLeft -= 1;
      }
      if (count === 0) continue;
      const produced = count * OUTPUT_PER_BATCH;
      conversions.push({
        input: { itemId: inputId, quantity: count },
        output: { itemId: outputId, quantity: produced },
      });
      stillNeeded.set(outputId, Math.max(0, needed - produced));
    }
  }

  if (conversions.length > 0) {
    return {
      conversions,
      materialsToAcquire: [...stillNeeded].flatMap(([itemId, quantity]) =>
        quantity > 0 ? [{ itemId, quantity }] : []),
    };
  }
}
