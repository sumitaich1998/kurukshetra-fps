<!-- Thanks for contributing to Kurukshetra FPS! Please read CONTRIBUTING.md first. -->

## Summary

<!-- What does this PR do, and why? Link any related issue: "Closes #123". -->

## Type of change

- [ ] 🐛 Bug fix
- [ ] ✨ New feature (weapon / ability / enemy / map / system)
- [ ] ⚡ Performance / rendering
- [ ] 📝 Docs only
- [ ] ♻️ Refactor / cleanup
- [ ] 🎨 Assets (with license recorded in `CREDITS.md`)

## Affected build(s)

- [ ] Android / Web (this repo)
- [ ] VR / MR (`vrx`)
- [ ] Desktop (`pcx`)

## Checklist

- [ ] `npm run build` is green.
- [ ] Syntax-checked touched modules (`node --check <file>`), and CI passes.
- [ ] Smoke-tested affected maps at HIGH **and** MEDIUM (`SMOKE_MAP=<map> SMOKE_TIER=<tier> node tools/smoketest.mjs`).
- [ ] Followed the [code conventions](../CONTRIBUTING.md#code-conventions) (allocation-free hot paths, tier-gated detail, `qualityManager.params`, scoped DOM).
- [ ] Preserved the [world contract](../docs/ARCHITECTURE.md#the-world-contract) if I touched a map.
- [ ] No new third-party asset without a redistributable license recorded in [`CREDITS.md`](../CREDITS.md).
- [ ] No signing secrets, build artifacts, or `node_modules/` committed.
- [ ] Updated relevant docs (`docs/*`, README, CHANGELOG).

## Screenshots / clips

<!-- Before/after visuals are hugely helpful for rendering/gameplay changes. -->

## Notes for reviewers

<!-- Anything that needs special attention, perf trade-offs, or on-device caveats. -->
