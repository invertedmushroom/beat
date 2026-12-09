# Internal Planning & Deviations

This directory holds active implementation plans and the log of deliberate deviations.

Implemented behavior lives in [`architecture.md`](../architecture.md), [`invariants.md`](../invariants.md), [`contracts/`](../contracts/README.md), [`guide/`](../guide/), and [`adr/`](../adr/README.md).

## Contents

- [`roadmap.md`](roadmap.md) — Unbuilt gameplay, AI, and authoring slices.
- [`tap-move-navigation.md`](tap-move-navigation.md) — Tap navigation follow-ups: shared waypoint follower, gesture extensions.
- [`deviations.md`](deviations.md) — Deliberate departures from plans and applied review fixes.

## Pruning

Plans are scratchpad. When a plan is implemented or abandoned, promote its durable facts to their owning documents per the [fact ownership rules](../README.md#fact-ownership) and delete the plan file. A stale plan surfaces superseded decisions in every repository search. [`deviations.md`](deviations.md) is a living log and stays.
