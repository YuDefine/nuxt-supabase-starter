
# Upstream attribution

- Source: `michael-denyer/pstack-claude`（Lauren Tan 的 pstack 的 Claude Code port）
- Upstream skills: `plugins/pstack/skills/why`（含上游已刪除、port 歷史中仍可讀的 `references/epistemics.md`）、`plugins/pstack/skills/how`、`plugins/pstack/skills/blast-radius`
- Researched revision: Release 0.9.93（2026-10-18）
- Copyright: Copyright (c) 2026 Lauren Tan
- License: MIT

Preserves the five confidence levels (Direct, Supported, Inferred, Speculative, Unknown) with wording per level, confidence words requiring a quote, the rationalisation traps, the sycophancy trap, the human-ruling rules (original words, summaries are interpretation, copies are one chain, scope examples), Unknown with where-was-searched, the report shape (with the Preserve/Change/Avoid/Risk action list as an optional tail section), and blast-radius's one-safety-fact and 1–5 evidence ladder.

Adapts: sources are narrowed to what clade actually has (git/PR, plans and docs decision records, flow decision spans, handovers, Notion); the report is a template; the two scales (five confidence levels for history/intent, ladder steps for safety facts) are kept separate and they avoid the verdict words of `security-evidence` and `benchmark` (the one shared word, `Unknown`, is a confidence level here and a finding verdict there; the scales are not interchangeable). Dropped: parallel investigator/synthesizer subagent orchestration and the model table (clade routes work through its own routing table), the seven MCP source playbooks (no matching MCP group), `how`'s architecture-explainer flow, `unslop`, `arena`.

## MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
