# route-planning

TypeScript 配送路線規劃 CLI，適用於單一配送中心、多台異質車輛，以及有載重限制、硬時間窗的配送案例。先最大化配送筆數，再最小化包含出倉及返倉的總行車秒數。等待時間、服務時間、使用車輛數獨立統計。

## 安裝與執行

需要 Node.js 22 以上與 npm。CLI 執行時只使用 Node.js 內建模組。

```sh
npm ci
npm run build
node dist/cli.js solve cases/small.json
npm test
```

`solve` 讀取 `settings` 並輸出完整計畫。`benchmark` 依序執行 `comparison` 中的設定並輸出各次統計。所有子指令都接受 `-` 從 stdin 讀入一個檔案。stdout 為單一 JSON 文件。指令、檔案或案例輸入錯誤以純文字寫入 stderr，結束碼為 2。案例欄位錯誤的格式是 `<JSON 路徑>: <訊息>`。

## 案例格式

| 欄位 | 內容 |
| --- | --- |
| `depot.id` | 配送中心節點 ID |
| `vehicles[]` | `id`、`capacityGrams`、`earliestDeparture`、`latestReturn` |
| `stops[]` | `id`、`weightGrams`、`windowStart`、`windowEnd`、`serviceSeconds`、選填 `shipmentId` |
| `matrix.nodeIds` | 配送中心及所有停靠點，各出現一次，順序可自訂 |
| `matrix.seconds[i][j]` | 從 `nodeIds[i]` 到 `nodeIds[j]` 的行車秒數。接受非對稱矩陣及不滿足三角不等式的矩陣 |
| `settings` | `solve` 使用的單組參數 |
| `comparison[]` | `benchmark` 使用的參數列表 |

重量使用整數公克。行車、服務及等待使用整數秒。時間窗及班次欄位是相對案例起點的非負整數秒，案例起點及時區由整合端管理。服務開始可等於時間窗的任一端點，返倉可等於班次結束。每條使用中的路線預設從該車的最早出發時間開始，提早抵達時在停靠點等待。可個別為求解設定指定 `departurePolicy: "minimize-waiting"`。

車輛 ID 在車隊內唯一。配送中心及停靠點使用同一組節點 ID。填入的託運單 ID 必須唯一。缺少 `weightGrams` 會回報輸入錯誤。輸入整數與規劃所需的累計量須落在 JavaScript 安全整數範圍。

## 求解與搜尋預算

| `algorithm` | 參數 | 行為 |
| --- | --- | --- |
| `greedy` | 無 | 每輪在所有尚未排入的停靠點中選擇可行且總行車時間增加最少的插入 |
| `2-opt` | `iterations` | 每輪選出最佳的嚴格改善。掃描單車區間反轉、跨車搬移、交換及未排入停靠點的插入 |
| `annealing` | `iterations`、`seed`、`temperature`、`cooling` | 每輪以固定種子的亂數取樣一個鄰域提案。可行且改善配送筆數的提案直接採用，同配送數的較差提案依行車秒數差及當前溫度決定接受機率 |
| `tabu` | `iterations`、`tenure` | 每輪選出最佳可行鄰居，可接受較差解。最近離開的計畫在指定輪數內為禁忌，刷新歷史最佳時可破例 |
| `exact` | 無 | 最多 9 個停靠點、8 台車。逐車窮舉可行停靠順序，保留各停靠點集合的最低行車成本，再以集合動態規劃組合互斥路線並證明最佳值 |

改善演算法都從相同的貪婪解起跑，重算所有受到移動影響的路線，並輸出搜尋中保留的最佳可行解。固定迭代預算包含因不可行或無可用提案而未移動的輪次，也包含區域搜尋最後一次無改善的掃描。`iterations` 為 0 至 1,000,000 的整數，0 會回傳初始貪婪解。`seed` 為 0 至 4,294,967,295 的整數，`temperature` 為正數，`cooling` 介於 0（不含）和 1（含），`tenure` 為 1 至 1,000,000 的整數。

### 多步重排與延後出車

2-opt、模擬退火與禁忌搜尋接受選填整數 `ejectionBudget`，範圍 0 至 1,000,000。主搜尋結束後，重排可先移出一筆已排訂單，再把未排入訂單和移出的訂單插回一至兩台車。只評估兩筆都插回後的完整路線，最後保留增加排入筆數的可行方案。預算以完整提案數計算。輸出 `solver.ejection` 記錄 `proposalsTested` 和 `ordersAdded`，`terminationReason` 仍描述主搜尋。省略此欄位時跳過重排。這項功能可探索一次移出一筆的鄰域，排入率仍取決於初始方案與預算。

所有演算法都接受 `departurePolicy`。預設 `earliest` 依各車最早出發時間排程。`minimize-waiting` 在路線確定後向後計算最遲可行出發時間，再選出可達到最少等待的最早出發時間。它維持停靠順序、排入筆數和行車時間。有上游時間窗限制時，部分等待仍會保留。

## 輸出與比較

`routes` 依車輛輸入順序列出。使用中的車輛包含出發、返倉、總載重及依服務順序排列的停靠明細。未使用車輛的出發與返倉欄位為 `null`，停靠清單為空。`unassigned` 逐筆列出未排入停靠點及原因。無車、超重、時間窗不可達與無法準時返倉須有必要條件作為證據。時間判定使用有方向的最短行車時間作為下界，以免直接路段較慢時誤判。精確求解另可辨識經窮舉證明無法出現在任何可行路線的停靠點。`not_in_current_plan` 表示「未排入目前方案」。

`solver` 記錄演算法設定、實際迭代數及終止原因。`totals` 含配送筆數、未排入筆數、行車秒數、等待秒數、服務秒數、車輛使用數和求解毫秒數。耗時包括初始解及搜尋，每次執行會變動。

```sh
node dist/cli.js benchmark cases/small.json
node dist/cli.js benchmark cases/large.json
```

同一案例可重跑上列指令，也可將相同參數重複放入 `comparison`，在單次指令內取得多次耗時。演算法的每輪工作量不同，請以輸出的實際耗時比較。

| 案例 | 演算法 | 排入／總筆數 | 行車秒數 |
| --- | --- | ---: | ---: |
| 小型 | 貪婪 | 6／6 | 120 |
| 小型 | 2-opt、模擬退火、禁忌搜尋、精確 | 6／6 | 102 |
| 大型 | 貪婪 | 23／24 | 8634 |
| 大型 | 2-opt、禁忌搜尋 | 23／24 | 7993 |
| 大型 | 模擬退火 | 23／24 | 8578 |
| 大型 | 模擬退火加多步重排 | 24／24 | 9963 |

小型案例的最佳計畫可用兩條路線驗算，`D → B → E → G → D` 與 `D → A → C → F → D`。貪婪多用 18 秒，相對最佳值約高 17.65%。大型案例的最佳值未知。`benchmark` 有精確最佳值時先報告 `unassignedGap`，配送筆數相同才填入 `travelGapSeconds`。最佳行車時間為零時，`travelGapPercent` 為 `null`。未執行精確求解時，`optimum` 與各項差距均為 `null`。

## 多案例批次比較

```sh
node dist/cli.js generate cases/batch.json > /tmp/route-case.json
node dist/cli.js solve /tmp/route-case.json
node dist/cli.js batch cases/batch.json
```

`generation` 設定 `seed`、`stopCount` 和 `vehicleCount`。`generate` 依該種子輸出一份可直接求解的案例。`batch` 依序用種子加一產生 `caseCount` 組案例，並以相同設定重複量測 `repeats` 次。每案列出使用的種子、排入筆數、行車秒數、可計算的最佳值差距與每次量測耗時。各設定的摘要含總排入率、總行車秒數、耗時中位數與採 nearest-rank 的第 95 百分位。先比較排入率，再比較同排入筆數下的行車時間。

`caseCount` 預設 5，範圍 1 至 100。`repeats` 預設 3，範圍 1 至 30。每次批次最多 3,000 次求解。省略 `comparison` 時使用四個近似演算法的預設設定。需取得已證明的差距時，可在符合精確求解規模的案例中加入 `exact`。

## Logistics-Service 串接

Logistics-Service 可用 JSON 交換資料，並以 `shipmentId` 對應託運單。整合端提供包裹重量、結構化配送時間窗、服務時間與有向道路行車時間矩陣，並處理地址轉換與缺漏重量。`preferred_time_slot` 由整合端依業務規則轉成配送時間窗。`scheduled_pickup_at` 屬於預約取件時間。

CLI 只產生試算計畫。正式串接時須由雙方確認適用的託運單、車隊與倉庫資料來源，以及確認和發佈配送計畫的責任歸屬。


### 交換範例與驗證

```sh
node dist/cli.js solve examples/logistics-case.json > /tmp/logistics-plan.json
node dist/cli.js validate examples/logistics-case.json /tmp/logistics-plan.json
```

也可直接檢查隨附的 `examples/logistics-plan.json`。驗證器依原案例獨立核對訂單是否恰好出現一次、託運單對應、車輛載重、各段有向行車時間、時間窗、返倉期限與統計。合法計畫回傳 `{"valid":true,"issues":[]}`，結束碼為 0。違反規則的計畫回傳 `valid: false` 和逐項 `path`、`message`，結束碼為 1。驗證涵蓋計畫的可行性與統計一致性。最佳值證明由 `exact` 提供。

`schemas/` 內的 JSON Schema 採 Draft 2020-12，涵蓋案例、規劃結果、驗證結果與批次選項。使用外部驗證器時，請一起註冊各 schema，讓它可解析跨檔案參照。呼叫 `solve` 須提供 `settings`，呼叫 `benchmark` 須提供 `comparison`。矩陣大小與節點集合是否一致、ID 是否唯一，以及時間區間是否合法，均由 CLI 檢查。

## 未排入診斷與情境試算

```sh
node dist/cli.js diagnose examples/diagnose-case.json
```

`diagnose` 使用同一案例的 `settings` 求解基準與每個情境。各情境都從基準獨立開始，最多 50 組。每組需有唯一的 `name` 與下列其中一種變更。

| `type` | 欄位 |
| --- | --- |
| `add_vehicle` | `vehicle` 提供完整的車輛 ID、容量和班次 |
| `extend_shift` | `vehicleId` 與增加的返倉秒數 `seconds` |
| `widen_window` | `stopId`、`windowStart` 與 `windowEnd`，至少放寬一側 |

輸出包含排入率、相對基準的排入筆數差，以及個別新增排入或改為未排入的停靠點。案例沒有停靠點時，排入率為 `null`。未排入原因標記 `proven_infeasible` 或 `observed_in_run`。情境差異直接呈現該次求解的結果。近似求解未必能證明放寬限制後的最大排入率。

## 配送清單 CSV

```sh
node dist/cli.js solve examples/logistics-case.json > /tmp/route-plan.json
node dist/cli.js csv examples/logistics-case.json /tmp/route-plan.json assigned > /tmp/assigned.csv
node dist/cli.js csv examples/logistics-case.json /tmp/route-plan.json unassigned > /tmp/unassigned.csv
```

匯出前會用原案例驗證計畫。配送清單依車輛與停靠順序列出託運單 ID、抵達、服務開始、離開、單站重量與全車出倉載重。未排入清單含停靠點、託運單 ID、原因代碼與訊息。使用 UTF-8 和 CRLF。可能被試算表解讀為公式的文字欄位會加上前置單引號。

## Logistics-Service 唯讀試算

```sh
node dist/cli.js logistics-draft examples/logistics-snapshot.json > /tmp/logistics-draft.json
node -e 'const d=require("/tmp/logistics-draft.json"); console.log(JSON.stringify(d.case))' > /tmp/logistics-input.json
node -e 'const d=require("/tmp/logistics-draft.json"); console.log(JSON.stringify(d.plan))' > /tmp/logistics-routes.json
node dist/cli.js validate /tmp/logistics-input.json /tmp/logistics-routes.json
```

`shipments` 接受 Logistics-Service 已匯出的 JSON 託運單列，讀取 `id`、`status`、`service_type`。呼叫端為每次試算明確提供 `eligibility.statuses` 和 `eligibility.serviceTypes`，以及 `depot`、`vehicles`、`matrix` 和 `settings`。範例的資格條件僅供合成案例使用。

`planningByShipmentId` 依託運單 ID 提供整數公克重量、相對案例起點的有效配送時間窗及服務秒數。矩陣以配送中心 ID 和託運單 ID 定位，必須包含配送中心。具備可用矩陣節點及完整規劃欄位的合資格訂單才能進入試算。CLI 逐筆回報排除原因，並將矩陣依接納的訂單投影。`preferred_time_slot` 和 `scheduled_pickup_at` 保留其原有業務語意，必須提供明確的規劃時間窗。

輸出包含 `draft: true`、介接排除清單 `rejected`、可獨立重跑的 `case`，以及可由 `validate` 核對的 `plan`。正式介接仍需確定資格、車隊與配送中心來源及發佈流程。此指令讀取本機 JSON 檔或 stdin，無需服務憑證。

## 大型案例效能

```sh
node dist/cli.js batch cases/batch-120.json
```

這組測試包含三個 120 筆訂單的合成案例，每種設定每案量測五次。貪婪插入會保留各車先前算出的最佳候選。路線改變或該候選的訂單已排入時，才重新掃描對應車輛。候選順序及同分決策沿用原有規則。

| 演算法 | 排入筆數 | 行車秒數 | 優化前／後耗時中位數 |
| --- | ---: | ---: | ---: |
| 貪婪 | 346／360 | 44590 | 80.9／7.3 毫秒 |
| 2-opt | 347／360 | 42293 | 166.2／100.0 毫秒 |
| 模擬退火 | 346／360 | 44590 | 103.2／32.6 毫秒 |

表內耗時為同一工作區的單次批次比較，實際耗時依環境而異。

## 計畫差異與鎖定重排

```sh
node dist/cli.js solve examples/logistics-case.json > /tmp/route-plan.json
node dist/cli.js replan examples/logistics-case.json /tmp/route-plan.json examples/route-locks.json > /tmp/route-replan.json
node -e 'console.log(JSON.stringify(require("/tmp/route-replan.json").plan))' > /tmp/route-revised.json
node dist/cli.js diff examples/logistics-case.json /tmp/route-plan.json /tmp/route-revised.json
```

`diff` 先用同一個案例驗證兩份計畫，再依停靠點 ID 回報排入狀態、車輛、停靠位置、抵達時間、服務開始和離開時間的變更。已有排程的訂單提供抵達秒數差，全案另報告配送筆數、未排入筆數、車輛使用數、行車及等待秒數差。兩份方案的求解耗時不參與比較。

`replan` 使用同一個案例與一份有效的參考計畫。鎖定檔的 `locks` 各列指定 `vehicleId` 和 `stopIds`。預設只鎖車。`preserveOrder: true` 另外依照 `stopIds` 鎖定相對順序，其他訂單仍可插入其間。所有鎖定的停靠點都必須由參考計畫證明已按指定方式安排。車輛互相衝突、反轉既有順序或鎖定未排入的訂單會回報對應欄位與 ID。鎖定不會凍結抵達時間。

輸出包含實際套用的 `locks` 及完整的 `plan`。近似求解可使用參考計畫作為保底，精確求解則在鎖定條件下證明最佳值。重新規劃可能需要保留未鎖定的中途停靠點，例如直接行車比經過該點更慢的非度量矩陣。

## 多筆移出重排

2-opt、模擬退火與禁忌搜尋可使用選填設定：

```json
{ "multiRepair": { "iterations": 120, "removeCount": 5, "seed": 42 } }
```

重排在主搜尋與單筆重排之後執行。每輪用固定種子抽樣移出多筆未鎖定訂單，再從剩餘可行路線重新貪婪插入，包含原本未排入的訂單。只有配送筆數增加或同樣筆數行車時間縮短時才保留方案。若移出後的路線因有向矩陣而失效，該輪會跳過並計入預算。`multiRepair.iterations` 為 0 至 1,000，`removeCount` 為 2 至 30，`seed` 為 32 位元無號整數。結果中的 `solver.multiRepairResult` 列出嘗試次數、可重建次數、改善次數及多排入筆數。

`benchmark cases/large.json` 中，2-opt 搭配多筆重排將排入筆數從 23 提升到 24，總行車時間為 8,885 秒。`batch cases/batch.json` 用相同案例和種子比較加入前後的結果，並分別量測耗時。

## 自動驗收

GitHub Actions 會在 PR 更新及 `main` 更新時，以 Node.js 22 安裝鎖定依賴並執行 `npm test`。測試包含 Draft 2020-12 Schema 驗證。工作流程也會直接執行 CLI 的求解、驗證、CSV 匯出、比較、鎖定重排及唯讀試算指令。

## 跨版本重排與餘裕報告

```sh
node dist/cli.js solve cases/small.json > /tmp/route-reference.json
node dist/cli.js revise cases/small.json examples/revision-next.json /tmp/route-reference.json examples/revision-locks.json > /tmp/route-revision.json
node -e 'console.log(JSON.stringify(require("/tmp/route-revision.json").plan))' > /tmp/route-revised-plan.json
node dist/cli.js validate examples/revision-next.json /tmp/route-revised-plan.json
node dist/cli.js slack examples/revision-next.json /tmp/route-revised-plan.json
```

`revise` 用舊案例驗證參考計畫，並以新案例的求解設定重新規劃。兩份案例須使用相同配送中心 ID 和相對時間起點，才能比較抵達秒數差。若有 `shipmentId`，以託運單 ID 對應兩個版本，停靠點 ID 可以更名。兩版皆未提供託運單 ID 時才以停靠點 ID 對應。可用 `{"locks":[]}` 處理沒有已確認承諾的異動。

工具先嘗試保留所有仍適用的鎖定。若無法同時維持，按鎖定檔中的順序優先保留有可行計畫的承諾。小型案例可用精確求解判定衝突，大型案例會另外嘗試有限次的換序與插入。輸出的 `commitments` 逐筆列出是否保留，以及釋放原因：

| 原因 | 意義 |
| --- | --- |
| `stop_removed` | 新案例已移除此訂單 |
| `shipment_changed` | 同一停靠點 ID 已對應另一筆託運單，或其中一版缺少託運單 ID |
| `vehicle_removed` | 鎖定的車輛已離開車隊 |
| `lock_conflict` | 容量限制或窮舉證明該承諾與已優先保留的鎖定無法同時成立 |
| `feasibility_unconfirmed` | 有限搜尋未能建立可行計畫，仍可能有解 |

`locks` 列出實際保留的鎖定。`diff` 報告兩案的新增、移除、停靠點改名及排程變動，並搭配 `vehicles` 顯示車隊異動。`plan` 是可單獨驗證的新版試算計畫。已釋放承諾會以一般訂單條件參與試算。

`slack` 先驗證輸入計畫，再列出每台使用車輛還可延幾秒出發、按現在的時刻表返倉後還剩幾秒，以及每站兩種餘裕。**時間窗餘裕**是排定服務開始至本站關窗的時間差。**下游餘裕**是在停靠順序固定、可吸收後續等待時間的條件下，此站服務最多可延後多久，仍能滿足後續時間窗及返倉期限。各站餘裕是單點估算，不能累加。未使用車輛的出車與返倉餘裕回傳 `null`。

## 出車前檢查與延誤模擬

```sh
node dist/cli.js preflight examples/logistics-case.json examples/logistics-plan.json examples/route-locks.json
node dist/cli.js simulate-delays examples/logistics-case.json examples/logistics-plan.json examples/dispatch-delays.json
```

`preflight` 核對計畫可行性，並依選填的鎖定檔逐筆檢查未排入的鎖定訂單、換車和相對順序違反。完整報告也會列出一般未排入訂單、出車或返倉餘裕為零的車輛，以及下游餘裕為零的停靠點。可從 `revise` 或 `replan` 的結果擷取 `locks` 欄位，使用符合目前案例的鎖定檔。

| 狀態 | 意義 | 結束碼 |
| --- | --- | --- |
| `clear` | 計畫可行，已提供的鎖定均符合，且無上述複核事項 | 0 |
| `review` | 計畫與鎖定檢查通過，有未排入或零餘裕事項需要複核 | 0 |
| `blocked` | 計畫不可行，或違反已提供的鎖定 | 1 |

如果計畫無法通過可行性檢查，鎖定比對及餘裕計算沒有可靠依據，報告回傳 `locks.checked: false` 與 `review: null`。無法讀取檔案、JSON 格式錯誤、案例無效或鎖定檔本身無效，結束碼為 2。這是 CLI 檢查結果，正式發佈與例外核准由整合端管理。

`simulate-delays` 使用已驗證的計畫。每個有唯一名稱的情境從原計畫獨立開始，保留原車輛、停靠順序、行車時間和計畫服務開始時間。延誤會先吸收可用的計畫等待，再傳到後續停靠點。每檔可提供 1 至 50 個情境，每個情境可提供 1 至 100 個事件。秒數使用正整數，同一目標的重複事件會累加。

| 事件 | 欄位 |
| --- | --- |
| `departure_delay` | 使用中的 `vehicleId`、延後出車秒數 `seconds` |
| `service_overrun` | 已排入的 `stopId`、額外服務秒數 `seconds` |

輸出包含受影響車輛的新時刻、相對原計畫的延誤、各站超過關窗的秒數，以及各車超過返倉期限的秒數。正常完成試算時結束碼為 0，逾時情形由 JSON 結果呈現。範例第二個情境的結果為一站逾時 300 秒、一台車晚返倉 120 秒。`schemas/delay-scenarios.schema.json` 可用來驗證情境格式。

## 車輛承運資格

`vehicles[].capabilities` 可宣告車輛具備的能力。停靠點可提供以下一種或兩種限制：

| 欄位 | 規則 |
| --- | --- |
| `eligibleVehicleIds` | 只允許清單中的車輛承運。省略表示不限車輛，空清單表示沒有可派車輛。 |
| `requiredCapabilities` | 車輛須具備清單中的每項能力。省略或提供空清單表示無額外能力要求。 |

兩項限制同時設定時，車輛須同時符合。識別值區分大小寫。停用車輛可留在指定清單中，求解只考慮目前案例中的車輛。沒有符合資格的車輛時，回報 `no_eligible_vehicle`。若整個車隊為空，回報 `no_vehicle`。求解、計畫驗證、出車前檢查、跨版本重排都套用同一規則。跨版本重排會把新資格造成的鎖定衝突列入釋放原因。Logistics-Service 唯讀試算也接受 `planningByShipmentId` 內的這兩項選填欄位。

## 計畫版本與人工核准紀錄

```sh
node dist/cli.js solve examples/eligible-case.json > /tmp/eligible-plan.json
node dist/cli.js record-version examples/eligible-case.json /tmp/eligible-plan.json examples/version-metadata.json > /tmp/plan-version.json
node dist/cli.js record-review /tmp/plan-version.json examples/review-input.json > /tmp/plan-review.json
node dist/cli.js verify-record /tmp/plan-version.json /tmp/plan-review.json
```

`record-version` 保存原始案例、計畫、求解設定與鎖定。建立前會檢查計畫可行性與鎖定。版本資料使用 `createdAt`，可另附 `locks`。第四個檔案參數可提供上一版版本紀錄，新紀錄會存入上一版 ID 和計畫差異。跨版比較使用同一配送中心與相同時間起點。

`record-review` 把呼叫端提供的 `reviewer`、`reviewedAt`、`decision`（`approved` 或 `rejected`）和選填 `note` 綁到確切版本。兩種時間欄位皆使用 UTC 毫秒格式，例如 `2026-12-10T09:00:00.000Z`。原計畫若有未排入訂單或零餘裕，驗證結果仍會顯示 `preflightStatus: "review"`。

版本與核准紀錄皆為含 `id`、`body` 的 JSON 檔。ID 是物件鍵排序後，以 UTF-8 編碼的內容 SHA-256。陣列順序保留。`verify-record` 會重新檢查雜湊與原始計畫，並確認核准紀錄所指版本一致。雜湊用於核對內容一致性。操作人身分、保存、授權與發佈由 Logistics-Service 或其他整合端管理。

## 本機配送工作台

```sh
npm run viewer
```

在瀏覽器前往 `http://127.0.0.1:3000`。預設載入 24 筆合成案例。也可以輸入自己的案例 JSON，再載入 CLI 產生的計畫 JSON 或從案例求解。選擇車輛或時間軸上的服務區段，可查看各站的抵達、等待、服務與餘裕。未排入的訂單另列於下方。

| 比較方式 | 輸入 |
| --- | --- |
| 兩版計畫 | 載入比較版計畫。若配送資料有異動，可先載入比較案例。兩份案例須使用同一配送中心及相對時間起點。 |
| 條件試算 | 載入含 `scenarios` 的 JSON，沿用 `diagnose` 的加車、延長班次或放寬時窗格式與基準案例的求解設定。 |
| 延誤模擬 | 載入 `simulate-delays` 的情境設定，例如 `examples/dispatch-delays.json` 搭配 `examples/logistics-case.json` 和 `examples/logistics-plan.json`。 |

比較模式使用相同的時間刻度，窄螢幕會上下排列。畫面上的差異表會列出換車、換序、抵達變動及增減的訂單，延誤情境則列出逾時停靠點和晚返倉秒數。提供的合成範例已內建三種比較方式。

案例和計畫由瀏覽器讀取並在本機運算。預設伺服器只監聽 `127.0.0.1`，供應畫面、程式與合成範例。可用 `npm run viewer -- 3001` 改用其他埠。

### 在工作台複核與交付

1. 從「交付方案」選擇基準計畫、已載入的比較計畫，或條件試算產生的計畫。
2. 開啟「出車前複核」。如有鎖車或停靠順序承諾，可載入鎖定 JSON。清單會列出鎖定違反、未排入訂單與零餘裕，點選位置可回到時間軸的對應明細。
3. 點「下載交付 ZIP」。壓縮檔含 `assigned.csv`（依車輛與停靠順序排列）、`unassigned.csv` 和 `version.json`（含當前案例、計畫和已載入的鎖定）。解壓後可用 `node dist/cli.js verify-record version.json` 驗證版本。

ZIP 在 localhost 或 HTTPS 上由瀏覽器產生。鎖定違反會暫停交付下載，未排入與零餘裕仍列為待複核。延誤模擬結果供試算，交付方案可選擇基準計畫或實際求解得到的比較計畫。

切到「延誤模擬」後可用「快速試算」，指定晚出車的車輛或服務超時的停靠點，再輸入正整數分鐘。每次快速試算從基準計畫重新計算，並保留已載入的情境選項。多事件情境可繼續使用 JSON 載入。

### 重新開啟交付檔

在「基準計畫」選擇「開啟交付 ZIP 或版本 JSON」，可將交班檔的原始案例、計畫與鎖定一起載入，直接進入出車前複核。在「兩版計畫」使用「開啟比較版交付檔」，可與另一份已驗證的交付檔比較。也支援以 `record-version` 建立的單獨 `version.json`。

工作台在本機核對版本 ID、計畫可行性與鎖定。若選擇 ZIP，還會確認 `assigned.csv` 及 `unassigned.csv` 與版本計畫完全一致。交付檔的壓縮大小與解壓後總大小各以 32 MiB 為限。核對失敗時，工作台保留先前載入的方案。

## 配送實績回顧

```sh
node dist/cli.js actuals examples/actual-version.json examples/delivery-actuals.csv
```

在工作台選擇「實績回顧」並點「載入實績範例」，可以查看兩個合成批次。自己的資料請先開啟交付 ZIP 或 `version.json`，在「交付方案」選取要核對的版本，再匯入實績 CSV。每列 `version_id` 都必須等於所選版本的完整 ID。報告可切換同一版本下的不同 `run_id`。一份 CSV 最多 100 個批次、8 MiB。

CSV 欄位名稱須與下列清單一致，順序可調整。時間欄位使用案例同一時間起點的非負整數秒，未回報的值留白。

```text
version_id,run_id,record_type,vehicle_id,shipment_id,stop_id,sequence,arrival_seconds,service_start_seconds,departure_seconds,return_seconds,stop_count
```

| `record_type` | 填寫方式 |
| --- | --- |
| `stop` | 使用 `shipment_id` 或 `stop_id` 對應訂單，並提供從 1 開始的實際車輛停靠序號 `sequence`。抵達、服務開始和離開至少填一項。 |
| `route` | 用車輛 ID 紀錄出車或返倉，至少提供一項。已確認實際停靠總數時，可填 `stop_count` 供最後一段返倉對帳。停靠點欄位留白。 |

報告分別顯示相對計畫的抵達與返倉差值、超過時間窗與班次期限的秒數、服務耗時差、實際換車及缺少紀錄。未知或原先未排入的訂單會列在未對應清單。無足夠紀錄的比較欄位為 `null`。

路段只有在同一台車的相鄰實績停靠點與計畫相符，且兩端時間完整時才計入。從倉庫出發須確認第一站序號，返倉須以 `stop_count` 確認最後一站。路段耗時是上一站離開至當站抵達的實測間隔，包含途中停留。在兩個以上批次偏慢的同向路段會列入反覆偏慢報告。

### 用實績校正行車與服務時間

```sh
node dist/cli.js calibrate examples/actual-version.json examples/delivery-actuals.csv
```

也可以在工作台的「實績回顧」載入資料，按「試算校正」。CLI 接受選填的第三個 JSON 檔案參數，格式如下：

```json
{ "minSamples": 2, "percentile": 75, "allowDecrease": false }
```

預設至少需要兩個可比樣本，採最近秩百分位（P75），且僅上調時間。`minSamples` 和 `percentile` 可設定為 1 至 100 的整數。路段只使用已對帳的同向路段耗時。服務時間只採用由原計畫車輛承運、服務開始與離開時間完整的紀錄。耗時仍包含實際紀錄中無法細分的停留。

報告逐項列出樣本數、原估計、實績分位值和試算採用的候選值。原估計和候選估計都用來源版本的求解設定和鎖定重算，比較排入率、變動訂單、個別車輛預計返倉和下游零餘裕。候選若與鎖定衝突，或可行性尚未確認，報告會標示原因並省略候選計畫。其他情況會附上候選案例和計畫。工作台可下載同格式的 JSON 試算報告，交由調度人員複核。

## 交付版本歷程

```sh
node dist/cli.js history delivery-v1.zip version-v2.json approval-v2.json
```

也可以在工作台的「交付歷程」一次選取多份事先保存的交付 ZIP、版本 JSON 與核准 JSON。可混合不同來源的檔案，最多 50 份，每份上限 32 MiB，本次讀取總上限 64 MiB（ZIP 以壓縮或解壓後較大者計）。

歷程依建立時間排列，已載入的前版會先於其後續版本顯示。缺少前版、共同前版有多個後續版本，以及核准所指版本未載入的情形都會另外標示。父子版本皆在時，工作台會重算逐站排程差異，並標示與檔案中儲存的差異是否一致。核准與拒絕逐筆顯示，包含審核人、時間和對應版本。時間早於版本建立的審核紀錄會標示。選定歷史版本可直接開啟為工作台基準。

無法驗證的檔案會列在「檔案問題」，有效檔案仍可查看。相同版本或審核 ID 只列一次。CLI 若有檔案無效，仍輸出 JSON 並使用結束碼 1。前版缺漏等歷程問題由報告欄位呈現。內容雜湊用於核對檔案，審核人的身分與正式權限由整合端管理。
