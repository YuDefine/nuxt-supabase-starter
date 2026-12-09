---
description: UI 文案語氣硬規則——軟體開發範疇英文一律不顯露、行業詞依 PRODUCT.md Users 判、縮寫展開、中英混用反例、Register 嚴格度與 Exception；寫 user-facing string 或跑 impeccable clarify 時 path-scoped 載入
paths: ['app/**/*.vue', 'packages/*/app/**/*.vue', 'app/**/*.ts', 'packages/*/app/**/*.ts', 'components/**', 'packages/*/components/**', 'pages/**', 'packages/*/pages/**', 'layouts/**', 'packages/*/layouts/**', 'i18n/**', 'packages/*/i18n/**', 'locales/**', 'packages/*/locales/**', 'specs/plans/**/design-review.md']
---
<!-- Clade native rule; source: rules/core/ui-copy-tone.md; edit canonical source -->
<!-- clade-targets: claude,agents -->

# UI Copy Tone

> 所有 user-facing string（label／button／error／empty state／toast／modal／placeholder）必過本規則；跑 impeccable `clarify` 時一併套用。

## Golden Rule

- 屬**軟體開發範疇**（HTTP／auth／DB／system internals／dev concepts）的英文 → **一律避免顯露**。
- 屬**產品行業專業英文**且 `PRODUCT.md` `Users` 目標群熟悉（非開發者主觀認定）→ 可保留；通用詞（下載／上傳／同步）可保留；不確定一律改說人話。

## 黑名單：軟體開發範疇英文（一律避免顯露）

- **HTTP / Network**：`400 Bad Request`、`401 Unauthorized`、`403 Forbidden`、`404 Not Found`、`500 Internal Server Error`、`503 Service Unavailable`、`Timeout`、`Network error`／`Connection refused` → 改為友善中文提示（格式有誤／請重新登入／無權限／找不到資料／系統錯誤／連線逾時）。
- **Auth / Session**：`Token/JWT/Session expired`、`Invalid credentials`、`OAuth callback error`、`CSRF token mismatch`、`MFA required`（非技術使用者）→ 登入逾時／帳密錯誤／第三方登入失敗／安全驗證失敗／兩步驟驗證。
- **Database / Backend**：`UNIQUE/FK constraint`、`Null pointer`、`Deadlock/Lock timeout`、`Migration failed`、`Sync conflict` → 資料已存在／正被使用無法刪除／找不到資料／處理中請稍後／系統升級失敗／資料衝突。
- **Dev Concepts & System Internals**：`Payload`、`Endpoint`、`Webhook`、`Hash`、`UUID/GUID`、`Schema`、`Cache`、`Queue`、`Workflow/Pipeline`、`Parse`、`Memory leak/OOM`、`Stack trace`、`Permission denied`、`fd`、`SIGTERM`、`Segfault` → 改人話或移除。

## 縮寫展開與中英混用反例

- 縮寫（`RBAC`、`SSO`、`CRUD`、`MFA/2FA`、`API`、`OAuth`、`SLA`、`IAM`）：對非技術使用者必展開為中文（角色權限／單一登入／新增修改刪除／兩步驟驗證／介接／第三方登入／服務承諾／身份權限管理）。
- **中英混用含工程詞（一律 Block）**：如「驗證 token 失敗」「呼叫 API 中」「正在 fetch 資料」「commit 變更」「parse 錯誤」「server 回應慢」「等待 backend」→ 改純中文人話。

## 白名單與 Register × Tone 嚴格度

- 行業共識詞依 `PRODUCT.md` `Users` 判定（如金融 APR/KYC/ETF、醫療 BMI/ICU/ECG、電商 SKU/COD、行銷 SEO/CTR/ROAS、設計 RGB/SVG/DPI、物流 LCL/FCL/ETA、DX 工程師產品 API/SDK/CLI/PR/CI/CD）。
- **product**（最嚴：所有開發詞必改）、**brand**（中：hero 可保留產業張力詞，system error 必譯）、**DX product**（寬：工程用語屬行業語言，但仍避 stack trace／null pointer）。

## 在 impeccable 閉環裡的位置

Stage 1 `critique`/`audit` 標出黑名單文案 → Stage 2 跑 `clarify` 時註明套用 `ui-copy-tone` → `design-review.md` 記錄修正與例外（[[proactive-skills.design-checkpoint]]）。

## Block 條件與 Exception 機制

任何 user-facing string 殘留黑名單詞、對非技術者未展開縮寫、中英混用工程詞、或保留英文無法由 `PRODUCT.md` `Users` 佐證 → **Block 不得標完成**。必須保留者（如 debug log viewer）於 `design-review.md` 或 plan 明寫 `Copy Tone Exception:`（詞／位置／引用 Users 佐證之理由）。
