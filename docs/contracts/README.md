# Contracts

This directory holds behavioral contracts for subsystem seams.

## Current Contracts

- [`hosted-room-protocol.md`](hosted-room-protocol.md) — Host and client messages over WebRTC: handshake, setup identity, admission, authority.
- [`stdb-control-plane.md`](stdb-control-plane.md) — SpacetimeDB room directory: ownership, fencing, visibility, moderation, expiry.
- [`0000-contract-template.md`](0000-contract-template.md) — Template for new contracts.

## How To Use

- Treat each contract as behavior across a module seam. Line-by-line implementation notes belong in code.
- When a change alters semantics, update the contract in the same change.
- Define each seam guarantee once. Link [`architecture.md`](../architecture.md) summaries and [`invariants.md`](../invariants.md) entries to the owning section.
- Link each guarantee to the test or probe that enforces it.
- Link to the source file for message types, table columns, and reducer lists. Copies of those lists go stale.
