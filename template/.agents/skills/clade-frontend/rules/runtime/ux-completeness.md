---
description: Runtime adapter fragment for ux-completeness.md
paths: ['tasks/**', 'specs/plans/**', 'app/**/*.vue', 'packages/*/app/**/*.vue', 'shared/types/**/*.ts', 'packages/*/shared/types/**/*.ts', 'supabase/migrations/**']
---
<!-- Clade native rule; source: adapters/claude/instructions/rules/core/ux-completeness.md; edit canonical source -->
<!-- clade-targets: claude -->

# Runtime adapter: Claude

Claude has a verified `.claude/hooks/` integration for the one UX gate that still runs automatically: `capabilities/core/hooks/post-edit-ui-qa.sh` fires on every UI edit. The remaining rows of the base rule are self-checks with no machine behind them. The handoff/model question uses Claude’s `AskUserQuestion` surface.
