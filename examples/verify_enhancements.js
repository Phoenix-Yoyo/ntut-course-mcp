// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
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

async function verifyAll() {
    console.log("=== VERIFYING NTUT COURSE MCP ENHANCEMENTS ===\n");

    const tempExportDir = fs.mkdtempSync(path.join(os.tmpdir(), "ntut-mcp-export-test-"));
    const transport = new StdioClientTransport({
        command: "node",
        args: ["./dist/index.js"],
        env: { ...process.env, NTUT_COURSE_EXPORT_DIR: tempExportDir }
    });
    const client = new Client(
        { name: "enhancement-verifier", version: "1.0.0" },
        { capabilities: {} }
    );

    try {
        await client.connect(transport);
        console.log("✅ MCP Server connected successfully!");

        // 1. Verify check_graduation_requirements with overflow and deduplication
        console.log("\n[TEST 1] Testing Advanced Graduation Audit (Overflow, Retake Deduplication, Capping)...");
        const gradRes = await client.callTool({
            name: "check_graduation_requirements",
            arguments: {
                rules: {
                    total_credits: 9,
                    allow_elective_overflow: true,
                    categories: [
                        {
                            id: "core",
                            name: "院系核心必修",
                            min_credits: 3,
                            codes: ["2B05003"], // 人工智慧 3.0 cr
                            overflow_to: "free_electives"
                        },
                        {
                            id: "major_electives",
                            name: "專業選修",
                            min_credits: 3,
                            codes: ["2B05006", "3604056"], // 智慧機器人 3.0 cr, 人工智慧 3.0 cr
                            overflow_to: "free_electives"
                        },
                        {
                            id: "free_electives",
                            name: "自由選修",
                            min_credits: 3,
                            allow_any_course: true
                        }
                    ],
                    non_credit_requirements: [
                        { name: "英語能力檢定門檻", required: true },
                        { name: "服務學習 (二學期)", required: false }
                    ]
                },
                taken_courses: [
                    "2B05003", // 人工智慧 3.0 cr -> fits core
                    "2B05006", // 智慧機器人 3.0 cr -> fits major_electives
                    "3604056", // 人工智慧 (重複修習同名/超修) -> test deduplication or overflow
                    "2B05003"  // 重複修同一課號 -> must be deduplicated
                ]
            }
        });

        const gradReport = parseToolSuccess(gradRes, "check_graduation_requirements");
        assert.ok(Array.isArray(gradReport.categories), "Expected gradReport.categories to be an array.");
        assert.equal(gradReport.categories.length, 3, "Expected 3 categories in graduation report.");
        assert.equal(gradReport.duplicated_courses_excluded.length, 2, "Expected 2 duplicated courses excluded.");
        console.log("Graduation Eligibility:", gradReport.is_graduating_eligible ? "PASSED" : "FAILED");
        console.log("Total Credits Earned / Required:", `${gradReport.total_credits_achieved} / ${gradReport.total_credits_required}`);
        console.log("Categories Status:");
        for (const cat of gradReport.categories) {
            console.log(`  - ${cat.name}: ${cat.status} (${cat.achieved_credits}/${cat.required_credits} cr) [In: +${cat.overflow_credits_in}, Out: -${cat.overflow_credits_out}]`);
        }
        console.log("Duplicated courses excluded count:", gradReport.duplicated_courses_excluded.length);
        for (const d of gradReport.duplicated_courses_excluded) {
            console.log(`  - Excluded: ${d.name} (${d.code}) -> Reason: ${d.reason}`);
        }
        if (gradReport.audit_notes.length > 0) {
            console.log("Audit Notes:", gradReport.audit_notes);
        }

        // 2. Verify check_prerequisites logic and elimination of false positives
        console.log("\n[TEST 2] Testing Syntactic Prerequisite Parser & Elimination of False Positives...");
        const prereqRes = await client.callTool({
            name: "check_prerequisites",
            arguments: {
                year: "112",
                sem: "1",
                course_codes: ["3604056", "2B05003"],
                taken_courses: ["計算機概論", "資料結構"],
                student_profile: {
                    department: "資訊工程系",
                    grade: "大三"
                }
            }
        });
        const prereqReport = parseToolSuccess(prereqRes, "check_prerequisites");
        assert.equal(prereqReport.audited_count, 2, "Expected 2 audited courses.");
        assert.ok(Array.isArray(prereqReport.courses), "Expected prereqReport.courses to be an array.");
        console.log(`Audited courses: ${prereqReport.audited_count}, Total risk courses: ${prereqReport.total_risk_courses}`);
        console.log(`Overall status: ${prereqReport.overall_status}`);
        for (const c of prereqReport.courses) {
            console.log(`  - Course: ${c.course_name} (${c.course_code}) | Risk: ${c.risk_level} | Restrictions: ${c.has_restrictions}`);
        }

        // 3. Verify Structured Error Handling for non-existent semester
        console.log("\n[TEST 3] Testing Discriminated Error Handling for Non-Existent Semester (999/1)...");
        const errRes = await client.callTool({
            name: "search_courses",
            arguments: { year: "999", sem: "1", keyword: "測試" }
        });
        console.log("isError flag:", errRes.isError);
        const errObj = JSON.parse(errRes.content[0].text);
        assert.equal(errRes.isError, true, "Expected isError to be true for non-existent semester.");
        assert.equal(errObj.error_code, "SEMESTER_NOT_FOUND", `Expected SEMESTER_NOT_FOUND, got ${errObj.error_code}`);
        console.log("Structured Error Code:", errObj.error_code);
        console.log("Error Message:", errObj.message);
        console.log("Helpful Suggestion:", errObj.suggestion);

        // 4. Verify Unknown Tool Error
        console.log("\n[TEST 4] Testing Unknown Tool Error Handling...");
        const unknownRes = await client.callTool({
            name: "non_existent_tool_xyz",
            arguments: {}
        });
        console.log("isError flag:", unknownRes.isError);
        const unknownErr = JSON.parse(unknownRes.content[0].text);
        assert.equal(unknownRes.isError, true, "Expected isError to be true for unknown tool.");
        assert.equal(unknownErr.error_code, "TOOL_NOT_FOUND", `Expected TOOL_NOT_FOUND, got ${unknownErr.error_code}`);
        console.log("Error Code:", unknownErr.error_code);
        console.log("Suggestion:", unknownErr.suggestion);

        // 5. Verify NTUT Academic Affairs Regulations Tools
        console.log("\n[TEST 5] Testing NTUT Academic Affairs Regulations Tools (教務處法規一覽表)...");

        // 5a. get_regulation_categories
        console.log("  - Testing get_regulation_categories...");
        const catRes = await client.callTool({
            name: "get_regulation_categories",
            arguments: {}
        });
        const catData = parseToolSuccess(catRes, "get_regulation_categories");
        console.log(`    Categories count: ${catData.total_categories}`);
        console.log(`    Sample categories: ${catData.categories.slice(0, 3).map((c) => `[${c.code}] ${c.name} (${c.count}條)`).join(", ")}`);
        if (catData.total_categories < 14) {
            throw new Error(`Expected at least 14 categories, got ${catData.total_categories}`);
        }

        // 5b. search_regulations
        console.log("  - Testing search_regulations with keyword '選課'...");
        const searchRes = await client.callTool({
            name: "search_regulations",
            arguments: { keyword: "選課" }
        });
        const searchData = parseToolSuccess(searchRes, "search_regulations");
        console.log(`    Matches found: ${searchData.total_matches}`);
        if (searchData.total_matches > 0) {
            const first = searchData.regulations[0];
            console.log(`    First result: [${first.id}] ${first.name} (${first.unit}) -> ${first.url_zh}`);
        }
        if (searchData.total_matches === 0) {
            throw new Error("Expected search_regulations to return results for '選課'");
        }

        // 5c. get_regulation_details (Success: A1)
        console.log("  - Testing get_regulation_details for 'A1' (學則)...");
        const detailRes = await client.callTool({
            name: "get_regulation_details",
            arguments: { id_or_name: "A1" }
        });
        const detailData = parseToolSuccess(detailRes, "get_regulation_details");
        console.log(`    Regulation: [${detailData.id}] ${detailData.name}`);
        console.log(`    Unit: ${detailData.unit}, Updated: ${detailData.updated_at}`);
        console.log(`    Chinese PDF: ${detailData.url_zh}`);
        console.log(`    English PDF: ${detailData.url_en}`);
        if (!detailData.url_zh || !detailData.name.includes("學則")) {
            throw new Error(`Unexpected details for A1: ${JSON.stringify(detailData)}`);
        }

        // 5d. get_regulation_details (Error handling: non-existent regulation)
        console.log("  - Testing get_regulation_details error handling for invalid ID...");
        const notFoundRes = await client.callTool({
            name: "get_regulation_details",
            arguments: { id_or_name: "Z999" }
        });
        console.log("    isError flag:", notFoundRes.isError);
        const notFoundErr = JSON.parse(notFoundRes.content[0].text);
        assert.equal(notFoundRes.isError, true, "Expected isError to be true for invalid regulation ID.");
        assert.equal(notFoundErr.error_code, "REGULATION_NOT_FOUND", `Expected REGULATION_NOT_FOUND, got ${notFoundErr.error_code}`);
        console.log("    Error Code:", notFoundErr.error_code);
        console.log("    Message:", notFoundErr.message);

        // 6. Verify export_markdown_appendix path hardening
        console.log("\n[TEST 6] Testing export_markdown_appendix Security Restrictions...");
        const samplePlan = {
            Grand_Total_ECTS: 4.5,
            "Computer Science": {
                total_tw_credits: 3,
                total_ects: 4.5,
                courses: [{ code: "2B05003", name: "人工智慧", tw_credits: 3, ects: 4.5, sem: "112/1" }]
            }
        };

        for (const badPath of ["../escape.md", path.join(os.tmpdir(), "outside-report.md"), "report.txt"]) {
            const badRes = await client.callTool({
                name: "export_markdown_appendix",
                arguments: { file_path: badPath, ects_plan_result: samplePlan }
            });
            assert.equal(badRes.isError, true, `Expected export to reject path: ${badPath}`);
            const badErr = JSON.parse(badRes.content[0].text);
            assert.equal(badErr.error_code, "INVALID_PARAMETER", `Expected INVALID_PARAMETER for ${badPath}, got ${badErr.error_code}`);
        }

        const okRes = await client.callTool({
            name: "export_markdown_appendix",
            arguments: { file_path: "appendix_test.md", ects_plan_result: samplePlan }
        });
        const okData = parseToolSuccess(okRes, "export_markdown_appendix");
        assert.equal(okData.status, "SUCCESS");
        assert.ok(fs.existsSync(okData.destination), "Expected exported markdown file to exist.");
        const originalContent = fs.readFileSync(okData.destination, "utf8");
        assert.ok(originalContent.includes("ECTS Study Plan Appendix"));

        const overwriteRes = await client.callTool({
            name: "export_markdown_appendix",
            arguments: { file_path: "appendix_test.md", ects_plan_result: { Grand_Total_ECTS: 999 } }
        });
        assert.equal(overwriteRes.isError, true, "Expected overwrite to be rejected.");
        const overwriteErr = JSON.parse(overwriteRes.content[0].text);
        assert.equal(overwriteErr.error_code, "INVALID_PARAMETER");
        assert.equal(fs.readFileSync(okData.destination, "utf8"), originalContent, "Existing file must not be modified.");
        console.log("  - Export restrictions verified (traversal, outside path, extension, no-overwrite).");

        console.log("\n==============================================");
        console.log("🎉 ALL ENHANCEMENT VERIFICATIONS COMPLETED SUCCESSFULLY!");
    } finally {
        await client.close();
        fs.rmSync(tempExportDir, { recursive: true, force: true });
    }
}

verifyAll().catch((err) => {
    console.error("Verification error:", err);
    process.exit(1);
});
