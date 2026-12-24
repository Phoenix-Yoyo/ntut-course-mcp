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

async function run() {
    const transport = new StdioClientTransport({
        command: "node",
        args: ["./dist/index.js"]
    });
    const client = new Client(
        { name: "test-client", version: "1.0.0" },
        { capabilities: {} }
    );

    try {
        await client.connect(transport);
        console.log("✅ MCP Server connected successfully!");

        console.log("\n1️⃣ Listing tools...");
        const tools = await client.listTools();
        console.log(`Found ${tools.tools.length} tools:`, tools.tools.map((t) => t.name).join(", "));
        assert.equal(tools.tools.length, 21, `Expected 21 tools, got ${tools.tools.length}`);

        console.log("\n2️⃣ Testing search_courses (Searching for '人工智慧' in 112/1)...");
        const result = await client.callTool({
            name: "search_courses",
            arguments: { year: "112", sem: "1", keyword: "人工智慧" }
        });
        const parsed = parseToolSuccess(result, "search_courses");
        assert.ok(Array.isArray(parsed) && parsed.length > 0, "Expected search_courses to return at least 1 course.");
        console.log(`Found ${parsed.length} courses!`);
        console.log(`Preview of first course: ${parsed[0].name.zh} (${parsed[0].code}) - ${parsed[0].credit} credits`);

        console.log("\n3️⃣ Testing validate_schedule...");
        const valResult = await client.callTool({
            name: "validate_schedule",
            arguments: { year: "112", sem: "1", course_codes: [parsed[0].code] }
        });
        const valParsed = parseToolSuccess(valResult, "validate_schedule");
        assert.equal(valParsed.status, "VALID", `Expected VALID schedule, got ${valParsed.status}`);
        assert.equal(valParsed.is_conflict_free, true, "Expected conflict-free schedule.");
        assert.ok(valParsed.totalCredits > 0, "Expected totalCredits > 0.");
        console.log("Validate Result:\n", valResult.content[0].text);

        console.log("\n4️⃣ Testing evaluate_ects_plan...");
        const ectsResult = await client.callTool({
            name: "evaluate_ects_plan",
            arguments: { conversion_rate: 1.5, categories: { "Computer Science": [parsed[0].code] } }
        });
        const ectsParsed = parseToolSuccess(ectsResult, "evaluate_ects_plan");
        assert.ok(ectsParsed.Grand_Total_ECTS > 0, "Expected Grand_Total_ECTS > 0.");
        console.log("ECTS Plan Result:\n", ectsResult.content[0].text);

        console.log("\n5️⃣ Testing search_regulations (NTUT Academic Regulations)...");
        const regResult = await client.callTool({
            name: "search_regulations",
            arguments: { keyword: "學則" }
        });
        const parsedRegs = parseToolSuccess(regResult, "search_regulations");
        assert.ok(parsedRegs.total_matches > 0, "Expected at least 1 regulation matching '學則'.");
        assert.ok(
            Array.isArray(parsedRegs.regulations) && parsedRegs.regulations.length > 0,
            "Expected non-empty regulations array."
        );
        console.log(`Found ${parsedRegs.total_matches} regulations matching '學則'!`);
        console.log(
            `First match: [${parsedRegs.regulations[0].id}] ${parsedRegs.regulations[0].name} (${parsedRegs.regulations[0].unit})`
        );

        console.log("\n🎉 All tests passed successfully!");
    } finally {
        await client.close();
    }
}

run().catch((err) => {
    console.error("Test failed:", err);
    process.exit(1);
});
