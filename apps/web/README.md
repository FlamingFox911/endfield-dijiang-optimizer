# Web App Plan

The web app is the main GUI target. It is browser-first so the optimizer remains easy to host locally or publish as a static app later.

The web app never asks for account login. Player state is entered manually, loaded from local scenario files, or explicitly imported once from a user-selected official SKPort response capture.
It should load the bundled catalog library at startup so the app works offline for normal use.

The optional SKPort import includes a bookmarklet that reuses Team Picks' already-loaded official request client to retrieve `user-game-data`, public character/item name catalogs, and one `user-char-data` loadout response per owned assignable operator. The compact result can be copied and pasted locally, with JSON/HAR files and older `card/detail` responses retained as fallbacks. The workflow never reads request credentials, previews changes, recommends a JSON backup, and never turns into a hidden or recurring account sync.

The UI should keep one streamlined planning surface with room recipe pickers and always-available hard assignments.

Current repo status:

- the shared solver and upgrade-advisor runtime already exist
- the browser GUI now runs both optimization and unlock recommendations in a dedicated worker so the main UI stays responsive

## Run UX

- `Optimize` runs the saved roster and facilities in a dedicated worker and opens a progress modal instead of blocking the page.
- `Optimize maxed setup` simulates all catalog operators at level 90, Elite IV, and maximum Base Skill ranks, with all facilities built and upgraded. It keeps valid saved recipes and production priorities and supplies defaults for rooms without recipes. The result is labeled **Maxed setup**, and the draft is preserved.
- `Recommend unlocks` also runs in the worker and opens its own progress modal with candidate counts, baseline score, best delta, elapsed time, and cancel.
- Optimization shows allocation states checked, best score, elapsed time, and Cancel. Recommendations show candidate counts, baseline score, best gain, elapsed time, and Cancel. Completed popups remain open with a completion message until **View results** is selected.
- All actions request exhaustive assignment search. The web app normalizes search settings in older drafts and imports to `exhaustive` with canonical effort 100. Regular runs use the saved facility settings, including for drafts that used the former max-facilities toggle. Automatic shift timing uses an approximate joint search. See [shift search guarantees](../../docs/shift-rotation.md#search-and-guarantees).
- Tied alternatives are included automatically. Hover, focus, or tap a slot's ⇄ icon to see its interchangeable operators. Alternatives apply one change at a time, with other slots fixed.
- Equal scores prefer limited 6-stars (newest banner debut first), then regular 6-stars, 5-stars, and 4-stars. This never adds points. See [assignment ties](../../docs/optimizer-ties.md).
- Exact search fixes Control Nexus support, scores room teams, then prunes incompatible allocations and branches whose upper bounds cannot beat the current result. Equivalent orders within a room are counted once. No time, node, or candidate cutoff applies.
- Recommendations re-solve the baseline and every individual unlock candidate with the same objective and search method. Automatic shift timing does not yet have an optimality proof. Recommendations rank individual skill-rank targets, not sequences of upgrades.
- Large searches can still take time; Cancel terminates the worker and preserves previous completed results. Search speed, ETA/status cards, and Control-team counters are omitted from the popup because short runs do not produce useful samples.
- Results distinguish an optimality proof from finishing evaluation and from data confidence. A returned recommendation batch has evaluated every unlock; `searchComplete` indicates whether the baseline and all candidates have optimality proofs. The summary states when optimality is unproven, without repeating a generic warning on every card. Separate warnings identify actual node or candidate limits. Unlocks are evaluated individually, not as combined upgrade sequences.
- See [exact search and accuracy](../../docs/search-effort.md) for the proof strategy, exhaustive checks, and model limits.

## Primary screens

- Roster
  Portrait grid, operator search, ownership and facility filters, and individual or bulk editing of ownership, level, promotion, and Base Skills.
- Dijiang
  Facility cards with room levels, unlock requirements, recipe pickers, shift rotation, and hard assignments. Choose **Maxed setup only** to save pins for any catalog operator. Active maxed-only pins override current-setup pins for the same operator in a maxed run.
- Objectives
  Demand presets and custom weights, exact recipe priority, and unlock recommendation settings.
- Results
  Best assignments, expected output mix, hard-assignment tradeoffs, and recommended upgrades.

## Control choices

- Stepper arrows for operator level and room level.
- `Select operators` supports individual selection and `Select all matching`. `Max selected` and bulk field edits update the saved roster.
- `Recommend Unlocks Ranking` control with `Balanced`, `ROI`, and `Fastest` modes plus inline help text.
- Enable `Use Transmute for unlocks` after reaching Arrival at Wuling. Recommendations use the base 1-to-2 crafting yield and show what to gather and convert. The CLI reads the same setting from `options.useTransmutation` in the scenario JSON.
- Searchable global hard-assignment picker for any room.

## Image usage

- Operator portraits in roster cards and result slots.
- Facility icons or a simplified Dijiang deck map.
- Placeholder avatars when an image is missing from the current asset bundle.

## UX priorities

- Optimization and recommendation progress popups stay open after completion with final statistics and a frozen elapsed time. Select **View results** to dismiss the popup.
- The user should be able to answer "what should I put where?" in one screen.
- The user should be able to answer "who should I level next for Dijiang?" in the same run.
- The app should show why a recommendation wins, not only which recommendation wins.
