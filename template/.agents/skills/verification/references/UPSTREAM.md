
# Upstream attribution

- Source: `cursor/plugins`
- Upstream skills: `pstack/skills/create-verification-skill`（本 skill 的 create mode）、`pstack/skills/maintain-verification-skill`（maintain mode）
- Pinned revision: `aa9d1df`（`pstack 0.15.51`，2026-12-03；前次基準 `b9ddc83c32972210b8a94d389130713e8eed346e`）
- Copyright: Copyright (c) 2026 Lauren Tan
- License: MIT

Create mode preserves the repo-interview, generated app-control skill, feature-map, self-proof, and maintenance-handoff concepts. It adapts canonical paths, routing, evidence receipts, capability grants, workflow models, and bounded source scanning for the clade fleet.

Maintain mode preserves feature-level source/live coverage, strict verification-only edit scope, drift triage, and the `clean|changed|blocked` outcome model. It adapts unbounded fan-out, workflow-specific PR behavior, capability grants, canonical evidence, pause/resume auditing, and timeout semantics for the clade control plane.

## 2026-11-02 補入的上游條款（`rules/證明可信度判準.md`）

- 上游後續 revision `c49b37a2` 的三條：ready 指的是能用（Rule 1）、seed 缺前提照報失敗（Rule 2）、用替身證明時列出替身差異（Rule 3）。Pinned revision 仍是 `b9ddc83`，三條依上游文意改寫為 clade 規約，未逐字複製。
- 改編時漏掉、現補的三條：不走 internal setter 或 test-only endpoint（Rule 4）、mock 只用在 production 本來就隔離的邊界（Rule 5）、dry-run 要觀察實際跳過了什麼（Rule 6）。
- Rule 7 是 clade 自己的規約（客戶 UI 的 E2E 執行結果證據），不來自上游。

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

