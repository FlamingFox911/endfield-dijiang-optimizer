# Catalog And Scenario Format

This document turns the architecture into concrete on-disk files.

## Directory layout

```text
catalogs/
  2026-04-17-v1.2/
    manifest.json
    progression.json
    operators.json
    facilities.json
    recipes.json
    sources.json
    gaps.json
    assets.json
    assets/
      README.md
scenarios/
  examples/
    current-base.simple.json
    max-facilities.simple.json
schemas/
  catalog-manifest.schema.json
  scenario.schema.json
```

## Catalog bundle rules

- One directory equals one immutable catalog bundle.
- The directory name is file-system friendly.
- `manifest.json` is the entrypoint.
- All other files are resolved relative to the manifest.
- Asset paths in `assets.json` are also relative to the bundle root.

## Manifest shape

`manifest.json` records:

- catalog id and version
- game version and snapshot date
- app compatibility
- file map for progression, operators, facilities, recipes, sources, gaps, and assets
- bundle counts
- bundle notes and release status

## Operators file

Effect modifiers use `unit: "percent"` for numeric bonuses. Targeted `clue_rate_up` modifiers use `unit: "tier"` with `value: 1` (small Rate-UP) or `value: 2` (normal Rate-UP); these are qualitative strengths, not percentage probabilities. Older percent-form clue modifiers remain accepted for compatibility. See the [2026-09-13 Base Skill audit](base-skill-audit.md).

`operators.json` contains:

- `catalogVersion`
- `operators`

Each operator record includes:

- stable id
- display name
- rarity and class
- portrait asset refs
- Base Skill definitions
- Base Skill icon asset refs
- source refs

Shared progression defaults should not be duplicated in every operator record when they can live in `progression.json`. The loader expands shared defaults back into the fully resolved runtime shape.

## Progression file

`progression.json` contains:

- `catalogVersion`
- shared Base Skill unlock table
- shared promotion tier table
- shared level milestone table
- shared Operator EXP item values
- per-operator promotion overrides where the shared table is not enough

Each shared Base Skill progression entry includes:

- skill slot (`1` or `2`)
- rank (`1` or `2`)
- required Elite tier and operator level
- shared material costs
- source refs

Each shared promotion tier entry includes:

- promotion tier (`1` through `4`)
- required operator level
- shared material costs
- source refs

Each shared level milestone entry includes:

- milestone level
- cumulative EXP from level 1
- cumulative T-Cred cost from level 1
- source refs

Each shared EXP item entry includes:

- item id and display name
- EXP value
- level band where the item is used
- source refs

Each promotion override entry includes:

- operator id
- promotion tier
- additional per-operator material costs layered on top of the shared promotion tier
- source refs

Operator records may still override rank costs or unlock hints when a future catalog needs a true per-operator exception, but the default expectation is to keep shared progression here instead of repeating it per operator.

If a future catalog release is incomplete, missing values should be made explicit through notes, `gaps.json`, or `unresolvedFields` in the relevant file rather than being silently omitted.

## Facilities file

`facilities.json` contains:

- `catalogVersion`
- `facilities`

Each facility record includes:

- stable id and room kind
- unlock hint
- level table
- Control Nexus-gated room unlocks and facility level-cap notes when known
- slot-cap and unresolved-field notes

## Recipes file

`recipes.json` contains:

- `catalogVersion`
- `recipes`

Each recipe record includes:

- stable recipe id
- display name
- facility kind
- product family
- compatible room level
- duration, output, and load when known
- unresolved field notes when not known yet

## Sources and gaps

- `sources.json` is the top-level source index for the bundle.
- `gaps.json` captures disputed or missing values that the maintainer still needs to verify.

## Assets file

`assets.json` contains logical asset records:

- portrait ids
- facility icon ids
- Base Skill icon ids
- placeholder ids
- relative file paths
- attribution when needed

The asset files themselves live under `assets/`.

## Scenario file rules

Saved scenarios are user-owned files and use the same format for:

- autosave
- manual save/load
- export/import

Each scenario contains:

- `catalogVersion`
- owned operators and Base Skill unlock state
- optional SKPort import metadata and equipped-loadout snapshots
- facility levels
- per-room selected recipes
- global hard assignments, with optional `maxedOnly: true` for pins used by the web maxed setup action
- solver options such as unlock ranking mode, search profile, and the CLI facility overlay (`maxFacilities`)

Room availability is also part of scenario validation. For the current catalog:

- the Growth Chamber unlocks at Control Nexus level 2
- the second Manufacturing Cabin unlocks at Control Nexus level 3
- the Reception Room unlocks at Control Nexus level 3
- facility level caps are additionally constrained by Control Nexus progression

The room recipe plan is user-owned scenario data. The solver does not choose recipes in v1; it optimizes operator placement around the user's exact per-room recipe choices.

Owned operator state records the values that affect planning in v1:

- ownership
- current level
- current promotion tier
- explicit Base Skill rank state

After an explicit one-time SKPort import, an operator may also contain `skportSnapshot`. It preserves the source operator id, potential, equipped weapon, equipped gear, tactical item, and combat-skill levels for reference and round-trip JSON export. These fields do not affect v1 scoring. Scenario-level `rosterImport` records the import time, matched counts, completeness, and any reported weapon, gear, and tactical-item inventory.

Team Picks' roster payload exposes operator progression, combat-skill levels, weapon ownership, and gear and tactical-item quantities. Its per-operator detail payload additionally exposes equipped weapons, four gear slots, and tactical items. These responses do not expose Base Skill unlocks, essences, weapon progression, or item enhancement rolls, so the importer preserves existing Base Skill selections and does not invent unavailable values.

## Validation expectations

At minimum, validation must confirm:

- referenced recipe ids exist
- recipe ids are valid for the target room type
- hard-assigned operators exist in the roster
- no operator is assigned more than once
- scenario `catalogVersion` matches the installed bundle or triggers explicit migration
