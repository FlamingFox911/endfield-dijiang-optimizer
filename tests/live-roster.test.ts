import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";

import {
  mergeLiveRosterUpdate,
  parseLiveRosterUpdate,
} from "@endfield/data";
import { loadDefaultCatalog } from "@endfield/data/node";

import {
  applyLiveGameVersion,
  buildLiveRosterUpdate,
  createLiveCatalogContentHash,
  finalizeLiveRosterUpdate,
  mapFactorySkillModifier,
  optimizeLiveRosterPortraits,
  retainPublishedCatalogEntries,
} from "../scripts/sync-live-roster";
import { evaluateLiveRosterDeployment } from "../scripts/evaluate-live-roster-update";

const generatedAt = "2026-08-06T12:00:00.000Z";

function rawSkill(
  id: string,
  nameId: string,
  level: 1 | 2,
  skillIndex: 0 | 1,
  overrides: Partial<{
    effectType: number;
    icon: string;
    parameters: Array<{ valueStringList: string[] }>;
    roomType: number;
  }> = {},
) {
  return {
    raw: {
      id,
      name: { id: nameId },
      desc: { id: `${nameId}-desc` },
      effectType: overrides.effectType ?? (skillIndex === 0 ? 7 : 3),
      icon: overrides.icon ?? (skillIndex === 0 ? "facskill_spaceship_manufacture_efficiency" : "facskill_spaceship_plant_mineral"),
      level,
      parameters: overrides.parameters ?? (skillIndex === 0
        ? [{ valueStringList: [level === 1 ? "0.2" : "0.3"] }, { valueStringList: ["1"] }]
        : [{ valueStringList: [level === 1 ? "0.2" : "0.3"] }, { valueStringList: ["3"] }]),
      roomType: overrides.roomType ?? (skillIndex === 0 ? 1 : 2),
      sortId: skillIndex * 2 + level,
    },
    list: { skillId: id, skillIndex },
  };
}

function sourceData() {
  const entries = [
    rawSkill("test_1_1", "first-alpha", 1, 0),
    rawSkill("test_1_2", "first-beta", 2, 0),
    rawSkill("test_2_1", "second-beta", 1, 1),
    rawSkill("test_2_2", "second-gamma", 2, 1),
  ];
  return {
    summaries: [],
    details: [{
      charId: "chr_0999_test",
      engName: "Test Operator",
      rarity: 6,
      profession: 0,
      slug: "test-operator",
      factorySkills: {
        skills: Object.fromEntries(entries.map((entry) => [entry.raw.id, entry.raw])),
        skillList: entries.map((entry) => entry.list),
      },
      talents: {
        charBreakCostMap: {
          charBreak70: {
            requiredItem: [
              { count: 36, id: "item_char_break_stage_3_4" },
              { count: 20, id: "item_char_skill_specialize_5" },
              { count: 8, id: "item_plant_mushroom_2_3" },
              { count: 100000, id: "item_gold" },
            ],
          },
        },
      },
    }],
    characterTranslations: {
      "first-alpha": "First Skill α",
      "first-beta": "First Skill β",
      "second-beta": "Second Skill β",
      "second-gamma": "Second Skill γ",
    },
    factoryTranslations: {
      "talos-cap-name": "Talos Cap",
      "crimson-spearleaf-name": "Crimson Spearleaf",
      "protocolith-name": "Protocolith",
    },
    factoryItems: [
      { id: "item_plant_mushroom_2_3", name: { id: "talos-cap-name" }, rarity: 5 },
      { id: "item_plant_crylplant_2_3", name: { id: "crimson-spearleaf-name" }, rarity: 5 },
      { id: "item_plant_spcstone_2_3", name: { id: "protocolith-name" }, rarity: 5 },
    ],
    sourceUpdatedAt: "2026-08-06T10:00:00.000Z",
  };
}

describe("automatic live roster updates", () => {
  it("publishes a healthy addition while retaining missing operators, costs, recipes, and assets", () => {
    const published = buildLiveRosterUpdate(sourceData(), generatedAt);
    const added = { ...published.operators[0]!, id: "new-operator", name: "New Operator" };
    const candidate = {
      ...published,
      operators: [added],
      promotionOverrides: published.promotionOverrides.map((override) => ({ ...override, operatorId: added.id })),
      recipes: [],
      assets: [],
      pendingOperators: [{ id: "unverified", name: "Unverified", reason: "Unknown gameplay effect" }],
    };
    const result = retainPublishedCatalogEntries(candidate, published, () => {});
    expect(result.operators).toEqual([added, ...published.operators]);
    expect(result.promotionOverrides).toEqual([...candidate.promotionOverrides, ...published.promotionOverrides]);
    expect(result.recipes).toEqual(published.recipes);
    expect(result.assets).toEqual(published.assets);
    expect(result.pendingOperators).toEqual(candidate.pendingOperators);
    expect(evaluateLiveRosterDeployment(result, published).shouldDeploy).toBe(true);
  });

  it("keeps the recipe and icon IDs when the same upstream item is renamed", () => {
    const published = buildLiveRosterUpdate(sourceData(), generatedAt);
    const renamed = sourceData();
    renamed.factoryTranslations["talos-cap-name"] = "Revised Talos Cap";
    const refreshed = buildLiveRosterUpdate(renamed, generatedAt);
    const result = retainPublishedCatalogEntries(refreshed, published, () => {});
    expect(result.recipes).toHaveLength(published.recipes.length);
    expect(result.recipes.find(({ id }) => id === "talos-cap")?.name).toBe("Revised Talos Cap");
    expect(result.assets).toEqual(expect.arrayContaining([expect.objectContaining({ id: "material-talos-cap-icon" })]));
    expect(evaluateLiveRosterDeployment(result, published).shouldDeploy).toBe(true);
  });

  it("validates optional limited-banner dates and preserves them across skill-only updates", async () => {
    const update = buildLiveRosterUpdate(sourceData(), generatedAt);
    update.operators[0]!.limitedBannerDebut = "2026-08-01";
    expect(parseLiveRosterUpdate(update).operators[0]!.limitedBannerDebut).toBe("2026-08-01");
    const catalog = mergeLiveRosterUpdate(await loadDefaultCatalog(), update).catalog;
    delete update.operators[0]!.limitedBannerDebut;
    expect(mergeLiveRosterUpdate(catalog, update).catalog.operators.find((operator) => operator.id === "test-operator")?.limitedBannerDebut).toBe("2026-08-01");
    update.operators[0]!.limitedBannerDebut = "2026-02-31";
    expect(() => parseLiveRosterUpdate(update)).toThrow("limitedBannerDebut must be an ISO date");
  });

  it("maps the known Dijiang source effect types", () => {
    expect(mapFactorySkillModifier({
      id: "clue",
      effectType: 6,
      icon: "clue",
      level: 2,
      parameters: [{ valueStringList: ["5"] }, { valueStringList: ["2"] }],
      roomType: 5,
      sortId: 1,
    })).toEqual({
      metric: "clue_rate_up",
      appliesTo: "clue_5",
      value: 2,
      unit: "tier",
    });
  });

  it("normalizes a source character and its Elite IV materials", () => {
    const update = buildLiveRosterUpdate(sourceData(), generatedAt);
    expect(update.warnings).toEqual([]);
    expect(update.operators).toHaveLength(1);
    expect(update.operators[0]).toMatchObject({
      id: "test-operator",
      name: "Test Operator",
      className: "Guard",
      baseSkills: [
        {
          id: "first-skill",
          facilityKind: "manufacturing_cabin",
          ranks: [
            { rank: 1, label: "alpha", modifiers: [{ metric: "production_efficiency", appliesTo: "operator_exp", value: 20 }] },
            { rank: 2, label: "beta", modifiers: [{ metric: "production_efficiency", appliesTo: "operator_exp", value: 30 }] },
          ],
        },
        {
          id: "second-skill",
          facilityKind: "growth_chamber",
        },
      ],
    });
    expect(update.promotionOverrides[0]?.additionalMaterialCosts).toEqual([
      { itemId: "triphasic-nanoflake", quantity: 20 },
      { itemId: "talos-cap", quantity: 8 },
    ]);
    expect(update.recipes).toMatchObject([
      { id: "talos-cap", productKind: "fungal", roomLevel: 3, baseDurationMinutes: 7500, outputAmount: 1 },
      { id: "crimson-spearleaf", productKind: "vitrified_plant", roomLevel: 3, baseDurationMinutes: 7500, outputAmount: 3 },
      { id: "protocolith", productKind: "rare_mineral", roomLevel: 3, baseDurationMinutes: 7500, outputAmount: 1 },
    ]);
    expect(update.assets.map((asset) => asset.id)).toEqual([
      "material-talos-cap-icon",
      "material-crimson-spearleaf-icon",
      "material-protocolith-icon",
    ]);
    expect(parseLiveRosterUpdate(update)).toBe(update);
  });

  it("keeps the content hash stable across timestamp-only rebuilds", () => {
    const first = buildLiveRosterUpdate(sourceData(), generatedAt);
    const regenerated = buildLiveRosterUpdate(sourceData(), "2026-08-07T12:00:00.000Z");
    const changedData = sourceData();
    (changedData.details[0]!.factorySkills.skills.test_1_1.parameters[0]!.valueStringList[0] as string) = "0.25";
    const changed = buildLiveRosterUpdate(changedData, "2026-08-07T12:00:00.000Z");

    expect(first.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(regenerated.generatedAt).not.toBe(first.generatedAt);
    expect(regenerated.source.retrievedOn).not.toBe(first.source.retrievedOn);
    expect(regenerated.contentHash).toBe(first.contentHash);
    expect(changed.contentHash).not.toBe(first.contentHash);
  });

  it("includes the active game version in live catalog identity", () => {
    const update = buildLiveRosterUpdate(sourceData(), generatedAt);
    const homecomingHash = createLiveCatalogContentHash({
      gameVersion: "Homecoming",
      operators: update.operators,
      promotionOverrides: update.promotionOverrides,
      recipes: update.recipes,
      assets: update.assets,
    });
    const dreamscapeHash = createLiveCatalogContentHash({
      gameVersion: "Dreamscape of Wind and Snow",
      operators: update.operators,
      promotionOverrides: update.promotionOverrides,
      recipes: update.recipes,
      assets: update.assets,
    });

    expect(homecomingHash).not.toBe(dreamscapeHash);
  });

  it("publishes version-only changes once, without hashing release provenance or rebuild dates", () => {
    const baseline = buildLiveRosterUpdate(sourceData(), "2026-10-17T00:00:00.000Z");
    const published = applyLiveGameVersion(baseline, { gameVersion: "Dreamscape of Wind and Snow" });
    const version = {
      gameVersion: "Sanctuary of Ink",
      gameVersionReleasedAt: "2026-10-15T04:00:00.000Z",
      gameVersionSourceUrl: "https://endfield.gryphline.com/en-us/news/9560",
    };
    const candidate = applyLiveGameVersion(baseline, version);
    expect(parseLiveRosterUpdate(candidate)).toBe(candidate);
    expect(candidate).toMatchObject(version);
    expect(evaluateLiveRosterDeployment(candidate, published).shouldDeploy).toBe(true);
    const unchanged = applyLiveGameVersion({ ...baseline, generatedAt: "2026-10-18T00:00:00.000Z" }, {
      ...version, gameVersionSourceUrl: "https://endfield.gryphline.com/en-us/news/0744",
    });
    expect(evaluateLiveRosterDeployment(unchanged, candidate).shouldDeploy).toBe(false);
    expect(applyLiveGameVersion(baseline, undefined)).toBe(baseline);
  });

  it("validates optional release metadata while accepting legacy overlays", () => {
    const baseline = buildLiveRosterUpdate(sourceData(), "2026-10-17T00:00:00.000Z");
    expect(parseLiveRosterUpdate(baseline)).toBe(baseline);
    expect(() => parseLiveRosterUpdate({ ...baseline, gameVersionReleasedAt: "2026-10-15T04:00:00Z" }))
      .toThrow(/gameVersionReleasedAt/);
    expect(() => parseLiveRosterUpdate({ ...baseline, gameVersionSourceUrl: "https://example.com" }))
      .toThrow(/gameVersionSourceUrl/);
    for (const gameVersionReleasedAt of ["not a date", "2026-12-01T00:00:00Z", 0]) {
      expect(() => parseLiveRosterUpdate({ ...baseline, gameVersion: "Test", gameVersionReleasedAt }))
        .toThrow(/gameVersionReleasedAt/);
    }
    expect(() => parseLiveRosterUpdate({ ...baseline, gameVersion: "Test", gameVersionSourceUrl: "http://example.com" }))
      .toThrow(/gameVersionSourceUrl/);
  });

  it("generates content-addressed 256px WebP portraits for same-origin hosting", async () => {
    const temporaryDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "endfield-portraits-"));
    const sourceBytes = await sharp({
      create: {
        width: 1024,
        height: 1024,
        channels: 4,
        background: { r: 192, g: 96, b: 48, alpha: 1 },
      },
    }).png().toBuffer();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(sourceBytes, { status: 200 })));

    try {
      const update = await optimizeLiveRosterPortraits(
        buildLiveRosterUpdate(sourceData(), generatedAt),
        path.join(temporaryDirectory, "latest.json"),
      );
      const portraitPath = update.operators[0]!.images[0]!.path;
      const portraitFile = path.join(temporaryDirectory, "portraits", path.basename(portraitPath));
      const optimizedBytes = await fs.readFile(portraitFile);
      const metadata = await sharp(optimizedBytes).metadata();

      expect(portraitPath).toMatch(/^roster\/portraits\/test-operator-[a-f0-9]{12}\.webp$/);
      expect(metadata).toMatchObject({ format: "webp", width: 256, height: 256 });
      expect(optimizedBytes.byteLength).toBeLessThan(sourceBytes.byteLength);
      expect(parseLiveRosterUpdate(update)).toBe(update);
    } finally {
      vi.unstubAllGlobals();
      await fs.rm(temporaryDirectory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it("deploys only safe semantic catalog changes", () => {
    const published = buildLiveRosterUpdate(sourceData(), generatedAt);
    const unchanged = buildLiveRosterUpdate(sourceData(), "2026-08-07T12:00:00.000Z");
    const changedData = sourceData();
    (changedData.details[0]!.factorySkills.skills.test_1_1.parameters[0]!.valueStringList[0] as string) = "0.25";
    const changed = buildLiveRosterUpdate(changedData, "2026-08-07T12:00:00.000Z");

    expect(evaluateLiveRosterDeployment(unchanged, published)).toEqual({
      shouldDeploy: false,
      reason: "semantic catalog content is unchanged",
    });
    expect(evaluateLiveRosterDeployment(changed, published)).toEqual({
      shouldDeploy: true,
      reason: "validated semantic catalog content changed",
    });

    const previouslyWarned = buildLiveRosterUpdate(sourceData(), generatedAt);
    previouslyWarned.warnings.push("temporary source warning");
    expect(evaluateLiveRosterDeployment(unchanged, previouslyWarned)).toEqual({
      shouldDeploy: true,
      reason: "published catalog health recovered",
    });
  });

  it("blocks warned or regressive scheduled catalogs", () => {
    const published = buildLiveRosterUpdate(sourceData(), generatedAt);
    const warned = buildLiveRosterUpdate(sourceData(), "2026-08-07T12:00:00.000Z");
    warned.warnings.push("source incomplete");
    const regressiveData = sourceData();
    regressiveData.details = [];
    const regressive = buildLiveRosterUpdate(regressiveData, "2026-08-07T12:00:00.000Z");

    expect(() => evaluateLiveRosterDeployment(warned, published)).toThrow("Candidate catalog has 1 warning");
    expect(() => evaluateLiveRosterDeployment(regressive, published)).toThrow(
      "would reduce live operators from 1 to 0",
    );
  });

  it("blocks lost published identities even when replacement entries keep the counts unchanged", () => {
    const published = buildLiveRosterUpdate(sourceData(), generatedAt);
    const renamed = structuredClone(published);
    renamed.operators[0]!.id = "different-operator";
    renamed.promotionOverrides[0]!.operatorId = "different-operator";
    expect(() => evaluateLiveRosterDeployment(renamed, published)).toThrow("remove published operators: test-operator");

    const replacedRecipe = structuredClone(published);
    replacedRecipe.recipes[0]!.id = "different-resource";
    expect(() => evaluateLiveRosterDeployment(replacedRecipe, published)).toThrow("remove published Growth Chamber recipes");

    const lostProgression = structuredClone(published);
    lostProgression.promotionOverrides = [];
    expect(() => evaluateLiveRosterDeployment(lostProgression, published)).toThrow("remove published promotion overrides");
  });

  it("keeps pending entries unselectable without triggering semantic deployments", async () => {
    const published = buildLiveRosterUpdate(sourceData(), generatedAt);
    const candidate = structuredClone(published);
    candidate.pendingOperators = [{ id: "si", name: "Si", reason: "Awaiting Base Skills" }];
    expect(parseLiveRosterUpdate(candidate)).toBe(candidate);
    expect(createLiveCatalogContentHash(candidate)).toBe(published.contentHash);
    expect(evaluateLiveRosterDeployment(candidate, published).shouldDeploy).toBe(false);
    const merged = mergeLiveRosterUpdate(await loadDefaultCatalog(), candidate);
    expect(merged.catalog.operators.some((operator) => operator.id === "si")).toBe(false);

    candidate.pendingOperators[0]!.id = candidate.operators[0]!.id;
    expect(() => parseLiveRosterUpdate(candidate)).toThrow("duplicated or selectable");
    candidate.pendingOperators = [{ id: "si", name: "", reason: "" }];
    expect(() => parseLiveRosterUpdate(candidate)).toThrow("must contain a slug id, name, and reason");
  });

  it("restores the healthy published overlay and its portraits when a push refresh is unsafe", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "endfield-roster-fallback-"));
    const outputPath = path.join(directory, "latest.json");
    const publishedUrl = "https://example.com/optimizer/roster/latest.json";
    const sourceBytes = await sharp({ create: {
      width: 32, height: 32, channels: 3, background: { r: 20, g: 80, b: 160 },
    } }).png().toBuffer();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(sourceBytes)));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const published = await optimizeLiveRosterPortraits(buildLiveRosterUpdate(sourceData(), generatedAt), outputPath);
      const portraitFile = path.join(directory, "portraits", path.basename(published.operators[0]!.images[0]!.path));
      const publishedBytes = await fs.readFile(portraitFile);
      for (const failure of ["warning", "regression", "portrait failure"]) {
        const candidate = buildLiveRosterUpdate(sourceData(), "2026-10-15T12:00:00.000Z");
        if (failure === "warning") candidate.warnings.push("Existing operator lost its skills");
        if (failure === "regression") {
          candidate.operators = [];
          candidate.promotionOverrides = [];
        }
        await fs.unlink(portraitFile); // Simulate a fresh CI checkout with no old assets.
        const fetchMock = vi.fn(async (url: string) => new Response(
          url === `https://example.com/optimizer/${published.operators[0]!.images[0]!.path}`
            ? publishedBytes : "invalid remote portrait",
        ));
        vi.stubGlobal("fetch", fetchMock);
        const restored = await finalizeLiveRosterUpdate(candidate, outputPath, {
          published, publishedUrl, allowFallback: true,
        });
        expect(restored, failure).toBe(published);
        expect(restored.generatedAt, failure).toBe(generatedAt);
        expect(restored.contentHash, failure).toBe(published.contentHash);
        expect(await fs.readFile(portraitFile), failure).toEqual(publishedBytes);
        expect(fetchMock).toHaveBeenCalledWith(
          `https://example.com/optimizer/${published.operators[0]!.images[0]!.path}`, expect.anything(),
        );
      }

      const invalid = structuredClone(published);
      invalid.warnings.push("source incomplete");
      await expect(finalizeLiveRosterUpdate(invalid, outputPath, { published, publishedUrl }))
        .rejects.toThrow("Candidate catalog has 1 warning");
      await expect(finalizeLiveRosterUpdate(invalid, outputPath, { published: invalid, publishedUrl, allowFallback: true }))
        .rejects.toThrow("Candidate catalog has 1 warning");
      vi.stubGlobal("fetch", vi.fn(async () => new Response("corrupted published portrait")));
      await expect(finalizeLiveRosterUpdate(invalid, outputPath, { published, publishedUrl, allowFallback: true }))
        .rejects.toThrow("failed its content hash check");

      vi.stubGlobal("fetch", vi.fn(async () => new Response(sourceBytes)));
      const healthy = buildLiveRosterUpdate(sourceData(), "2026-10-15T12:00:00.000Z");
      healthy.pendingOperators = [{ id: "si", name: "Si", reason: "Awaiting Base Skills" }];
      const refreshed = await finalizeLiveRosterUpdate(healthy, outputPath, { published, publishedUrl, allowFallback: true });
      expect(refreshed.generatedAt).toBe(healthy.generatedAt);
      expect(refreshed.pendingOperators).toEqual(healthy.pendingOperators);
      expect(refreshed.warnings).toEqual([]);
    } finally {
      warning.mockRestore();
      vi.unstubAllGlobals();
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  });

  it("hydrates shared skill costs and merges new operators without changing the catalog version", async () => {
    const catalog = await loadDefaultCatalog();
    const update = buildLiveRosterUpdate(sourceData(), generatedAt);
    const merged = mergeLiveRosterUpdate(catalog, update);
    const operator = merged.catalog.operators.find((entry) => entry.id === "test-operator");

    expect(merged.addedOperatorIds).toEqual(["test-operator"]);
    expect(merged.catalog.version).toBe(catalog.version);
    expect(operator?.baseSkills[0]?.ranks[0]?.materialCosts).toEqual(
      catalog.progression.baseSkillRanks.find((entry) => entry.skillSlot === 1 && entry.rank === 1)?.materialCosts,
    );
    expect(merged.catalog.progression.promotionOverrides).toContainEqual(update.promotionOverrides[0]);
    expect(merged.addedRecipeIds).toEqual(["talos-cap", "crimson-spearleaf", "protocolith"]);
    expect(merged.catalog.recipes.find((recipe) => recipe.id === "protocolith")).toMatchObject({
      productKind: "rare_mineral",
      dataConfidence: "provisional",
    });
    expect(operator?.baseSkills.every((skill) => !skill.icon.path.startsWith("https://"))).toBe(true);
  });

  it("does not reuse a same-id icon after a skill's effect changes", async () => {
    const catalog = await loadDefaultCatalog();
    const current = catalog.operators.find((operator) => operator.id === "avywenna")!;
    const unchangedSkill = structuredClone(current.baseSkills[0]!);
    const changedSkill = structuredClone(current.baseSkills[1]!);
    const oldIconId = changedSkill.icon.id;
    changedSkill.name = "Factory Pioneer";
    changedSkill.facilityKind = "manufacturing_cabin";
    changedSkill.icon = {
      id: "remote-replacement-icon",
      kind: "icon",
      path: "https://static.skport.com/factory-pioneer.png",
    };
    changedSkill.ranks.forEach((rank, index) => {
      rank.modifiers = [{
        metric: "production_efficiency",
        appliesTo: "weapon_exp",
        value: index === 0 ? 10 : 20,
        unit: "percent",
      }];
    });
    const update = buildLiveRosterUpdate(sourceData(), generatedAt);
    update.operators = [{
      ...current,
      images: structuredClone(current.images),
      baseSkills: [unchangedSkill, changedSkill],
    }];

    const merged = mergeLiveRosterUpdate(catalog, update);
    const mergedSkill = merged.catalog.operators
      .find((operator) => operator.id === "avywenna")
      ?.baseSkills[1];

    expect(mergedSkill?.icon.id).not.toBe(oldIconId);
    expect(mergedSkill?.icon.path.startsWith("https://")).toBe(false);
  });

  it("rejects an unsupported update before it reaches the optimizer", () => {
    const update = buildLiveRosterUpdate(sourceData(), generatedAt) as any;
    update.operators[0].baseSkills[0].ranks[0].modifiers[0].metric = "mystery_effect";
    expect(() => parseLiveRosterUpdate(update)).toThrow("unsupported metric");
  });

  it("accepts qualitative clue strengths but rejects tiers on percentage effects", () => {
    const update = buildLiveRosterUpdate(sourceData(), generatedAt) as any;
    const modifier = update.operators[0].baseSkills[0].ranks[0].modifiers[0];
    Object.assign(modifier, { metric: "clue_rate_up", appliesTo: "clue_2", value: 1, unit: "tier" });
    expect(parseLiveRosterUpdate(update)).toBe(update);
    modifier.value = 3;
    expect(() => parseLiveRosterUpdate(update)).toThrow("clue strength tiers 1 and 2");
    Object.assign(modifier, { metric: "production_efficiency", appliesTo: "operator_exp", value: 1 });
    expect(() => parseLiveRosterUpdate(update)).toThrow("clue strength tiers 1 and 2");
  });
});
