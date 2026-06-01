第一次先
```npm install``` # 安裝所需套件

啟用
```npm start```

資料庫快速重置
```rm -f ./data/rpa.db```
```rm -f ./exports/*.csv 2>/dev/null || true```

記得要去調.env

願望：
把那個按鈕用出來，乾我用很久 但我的腦跟電腦不行了 一個要罷工 一個要沒電

如果可以：
幫我把那個輸入的變成跟原本一樣有彈窗，我來不及用，但只影響美觀而已
還有那個執行紀錄下面的 log，我好像沒有把它搬過去，但問題不大

P.S 執行紀錄如果輸入任務ID 可以查看紀錄之類的 （剛剛沒有錄到
其他操作就跟錄影的一樣
可能還又其他bug 但他現在還能用 有基本功能


🔹 UI 測試輸入範例

1. 腳本管理 (Scripts)
	1.	進到「腳本管理」分頁。
	2.	在「新增腳本」表單輸入：
	•	名稱：Script-A
	•	類型：json
	•	內容：

[
  {"type":"goto","url":"https://example.com"},
  {"type":"waitforselector","selector":"h1"},
  {"type":"extract","rowSelector":"body","fields":[{"name":"title","selector":"h1"}]}
]


	3.	按「新增腳本」 → 確認表格出現 Script-A。
	4.	測試操作欄：
	•	按「執行」 → 彈出結果 JSON。
	•	按「更改」 → 改名成 Script-A1 → reload → 名稱更新。
	•	按「刪除」 → reload → 該列消失。

⸻

2. 任務管理 (Tasks)
	1.	進到「任務管理」分頁。
	2.	在「新增任務」表單輸入：
	•	名稱：Task-1
	•	Script ID：選剛剛建立的 Script-A1 的 id
	•	其他欄位可以留空或用預設
	3.	按「新增任務」 → 確認表格出現 Task-1。
	4.	測試操作欄：
	•	「執行」 → 彈出結果 JSON。
	•	「更改」 → 改名 Task-1A → reload → 名稱更新。
	•	「暫停」 → 該列 enabled 變 0，再按一次 → 恢復。
	•	「刪除」 → reload → 該列消失。

⸻

3. 網站監控 (Monitors)
	1.	進到「網站監控」分頁。
	2.	在「新增監控」表單輸入：
	•	名稱：Monitor-TaipeiTemp
	•	種類：json
	•	URL：
https://api.open-meteo.com/v1/forecast?latitude=25.05&longitude=121.53&current_weather=true

	•	json_path：current_weather.temperature
	•	Compare Mode：number

	3.	按「新增監控」 → 確認表格出現 Monitor-TaipeiTemp。
	4.	測試操作欄：
	•	「執行」 → 彈出結果 JSON（fingerprint 類似 num:28.3）。
	•	「更改」 → 改名 Monitor-Temp → reload → 名稱更新。
	•	「刪除」 → reload → 該列消失。

⸻

4. 憑證管理 (Credentials)
	1.	進到「憑證管理」分頁。
	2.	在「新增憑證」表單輸入：
	•	名稱：Cred-1
	•	Username：user1
	•	Password：pass1
	3.	按「新增憑證」 → 確認表格出現 Cred-1。
	4.	測試操作欄：
	•	「更改」 → 改名 Cred-1A，或更新帳密 → reload → 名稱或帳密更新。
	•	「刪除」 → reload → 該列消失。



// 終端機測試（只看後端
新增腳本
curl -s -X POST http://localhost:3230/api/scripts \
  -H "Content-Type: application/json" \
  -d '{"name":"offline-h1","type":"json","content":"[{\"type\":\"goto\",\"url\":\"data:text/html,%3Ch1%3EHello%20RPA%3C/h1%3E\"},{\"type\":\"waitForSelector\",\"selector\":\"h1\"},{\"type\":\"extract\",\"rowSelector\":\"body\",\"fields\":[{\"name\":\"title\",\"selector\":\"h1\"}]}]"}'

新增任務
curl -s -X POST http://localhost:3230/api/tasks \
  -H "Content-Type: application/json" \
  -d '{"name":"offline-with-mail","script_id":1,"enabled":0,"cron_expr":null,"notify_on_success":1,"notify_on_error":1}'

執行任務
curl -s -X POST http://localhost:3230/api/tasks/1/run

寄信測試 (這個我註解掉了)
curl -s -X POST http://localhost:3230/api/notifications/test