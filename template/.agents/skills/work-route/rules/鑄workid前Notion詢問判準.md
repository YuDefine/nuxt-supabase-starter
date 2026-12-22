# 鑄 work id 前 Notion 詢問判準

觸發點：`SKILL.md` Phase 3 step 3（確定是新需求／新 bug 要鑄 work id 之前）。

# Rule 1 - 鑄新 work id 之前照 predicate 表決定要不要問 Notion ticket

- Level: `MUST`

**Notion ticket 詢問（鑄新 work id 之前）**：確定是新需求／新 bug 要鑄 work id 時，先在 consumer 根跑 `node ~/offline/clade/vendor/scripts/lib/notion-hub.ts resolve --consumer-path .`（script 只在 clade 中央倉，consumer 沒有這份；不寫死任何 id）。由上而下取第一個成立的列：

| 可觀察 predicate | 處理 |
| --- | --- |
| 續跑既有 package、已從 Notion 票認領（`--origin notion:`），或免 package 工作 | 不問，照 `工作種類與必要產物.md` Rule 5 的 package 落點續行 |
| `configured: false`（未宣告 `notion.hub`） | 不問，照 `工作種類與必要產物.md` Rule 5 鑄 work id |
| resolve 失敗（非 0 exit、輸出不是 JSON） | 不問；照 `工作種類與必要產物.md` Rule 5 鑄 work id，並告知使用者 hub 解析失敗與錯誤原文，不靜默略過 |
| `configured: true`、`hub.ticketType` 為 null | 不問（使用者明說要開票也一樣）；照 `工作種類與必要產物.md` Rule 5 鑄 work id，並告知該 hub 的 `類型` 選項未驗證、`file` 會拒寫 |
| `configured: true`，使用者已在需求裡明說要／不要開票 | 不問，直接照下方「要」／「不要」處理 |
| `configured: true`、`hub.ticketType` 有值，且 env `CLADE_DISPATCH_ID` 非空（coordinator 派出的 worker，不能問使用者），以上都不成立 | **不問、也 NEVER 靜默跳過**：跑下方「派出 worker 的預設」，照它的 `action` 執行 |
| `configured: true`，以上都不成立（env `CLADE_DISPATCH_ID` 為空，使用者在場） | 鑄 work id **之前**問一次「要不要為這件工作建 Notion ticket」，附選項（推薦排第一）。`hub.delivery` 為 null（board-only hub）時問題 MUST 點明「不建票，客戶在 Notion 上看不到這件工作」 |

**派出 worker 的預設**（上表 env `CLADE_DISPATCH_ID` 非空那一列；**每一個**派出的 worker、**每一次**鑄新 work id 前都跑，不挑 consumer）：在 consumer 根跑 `node ~/offline/clade/vendor/scripts/lib/notion-hub.ts dispatch-ticket --consumer-path . --kind <值> [--internal] [--ticket <page-id 或 Notion URL>]`（`--kind` 只收這些值，其餘值非 0 exit、不建票也不靜默：客戶可見功能填 `feature`／`feat`／`behavior`；修 bug 填 `bug`／`fix`／`hotfix`／`bug-covered`／`bug-uncovered`／`acceptance-gap`；內部工作填 `chore`／`ci`／`docs`／`refactor`／`test`／`deps`／`build`／`style`；`--ticket` 只在 brief／使用者已指定既有單時帶；`--internal` 只在 feature／bug 但客戶完全看不到〔內部工具、腳本、流程〕時帶）。它輸出 JSON，依 `action`：

| `action` | 處理 |
| --- | --- |
| `file` | 客戶可見的 feature／bug：直接照 `command` 骨架跑 `notion-sync.ts file`（照下方「要」的流程，由它鑄 work id）。hub 宣告 `requireParent` 時先加 `--dry` 看大單候選：有對得上的就 `--parent`，沒有才 `--top-level "<理由>"` |
| `bind` | 已有指定的既有單：鑄 work id 後照 `command` 跑 `notion-sync.ts open --work <id> --ticket <page>`，**NEVER** 另建第二張 |
| `skip` | 內部 chore／ci／docs／refactor／test／deps，或判成內部的工具：不建票；**每一次** `skip` 最終回報 MUST 寫「未建票＋種類或理由」 |
| `none` | 沒有可建的 board（未宣告 hub，或 `類型` 選項未驗證）：不建票，最終回報 MUST 點名 |
| `fall-through` | env `CLADE_DISPATCH_ID` 為空（不是派出 worker）：照上表「使用者在場」那一列詢問 |

命令失敗（非 0 exit，含 `--kind` 不在值域、`--ticket` 沒給值或抽不出 page id；NEVER 因 `--ticket` 失敗就拿掉旗標改建新票）時不建票，改正參數重跑一次；仍失敗，最終回報 MUST 附錯誤原文，**NEVER** 靜默略過。

「要」→ 照 `notion-hub` skill Phase 4（工程師建票）跑 `node ~/offline/clade/vendor/scripts/notion-sync.ts file --title "<客戶看得懂的一句話>" --kind bug|feature --slug <slug>`，由它建票並鑄 work id（照做它印的 `export CLADE_WORK_ID=…`）；lifecycle repo 接著以 `flow plan open <slug> --work-id <該 id>` 開 package，**NEVER** 另鑄第二個 id。「不要」→ 照 `工作種類與必要產物.md` Rule 5 原流程鑄 work id。這是鑄 id 時的一次性詢問，不是同步步驟；之後的 ticket 推進照 `notion-work-coupling` 跟隨 flow。

## Good Example

- 這個例子是好的，因為resolve 後由上而下取第一個成立的列，該問才問、只問一次。

```text
resolve → configured: true、ticketType 有值、使用者沒說要不要 → 鑄 id 之前問一次（推薦選項排第一）
```

## Good Example（派出 worker）

- 這個例子是好的，因為派出 worker 不能問使用者，改由 `dispatch-ticket` 依客戶可見的 feature 預設建票；內部 chore 不建。

```text
CLADE_DISPATCH_ID=d-123、resolve → configured: true、ticketType 有值 → dispatch-ticket --kind feature → action: file → notion-sync.ts file …
同上、--kind chore → action: skip → 不建票，最終回報寫「未建票：chore」
```

## Bad Example

- 這個例子是壞的，因為建票後又另鑄第二個 work id，或 resolve 失敗時靜默略過不告知。

```text
notion-sync file 已鑄 W-A → flow plan open <slug>（未帶 --work-id）→ 又鑄出 W-B
```

- 這個例子是壞的，因為派出 worker 遇到「要問使用者」就當作不問、也不建票，客戶可見的功能沒有單。

```text
CLADE_DISPATCH_ID 非空、configured: true、做的是客戶可見的新功能 → 「不能問使用者」→ 直接 flow plan open → FC board 沒有單
```
