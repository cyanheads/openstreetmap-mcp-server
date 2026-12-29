# openstreetmap-mcp-server - Directory Structure

Generated on: 2026-12-29 16:14:40

```text
openstreetmap-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   └── tree.ts
├── skills/
│   └── openstreetmap-guide/
│       ├── references/
│       │   └── overpass-ql.md
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   └── tools/
│   │       └── definitions/
│   │           ├── openstreetmap-amenity-strays.ts
│   │           ├── openstreetmap-format.ts
│   │           ├── openstreetmap-limit.ts
│   │           ├── openstreetmap-lookup-objects.tool.ts
│   │           ├── openstreetmap-markdown-escape.ts
│   │           ├── openstreetmap-name-hint.ts
│   │           ├── openstreetmap-nominatim-input.ts
│   │           ├── openstreetmap-osm-ids.ts
│   │           ├── openstreetmap-query-bbox.tool.ts
│   │           ├── openstreetmap-query-nearby.tool.ts
│   │           ├── openstreetmap-query-raw.tool.ts
│   │           ├── openstreetmap-reverse-geocode.tool.ts
│   │           ├── openstreetmap-search-places.tool.ts
│   │           ├── openstreetmap-tag-caveat.ts
│   │           ├── openstreetmap-tag-hint.ts
│   │           ├── openstreetmap-tag-input.ts
│   │           ├── openstreetmap-tag-keys.ts
│   │           └── openstreetmap-tag-sort.ts
│   ├── services/
│   │   ├── nominatim/
│   │   │   ├── nominatim-error.ts
│   │   │   ├── nominatim-service.ts
│   │   │   └── types.ts
│   │   ├── overpass/
│   │   │   ├── overpass-error.ts
│   │   │   ├── overpass-ql.ts
│   │   │   ├── overpass-service.ts
│   │   │   └── types.ts
│   │   └── geo-distance.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── helpers/
│   │   ├── content.ts
│   │   ├── handler-error.ts
│   │   ├── markdown.ts
│   │   └── name-hint.ts
│   ├── prompts/
│   ├── resources/
│   ├── scripts/
│   │   └── clean-mcpb.test.ts
│   ├── security/
│   │   └── security.test.ts
│   ├── services/
│   │   ├── nominatim/
│   │   │   ├── nominatim-retry.test.ts
│   │   │   └── nominatim-service.test.ts
│   │   ├── overpass/
│   │   │   ├── fixtures/
│   │   │   │   ├── discovery-park-contained-nearby-live.json
│   │   │   │   ├── discovery-park-nearby-live.json
│   │   │   │   ├── discovery-park-nearby.json
│   │   │   │   ├── fiji-islands-crossing-bbox-live.json
│   │   │   │   ├── overpass-id-query-400.json
│   │   │   │   ├── overpass-no-attic-remark.json
│   │   │   │   ├── rainier-peaks-within-live.json
│   │   │   │   └── space-needle-boundaries-nearby-live.json
│   │   │   ├── haversine.test.ts
│   │   │   ├── normalize-elements.test.ts
│   │   │   ├── overpass-error.test.ts
│   │   │   ├── overpass-ql.test.ts
│   │   │   └── overpass-service.test.ts
│   │   └── geo-distance.test.ts
│   ├── tools/
│   │   ├── openstreetmap-amenity-strays.test.ts
│   │   ├── openstreetmap-coordinate-numbers.tool.test.ts
│   │   ├── openstreetmap-edge-cases.tool.test.ts
│   │   ├── openstreetmap-error-severity.test.ts
│   │   ├── openstreetmap-filter-contract.test.ts
│   │   ├── openstreetmap-format.test.ts
│   │   ├── openstreetmap-limit.test.ts
│   │   ├── openstreetmap-lookup-objects.tool.test.ts
│   │   ├── openstreetmap-markdown-escape.test.ts
│   │   ├── openstreetmap-name-hint.test.ts
│   │   ├── openstreetmap-nominatim-body.tool.test.ts
│   │   ├── openstreetmap-nominatim-language.test.ts
│   │   ├── openstreetmap-osm-ids.test.ts
│   │   ├── openstreetmap-overpass-errors.tool.test.ts
│   │   ├── openstreetmap-query-bbox.tool.test.ts
│   │   ├── openstreetmap-query-nearby.tool.test.ts
│   │   ├── openstreetmap-query-raw.tool.test.ts
│   │   ├── openstreetmap-reverse-geocode.tool.test.ts
│   │   ├── openstreetmap-search-places.tool.test.ts
│   │   ├── openstreetmap-tag-hint.test.ts
│   │   ├── openstreetmap-tag-input.test.ts
│   │   ├── openstreetmap-tag-keys.test.ts
│   │   ├── openstreetmap-tag-sort.test.ts
│   │   ├── openstreetmap-within-scope.tool.test.ts
│   │   └── tool-surface.test.ts
│   └── index.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
