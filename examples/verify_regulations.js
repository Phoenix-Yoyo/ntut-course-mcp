// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function parseToolSuccess(res, stepName) {
    const raw = res?.content?.[0]?.text;
    assert.ok(typeof raw === "string", `[${stepName}] Missing text response content.`);
    const parsed = JSON.parse(raw);
    if (res.isError) {
        throw new Error(
            `[${stepName}] Tool returned error (${parsed.error_code || "UNKNOWN"}): ${parsed.message || raw}`
        );
    }
    return parsed;
}

async function verifyRegulations() {
    console.log("==================================================");
    console.log("🏫 NTUT Academic Regulations MCP Verification Suite");
    console.log("==================================================\n");

    const transport = new StdioClientTransport({
        command: "node",
        args: ["./dist/index.js"]
    });

    const client = new Client(
        { name: "regulation-verifier", version: "1.0.0" },
        { capabilities: {} }
    );

    try {
        await client.connect(transport);
        console.log("✅ MCP Server connected successfully!\n");

        // 1. Test get_regulation_categories
        console.log("[測試 1] 列出所有教務處法規分類 (get_regulation_categories)...");
        const catRes = await client.callTool({
            name: "get_regulation_categories",
            arguments: {}
        });
        const catData = parseToolSuccess(catRes, "get_regulation_categories");
        assert.ok(catData.total_categories >= 14, `Expected at least 14 categories, got ${catData.total_categories}`);
        console.log(`✅ 成功取得 ${catData.total_categories} 大分類：`);
        for (const cat of catData.categories) {
            console.log(`   • [${cat.code}] ${cat.name} — 共 ${cat.count} 條法規`);
        }

        // 2. Test search_regulations (關鍵字: 選課)
        console.log("\n[測試 2] 關鍵字搜尋法規 (search_regulations: '選課')...");
        const searchCourseRes = await client.callTool({
            name: "search_regulations",
            arguments: { keyword: "選課" }
        });
        const searchCourseData = parseToolSuccess(searchCourseRes, "search_regulations('選課')");
        assert.ok(searchCourseData.total_matches > 0, "Expected matches for '選課'.");
        console.log(`✅ 找到 ${searchCourseData.total_matches} 筆與「選課」相關法規：`);
        for (const r of searchCourseData.regulations) {
            console.log(`   • [${r.id}] ${r.name} (${r.unit}, 更新: ${r.updated_at})`);
            console.log(`     中文 PDF: ${r.url_zh}`);
            if (r.url_en) console.log(`     英文 PDF: ${r.url_en}`);
        }

        // 3. Test search_regulations (分類代碼過濾: D 學分抵免)
        console.log("\n[測試 3] 分類代碼過濾法規 (search_regulations: category='D')...");
        const searchDRes = await client.callTool({
            name: "search_regulations",
            arguments: { category: "D" }
        });
        const searchDData = parseToolSuccess(searchDRes, "search_regulations(category='D')");
        assert.ok(searchDData.total_matches > 0, "Expected matches for category 'D'.");
        console.log(`✅ 分類 D (學分抵免/免修) 共有 ${searchDData.total_matches} 筆法規：`);
        for (const r of searchDData.regulations) {
            console.log(`   • [${r.id}] ${r.name} (${r.unit})`);
        }

        // 4. Test get_regulation_details (以代號 A1 查詢學則)
        console.log("\n[測試 4] 透過法規編號查詢詳情 (get_regulation_details: id_or_name='A1')...");
        const a1Res = await client.callTool({
            name: "get_regulation_details",
            arguments: { id_or_name: "A1" }
        });
        const a1Data = parseToolSuccess(a1Res, "get_regulation_details('A1')");
        assert.equal(a1Data.id, "A1");
        assert.equal(a1Data.category_code, "A");
        console.log(`✅ 法規詳情取得成功：`);
        console.log(`   編號：${a1Data.id}`);
        console.log(`   名稱：${a1Data.name}`);
        console.log(`   類別：${a1Data.category}`);
        console.log(`   承辦單位：${a1Data.unit}`);
        console.log(`   修正日期：${a1Data.updated_at}`);
        console.log(`   中文載點：${a1Data.url_zh}`);
        console.log(`   英文載點：${a1Data.url_en || "無"}`);
        console.log(`   資料來源：${a1Data.source_url}`);

        // 5. Test get_regulation_details (以名稱模糊查詢)
        console.log("\n[測試 5] 透過名稱查詢詳情 (get_regulation_details: id_or_name='學士班學生就學期間服役彈性修業措施')...");
        const militaryRes = await client.callTool({
            name: "get_regulation_details",
            arguments: { id_or_name: "服役彈性修業" }
        });
        const militaryData = parseToolSuccess(militaryRes, "get_regulation_details('服役彈性修業')");
        assert.equal(militaryData.id, "N6");
        console.log(`✅ 成功以名稱模糊比對法規：`);
        console.log(`   [${militaryData.id}] ${militaryData.name} (${militaryData.unit})`);
        console.log(`   下載網址：${militaryData.url_zh}`);

        // 6. Test Error Handling (不存在的法規)
        console.log("\n[測試 6] 查無法規時的防呆與結構化錯誤處理 (id_or_name='NON_EXISTENT_999')...");
        const notFoundRes = await client.callTool({
            name: "get_regulation_details",
            arguments: { id_or_name: "NON_EXISTENT_999" }
        });
        console.log(`   isError 標記: ${notFoundRes.isError}`);
        const errData = JSON.parse(notFoundRes.content[0].text);
        assert.equal(notFoundRes.isError, true, "Expected isError to be true for non-existent regulation.");
        assert.equal(errData.error_code, "REGULATION_NOT_FOUND");
        console.log(`   錯誤代碼: ${errData.error_code}`);
        console.log(`   錯誤訊息: ${errData.message}`);
        console.log(`   引導建議: ${errData.suggestion}`);

        // 7. Test get_data_freshness
        console.log("\n[測試 7] 資料新鮮度診斷 (get_data_freshness)...");
        const freshRes = await client.callTool({
            name: "get_data_freshness",
            arguments: {}
        });
        const freshData = parseToolSuccess(freshRes, "get_data_freshness");
        console.log(`✅ 法規快取狀態：`, freshData.regulations);

        console.log("\n==================================================");
        console.log("🎉 全部教務處法規測試皆已通過，MCP 整合運作完美！");
        console.log("==================================================");
    } finally {
        await client.close();
    }
}

verifyRegulations().catch((err) => {
    console.error("❌ 測試發生異常：", err);
    process.exit(1);
});
