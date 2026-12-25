// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { writeSafeMarkdownExport } from "../utils/exportPath.js";
import { ToolDefinition } from "../types/index.js";
import { defaultCourseService } from "../services/courseService.js";
import { ValidationError } from "../types/errors.js";
import { DATA_SOURCE_NOTICE } from "../utils/response.js";
import { findMatchingCourses, toCleanString } from "../utils/courseHelpers.js";

export const internationalTools: ToolDefinition[] = [
    {
        name: "convert_grade_scale",
        description: "Convert Taiwan percentage grades (0-100) to GPA 4.3, GPA 4.0, and European ECTS letter grades (A-F).",
        inputSchema: {
            type: "object",
            properties: {
                score: { type: "number", description: "Numerical percentage score (0-100)" }
            },
            required: ["score"]
        },
        handler: async (args: any) => {
            const { score } = args;
            if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 100) {
                throw new ValidationError("score", "成績必須為介於 0 到 100 之間的有效數值。");
            }

            let gpa43 = 0,
                gpa40 = 0,
                ects = "F";

            if (score >= 90) {
                gpa43 = 4.3;
                gpa40 = 4.0;
                ects = "A";
            } else if (score >= 85) {
                gpa43 = 4.0;
                gpa40 = 4.0;
                ects = "A";
            } else if (score >= 80) {
                gpa43 = 3.7;
                gpa40 = 3.7;
                ects = "B";
            } else if (score >= 77) {
                gpa43 = 3.3;
                gpa40 = 3.3;
                ects = "C";
            } else if (score >= 73) {
                gpa43 = 3.0;
                gpa40 = 3.0;
                ects = "C";
            } else if (score >= 70) {
                gpa43 = 2.7;
                gpa40 = 2.7;
                ects = "D";
            } else if (score >= 67) {
                gpa43 = 2.3;
                gpa40 = 2.3;
                ects = "D";
            } else if (score >= 63) {
                gpa43 = 2.0;
                gpa40 = 2.0;
                ects = "E";
            } else if (score >= 60) {
                gpa43 = 1.7;
                gpa40 = 1.7;
                ects = "E";
            }

            return {
                score,
                gpa_4_3: gpa43,
                gpa_4_0: gpa40,
                ects_grade: ects,
                scale_info: "NTUT Official Grading Scale Conversion (Passing threshold: 60 for undergraduate, 70 for graduate)"
            };
        }
    },
    {
        name: "evaluate_ects_plan",
        description: "Audit ECTS study plan for overseas master's application, converting NTUT credits by custom ratio into European credits by domain.",
        inputSchema: {
            type: "object",
            properties: {
                conversion_rate: {
                    type: "number",
                    description: "Conversion ratio from TW credit to ECTS (e.g. 1.5, meaning 1 TW credit = 1.5 ECTS)"
                },
                categories: {
                    type: "object",
                    description: "Object mapping domain category names to arrays of course codes (7-char code like '3002011' or 6-digit section id like '319712'). For multi-semester courses sharing the same 7-char code, pass each semester's 6-digit section id so both semesters are counted."
                }
            },
            required: ["conversion_rate", "categories"]
        },
        handler: async (args: any) => {
            const { conversion_rate, categories } = args;
            if (
                typeof conversion_rate !== "number" ||
                !Number.isFinite(conversion_rate) ||
                conversion_rate <= 0 ||
                !categories ||
                typeof categories !== "object" ||
                Array.isArray(categories)
            ) {
                throw new ValidationError("conversion_rate/categories", "請提供大於 0 的有效 conversion_rate 數值與 categories 分類物件。");
            }

            const RESERVED_CATEGORY_KEYS = new Set([
                "Grand_Total_ECTS",
                "warnings",
                "duplicated_courses_excluded",
                "__proto__",
                "constructor",
                "prototype",
                "toString",
                "valueOf"
            ]);
            for (const cat of Object.keys(categories)) {
                if (RESERVED_CATEGORY_KEYS.has(cat)) {
                    throw new ValidationError(
                        "categories",
                        `分類名稱 '${cat}' 為回傳報表保留欄位或非法物件鍵，請改用其他分類名稱以避免覆寫。`
                    );
                }
                if (!Array.isArray(categories[cat])) {
                    throw new ValidationError(
                        "categories",
                        `分類「${cat}」的課程清單必須為課號陣列。`
                    );
                }
            }

            const allCourses = await defaultCourseService.getAllCourses();
            const results: Record<string, any> = {};
            let grandTotalECTS = 0;

            interface SeenEntry {
                category: string;
                input: string;
                matchedBy: "id" | "code";
                id?: string;
                code: string;
                sem?: string;
                name: string;
            }
            const seenBySemId = new Map<string, SeenEntry>();
            const seenByCode = new Map<string, SeenEntry[]>();
            const seenByName = new Map<string, { category: string; input: string; code: string; name: string }>();
            const warnings: string[] = [];
            const duplicatedExcluded: Array<Record<string, any>> = [];

            const pushDuplicate = (
                catCourses: any[],
                cat: string,
                rawInput: string,
                course: any,
                existing: SeenEntry,
                reason: string
            ) => {
                const courseName =
                    toCleanString(course.name?.zh) ||
                    toCleanString(course.name?.en) ||
                    toCleanString(course.code) ||
                    rawInput;
                catCourses.push({
                    input: rawInput,
                    id: course.id,
                    code: course.code,
                    name: courseName,
                    tw_credits: 0,
                    ects: 0,
                    sem: course._yearSem,
                    status: "DUPLICATE_EXCLUDED",
                    duplicate_of: {
                        category: existing.category,
                        input: existing.input,
                        code: existing.code,
                        id: existing.id,
                        sem: existing.sem
                    },
                    reason
                });
                duplicatedExcluded.push({
                    input: rawInput,
                    id: course.id,
                    code: course.code,
                    name: courseName,
                    category: cat,
                    duplicate_of_category: existing.category,
                    duplicate_of_input: existing.input,
                    duplicate_of_sem: existing.sem,
                    reason
                });
                warnings.push(reason);
            };

            for (const cat of Object.keys(categories)) {
                const codes = categories[cat];
                if (!Array.isArray(codes)) continue;

                let catTW = 0;
                const catCourses: any[] = [];

                for (const rawCode of codes) {
                    const code = toCleanString(rawCode);
                    if (!code) continue;
                    const course = findMatchingCourses(allCourses, code)[0];
                    if (course) {
                        const courseName =
                            toCleanString(course.name?.zh) ||
                            toCleanString(course.name?.en) ||
                            toCleanString(course.code) ||
                            code;
                        const rawInputUpper = String(code).trim().toUpperCase();
                        const idKey = course.id ? course.id.trim().toUpperCase() : "";
                        const codeKey = course.code ? course.code.trim().toUpperCase() : "";
                        const semKey = (course._yearSem || "").trim();
                        const matchedBy: "id" | "code" = idKey && idKey === rawInputUpper ? "id" : "code";
                        const semIdKey = idKey ? `${semKey}:${idKey}` : "";

                        const exactOffering = semIdKey ? seenBySemId.get(semIdKey) : undefined;
                        const prevCodeEntries = codeKey ? seenByCode.get(codeKey) || [] : [];

                        // Case 1: Exact same (semester, 6-digit id) offering (both passed by 6-digit id)
                        if (exactOffering && matchedBy === "id" && exactOffering.matchedBy === "id") {
                            const reason = `課程「${courseName}」（6 碼課號: ${course.id}${course._yearSem ? `，${course._yearSem}` : ""}）與分類「${exactOffering.category}」已計入之相同開課重複，已排除不重複計入 ECTS。`;
                            pushDuplicate(catCourses, cat, code, course, exactOffering, reason);
                            continue;
                        }

                        // Case 2: Same bare 7-char code passed twice (ambiguous: retake vs multi-semester)
                        const prevBareCode = prevCodeEntries.find((e) => e.matchedBy === "code");
                        if (matchedBy === "code" && prevBareCode) {
                            const reason = `7 碼科目代碼 '${course.code}'（${courseName}）重複傳入（前次位於分類「${prevBareCode.category}」），系統無法分辨為重修／誤填或上下學期共用代碼之不同修課，目前暫排除不重複計入 ECTS；若為不同學期各修一次（皆須計入），請改傳各學期的 6 碼開課課號 (id)。`;
                            pushDuplicate(catCourses, cat, code, course, prevBareCode, reason);
                            continue;
                        }

                        // Case 3: Mixed 6-digit id and bare 7-char code for the same subject
                        if (
                            (matchedBy === "code" && prevCodeEntries.length > 0) ||
                            (matchedBy === "id" && prevBareCode)
                        ) {
                            const existing = matchedBy === "code" ? prevCodeEntries[0] : prevBareCode!;
                            const reason = `課程「${courseName}」（輸入: ${code}，code: ${course.code}${course.id ? `, id: ${course.id}` : ""}）與分類「${existing.category}」已計入之項目（輸入: ${existing.input}）為相同科目代碼（混用 6 碼課號與 7 碼代碼），已暫排除避免重複計入；若為不同學期各修一次，請兩筆皆改傳各自學期的 6 碼開課課號 (id)。`;
                            pushDuplicate(catCourses, cat, code, course, existing, reason);
                            continue;
                        }

                        // Case 4: Both passed as DIFFERENT (semester, 6-digit id) sharing the same 7-char code -> COUNT BOTH + warn
                        if (matchedBy === "id" && prevCodeEntries.length > 0) {
                            for (const prev of prevCodeEntries) {
                                if (prev.sem !== course._yearSem) {
                                    warnings.push(
                                        `跨學期同代碼提醒：分類「${cat}」的「${courseName}」（6 碼課號: ${course.id}，${course._yearSem || "未知學期"}）與分類「${prev.category}」已計入的「${prev.name}」（6 碼課號: ${prev.id}，${prev.sem || "未知學期"}）共用 7 碼科目代碼 ${course.code} 但屬於不同學期開課，目前兩筆皆計入 ECTS；若為重修（不應重複採計學分），請自行移除其中一筆。`
                                    );
                                } else {
                                    warnings.push(
                                        `同學期同代碼提醒：分類「${cat}」的「${courseName}」（6 碼課號: ${course.id}，${course._yearSem || "未知學期"}）與分類「${prev.category}」已計入的「${prev.name}」（6 碼課號: ${prev.id}，${prev.sem || "未知學期"}）為同學期相同科目代碼的不同班別，目前兩筆皆計入 ECTS，請確認是否誤填同課不同班。`
                                    );
                                }
                            }
                        }

                        const entry: SeenEntry = {
                            category: cat,
                            input: code,
                            matchedBy,
                            code: course.code,
                            id: course.id,
                            sem: course._yearSem,
                            name: courseName
                        };
                        if (semIdKey) seenBySemId.set(semIdKey, entry);
                        if (codeKey) {
                            if (!seenByCode.has(codeKey)) {
                                seenByCode.set(codeKey, []);
                            }
                            seenByCode.get(codeKey)!.push(entry);
                        }

                        // Case 5: Different 7-char code with identical normalized Chinese name -> soft warning
                        const normName = toCleanString(course.name?.zh).replace(/\s+/g, "");
                        if (normName) {
                            const prev = seenByName.get(normName);
                            if (prev && (prev.code || "").trim().toUpperCase() !== codeKey) {
                                warnings.push(
                                    `同名課程提醒：分類「${cat}」的「${courseName}」(${course.code}) 與分類「${prev.category}」的「${prev.name}」(${prev.code}) 課名相同但代碼不同，目前仍計入 ECTS，請確認是否為重複修習。`
                                );
                            } else if (!prev) {
                                seenByName.set(normName, {
                                    category: cat,
                                    input: code,
                                    code: course.code,
                                    name: courseName
                                });
                            }
                        }

                        const parsedTw = parseFloat(course.credit);
                        const twCredits =
                            Number.isFinite(parsedTw) && parsedTw > 0 ? Math.round(parsedTw * 10000) / 10000 : 0;
                        catTW = Math.round((catTW + twCredits) * 10000) / 10000;
                        catCourses.push({
                            id: course.id,
                            code: course.code,
                            name: courseName,
                            tw_credits: twCredits,
                            ects: Math.round(twCredits * conversion_rate * 100) / 100,
                            sem: course._yearSem
                        });
                    } else {
                        catCourses.push({ code, status: "NOT_FOUND", suggestion: "歷史資料庫中無此課號" });
                    }
                }

                const catECTS = Math.round(catTW * conversion_rate * 100) / 100;
                grandTotalECTS += catECTS;
                results[cat] = {
                    total_tw_credits: catTW,
                    total_ects: catECTS,
                    courses: catCourses
                };
            }

            results["Grand_Total_ECTS"] = Math.round(grandTotalECTS * 100) / 100;
            results["warnings"] = warnings;
            results["duplicated_courses_excluded"] = duplicatedExcluded;
            return results;
        }
    },
    {
        name: "export_markdown_appendix",
        description:
            "Export the evaluated ECTS plan to a new .md markdown appendix inside the designated export directory (./exports or NTUT_COURSE_EXPORT_DIR). Existing files are never overwritten.",
        inputSchema: {
            type: "object",
            properties: {
                file_path: {
                    type: "string",
                    description:
                        "Destination .md filename or relative path strictly inside the designated export directory (./exports or NTUT_COURSE_EXPORT_DIR), e.g. 'ects_appendix.md'. Existing files will not be overwritten."
                },
                ects_plan_result: { type: "object", description: "Result object previously produced by evaluate_ects_plan" }
            },
            required: ["file_path", "ects_plan_result"]
        },
        handler: async (args: any) => {
            const { file_path, ects_plan_result } = args;
            if (
                typeof file_path !== "string" ||
                !ects_plan_result ||
                typeof ects_plan_result !== "object" ||
                Array.isArray(ects_plan_result)
            ) {
                throw new ValidationError("file_path/ects_plan_result", "請提供匯出目標檔案路徑與 ECTS 計劃結果物件。");
            }

            const escapeCell = (val: unknown): string => {
                if (val === null || val === undefined) return "";
                let raw: string;
                if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
                    raw = String(val);
                } else {
                    try {
                        raw = JSON.stringify(val) ?? "";
                    } catch {
                        raw = "[Object]";
                    }
                }
                return raw.replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
            };

            let md = `# ECTS Study Plan Appendix\n\n`;
            md += `*Generated automatically by NTUT Course MCP Server*\n\n`;
            md += `## Grand Total ECTS: ${escapeCell(ects_plan_result.Grand_Total_ECTS || 0)}\n\n`;

            const META_KEYS = new Set(["Grand_Total_ECTS", "warnings", "duplicated_courses_excluded"]);
            for (const cat of Object.keys(ects_plan_result)) {
                if (META_KEYS.has(cat)) continue;
                const data = ects_plan_result[cat];
                if (!data || typeof data !== "object" || Array.isArray(data)) continue;

                md += `### Category: ${escapeCell(cat)}\n`;
                md += `- **Total ECTS**: ${escapeCell(data.total_ects)}\n`;
                md += `- **Total NTUT Credits**: ${escapeCell(data.total_tw_credits)}\n\n`;
                md += `| Course Code | Name | TW Credits | ECTS | Semester |\n`;
                md += `|---|---|---|---|---|\n`;

                for (const c of Array.isArray(data.courses) ? data.courses : []) {
                    if (!c || typeof c !== "object") continue;
                    if (c.status === "NOT_FOUND") {
                        md += `| ${escapeCell(c.code)} | (Not Found) | 0 | 0 | - |\n`;
                    } else if (c.status === "DUPLICATE_EXCLUDED") {
                        md += `| ${escapeCell(c.code)} | ${escapeCell(c.name)} (Duplicate Excluded) | 0 | 0 | ${escapeCell(c.sem || "-")} |\n`;
                    } else {
                        md += `| ${escapeCell(c.code)} | ${escapeCell(c.name)} | ${escapeCell(c.tw_credits)} | ${escapeCell(c.ects)} | ${escapeCell(c.sem || "-")} |\n`;
                    }
                }
                md += `\n`;
            }

            if (Array.isArray(ects_plan_result.warnings) && ects_plan_result.warnings.length > 0) {
                md += `## Warnings\n\n`;
                for (const w of ects_plan_result.warnings) {
                    md += `- ${escapeCell(w)}\n`;
                }
                md += `\n`;
            }

            md += `---\n\n${DATA_SOURCE_NOTICE}\n`;
            const destination = writeSafeMarkdownExport(file_path, md);

            return {
                status: "SUCCESS",
                message: `成功將 ECTS 留學學分附錄報表匯出至 ${destination}。`,
                destination
            };
        }
    }
];
