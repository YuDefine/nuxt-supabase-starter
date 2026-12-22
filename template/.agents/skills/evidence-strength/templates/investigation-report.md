# {{INVESTIGATION_TITLE}}

**結論：{{ONE_LINE_CONCLUSION}}**

## 問題

{{QUESTION_AND_EMBEDDED_ASSUMPTION}}

## 涉及的 code

- {{FILE_AND_LINE_RANGE}}

## 找到什麼

- {{FINDING}}（{{EVIDENCE_LEVEL}}；出處：{{SOURCE_POINTER}}）

## 可合理推論

- {{INFERENCE}}（Inferred；依據：{{BASIS}}）

## 競爭假設

- {{COMPETING_HYPOTHESIS}}

## 不知道什麼

- {{UNKNOWN_ITEM}}（查了：{{WHERE_AND_KEYWORDS}}）

## 查過的來源

- {{SOURCE_CATEGORY}}：{{KEYWORD_OR_SCOPE}} → {{WHAT_WAS_FOUND}}

## 信心摘要

- {{CONFIDENCE_SUMMARY}}

## 關鍵事實與影響面（走階梯的調查填，類型見 SKILL.md 對照表；純 provenance 寫「不適用」）

- 那一個事實（改動安全所依賴的事實，或被查證的宣稱本身）：{{KEY_FACT}}，階 {{LADDER_STEP}}，{{VERDICT}}（已證實／未證實／不成立，定義見 SKILL.md 調查類型對照）
- 風險（僅「會壞到哪」填）：{{RISK_FILE_LINE}}，機率 {{PROBABILITY}}，代價 {{COST}}
- 已查證排除：{{RULED_OUT}}

## 行動清單（僅調查是為了改 code 時填，否則刪掉本段）

- Preserve：{{MUST_KEEP_BEHAVIOR}}
- Change：{{SAFE_TO_CHANGE}}
- Avoid：{{DO_NOT_TOUCH}}
- Risk：{{OPEN_RISK}}
