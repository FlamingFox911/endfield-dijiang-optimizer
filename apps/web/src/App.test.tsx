import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import manifest from "../../../catalogs/2026-04-17-v1.2/manifest.json";
import progression from "../../../catalogs/2026-04-17-v1.2/progression.json";
import operators from "../../../catalogs/2026-04-17-v1.2/operators.json";
import facilities from "../../../catalogs/2026-04-17-v1.2/facilities.json";
import recipes from "../../../catalogs/2026-04-17-v1.2/recipes.json";
import sources from "../../../catalogs/2026-04-17-v1.2/sources.json";
import gaps from "../../../catalogs/2026-04-17-v1.2/gaps.json";
import assets from "../../../catalogs/2026-04-17-v1.2/assets.json";

import { createStarterScenario, toGameCatalog, validateScenarioAgainstCatalog } from "@endfield/data";
import { normalizeScenario, solveScenario } from "@endfield/optimizer";
import type { LiveRosterUpdateDocument, SourceRef } from "@endfield/domain";

import { App } from "./App";
import type { OptimizerWorkerResponse } from "./optimizer-worker-types";

const { workerInstances } = vi.hoisted(() => {
  class FakeOptimizerWorker {
    onmessage: ((event: MessageEvent<OptimizerWorkerResponse>) => void) | null = null;
    postMessage = vi.fn();
    terminate = vi.fn();

    emit(message: OptimizerWorkerResponse) {
      this.onmessage?.({ data: message } as MessageEvent<OptimizerWorkerResponse>);
    }
  }

  return {
    workerInstances: [] as FakeOptimizerWorker[],
    FakeOptimizerWorker,
  };
});

vi.mock("./optimizer.worker.client", () => ({
  createOptimizerWorker: vi.fn(() => {
    const worker = new (class {
      onmessage: ((event: MessageEvent<OptimizerWorkerResponse>) => void) | null = null;
      postMessage = vi.fn();
      terminate = vi.fn();

      emit(message: OptimizerWorkerResponse) {
        this.onmessage?.({ data: message } as MessageEvent<OptimizerWorkerResponse>);
      }
    })();
    workerInstances.push(worker);
    return worker as unknown as Worker;
  }),
}));

const responses = new Map<string, unknown>([
  ["/catalogs/2026-04-17-v1.2/manifest.json", manifest],
  ["/catalogs/2026-04-17-v1.2/progression.json", progression],
  ["/catalogs/2026-04-17-v1.2/operators.json", operators],
  ["/catalogs/2026-04-17-v1.2/facilities.json", facilities],
  ["/catalogs/2026-04-17-v1.2/recipes.json", recipes],
  ["/catalogs/2026-04-17-v1.2/sources.json", sources],
  ["/catalogs/2026-04-17-v1.2/gaps.json", gaps],
  ["/catalogs/2026-04-17-v1.2/assets.json", assets],
]);

function createTestLiveRosterUpdate(): LiveRosterUpdateDocument {
  const catalog = toGameCatalog({ manifest, progression, operators, facilities, recipes, sources, gaps, assets } as any);
  const template = catalog.operators[0]!;
  const source: SourceRef = {
    id: "test-live-sync",
    label: "Test live sync",
    url: "https://example.com/live-sync",
    retrievedOn: "2026-08-06",
    confidence: "community",
  };
  return {
    schemaVersion: 1,
    generatedAt: "2026-08-06T12:00:00.000Z",
    sourceUpdatedAt: "2026-08-05T10:00:00.000Z",
    gameVersion: "Test Version",
    contentHash: "a".repeat(64),
    source,
    operators: [{
      ...template,
      id: "sync-test",
      name: "Sync Test",
      images: template.images.map((image, index) => ({
        ...image,
        id: `sync-test-image-${index}`,
        path: `https://example.com/sync-test-${index}.png`,
      })),
      baseSkills: template.baseSkills.map((skill, skillIndex) => ({
        ...skill,
        icon: {
          ...skill.icon,
          id: `sync-test-skill-${skillIndex}`,
          path: `https://example.com/sync-test-skill-${skillIndex}.png`,
        },
        sourceRefs: [source],
        ranks: skill.ranks.map((rank) => ({ ...rank, sourceRefs: [source] })),
      })),
      sourceRefs: [source],
    }],
    promotionOverrides: [],
    recipes: [],
    assets: [],
    warnings: [],
  };
}

function requireHtmlElement<T extends Element>(element: T | null | undefined): HTMLElement {
  expect(element).not.toBeNull();
  return element as unknown as HTMLElement;
}

function getPortraitTile(name: string): HTMLElement {
  const label = screen.getAllByText(name).find((element) => element.closest(".portraitTile"));
  return requireHtmlElement(label?.closest(".portraitTile"));
}

function getVisiblePortraitNames(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll(".portraitGrid .portraitLabel"))
    .map((element) => element.textContent)
    .filter((name): name is string => Boolean(name));
}

describe("App", () => {
  const getDemandProfileSelect = () => screen.getByText("Demand profile").closest("label")!.querySelector("select") as HTMLSelectElement;
  const getPriorityRecipeSelect = () => screen.getByText("Priority recipe").closest("label")!.querySelector("select") as HTMLSelectElement;
  const getRosterSortSelect = () => screen.getByText("Sort roster").closest("label")!.querySelector("select") as HTMLSelectElement;
  const getRosterOwnedFilterSelect = () => screen.getByText("Owned state").closest("label")!.querySelector("select") as HTMLSelectElement;
  const getRosterFacilityFilterSelect = () => screen.getByText("Facility focus").closest("label")!.querySelector("select") as HTMLSelectElement;
  const getDemandSlider = (label: string) => screen
    .getAllByText(label)
    .find((element) => element.closest(".objectiveWeightField"))
    ?.closest("label")
    ?.querySelector('input[type="range"]') as HTMLInputElement;

  it("runs a maxed simulation from an empty draft and preserves maxed-only pins", async () => {
    const initial = render(<App />);
    await screen.findByRole("heading", { name: "Operator roster" });
    await userEvent.click(screen.getByRole("tab", { name: "Dijiang" }));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: /Hard assignment scope/ }), "maxed");
    await userEvent.click(screen.getByRole("button", { name: "Add hard assignment" }));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Operator", exact: true }), "fluorite");
    const saved = localStorage.getItem("endfield-dijiang-optimizer:draft")!;
    expect(JSON.parse(saved).facilities.hardAssignments).toEqual([{ operatorId: "fluorite", roomId: "control_nexus", maxedOnly: true }]);
    initial.unmount();
    render(<App />);
    await screen.findByRole("heading", { name: "Operator roster" });
    await userEvent.click(screen.getByRole("button", { name: "Optimize maxed setup" }));
    const request = workerInstances[0]!.postMessage.mock.calls[0]![0];
    expect(request.scenario.roster).toHaveLength(request.catalog.operators.length);
    expect(request.scenario.roster.every((entry: { owned: boolean; level: number; promotionTier: number; baseSkillStates: { unlockedRank: number }[] }) =>
      entry.owned && entry.level === 90 && entry.promotionTier === 4 && entry.baseSkillStates.every((skill) => skill.unlockedRank === 2))).toBe(true);
    expect(request.scenario.facilities.hardAssignments).toEqual([{ operatorId: "fluorite", roomId: "control_nexus" }]);
    expect(request.scenario.facilities.controlNexus.level).toBe(5);
    expect(request.scenario.facilities.manufacturingCabins.every((room: { enabled: boolean; level: number; fixedRecipeId?: string }) =>
      room.enabled && room.level === 3 && room.fixedRecipeId)).toBe(true);
    const manufacturingProducts = request.scenario.facilities.manufacturingCabins.map((room: { fixedRecipeId: string }) =>
      recipes.recipes.find((recipe) => recipe.id === room.fixedRecipeId)?.productKind);
    expect(manufacturingProducts).toEqual(expect.arrayContaining(["operator_exp", "weapon_exp"]));
    expect(request.scenario.facilities.growthChambers[0].fixedRecipeIds.length).toBeGreaterThan(0);
    expect(request.scenario.facilities.receptionRoom).toMatchObject({ enabled: true, level: 3 });
    expect(normalizeScenario(request.catalog, JSON.parse(saved)).scenario.facilities.hardAssignments).toEqual([]);
    expect(localStorage.getItem("endfield-dijiang-optimizer:draft")).toBe(saved);
  });

  it("persists bulk changes to the matching operator without changing other operators", async () => {
    render(<App />);
    await screen.findByRole("heading", { name: "Operator roster" });
    await userEvent.click(screen.getByRole("button", { name: "Select operators" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Search roster" }), "Fluorite");
    await userEvent.click(screen.getByRole("button", { name: "Select all matching" }));
    expect(screen.getByRole("status")).toHaveTextContent("1 selected");
    await userEvent.click(screen.getByRole("button", { name: "Max selected" }));
    const readDraft = () => JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft")!) as ReturnType<typeof createStarterScenario>;
    const fluorite = () => readDraft().roster.find((entry) => entry.operatorId === "fluorite");
    expect(fluorite()).toMatchObject({ owned: true, level: 90, promotionTier: 4 });
    await userEvent.type(screen.getByRole("spinbutton", { name: "Level" }), "60");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Base Skill 1" }), "1");
    await userEvent.click(screen.getByRole("button", { name: "Apply changes" }));
    expect(fluorite()).toMatchObject({ owned: true, level: 60, promotionTier: 4 });
    expect(fluorite()?.baseSkillStates.map((skill) => skill.unlockedRank)).toEqual([1, 2]);
    expect(readDraft().roster.filter((entry) => entry.owned)).toHaveLength(1);
  });
  const seedDraft = (ownedOperatorIds: string[]) => {
    localStorage.setItem(
      "endfield-dijiang-optimizer:draft",
      JSON.stringify({
        scenarioFormatVersion: 1,
        catalogVersion: "2026-04-17/v1.2",
        roster: ownedOperatorIds.map((operatorId) => ({
          operatorId,
          owned: true,
          level: 1,
          promotionTier: 0,
          baseSkillStates: [],
        })),
        facilities: {
          controlNexus: { level: 3 },
          manufacturingCabins: [
            { id: "mfg-1", enabled: true, level: 1, fixedRecipeId: "elementary-cognitive-carrier" },
            { id: "mfg-2", enabled: true, level: 1, fixedRecipeId: "arms-inspector" },
          ],
          growthChambers: [
            { id: "growth-1", enabled: true, level: 1, fixedRecipeIds: ["kalkonyx"] },
          ],
          receptionRoom: { id: "reception-1", enabled: true, level: 1 },
          hardAssignments: [],
        },
        options: {
          maxFacilities: false,
          upgradeRankingMode: "balanced",
        },
      }),
    );
  };

  beforeEach(() => {
    localStorage.clear();
    responses.delete("/roster/latest.json");
    vi.restoreAllMocks();
    workerInstances.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const key = String(input);
        const body = responses.get(key)
          ?? Array.from(responses.entries()).find(([path]) => key.endsWith(path) || key.includes(`${path}?`))?.[1];
        if (!body) {
          return new Response("not found", { status: 404 });
        }
        return new Response(JSON.stringify(body), { status: 200 });
      }),
    );
  });

  it("opts into cabin schedules and preserves overnight times and Shift B pins when toggled off", async () => {
    seedDraft(["ember", "chen-qianyu"]);
    const first = render(<App />);
    await userEvent.click(await screen.findByRole("tab", { name: "Dijiang" }));
    const toggle = screen.getByRole("checkbox", { name: "Cabin shift rotation (A/B)" });
    expect(toggle).not.toBeChecked();
    expect(screen.queryByRole("checkbox", { name: /Max facilities overlay/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "Cabin shift schedules" })).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(screen.getByRole("article", { name: "Cabin shift schedules" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Shift schedule mode" })).toHaveValue("optimized");
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Shift schedule mode" }), "fixed");
    const startTime = screen.getByRole("combobox", { name: "Manufacturing Cabin 1 Shift A start" });
    expect(within(startTime).getAllByRole("option")).toHaveLength(24);
    expect(within(startTime).getAllByRole("option").every((option) => option.textContent?.endsWith(":00"))).toBe(true);
    fireEvent.change(screen.getByLabelText("Manufacturing Cabin 1 Shift A start"), { target: { value: "20:00" } });
    fireEvent.change(screen.getByLabelText("Manufacturing Cabin 1 Shift A end"), { target: { value: "08:00" } });
    await userEvent.click(screen.getByRole("button", { name: "Add hard assignment" }));
    const shiftSelect = screen.getByRole("combobox", { name: /^Shift for / });
    await userEvent.selectOptions(shiftSelect, "B");
    let saved = JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft")!);
    expect(saved.options.shiftRotation.schedules["mfg-1"]).toEqual({ startMinute: 1200, endMinute: 480 });
    expect(saved.facilities.hardAssignments[0].shift).toBe("B");
    await userEvent.click(toggle);
    expect(screen.getByText("Shift B pin saved; inactive while rotation is off.")).toBeInTheDocument();
    first.unmount();
    render(<App />);
    await userEvent.click(await screen.findByRole("tab", { name: "Dijiang" }));
    await userEvent.click(await screen.findByRole("checkbox", { name: "Cabin shift rotation (A/B)" }));
    expect(screen.getByLabelText("Manufacturing Cabin 1 Shift A start")).toHaveValue("20:00");
    expect(screen.getByRole("combobox", { name: /^Shift for / })).toHaveValue("B");
    await userEvent.click(screen.getByRole("button", { name: "Swap Manufacturing Cabin 1 shift hours" }));
    expect(screen.getByLabelText("Manufacturing Cabin 1 Shift A start")).toHaveValue("08:00");
    await userEvent.click(screen.getByRole("button", { name: "Reset Manufacturing Cabin 1 shift hours" }));
    expect(screen.getByLabelText("Manufacturing Cabin 1 Shift A start")).toHaveValue("00:00");
    expect(screen.getByLabelText("Manufacturing Cabin 1 Shift A end")).toHaveValue("12:00");
    saved = JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft")!);
    expect(saved.facilities.hardAssignments[0].shift).toBe("B");
  });

  it.each([{ level: 3, seats: 3 }, { level: 2, seats: 2 }])("fills both Nexus shifts at level $level and honors every pin when optimizing", async ({ level, seats }) => {
    const ids = ["ember", "chen-qianyu", "xaihi", "wulfgard", "lifeng", "da-pan"].slice(0, seats * 2);
    seedDraft(ids);
    const draft = JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft")!);
    draft.facilities.controlNexus.level = level;
    draft.facilities.manufacturingCabins.forEach((room: { enabled: boolean; fixedRecipeId?: string }) => {
      room.enabled = false;
      delete room.fixedRecipeId;
    });
    draft.facilities.growthChambers.forEach((room: { enabled: boolean }) => { room.enabled = false; });
    draft.facilities.receptionRoom.enabled = false;
    localStorage.setItem("endfield-dijiang-optimizer:draft", JSON.stringify(draft));
    const first = render(<App />);
    await userEvent.click(await screen.findByRole("tab", { name: "Dijiang" }));
    await userEvent.click(await screen.findByRole("checkbox", { name: "Cabin shift rotation (A/B)" }));
    await userEvent.selectOptions(screen.getByRole("combobox", { name: "Shift schedule mode" }), "fixed");
    for (const _ of ids) await userEvent.click(screen.getByRole("button", { name: "Add hard assignment" }));
    const saved = JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft")!);
    expect(saved.facilities.hardAssignments.map((pin: { operatorId: string }) => pin.operatorId).sort()).toEqual([...ids].sort());
    expect(saved.facilities.hardAssignments.map((pin: { roomId: string }) => pin.roomId)).toEqual(ids.map(() => "control_nexus"));
    const shifts = [...Array(seats).fill("A"), ...Array(seats).fill("B")];
    expect(saved.facilities.hardAssignments.map((pin: { shift: string }) => pin.shift)).toEqual(shifts);
    expect(screen.getByRole("button", { name: "Add hard assignment" })).toBeDisabled();

    first.unmount();
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(screen.getByRole("tab", { name: "Dijiang" }));
    expect(screen.getAllByRole("combobox", { name: /^Shift for / }).map((select) => (select as HTMLSelectElement).value))
      .toEqual(shifts);
    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));
    expect(screen.queryByRole("dialog", { name: "Proceed with warnings" })).not.toBeInTheDocument();
    const request = workerInstances[0]!.postMessage.mock.calls[0]![0];
    expect(validateScenarioAgainstCatalog(request.catalog, request.scenario).issues
      .some((issue) => issue.code === "hard_assignment_room_overflow")).toBe(false);
    const result = solveScenario(request.catalog, request.scenario);
    expect(result.roomPlans).toHaveLength(2);
    for (const shift of ["A", "B"]) {
      const plan = result.roomPlans.find((room) => room.shift === shift)!;
      expect(plan.assignedOperatorIds.sort()).toEqual(saved.facilities.hardAssignments
        .filter((pin: { shift: string }) => pin.shift === shift).map((pin: { operatorId: string }) => pin.operatorId).sort());
      expect(plan.workingHoursPerDay).toBeCloseTo(12, 8);
    }
    expect(result.warnings.some((warning) => warning.includes("Ignoring hard assignment"))).toBe(false);
  });

  it("uses an available shift when changing a pin's room and retains its farming goal", async () => {
    seedDraft(["ember", "chen-qianyu", "xaihi", "wulfgard"]);
    const draft = JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft")!);
    draft.facilities.controlNexus.level = 5;
    draft.facilities.manufacturingCabins[0].level = 3;
    localStorage.setItem("endfield-dijiang-optimizer:draft", JSON.stringify(draft));
    const { container } = render(<App />);
    await userEvent.click(await screen.findByRole("tab", { name: "Dijiang" }));
    await userEvent.click(await screen.findByRole("checkbox", { name: "Cabin shift rotation (A/B)" }));
    for (let index = 0; index < 3; index += 1) {
      await userEvent.click(screen.getByRole("button", { name: "Add hard assignment" }));
      const row = container.querySelectorAll<HTMLElement>(".hardAssignmentRow")[index]!;
      await userEvent.selectOptions(within(row).getByRole("combobox", { name: "Room" }), "mfg-1");
    }
    await userEvent.click(screen.getByRole("button", { name: "Add hard assignment" }));
    const row = container.querySelectorAll<HTMLElement>(".hardAssignmentRow")[3]!;
    await userEvent.selectOptions(within(row).getByRole("combobox", { name: /^Work-time goal for / }), "minimum");
    await userEvent.selectOptions(within(row).getByRole("combobox", { name: "Room" }), "mfg-1");
    const saved = JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft")!);
    expect(saved.facilities.hardAssignments[3]).toMatchObject({
      roomId: "mfg-1", shift: "B", workTimeGoal: { mode: "minimum", hoursPerDay: 12 },
    });
    await userEvent.selectOptions(within(row).getByRole("combobox", { name: /^Shift for / }), "A");
    expect(screen.getByText("Manufacturing Cabin 1 · Shift A has more pinned operators than open slots. Extra pins will be ignored."))
      .toBeInTheDocument();
  });

  it("persists work-time goals and reports requested versus actual working hours", async () => {
    seedDraft(["ember", "chen-qianyu"]);
    const first = render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(screen.getByRole("tab", { name: "Dijiang" }));
    await userEvent.click(screen.getByRole("button", { name: "Add hard assignment" }));
    const goalSelect = screen.getByRole("combobox", { name: /^Work-time goal for / });
    expect(goalSelect).toHaveValue("placement_only");
    await userEvent.selectOptions(goalSelect, "minimum");
    const minimum = screen.getByRole("spinbutton", { name: /^Minimum active hours\/day for / });
    expect(minimum).toHaveValue(12);
    await userEvent.clear(minimum);
    await userEvent.type(minimum, "16");
    expect(JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft")!).facilities.hardAssignments[0].workTimeGoal)
      .toEqual({ mode: "minimum", hoursPerDay: 16 });
    await userEvent.selectOptions(goalSelect, "maximize");
    expect(screen.queryByRole("spinbutton", { name: /^Minimum active hours\/day for / })).not.toBeInTheDocument();
    first.unmount();
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(screen.getByRole("tab", { name: "Dijiang" }));
    const restored = screen.getByRole("combobox", { name: /^Work-time goal for / });
    expect(restored).toHaveValue("maximize");
    await userEvent.selectOptions(restored, "minimum");
    fireEvent.change(screen.getByRole("spinbutton", { name: /^Minimum active hours\/day for / }), { target: { value: "16" } });
    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));
    if (screen.queryByRole("dialog", { name: "Proceed with warnings" })) {
      await userEvent.click(screen.getByRole("button", { name: "Proceed" }));
    }
    const request = workerInstances[0]!.postMessage.mock.calls[0]![0];
    expect(request.scenario.facilities.hardAssignments[0].workTimeGoal).toEqual({ mode: "minimum", hoursPerDay: 16 });
    act(() => {
      const result = solveScenario(request.catalog, request.scenario);
      workerInstances[0]!.emit({ type: "optimization-completed", runId: request.runId, result });
    });
    await userEvent.click(screen.getByRole("button", { name: "View results" }));
    const goals = screen.getByRole("heading", { name: "Hard Assignment work-time goals" }).parentElement!;
    expect(within(goals).getByText("At least 16h/day")).toBeInTheDocument();
    expect(within(goals).getByText("15.00h")).toBeInTheDocument();
    expect(within(goals).getByText("Minimum unmet")).toBeInTheDocument();
  });

  it("announces unchanged catalog sync content only once across rebuild timestamps", async () => {
    const update = createTestLiveRosterUpdate();
    localStorage.setItem("endfield-dijiang-optimizer:catalog-sync-seen", JSON.stringify({
      schemaVersion: 1,
      contentHash: "0".repeat(64),
      operatorIds: [],
      recipeIds: [],
    }));
    responses.set("/roster/latest.json", update);

    const firstRender = render(<App />);
    expect(await screen.findByText("Catalog updated with 1 operator.")).toBeInTheDocument();
    firstRender.unmount();

    responses.set("/roster/latest.json", {
      ...update,
      generatedAt: "2026-08-07T12:00:00.000Z",
    });
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");

    expect(screen.queryByText("Catalog updated with 1 operator.")).not.toBeInTheDocument();
  });

  it("announces only entries added since the previous live overlay", async () => {
    const firstUpdate = createTestLiveRosterUpdate();
    responses.set("/roster/latest.json", firstUpdate);

    const firstRender = render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");
    expect(screen.queryByText(/Catalog updated with/)).not.toBeInTheDocument();
    firstRender.unmount();

    const secondOperator = {
      ...firstUpdate.operators[0]!,
      id: "second-sync-test",
      name: "Second Sync Test",
    };
    responses.set("/roster/latest.json", {
      ...firstUpdate,
      contentHash: "b".repeat(64),
      operators: [...firstUpdate.operators, secondOperator],
    });
    render(<App />);

    const notice = await screen.findByRole("region", { name: "Catalog updated with 1 operator." });
    const operatorName = within(notice).getByText("Second Sync Test", { selector: "li" });
    expect(operatorName).not.toBeVisible();
    await userEvent.click(within(notice).getByText("More details"));
    expect(operatorName).toBeVisible();
    expect(within(notice).queryByText("Sync Test", { selector: "li" })).not.toBeInTheDocument();
  });

  it("renders normal facilities beside staffed A/B cards with a mixed summary", async () => {
    const catalog = toGameCatalog({ manifest, progression, operators, facilities, recipes, sources, gaps, assets } as any);
    const scenario = createStarterScenario(catalog);
    scenario.facilities.controlNexus.level = 5;
    scenario.facilities.manufacturingCabins.forEach((room, index) => {
      room.enabled = index === 0; room.level = 3; room.fixedRecipeId = "arms-insp-set";
    });
    scenario.facilities.growthChambers.forEach((room) => { room.enabled = false; });
    scenario.facilities.receptionRoom!.enabled = false;
    scenario.roster.forEach((entry) => { entry.owned = ["ember", "chen-qianyu"].includes(entry.operatorId); });
    scenario.options.shiftRotation = { enabled: true, scheduleMode: "fixed" };
    const result = solveScenario(catalog, scenario);
    localStorage.setItem("endfield-dijiang-optimizer:draft", JSON.stringify(scenario));
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));
    act(() => workerInstances[0]!.emit({ type: "optimization-completed", runId: 1, result }));
    await userEvent.click(screen.getByRole("button", { name: "View results" }));
    const normal = await screen.findByText("Normal operation");
    const card = requireHtmlElement(normal.closest(".resultCard"));
    expect(within(card).getByRole("heading", { name: "Control Nexus" })).toBeInTheDocument();
    expect(within(card).queryByText(/scheduled/)).not.toBeInTheDocument();
    expect(within(card).getByText(/Rest .*h\/day/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Manufacturing Cabin 1 · Shift A" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Manufacturing Cabin 1 · Shift B" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Control Nexus · Shift/ })).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Expected production" })).toBeVisible();
  });

  it("uses an existing draft to avoid replaying legacy sync additions", async () => {
    const update = createTestLiveRosterUpdate();
    seedDraft(["sync-test"]);
    localStorage.setItem("endfield-dijiang-optimizer:catalog-sync-seen", "0".repeat(64));
    responses.set("/roster/latest.json", update);

    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");

    expect(screen.queryByText(/Catalog updated with/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Expanded the draft with/)).not.toBeInTheDocument();
  });

  it("loads the bundled catalog and runs optimize from the UI", async () => {
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    const ownedToggles = await screen.findAllByRole("checkbox", { name: "Owned" });
    await userEvent.click(ownedToggles[0]!);
    expect(screen.queryByRole("checkbox", { name: /Show tied options/ })).not.toBeInTheDocument();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const setInterval = vi.spyOn(window, "setInterval");
    const clearInterval = vi.spyOn(window, "clearInterval");
    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));

    expect(screen.getByRole("dialog", { name: "Optimization progress" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Optimize" })).toBeDisabled();
    const elapsedTimer = setInterval.mock.results.at(-1)!.value;
    setInterval.mockClear();
    clearInterval.mockClear();

    now.mockReturnValue(6_000);
    act(() => {
      workerInstances[0]!.emit({
        type: "optimization-completed",
        runId: 1,
        result: {
          catalogVersion: "2026-04-17/v1.2",
          totalScore: 42,
          search: { complete: true, visitedNodes: 1234, maxVisitedNodes: null, budgetExceeded: false, candidatesLimited: false },
          projectedRecipeOutputs: {},
          projectedOutputs: {
            operator_exp: 0,
            weapon_exp: 0,
            fungal: 0,
            vitrified_plant: 0,
            rare_mineral: 0,
          },
          roomPlans: [
            {
              roomId: "mfg-1",
              roomKind: "manufacturing_cabin",
              roomLevel: 1,
              chosenRecipeIds: ["elementary-cognitive-carrier"],
              chosenProductKind: "operator_exp",
              assignedOperatorIds: ["chen-qianyu", "xaihi"],
              alternativeOperatorIdsBySlot: [["yvonne", "laevatain"], []],
              scoreBreakdown: {
                directProductionScore: 30,
                supportRoomScore: 12,
                crossRoomBonusContribution: 0,
                totalScore: 42,
              },
              projectedScore: 42,
              projectedOutputs: {
                operator_exp: 30,
                weapon_exp: 0,
                fungal: 0,
                vitrified_plant: 0,
                rare_mineral: 0,
              },
              warnings: [],
              usedFallbackHeuristics: false,
              dataConfidence: "verified",
            },
          ],
          explanations: [],
          warnings: [],
          supportWeightsVersion: "test",
        },
      });
    });

    const completedDialog = screen.getByRole("dialog", { name: "Optimization progress" });
    expect(within(completedDialog).queryByRole("progressbar")).not.toBeInTheDocument();
    expect(within(completedDialog).getByRole("status")).toHaveTextContent("Your assignment plan is ready.");
    expect(within(completedDialog).getByText("42,000")).toBeInTheDocument();
    expect(within(completedDialog).getByText("1,234")).toBeInTheDocument();
    expect(within(completedDialog).getByText("0:05")).toBeInTheDocument();
    expect(within(completedDialog).queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(workerInstances[0]!.terminate).toHaveBeenCalledTimes(1);
    expect(clearInterval).toHaveBeenCalledWith(elapsedTimer);
    expect(setInterval).not.toHaveBeenCalled();
    now.mockRestore();
    setInterval.mockRestore();
    clearInterval.mockRestore();
    await userEvent.click(within(completedDialog).getByRole("button", { name: "View results" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Optimization progress" })).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Results" })).toBeInTheDocument();
      expect(screen.getByText(/Total score \(pts\)/i)).not.toBeVisible();
    });

    const roomHeading = screen.getAllByText("Manufacturing Cabin 1").find((element) => element.closest(".resultCard"));
    const roomCard = requireHtmlElement(roomHeading?.closest(".resultCard"));
    expect(within(roomCard).getByRole("img", { name: "Chen Qianyu portrait" })).toBeInTheDocument();
    expect(within(roomCard).getByRole("img", { name: "Xaihi portrait" })).toBeInTheDocument();
    const alternativesButton = within(roomCard).getByRole("button", { name: "Alternatives for slot 1: Chen Qianyu" });
    expect(within(roomCard).queryByRole("button", { name: /Alternatives for slot 2/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expect(within(roomCard).queryByText("Equal-score alternatives")).not.toBeInTheDocument();
    await userEvent.hover(alternativesButton);
    const alternatives = screen.getByRole("tooltip");
    expect(Array.from(alternatives.querySelectorAll("img")).map((img) => img.alt)).toEqual(["Yvonne portrait", "Laevatain portrait"]);
    expect(alternatives).toHaveTextContent("Use one alternative at a time");
    // The panel remains reachable across the gap and can be scrolled.
    await userEvent.unhover(alternativesButton);
    await userEvent.hover(alternatives);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    await userEvent.unhover(alternatives);
    await waitFor(() => expect(screen.queryByRole("tooltip")).not.toBeInTheDocument());
    act(() => alternativesButton.focus());
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.click(alternativesButton);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("omits empty recipe text for support rooms and renders growth recipes without pipe separators", async () => {
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(getPortraitTile("Akekuri"));
    await userEvent.click(screen.getByRole("checkbox", { name: "Owned" }));

    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));

    act(() => {
      workerInstances[0]!.emit({
        type: "optimization-completed",
        runId: 1,
        result: {
          catalogVersion: "2026-04-17/v1.2",
          totalScore: 3,
          unassignedOperators: [{
            operatorId: "akekuri",
            reasons: ["Reception teams already cover their scheduled hours, so extra Mood sustain adds no clue-collection gain."],
            bestOpenSlotScoreGain: 0,
          }],
          projectedRecipeOutputs: {},
          projectedOutputs: {
            operator_exp: 0,
            weapon_exp: 0,
            fungal: 1,
            vitrified_plant: 1,
            rare_mineral: 1,
          },
          roomPlans: [
            {
              roomId: "control_nexus",
              roomKind: "control_nexus",
              roomLevel: 3,
              chosenRecipeIds: [],
              assignedOperatorIds: [],
              scoreBreakdown: { directProductionScore: 0, supportRoomScore: 0, crossRoomBonusContribution: 0, totalScore: 0 },
              projectedScore: 0,
              projectedOutputs: { operator_exp: 0, weapon_exp: 0, fungal: 0, vitrified_plant: 0, rare_mineral: 0 },
              warnings: [],
              usedFallbackHeuristics: false,
              dataConfidence: "verified",
            },
            {
              roomId: "reception-1",
              roomKind: "reception_room",
              roomLevel: 1,
              slotCap: 3,
              chosenRecipeIds: [],
              assignedOperatorIds: [],
              alternativeOperatorIdsBySlot: [["yvonne"], [], []],
              scoreBreakdown: { directProductionScore: 0, supportRoomScore: 0, crossRoomBonusContribution: 0, totalScore: 0 },
              projectedScore: 0,
              projectedOutputs: { operator_exp: 0, weapon_exp: 0, fungal: 0, vitrified_plant: 0, rare_mineral: 0 },
              warnings: [],
              usedFallbackHeuristics: false,
              dataConfidence: "verified",
            },
            {
              roomId: "growth-1",
              roomKind: "growth_chamber",
              roomLevel: 3,
              chosenRecipeIds: ["wulingstone", "false-aggela", "cosmagaric"],
              assignedOperatorIds: [],
              scoreBreakdown: { directProductionScore: 3, supportRoomScore: 0, crossRoomBonusContribution: 0, totalScore: 3 },
              projectedScore: 3,
              projectedOutputs: { operator_exp: 0, weapon_exp: 0, fungal: 1, vitrified_plant: 1, rare_mineral: 1 },
              warnings: [],
              usedFallbackHeuristics: false,
              dataConfidence: "verified",
            },
          ],
          explanations: [],
          warnings: [],
          supportWeightsVersion: "test",
        },
      });
    });

    await userEvent.click(screen.getByRole("button", { name: "View results" }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Results" })).toBeInTheDocument();
    });

    expect(screen.queryByText("No recipe selected")).not.toBeInTheDocument();
    const unusedSummary = screen.getByText("Unused owned operators (1)");
    await userEvent.click(unusedSummary);
    expect(unusedSummary.closest("details")).toHaveAttribute("open");
    expect(unusedSummary.closest("details")).toHaveTextContent("Akekuri");
    expect(unusedSummary.closest("details")).toHaveTextContent("Reception teams already cover their scheduled hours");

    const receptionHeading = screen.getAllByText("Reception Room").find((element) => element.closest(".resultCard"));
    const receptionCard = requireHtmlElement(receptionHeading?.closest(".resultCard"));
    expect(within(receptionCard).getAllByText("Unstaffed")).toHaveLength(3);
    expect(within(receptionCard).getAllByLabelText("Unstaffed slot")).toHaveLength(3);
    const openSlotAlternatives = within(receptionCard).getByRole("button", { name: "Alternatives for slot 1: open slot" });
    expect(within(receptionCard).getAllByRole("button", { name: /Alternatives for slot/ })).toHaveLength(1);
    await userEvent.hover(openSlotAlternatives);
    expect(within(screen.getByRole("tooltip")).getByRole("img", { name: "Yvonne portrait" })).toBeInTheDocument();
    await userEvent.unhover(openSlotAlternatives);

    const growthHeading = screen.getAllByText("Growth Chamber 1").find((element) => element.closest(".resultCard"));
    const growthCard = requireHtmlElement(growthHeading?.closest(".resultCard"));
    expect(growthCard).toHaveTextContent("Wulingstone");
    expect(growthCard).toHaveTextContent("False Aggela");
    expect(growthCard).toHaveTextContent("Cosmagaric");
    expect(growthCard).not.toHaveTextContent("||");
  });

  it("renders bundled operator portraits in the roster", async () => {
    render(<App />);

    const portrait = await screen.findByRole("img", { name: "Chen Qianyu portrait" });

    expect(portrait).toHaveAttribute(
      "src",
      "/catalogs/2026-04-17-v1.2/assets/operators/chen-qianyu.webp",
    );
    expect(requireHtmlElement(portrait.closest(".avatar"))).toHaveAttribute("data-rarity", "5");
  });

  it("does not send the Pages referrer when loading a remote operator portrait", async () => {
    responses.set("/roster/latest.json", createTestLiveRosterUpdate());
    render(<App />);

    const portrait = await screen.findByRole("img", { name: "Sync Test portrait" });

    expect(portrait).toHaveAttribute("src", "https://example.com/sync-test-0.png");
    expect(portrait).toHaveAttribute("referrerpolicy", "no-referrer");
  });

  it("resolves an optimized live portrait against the hosted application path", async () => {
    const update = createTestLiveRosterUpdate();
    update.operators[0]!.images[0]!.path = "roster/portraits/sync-test-0123456789ab.webp";
    responses.set("/roster/latest.json", update);
    render(<App />);

    const portrait = await screen.findByRole("img", { name: "Sync Test portrait" });

    expect(portrait).toHaveAttribute("src", "/roster/portraits/sync-test-0123456789ab.webp");
    expect(portrait).not.toHaveAttribute("referrerpolicy");
  });

  it("exposes four workspaces and keeps game and catalog status in the header", async () => {
    responses.set("/roster/latest.json", createTestLiveRosterUpdate());
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    const tabs = within(screen.getByRole("tablist", { name: "Workspaces" })).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Roster", "Dijiang", "Objectives", "Results"]);
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
    const header = within(screen.getByRole("banner"));
    expect(header.getByText("Game version")).toBeInTheDocument();
    expect(header.getByText("Test Version")).toBeInTheDocument();
    expect(header.getByText("Catalog")).toBeInTheDocument();
    expect(header.getByRole("button", { name: "Optimize" })).toBeInTheDocument();
    expect(header.getByRole("button", { name: "Recommend unlocks" })).toBeInTheDocument();

    tabs[0]!.focus();
    await userEvent.keyboard("{ArrowRight}{ArrowRight}");
    expect(tabs[2]).toHaveFocus();
    expect(screen.getByRole("tabpanel", { name: "Objectives" })).toBeInTheDocument();
  });

  it.each(["fast", "custom", "thorough"])("replaces saved %s settings with exact search and keeps it after roster edits", async (profile) => {
    seedDraft(operators.operators.slice(0, 8).map((operator) => operator.id));
    const key = "endfield-dijiang-optimizer:draft";
    const draft = JSON.parse(localStorage.getItem(key)!);
    draft.options.optimizationProfile = profile;
    draft.options.optimizationEffort = 1;
    localStorage.setItem(key, JSON.stringify(draft));
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");
    expect(JSON.parse(localStorage.getItem(key)!).options).toMatchObject({ optimizationProfile: "exhaustive", optimizationEffort: 100 });
    expect(screen.queryByText("Search effort")).not.toBeInTheDocument();
    expect(screen.queryByText("Optimization profile")).not.toBeInTheDocument();
    await userEvent.click(getPortraitTile(operators.operators[0]!.name));
    await userEvent.click(screen.getByRole("checkbox", { name: "Owned" }));
    expect(JSON.parse(localStorage.getItem(key)!).options).toMatchObject({ optimizationProfile: "exhaustive", optimizationEffort: 100 });
  });

  it("runs unlimited search by default and cancels optimization and recommendations", async () => {
    seedDraft(operators.operators.map((operator) => operator.id));
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));
    if (screen.queryByRole("dialog", { name: "Proceed with warnings" })) {
      await userEvent.click(screen.getByRole("button", { name: "Proceed" }));
    }
    expect(workerInstances[0]!.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "start-optimization",
      searchConfig: expect.objectContaining({ maxVisitedNodes: null, maxBranchCandidatesPerSlot: null }),
    }));
    expect(screen.getByRole("progressbar", { name: "Optimization in progress" })).toBeVisible();
    expect(screen.queryByText("Search speed")).not.toBeInTheDocument();
    expect(screen.queryByText("Search status")).not.toBeInTheDocument();
    expect(screen.queryByText("Control teams finished")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(workerInstances[0]!.terminate).toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Optimization progress" })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Recommend unlocks" }));
    if (screen.queryByRole("dialog", { name: "Proceed with warnings" })) {
      await userEvent.click(screen.getByRole("button", { name: "Proceed" }));
    }
    expect(workerInstances[1]!.postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: "start-recommendations",
      scenario: expect.objectContaining({ options: expect.objectContaining({ optimizationProfile: "exhaustive" }) }),
    }));
    expect(screen.getByRole("progressbar", { name: "Recommendations in progress" })).toBeVisible();
    act(() => workerInstances[1]!.emit({
      type: "recommendations-progress", runId: 2,
      progress: {
        phase: "Optimizing baseline assignments", completedCandidates: 0, totalCandidates: 4, baselineScore: 1, bestScoreDelta: 0,
        assignmentSearch: { phase: "Searching assignments", visitedNodes: 1_000, totalSlots: 6, currentDepth: 3,
          bestScore: 1, maxBranchCandidatesPerSlot: null, maxVisitedNodes: null, profileLabel: "exhaustive", effort: 100 },
      },
    }));
    expect(screen.queryByText("Search speed")).not.toBeInTheDocument();
    expect(screen.queryByText("Search status")).not.toBeInTheDocument();
    expect(screen.queryByText("Control teams finished")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(workerInstances[1]!.terminate).toHaveBeenCalled();
    expect(screen.queryByRole("dialog", { name: "Recommendation progress" })).not.toBeInTheDocument();
  });

  it("keeps recommendation summary metrics mounted between candidates without per-search timing", async () => {
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click((await screen.findAllByRole("checkbox", { name: "Owned" }))[0]!);
    await userEvent.click(screen.getByRole("button", { name: "Recommend unlocks" }));
    const dialog = screen.getByRole("dialog", { name: "Recommendation progress" });
    const summary = {
      phase: "Evaluating unlock candidates", completedCandidates: 1, totalCandidates: 2, baselineScore: 1, bestScoreDelta: 0.1,
    };
    const search = {
      phase: "Searching assignments", visitedNodes: 1000, totalSlots: 6, currentDepth: 3,
      bestScore: 1, maxBranchCandidatesPerSlot: null, maxVisitedNodes: null, profileLabel: "exhaustive" as const, effort: 100,
    };
    act(() => workerInstances[0]!.emit({
      type: "recommendations-progress", runId: 1,
      progress: { ...summary, completedCandidates: 0, phase: "Searching unlock 1 of 2", assignmentSearch: { ...search, timing: {
        elapsedMs: 1000, nodesPerSecond: 1000, estimatedRemainingMs: 1000, estimateBasis: "branches",
        completedBranches: 1, totalBranches: 2, searchFinished: false,
      } } },
    }));
    const candidatesLabel = within(dialog).getByText("Candidates");
    const statCount = dialog.querySelectorAll(".modalStats > div").length;
    expect(statCount).toBe(3);
    act(() => workerInstances[0]!.emit({ type: "recommendations-progress", runId: 1, progress: summary }));
    expect(within(dialog).getByText("Candidates")).toBe(candidatesLabel);
    expect(candidatesLabel.parentElement).toHaveTextContent("1 / 2");
    expect(dialog.querySelectorAll(".modalStats > div")).toHaveLength(statCount);
    expect(within(dialog).getByRole("status")).toHaveTextContent("Comparing upgrades with your current plan.");
    act(() => workerInstances[0]!.emit({
      type: "recommendations-progress", runId: 1,
      progress: { ...summary, phase: "Searching unlock 2 of 2", assignmentSearch: { ...search, visitedNodes: 0 } },
    }));
    expect(within(dialog).getByText("Candidates")).toBe(candidatesLabel);
    expect(dialog.querySelectorAll(".modalStats > div")).toHaveLength(statCount);
    expect(within(dialog).queryByText("Search speed")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Search status")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("Control teams finished")).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  });

  it("filters the roster by owned state, facility focus, and search text", async () => {
    seedDraft(["ardelia", "chen-qianyu"]);
    const { container } = render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");
    expect(screen.getByText("Matching owned")).toBeInTheDocument();

    await userEvent.selectOptions(getRosterOwnedFilterSelect(), "owned");
    await waitFor(() => {
      expect(getVisiblePortraitNames(container)).toContain("Ardelia");
      expect(getVisiblePortraitNames(container)).toContain("Chen Qianyu");
      expect(getVisiblePortraitNames(container)).not.toContain("Avywenna");
      expect(screen.queryByText("Matching owned")).not.toBeInTheDocument();
    });

    await userEvent.selectOptions(getRosterFacilityFilterSelect(), "reception_room");
    await waitFor(() => {
      expect(getVisiblePortraitNames(container)).toContain("Ardelia");
      expect(getVisiblePortraitNames(container)).not.toContain("Chen Qianyu");
    });

    await userEvent.type(screen.getByRole("textbox", { name: "Search roster" }), "avy");
    await waitFor(() => {
      expect(screen.getByText("No operators match the current search and filters.")).toBeInTheDocument();
    });
  });

  it("explains what operator level is used for in planning", async () => {
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    const skillHelp = screen.getByText(/Level and promotion determine which upgrades/i);
    expect(skillHelp).not.toBeVisible();
    await userEvent.click(screen.getByText("How Base Skill upgrades work"));
    expect(skillHelp).toBeVisible();
  });

  it("shows help popovers immediately on hover and focus", async () => {
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    await userEvent.click(screen.getByRole("tab", { name: "Objectives" }));
    const demandHelp = screen.getByRole("button", {
      name: /Choose which outputs to prioritize/i,
    });

    fireEvent.mouseEnter(demandHelp);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Balanced considers all outputs.");
    fireEvent.mouseLeave(demandHelp);
    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    });

    fireEvent.focus(demandHelp);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Custom lets you set your own priorities.");
  });

  it("renders Base Skill icons in the roster, operator editor, and recommendations", async () => {
    const { container } = render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    expect(container.querySelectorAll(".editorSkillGrid .skillBadgeImage").length).toBeGreaterThan(0);
    expect(container.querySelectorAll(".editorSkillGrid .skillBadgeOverlay").length).toBe(0);

    const ownedToggles = await screen.findAllByRole("checkbox", { name: "Owned" });
    await userEvent.click(ownedToggles[0]!);
    const firstSkillSelect = container.querySelector(".editorSkillGrid .skillCard select") as HTMLSelectElement;
    fireEvent.change(firstSkillSelect, {
      target: {
        value: "1",
      },
    });

    await waitFor(() => {
      expect(container.querySelectorAll(".portraitSkills .skillBadgeImage").length).toBeGreaterThan(0);
    });
    const rosterSkillBadge = container.querySelector(".portraitSkills .skillTooltipWrap");
    expect(rosterSkillBadge).not.toHaveAttribute("title");
    fireEvent.mouseEnter(requireHtmlElement(rosterSkillBadge));
    expect(screen.getByRole("tooltip")).toHaveTextContent(rosterSkillBadge!.getAttribute("aria-label") ?? "");
    fireEvent.mouseLeave(requireHtmlElement(rosterSkillBadge));
    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    });

    await userEvent.click(screen.getByRole("button", { name: "Recommend unlocks" }));

    act(() => {
      workerInstances[0]!.emit({
        type: "recommendations-completed",
        runId: 1,
        result: {
          catalogVersion: "2026-04-17/v1.2",
          baselineScore: 1,
          rankingMode: "balanced",
          recommendations: [
            {
              action: {
                operatorId: "chen-qianyu",
                skillId: "blade-critique",
                targetRank: 1,
                currentLevel: 1,
                currentPromotionTier: 0,
                requiredLevel: 20,
                requiredPromotionTier: 1,
                levelsToGain: 19,
                levelExpCost: 0,
                levelTCredCost: 0,
                levelMaterialCosts: [],
                levelCostIsUpperBound: false,
                promotionMaterialCosts: [],
                skillMaterialCosts: [],
                materialCosts: [],
                unlockHint: "test",
              },
              scoreDelta: 1,
              roi: 1,
              estimatedDaysToUnlock: 1,
              notes: [],
            },
          ],
        },
      });
    });

    await userEvent.click(screen.getByRole("button", { name: "View results" }));

    const recommendationCard = await screen.findByText("Blade Critique");
    expect(requireHtmlElement(recommendationCard.closest(".resultCard"))).not.toBeNull();
    expect(screen.getByAltText("Blade Critique icon")).toBeInTheDocument();
  });

  it("removes duplicated recommendation note content from the result card", async () => {
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(screen.getByRole("button", { name: "Recommend unlocks" }));

    act(() => {
      workerInstances[0]!.emit({
        type: "recommendations-completed",
        runId: 1,
        result: {
          catalogVersion: "2026-04-17/v1.2",
          baselineScore: 1,
          rankingMode: "balanced",
          recommendations: [
            {
              action: {
                operatorId: "chen-qianyu",
                skillId: "blade-critique",
                targetRank: 1,
                currentLevel: 40,
                currentPromotionTier: 1,
                requiredLevel: 40,
                requiredPromotionTier: 2,
                levelsToGain: 0,
                levelExpCost: 100,
                levelTCredCost: 200,
                levelMaterialCosts: [{ itemId: "advanced-combat-record", quantity: 3 }],
                levelCostIsUpperBound: false,
                promotionMaterialCosts: [{ itemId: "protodisk", quantity: 2 }],
                skillMaterialCosts: [{ itemId: "protoprism", quantity: 1 }],
                materialCosts: [],
                unlockHint: "Unlock Blade Critique gamma.",
              },
              scoreDelta: 1,
              roi: 1,
              effortScore: 12,
              estimatedDaysToUnlock: 1,
              notes: [
                "Operator: Chen Qianyu",
                "Unlock Blade Critique gamma.",
                "Requires 0 level(s) of EXP progression to reach Elite 2 Level 40.",
                "100 Operator EXP and 200 T-Creds for leveling.",
                "Leveling materials: 3x advanced-combat-record.",
                "Includes promotion materials: 2x protodisk.",
                "Includes Base Skill node materials: 1x protoprism.",
              ],
            },
          ],
        },
      });
    });

    await userEvent.click(screen.getByRole("button", { name: "View results" }));

    const recommendationCard = requireHtmlElement((await screen.findByText("Blade Critique")).closest(".resultCard"));
    expect(within(recommendationCard).queryByText(/Current Elite 1 Lv40/)).not.toBeInTheDocument();
    expect(within(recommendationCard).queryByText("Operator: Chen Qianyu")).not.toBeInTheDocument();
    expect(within(recommendationCard).queryByText(/Leveling materials:/)).not.toBeInTheDocument();
    expect(within(recommendationCard).queryByText(/Includes promotion materials:/)).not.toBeInTheDocument();
    expect(within(recommendationCard).queryByText(/Includes Base Skill node materials:/)).not.toBeInTheDocument();
    expect(within(recommendationCard).getByAltText("Advanced Combat Record icon")).toBeInTheDocument();
    expect(within(recommendationCard).getByText("3x")).toBeInTheDocument();
    expect(within(recommendationCard).getByText("Advanced Combat Record")).toBeInTheDocument();
    expect(within(recommendationCard).getByAltText("Protodisk icon")).toBeInTheDocument();
    expect(within(recommendationCard).getByText("Protoprism")).toBeInTheDocument();
    expect(within(recommendationCard).queryByText("100 Operator EXP and 200 T-Creds for leveling.")).not.toBeInTheDocument();
    expect(within(recommendationCard).queryByText(/Approximate effort score/)).not.toBeInTheDocument();
    const effortMetric = requireHtmlElement(within(recommendationCard).getByText("Effort score").closest(".resultMetric"));
    expect(within(effortMetric).getByText("12.0")).toBeInTheDocument();
  });

  it("orders facilities like the in-game layout and operators by rarity then name", async () => {
    const { container } = render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    const operatorNames = Array.from(container.querySelectorAll(".portraitGrid .portraitLabel"))
      .map((element) => element.textContent)
      .filter(Boolean);
    expect(operatorNames.indexOf("Ardelia")).toBeLessThan(operatorNames.indexOf("Alesh"));
    expect(operatorNames.indexOf("Ember")).toBeLessThan(operatorNames.indexOf("Gilberta"));
    expect(operatorNames.indexOf("Gilberta")).toBeLessThan(operatorNames.indexOf("Tangtang"));

    await userEvent.click(screen.getByRole("tab", { name: "Dijiang" }));
    const plannerPanel = requireHtmlElement(screen.getByText("Dijiang layout").closest(".plannerPanel"));
    const facilityHeadings = within(plannerPanel).getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);
    expect(facilityHeadings.slice(0, 5)).toEqual([
      "Control Nexus",
      "Reception Room",
      "Manufacturing Cabin 1",
      "Manufacturing Cabin 2",
      "Growth Chamber 1",
    ]);
  });

  it("shows a readable unowned badge on roster portraits", async () => {
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    const portraitTile = getPortraitTile("Ardelia");
    expect(within(portraitTile).getByText("Unowned")).toBeInTheDocument();
    expect(portraitTile).not.toHaveTextContent("\\uD83D");
  });

  it("keeps the owned portrait badge as a visible level label", async () => {
    seedDraft(["ardelia"]);
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    const portraitTile = getPortraitTile("Ardelia");
    expect(within(portraitTile).getByText("Lv")).toBeInTheDocument();
    expect(within(portraitTile).getByText("1")).toBeInTheDocument();
    const ownedBadge = within(portraitTile).getByLabelText("Owned operator, level 1");
    expect(ownedBadge).toBeInTheDocument();
    expect(ownedBadge).not.toHaveAttribute("title");
    fireEvent.mouseEnter(ownedBadge);
    expect(screen.getByRole("tooltip")).toHaveTextContent("Marked as owned.");
    fireEvent.mouseLeave(ownedBadge);
    await waitFor(() => {
      expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    });
  });

  it("sorts the roster alphabetically when requested", async () => {
    const { container } = render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.selectOptions(getRosterSortSelect(), "alphabetical");

    const operatorNames = Array.from(container.querySelectorAll(".portraitGrid .portraitLabel"))
      .map((element) => element.textContent)
      .filter(Boolean);
    expect(operatorNames.slice(0, 5)).toEqual(["Akekuri", "Alesh", "Antal", "Arclight", "Ardelia"]);
  });

  it("sorts the roster by owned level with unowned operators treated as level 0", async () => {
    seedDraft(["ardelia", "alesh", "xaihi"]);
    localStorage.setItem(
      "endfield-dijiang-optimizer:draft",
      JSON.stringify({
        ...JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft") ?? "{}"),
        roster: [
          { operatorId: "ardelia", owned: true, level: 80, promotionTier: 0, baseSkillStates: [] },
          { operatorId: "alesh", owned: true, level: 20, promotionTier: 0, baseSkillStates: [] },
          { operatorId: "xaihi", owned: true, level: 5, promotionTier: 0, baseSkillStates: [] },
        ],
      }),
    );
    const { container } = render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.selectOptions(getRosterSortSelect(), "level");

    const operatorNames = Array.from(container.querySelectorAll(".portraitGrid .portraitLabel"))
      .map((element) => element.textContent)
      .filter(Boolean);
    expect(operatorNames.indexOf("Ardelia")).toBeLessThan(operatorNames.indexOf("Alesh"));
    expect(operatorNames.indexOf("Alesh")).toBeLessThan(operatorNames.indexOf("Xaihi"));
    expect(operatorNames.indexOf("Xaihi")).toBeLessThan(operatorNames.indexOf("Chen Qianyu"));
  });

  it("sorts the roster by facility-focused skill order", async () => {
    const { container } = render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.selectOptions(getRosterSortSelect(), "skill");

    const operatorNames = Array.from(container.querySelectorAll(".portraitGrid .portraitLabel"))
      .map((element) => element.textContent)
      .filter(Boolean);
    expect(operatorNames.indexOf("Perlica")).toBeLessThan(operatorNames.indexOf("Ardelia"));
    expect(operatorNames.indexOf("Ardelia")).toBeLessThan(operatorNames.indexOf("Chen Qianyu"));
    expect(operatorNames.indexOf("Chen Qianyu")).toBeLessThan(operatorNames.indexOf("Yvonne"));
  });

  it("shows clue-targeted reception skills with their specific clue number", async () => {
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(getPortraitTile("Lifeng"));

    expect(screen.getByText(/ALPHA: Small Clue Rate Up \(Clue 3; same-type effects do not stack\)/i)).toBeInTheDocument();
    expect(screen.getByText(/BETA: Clue Rate Up \(Clue 3; same-type effects do not stack\)/i)).toBeInTheDocument();
    expect(screen.queryByText(/Clue Rate Up \+\d+%/i)).not.toBeInTheDocument();
  });

  it("removes the redundant Control Nexus current level summary", async () => {
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(screen.getByRole("tab", { name: "Dijiang" }));

    const plannerPanel = requireHtmlElement(screen.getByText("Dijiang layout").closest(".plannerPanel"));
    const controlNexusCard = requireHtmlElement(within(plannerPanel).getByText("Control Nexus").closest(".plannerRoomCard"));
    expect(within(plannerPanel).queryByText("Current level")).not.toBeInTheDocument();
    expect(within(controlNexusCard).getByRole("spinbutton", { name: "Level" })).toHaveValue(1);
  });

  it("lets locked future rooms be preconfigured without blocking optimization", async () => {
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(screen.getByRole("tab", { name: "Dijiang" }));

    const plannerPanel = requireHtmlElement(screen.getByText("Dijiang layout").closest(".plannerPanel"));
    const manufacturingCard = requireHtmlElement(within(plannerPanel).getByText("Manufacturing Cabin 2").closest(".plannerRoomCard"));
    const enabledToggle = within(manufacturingCard).getByRole("checkbox", { name: "Enabled" });
    const levelInput = within(manufacturingCard).getByRole("spinbutton", { name: "Level" });
    const recipeSelect = within(manufacturingCard).getAllByRole("combobox")[0] as HTMLSelectElement;

    expect(enabledToggle).not.toBeDisabled();
    expect(levelInput).not.toBeDisabled();
    expect(recipeSelect).not.toBeDisabled();
    expect(levelInput).toHaveAttribute("max", "3");
    expect(within(recipeSelect).getByRole("option", { name: "Advanced Cognitive Carrier" })).toBeInTheDocument();

    await userEvent.click(enabledToggle);
    fireEvent.change(levelInput, { target: { value: "3" } });
    await userEvent.selectOptions(within(manufacturingCard).getAllByRole("combobox")[0] as HTMLSelectElement, "advanced-cognitive-carrier");

    const warningLink = screen.getByText(/Manufacturing Cabin 2 is locked/i);
    expect(enabledToggle).toHaveClass("validationTargetWarning");

    await userEvent.click(warningLink);

    await waitFor(() => {
      expect(enabledToggle).toHaveAttribute("data-warning-target", "flash");
    });

    await userEvent.click(screen.getByRole("tab", { name: "Objectives" }));
    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));
    const confirmation = screen.getByRole("dialog", { name: "Proceed with warnings" });
    await userEvent.click(within(confirmation).getByRole("link", { name: /Manufacturing Cabin 2 is locked/i }));
    expect(confirmation).not.toBeInTheDocument();
    const enabledField = screen.getByRole("tabpanel", { name: "Dijiang" }).querySelector("#validation-target-mfg-2-enabled");
    await waitFor(() => expect(enabledField).toHaveFocus());

    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));
    await userEvent.click(within(screen.getByRole("dialog", { name: "Proceed with warnings" })).getByRole("button", { name: "Proceed" }));

    await waitFor(() => {
      expect(workerInstances[0]!.postMessage).toHaveBeenCalledTimes(1);
    });
  });

  it("allows preconfiguring unowned operators without counting them as owned", async () => {
    const { container } = render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    const selectedOperatorName = requireHtmlElement(container.querySelector(".operatorName")).textContent ?? "";
    const selectedOperator = operators.operators.find((entry) => entry.name === selectedOperatorName);
    const levelInput = screen.getByRole("spinbutton", { name: "Level" });
    const promotionSelect = screen.getByRole("combobox", { name: "Promotion" });
    const firstSkillSelect = container.querySelector(".editorSkillGrid .skillCard select") as HTMLSelectElement;

    expect(selectedOperator).toBeTruthy();
    expect(screen.getByText(/Mark this operator as owned to include them in plans/i)).toBeInTheDocument();
    expect(levelInput).not.toBeDisabled();
    expect(promotionSelect).not.toBeDisabled();
    expect(firstSkillSelect).not.toBeDisabled();

    fireEvent.change(levelInput, { target: { value: "37" } });
    await userEvent.selectOptions(promotionSelect, "2");
    await userEvent.selectOptions(firstSkillSelect, "1");
    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));

    await waitFor(() => {
      expect(workerInstances[0]!.postMessage).toHaveBeenCalledTimes(1);
    });

    const rosterEntry = workerInstances[0]!.postMessage.mock.calls[0]![0].scenario.roster.find((entry: { operatorId: string }) => entry.operatorId === selectedOperator!.id);
    expect(screen.getByRole("checkbox", { name: "Owned" })).not.toBeChecked();
    expect(rosterEntry).toMatchObject({
      operatorId: selectedOperator!.id,
      owned: false,
      level: 37,
      promotionTier: 2,
    });
    expect(rosterEntry.baseSkillStates[0]).toMatchObject({
      unlockedRank: 1,
    });
  });

  it("caps operator level edits at 90 before sending optimization input", async () => {
    const { container } = render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    const selectedOperatorName = requireHtmlElement(container.querySelector(".operatorName")).textContent ?? "";
    const selectedOperator = operators.operators.find((entry) => entry.name === selectedOperatorName);
    const levelInput = screen.getByRole("spinbutton", { name: "Level" });

    expect(selectedOperator).toBeTruthy();
    expect(levelInput).toHaveAttribute("max", "90");

    fireEvent.change(levelInput, { target: { value: "999" } });
    expect(levelInput).toHaveValue(90);

    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));

    await waitFor(() => {
      expect(workerInstances[0]!.postMessage).toHaveBeenCalledTimes(1);
    });

    const rosterEntry = workerInstances[0]!.postMessage.mock.calls[0]![0].scenario.roster.find((entry: { operatorId: string }) => entry.operatorId === selectedOperator!.id);
    expect(rosterEntry).toMatchObject({
      operatorId: selectedOperator!.id,
      level: 90,
    });
  });

  it("orders result facilities to match the planner layout", async () => {
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));

    act(() => {
      workerInstances[0]!.emit({
        type: "optimization-completed",
        runId: 1,
        result: {
          catalogVersion: "2026-04-17/v1.2",
          totalScore: 10,
          projectedRecipeOutputs: {},
          projectedOutputs: {
            operator_exp: 0,
            weapon_exp: 0,
            fungal: 0,
            vitrified_plant: 0,
            rare_mineral: 0,
          },
          roomPlans: [
            {
              roomId: "growth-1",
              roomKind: "growth_chamber",
              roomLevel: 1,
              chosenRecipeIds: [],
              assignedOperatorIds: [],
              scoreBreakdown: { directProductionScore: 0, supportRoomScore: 0, crossRoomBonusContribution: 0, totalScore: 0 },
              projectedScore: 0,
              projectedOutputs: { operator_exp: 0, weapon_exp: 0, fungal: 0, vitrified_plant: 0, rare_mineral: 0 },
              warnings: [],
              usedFallbackHeuristics: false,
              dataConfidence: "verified",
            },
            {
              roomId: "mfg-1",
              roomKind: "manufacturing_cabin",
              roomLevel: 1,
              chosenRecipeIds: [],
              assignedOperatorIds: [],
              scoreBreakdown: { directProductionScore: 0, supportRoomScore: 0, crossRoomBonusContribution: 0, totalScore: 0 },
              projectedScore: 0,
              projectedOutputs: { operator_exp: 0, weapon_exp: 0, fungal: 0, vitrified_plant: 0, rare_mineral: 0 },
              warnings: [],
              usedFallbackHeuristics: false,
              dataConfidence: "verified",
            },
            {
              roomId: "reception-1",
              roomKind: "reception_room",
              roomLevel: 1,
              chosenRecipeIds: [],
              assignedOperatorIds: [],
              scoreBreakdown: { directProductionScore: 0, supportRoomScore: 0, crossRoomBonusContribution: 0, totalScore: 0 },
              projectedScore: 0,
              projectedOutputs: { operator_exp: 0, weapon_exp: 0, fungal: 0, vitrified_plant: 0, rare_mineral: 0 },
              warnings: [],
              usedFallbackHeuristics: false,
              dataConfidence: "verified",
            },
            {
              roomId: "control_nexus",
              roomKind: "control_nexus",
              roomLevel: 1,
              chosenRecipeIds: [],
              assignedOperatorIds: [],
              scoreBreakdown: { directProductionScore: 0, supportRoomScore: 0, crossRoomBonusContribution: 0, totalScore: 0 },
              projectedScore: 0,
              projectedOutputs: { operator_exp: 0, weapon_exp: 0, fungal: 0, vitrified_plant: 0, rare_mineral: 0 },
              warnings: [],
              usedFallbackHeuristics: false,
              dataConfidence: "verified",
            },
            {
              roomId: "mfg-2",
              roomKind: "manufacturing_cabin",
              roomLevel: 1,
              chosenRecipeIds: [],
              assignedOperatorIds: [],
              scoreBreakdown: { directProductionScore: 0, supportRoomScore: 0, crossRoomBonusContribution: 0, totalScore: 0 },
              projectedScore: 0,
              projectedOutputs: { operator_exp: 0, weapon_exp: 0, fungal: 0, vitrified_plant: 0, rare_mineral: 0 },
              warnings: [],
              usedFallbackHeuristics: false,
              dataConfidence: "verified",
            },
          ],
          explanations: [],
          warnings: [],
          supportWeightsVersion: "test",
        },
      });
    });

    await userEvent.click(screen.getByRole("button", { name: "View results" }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Results" })).toBeInTheDocument();
    });

    const resultHeadings = screen.getAllByRole("heading", { level: 3 })
      .filter((heading) => heading.closest(".resultCard"))
      .map((heading) => heading.textContent);

    expect(resultHeadings.slice(0, 5)).toEqual([
      "Control Nexus",
      "Reception Room",
      "Manufacturing Cabin 1",
      "Manufacturing Cabin 2",
      "Growth Chamber 1",
    ]);
  });

  it.each([
    [0.003, "+3", 1.7, "+0.10/hr"],
    [0.0001, "+<1", 1.604, "+<0.01/hr"],
    [0, "0", 1.6, null],
    [-0.003, "-3", 1.596, "-<0.01/hr"],
  ] as const)("shows a score gain of %s on collapsed unlock cards", async (scoreDelta, displayedGain, after, outputGain) => {
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    const ownedToggles = await screen.findAllByRole("checkbox", { name: "Owned" });
    await userEvent.click(ownedToggles[0]!);
    await userEvent.click(screen.getByRole("button", { name: "Recommend unlocks" }));

    expect(screen.getByRole("dialog", { name: "Recommendation progress" })).toBeInTheDocument();

    act(() => {
      workerInstances[0]!.emit({
        type: "recommendations-completed",
        runId: 1,
        result: {
          catalogVersion: "2026-04-17/v1.2",
          baselineScore: 1,
          rankingMode: "balanced",
          recommendations: [
            {
              action: {
                operatorId: "chen-qianyu",
                skillId: "blade-critique",
                targetRank: 1,
                currentLevel: 1,
                currentPromotionTier: 0,
                requiredLevel: 20,
                requiredPromotionTier: 1,
                levelsToGain: 19,
                levelExpCost: 0,
                levelTCredCost: 0,
                levelMaterialCosts: [],
                levelCostIsUpperBound: false,
                promotionMaterialCosts: [],
                skillMaterialCosts: [],
                materialCosts: [],
                unlockHint: "test",
              },
              scoreDelta,
              projectedOutputChanges: outputGain ? [{ productKind: "operator_exp", before: 1.6, after }] : [],
              roi: 1,
              estimatedDaysToUnlock: 1,
              notes: [],
            },
          ],
        },
      });
    });

    const completedDialog = screen.getByRole("dialog", { name: "Recommendation progress" });
    expect(within(completedDialog).queryByRole("progressbar")).not.toBeInTheDocument();
    expect(within(completedDialog).getByRole("status")).toHaveTextContent("Your upgrade recommendations are ready.");
    expect(within(completedDialog).getByText("1 / 1")).toBeInTheDocument();
    expect(within(completedDialog).getByText(displayedGain)).toBeInTheDocument();
    expect(within(completedDialog).queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(workerInstances[0]!.terminate).toHaveBeenCalledTimes(1);
    await userEvent.click(within(completedDialog).getByRole("button", { name: "View results" }));
    expect(screen.queryByRole("dialog", { name: "Recommendation progress" })).not.toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText("Next unlocks")).toBeInTheDocument();
    });
    const card = requireHtmlElement(screen.getByText("Blade Critique").closest(".resultCard"));
    expect(within(card).getByText(`${displayedGain} pts`)).toBeVisible();
    expect(within(card).getByText("Score gain")).toBeVisible();
    expect(within(card).getByText("Gain per effort (pts)")).not.toBeVisible();
    if (outputGain) {
      expect(within(card).getByText(`Operator Exp ${outputGain}`)).toBeVisible();
      expect(within(card).getByText(`Operator Exp: 1.60 → ${after.toFixed(2)} units/hr (${outputGain})`)).not.toBeVisible();
    }
    const baselineMetric = requireHtmlElement(screen.getByText(/Baseline score \(pts\):/).closest("p"));
    expect(within(baselineMetric).getByText("1,000")).toBeInTheDocument();
  });

  it("falls back to a greek-only badge when a Base Skill icon fails to load", async () => {
    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    const ownedToggles = await screen.findAllByRole("checkbox", { name: "Owned" });
    await userEvent.click(ownedToggles[0]!);
    await userEvent.click(screen.getByRole("button", { name: "Recommend unlocks" }));

    act(() => {
      workerInstances[0]!.emit({
        type: "recommendations-completed",
        runId: 1,
        result: {
          catalogVersion: "2026-04-17/v1.2",
          baselineScore: 1,
          rankingMode: "balanced",
          recommendations: [
            {
              action: {
                operatorId: "chen-qianyu",
                skillId: "blade-critique",
                targetRank: 1,
                currentLevel: 1,
                currentPromotionTier: 0,
                requiredLevel: 20,
                requiredPromotionTier: 1,
                levelsToGain: 19,
                levelExpCost: 0,
                levelTCredCost: 0,
                levelMaterialCosts: [],
                levelCostIsUpperBound: false,
                promotionMaterialCosts: [],
                skillMaterialCosts: [],
                materialCosts: [],
                unlockHint: "test",
              },
              scoreDelta: 1,
              roi: 1,
              estimatedDaysToUnlock: 1,
              notes: [],
            },
          ],
        },
      });
    });

    await userEvent.click(screen.getByRole("button", { name: "View results" }));

    const recommendationCard = (await screen.findByText("Blade Critique")).closest(".resultCard") as HTMLElement;
    const badge = within(recommendationCard).getByLabelText(/Blade Critique:/);
    const badgeIcon = requireHtmlElement(badge.querySelector(".skillBadge"));
    const badgeImage = within(recommendationCard).getByAltText("Blade Critique icon");
    const expectedOverlay = badge.getAttribute("aria-label")?.includes("GAMMA")
      ? "\u03b3"
      : badge.getAttribute("aria-label")?.includes("ALPHA")
        ? "\u03b1"
        : "\u03b2";

    fireEvent.error(badgeImage);

    await waitFor(() => {
      expect(within(recommendationCard).queryByAltText("Blade Critique icon")).not.toBeInTheDocument();
      expect(badgeIcon).toHaveClass("fallback");
      expect(within(recommendationCard).getByText(expectedOverlay)).toBeInTheDocument();
    });
  });

  it("exports the current scenario as JSON", async () => {
    const createObjectUrl = vi.fn(() => "blob:test");
    const revokeObjectUrl = vi.fn();
    const anchorClick = vi.fn();

    vi.stubGlobal("URL", {
      createObjectURL: createObjectUrl,
      revokeObjectURL: revokeObjectUrl,
    });

    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation((tagName: string) => {
      const element = originalCreateElement(tagName);
      if (tagName.toLowerCase() === "a") {
        Object.defineProperty(element, "click", {
          value: anchorClick,
          configurable: true,
        });
      }
      return element;
    });

    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");

    await userEvent.click(screen.getByText("Scenario", { selector: "summary" }));
    await userEvent.click(screen.getByRole("button", { name: "Export JSON" }));

    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    expect(anchorClick).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:test");
  });

  it.each(["preview", "direct", "consent before paste"])("confirms a local one-time SKPort roster import (%s)", async (flow) => {
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");

    await userEvent.click(screen.getByRole("button", { name: "Sync SKPort roster" }));
    const dialog = screen.getByRole("dialog", { name: "Sync SKPort roster" });
    expect(within(dialog).getByText("Back up your plan before importing.")).toBeInTheDocument();
    expect(within(dialog).getByText(/HAR files may contain account tokens/i)).toBeVisible();
    const importHelp = within(dialog).getByText(/runs in your browser and ignores account tokens/i);
    expect(importHelp).not.toBeVisible();
    await userEvent.click(within(dialog).getByText("Import help"));
    expect(importHelp).toBeVisible();
    const bookmarklet = within(dialog).getByRole("link", { name: "SKPort roster capture bookmarklet" });
    expect(bookmarklet.getAttribute("href")).toMatch(/^javascript:/);
    expect(bookmarklet.getAttribute("href")).toContain("/game/endfield/team/user-game-data");
    const applyButton = within(dialog).getByRole("button", { name: "Apply one-time import" });
    expect(applyButton).toBeDisabled();
    if (flow === "consent before paste") {
      await userEvent.click(within(dialog).getByRole("checkbox"));
      expect(applyButton).toBeDisabled();
      fireEvent.change(within(dialog).getByLabelText("Paste captured import data"), { target: { value: "   " } });
      expect(applyButton).toBeDisabled();
    }

    const payload = {
      data: {
        detail: {
          base: { charNum: 1, saveTime: 1_786_750_000 },
          chars: [{
            id: "char_chen",
            level: 67,
            evolvePhase: 3,
            charData: { id: "char_chen", name: "Chen Qianyu" },
            weapon: {
              level: 50,
              weaponData: { id: "wpn_test", name: "Test Weapon" },
            },
            userSkills: {},
          }],
        },
      },
    };
    const captureText = within(dialog).getByLabelText("Paste captured import data");
    fireEvent.change(captureText, { target: { value: JSON.stringify(payload) } });
    if (flow === "preview") {
      await userEvent.click(within(dialog).getByRole("button", { name: "Preview pasted capture" }));
      expect(await within(dialog).findByText("Complete roster capture")).toBeInTheDocument();
      expect(within(dialog).getByText("Selected: Pasted capture")).toBeInTheDocument();
      expect(within(dialog).getByText("1 / 1 reported")).toBeInTheDocument();
    }
    if (flow !== "consent before paste") {
      expect(applyButton).toBeDisabled();
      await userEvent.click(within(dialog).getByRole("checkbox"));
    }
    expect(applyButton).toBeEnabled();
    await userEvent.click(applyButton);

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Sync SKPort roster" })).not.toBeInTheDocument();
      expect(screen.getByRole("tabpanel", { name: "Roster" })).toHaveTextContent("1 owned");
    });
    expect(screen.getByText(/Imported 1 operator from SKPort/i)).toBeInTheDocument();
    const savedDraft = JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft") ?? "{}");
    expect(savedDraft.rosterImport).toMatchObject({ provider: "skport", completeRoster: true });
    expect(savedDraft.roster.find((entry: { operatorId: string }) => entry.operatorId === "chen-qianyu")).toMatchObject({
      owned: true,
      level: 67,
      promotionTier: 3,
      skportSnapshot: { weapon: { name: "Test Weapon" } },
    });
  });

  it("accepts calculator imports with numbered selection crates without a scenario validation error", async () => {
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(screen.getByRole("button", { name: "Sync SKPort roster" }));
    const dialog = screen.getByRole("dialog", { name: "Sync SKPort roster" });
    fireEvent.change(within(dialog).getByLabelText("Paste captured import data"), { target: { value: JSON.stringify({
      response: { data: { userGameData: {
        userChars: { w: { charId: "w", owned: true, level: "60", evolvePhase: 3 } },
        itemCount: { crate_i: 182, crate_ii: 10 },
      } } },
      characterCatalog: { data: { chars: [{ id: "w", name: "Wulfgard" }] } },
      materialCatalog: { data: { materials: {
        crate_i: { id: "crate_i", name: "Advanced Progression Selection Crate Ⅰ" },
        crate_ii: { id: "crate_ii", name: "Advanced Progression Selection Crate Ⅱ" },
      } } },
    }) } });
    await userEvent.click(within(dialog).getByRole("checkbox"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Apply one-time import" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Sync SKPort roster" })).not.toBeInTheDocument();
      expect(screen.getByRole("tabpanel", { name: "Roster" })).toHaveTextContent("1 owned");
    });
    expect(screen.queryByText("Material quantities must be nonnegative safe integers with unique item ids.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Optimize" })).toBeEnabled();
    const savedDraft = JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft") ?? "{}");
    expect(savedDraft.rosterImport.inventory.materials).toEqual([
      { id: "advanced-progression-selection-crate-i", name: "Advanced Progression Selection Crate Ⅰ", ownedCount: 182 },
      { id: "advanced-progression-selection-crate-ii", name: "Advanced Progression Selection Crate Ⅱ", ownedCount: 10 },
    ]);
  });

  it.each([false, true])("rejects invalid pasted SKPort data without changing the draft (previous preview: %s)", async (previewFirst) => {
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(screen.getByRole("button", { name: "Sync SKPort roster" }));
    const dialog = screen.getByRole("dialog", { name: "Sync SKPort roster" });
    const captureText = within(dialog).getByLabelText("Paste captured import data");
    const savedDraft = localStorage.getItem("endfield-dijiang-optimizer:draft");

    if (previewFirst) {
      fireEvent.change(captureText, { target: { value: JSON.stringify({
        data: { detail: {
          base: { charNum: 1 },
          chars: [{ id: "char_chen", level: 67, evolvePhase: 3, charData: { id: "char_chen", name: "Chen Qianyu" } }],
        } },
      }) } });
      await userEvent.click(within(dialog).getByRole("button", { name: "Preview pasted capture" }));
      expect(within(dialog).getByText("Complete roster capture")).toBeInTheDocument();
    }

    fireEvent.change(captureText, { target: { value: "invalid capture" } });
    await userEvent.click(within(dialog).getByRole("checkbox"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Apply one-time import" }));

    expect(within(dialog).getByText("SKPort roster import requires a valid JSON or HAR file.")).toBeInTheDocument();
    expect(within(dialog).queryByText("Complete roster capture")).not.toBeInTheDocument();
    expect(dialog).toBeInTheDocument();
    expect(localStorage.getItem("endfield-dijiang-optimizer:draft")).toBe(savedDraft);
  });

  it("imports a scenario JSON file", async () => {
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const importedScenario = {
      scenarioFormatVersion: 1,
      catalogVersion: "2026-04-17/v1.2",
      roster: [],
      facilities: {
        controlNexus: { level: 3 },
        manufacturingCabins: [{ id: "mfg-1", enabled: true, level: 2, fixedRecipeId: "elementary-cognitive-carrier" }],
        growthChambers: [],
        receptionRoom: { id: "reception-1", enabled: true, level: 1 },
        hardAssignments: [],
      },
      options: {
        maxFacilities: false,
        upgradeRankingMode: "balanced",
        optimizationProfile: "custom",
        optimizationEffort: 17,
      },
    };

    const file = new File([JSON.stringify(importedScenario)], "scenario.json", { type: "application/json" });
    Object.defineProperty(file, "text", {
      value: vi.fn(async () => JSON.stringify(importedScenario)),
    });

    fireEvent.change(fileInput, {
      target: {
        files: [file],
      },
    });

    await waitFor(() => {
      expect(screen.getByText(/^Imported scenario/)).toBeInTheDocument();
      const saved = JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft")!);
      expect(saved.options).toMatchObject({ optimizationProfile: "exhaustive", optimizationEffort: 100 });
      expect(saved.facilities.manufacturingCabins[0].level).toBe(2);
    });
  });

  it("rejects non-JSON imports before reading them", async () => {
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File(["not json"], "scenario.txt", { type: "text/plain" });
    const textSpy = vi.fn(async () => "not json");
    Object.defineProperty(file, "text", {
      value: textSpy,
    });

    fireEvent.change(fileInput, {
      target: {
        files: [file],
      },
    });

    await waitFor(() => {
      expect(screen.getByText("Choose a scenario JSON file.")).toBeInTheDocument();
    });
    expect(textSpy).not.toHaveBeenCalled();
  });

  it("rejects oversized JSON imports before reading them", async () => {
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const file = new File([new Uint8Array(1_000_001)], "scenario.json", { type: "application/json" });
    const textSpy = vi.fn(async () => "{}");
    Object.defineProperty(file, "text", {
      value: textSpy,
    });

    fireEvent.change(fileInput, {
      target: {
        files: [file],
      },
    });

    await waitFor(() => {
      expect(screen.getByText(/Choose a scenario file up to/i)).toBeInTheDocument();
    });
    expect(textSpy).not.toHaveBeenCalled();
  });

  it("rejects imported scenarios that fail catalog validation", async () => {
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");

    const fileInput = document.querySelector('input[type="file"]') as HTMLInputElement;
    const importedScenario = {
      scenarioFormatVersion: 1,
      catalogVersion: "2026-04-17/v1.2",
      roster: [],
      facilities: {
        controlNexus: { level: 3 },
        manufacturingCabins: [{ id: "mfg-1", enabled: true, level: 2, fixedRecipeId: "definitely-not-a-real-recipe" }],
        growthChambers: [],
        receptionRoom: { id: "reception-1", enabled: true, level: 1 },
        hardAssignments: [],
      },
      options: {
        maxFacilities: false,
        upgradeRankingMode: "balanced",
      },
    };

    const file = new File([JSON.stringify(importedScenario)], "scenario.json", { type: "application/json" });
    Object.defineProperty(file, "text", {
      value: vi.fn(async () => JSON.stringify(importedScenario)),
    });

    fireEvent.change(fileInput, {
      target: {
        files: [file],
      },
    });

    await waitFor(() => {
      expect(screen.getByText(/references unknown recipe/i)).toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft")!).options.optimizationProfile).toBe("exhaustive");
    });
  });

  it("keeps edited objectives when switching workspaces and uses them for optimization", async () => {
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");

    await userEvent.click(screen.getByRole("tab", { name: "Objectives" }));
    await userEvent.selectOptions(getDemandProfileSelect(), "custom");
    await waitFor(() => {
      expect(screen.getByText("Custom demand weights")).toBeInTheDocument();
    });

    fireEvent.change(getDemandSlider("Operator Exp"), {
      target: { value: "3.5" },
    });
    fireEvent.change(getDemandSlider("Reception utility"), {
      target: { value: "2.25" },
    });
    await userEvent.selectOptions(getPriorityRecipeSelect(), "arms-inspector");
    await userEvent.click(screen.getByRole("tab", { name: "Dijiang" }));
    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));

    await waitFor(() => {
      expect(workerInstances[0]!.postMessage).toHaveBeenCalledTimes(1);
    });

    const message = workerInstances[0]!.postMessage.mock.calls[0]![0];
    expect(message.type).toBe("start-optimization");
    expect(message.scenario.options.demandProfile).toEqual({
      preset: "custom",
      productWeights: {
        operator_exp: 3.5,
        weapon_exp: 1,
        fungal: 1,
        vitrified_plant: 1,
        rare_mineral: 1,
      },
      receptionWeight: 2.25,
      priorityRecipeId: "arms-inspector",
    });
  });

  it("normalizes older drafts and caps optimization effort for an empty roster", async () => {
    localStorage.setItem(
      "endfield-dijiang-optimizer:draft",
      JSON.stringify({
        scenarioFormatVersion: 1,
        catalogVersion: "2026-04-17/v1.2",
        roster: [],
        facilities: {
          controlNexus: { level: 5 },
          manufacturingCabins: [{ id: "mfg-1", enabled: true, level: 3, fixedRecipeId: "advanced-cognitive-carrier" }],
          growthChambers: [],
          hardAssignments: [],
        },
        options: {
          maxFacilities: true,
          upgradeRankingMode: "balanced",
          optimizationProfile: "thorough",
          optimizationEffort: 14,
        },
      }),
    );

    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(screen.getByRole("tab", { name: "Dijiang" }));

    await waitFor(() => {
      expect(screen.getByText("Manufacturing Cabin 2")).toBeInTheDocument();
      expect(JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft")!).options).toMatchObject({ maxFacilities: false, optimizationProfile: "exhaustive", optimizationEffort: 100 });
    });
  });

  it("rewrites stale local drafts to the current catalog version on startup", async () => {
    localStorage.setItem(
      "endfield-dijiang-optimizer:draft",
      JSON.stringify({
        scenarioFormatVersion: 1,
        catalogVersion: "2026-03-20/v1.1-phase1",
        roster: [],
        facilities: {
          controlNexus: { level: 1 },
          manufacturingCabins: [],
          growthChambers: [],
          hardAssignments: [],
        },
        options: {
          maxFacilities: false,
          upgradeRankingMode: "balanced",
        },
      }),
    );

    render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");

    await waitFor(() => {
      const savedDraft = JSON.parse(localStorage.getItem("endfield-dijiang-optimizer:draft") ?? "{}");
      expect(savedDraft.catalogVersion).toBe("2026-04-17/v1.2");
      expect(savedDraft.roster).toHaveLength(operators.operators.length);
    });
  });

  it("prevents duplicate hard-assignment operators and keeps manual operator changes", async () => {
    seedDraft(["chen-qianyu", "xaihi", "snowshine"]);
    const { container } = render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(screen.getByRole("tab", { name: "Dijiang" }));

    const addButton = screen.getByRole("button", { name: "Add hard assignment" });
    await userEvent.click(addButton);
    await userEvent.click(addButton);

    await waitFor(() => {
      expect(container.querySelectorAll(".hardAssignmentRow").length).toBe(2);
    });

    const [firstRow, secondRow] = Array.from(container.querySelectorAll<HTMLElement>(".hardAssignmentRow"));
    const firstOperatorSelect = within(firstRow!).getByRole("combobox", { name: "Operator" }) as HTMLSelectElement;
    const secondOperatorSelect = within(secondRow!).getByRole("combobox", { name: "Operator" }) as HTMLSelectElement;
    const firstOperatorId = firstOperatorSelect.value;
    const secondOperatorId = secondOperatorSelect.value;

    expect(secondOperatorId).not.toBe(firstOperatorId);
    expect(Array.from(secondOperatorSelect.options).map((option) => option.value)).not.toContain(firstOperatorId);

    const nextFirstOperatorId = Array.from(firstOperatorSelect.options)
      .map((option) => option.value)
      .find((value) => value !== firstOperatorId && value !== secondOperatorId);

    expect(nextFirstOperatorId).toBeTruthy();

    await userEvent.selectOptions(firstOperatorSelect, nextFirstOperatorId!);

    await waitFor(() => {
      const updatedRows = Array.from(container.querySelectorAll<HTMLElement>(".hardAssignmentRow"));
      const updatedFirstOperatorSelect = within(updatedRows[0]!).getByRole("combobox", { name: "Operator" }) as HTMLSelectElement;
      const updatedSecondOperatorSelect = within(updatedRows[1]!).getByRole("combobox", { name: "Operator" }) as HTMLSelectElement;
      const updatedSecondOptions = Array.from(updatedSecondOperatorSelect.options).map((option) => option.value);

      expect(updatedFirstOperatorSelect).toHaveValue(nextFirstOperatorId!);
      expect(updatedSecondOptions).not.toContain(nextFirstOperatorId!);
      expect(updatedSecondOptions).toContain(firstOperatorId);
    });
  });

  it("removes hard-assignment rows and disables adding when no operators remain", async () => {
    seedDraft(["chen-qianyu", "xaihi"]);
    const { container } = render(<App />);

    await screen.findByText("Endfield Dijiang Optimizer");
    await userEvent.click(screen.getByRole("tab", { name: "Dijiang" }));

    const addButton = screen.getByRole("button", { name: "Add hard assignment" });
    await userEvent.click(addButton);
    await userEvent.click(addButton);

    await waitFor(() => {
      expect(container.querySelectorAll(".hardAssignmentRow").length).toBe(2);
      expect(screen.getByRole("button", { name: "Add hard assignment" })).toBeDisabled();
    });

    const removeButtons = screen.getAllByRole("button", { name: /Remove hard assignment for/i });
    await userEvent.click(removeButtons[0]!);

    await waitFor(() => {
      expect(container.querySelectorAll(".hardAssignmentRow").length).toBe(1);
      expect(screen.getByRole("button", { name: "Add hard assignment" })).not.toBeDisabled();
    });
  });

  it("cancels an in-flight optimization and preserves the last completed result", async () => {
    render(<App />);
    await screen.findByText("Endfield Dijiang Optimizer");

    const ownedToggles = await screen.findAllByRole("checkbox", { name: "Owned" });
    await userEvent.click(ownedToggles[0]!);
    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));

    act(() => {
      workerInstances[0]!.emit({
        type: "optimization-completed",
        runId: 1,
        result: {
          catalogVersion: "2026-04-17/v1.2",
          totalScore: 77,
          projectedRecipeOutputs: {},
          projectedOutputs: {
            operator_exp: 0,
            weapon_exp: 0,
            fungal: 0,
            vitrified_plant: 0,
            rare_mineral: 0,
          },
          roomPlans: [],
          explanations: [],
          warnings: [],
          supportWeightsVersion: "test",
        },
      });
    });

    await userEvent.click(screen.getByRole("button", { name: "View results" }));

    await screen.findByText("77,000");

    await userEvent.click(screen.getByRole("button", { name: "Optimize" }));
    await screen.findByRole("dialog", { name: "Optimization progress" });
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(workerInstances[1]!.terminate).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("dialog", { name: "Optimization progress" })).not.toBeInTheDocument();
      expect(screen.getByText("Optimization canceled.")).toBeInTheDocument();
      expect(screen.getByText("77,000")).toBeInTheDocument();
    });
  });
});
