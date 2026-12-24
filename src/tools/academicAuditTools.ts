// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { ToolDefinition } from "../types/index.js";
import { defaultCourseService } from "../services/courseService.js";
import { GraduationAuditor } from "../utils/graduationAuditor.js";
import { PrerequisiteParser } from "../utils/prerequisiteParser.js";
import { ValidationError } from "../types/errors.js";
import {
    findMatchingCourses,
    findMatchingCoursesInLatestSemester,
    getCourseLevelInfo,
    isExtensionCourse,
    normalizeYearSem,
    toCleanString
} from "../utils/courseHelpers.js";

export const academicAuditTools: ToolDefinition[] = [
    {
        name: "check_graduation_requirements",
        description: "Comprehensive graduation requirement audit supporting cross-category elective overflow, category caps, duplicate retake filtering, and priority matching.",
        inputSchema: {
            type: "object",
            properties: {
                rules: {
                    type: "object",
                    description: "Graduation rules specification: { total_credits: 128, categories: [{ id: 'core', name: '校定必修', min_credits: 28, codes: ['310001', '310002'], overflow_to: 'free_electives' }], allow_elective_overflow: true }",
                    properties: {
                        total_credits: { type: "number" },
                        categories: {
                            type: "array",
                            items: {
                                type: "object",
                                properties: {
                                    id: { type: "string" },
                                    name: { type: "string" },
                                    min_credits: { type: "number" },
                                    max_credits: { type: "number", description: "Cap on accepted credits for this category" },
                                    codes: { type: "array", items: { type: "string" } },
                                    course_names: { type: "array", items: { type: "string" } },
                                    course_types: { type: "array", items: { type: "string" } },
                                    departments: { type: "array", items: { type: "string" } },
                                    overflow_to: { type: "string", description: "Target category id or name to transfer excess credits" },
                                    allow_any_course: { type: "boolean", description: "Accept any remaining elective course" },
                                    priority: { type: "number" }
                                },
                                required: ["name", "min_credits"]
                            }
                        },
                        allow_elective_overflow: { type: "boolean", default: true },
                        non_credit_requirements: {
                            type: "array",
                            items: {
                                type: "object",
                                properties: {
                                    name: { type: "string" },
                                    required: { type: "boolean" }
                                }
                            }
                        }
                    },
                    required: ["total_credits", "categories"]
                },
                taken_courses: {
                    type: "array",
                    items: { type: "string" },
                    description: "List of completed course codes (7-char code like '3002011'/'2B05003' or 6-digit section id like '319712')"
                }
            },
            required: ["rules", "taken_courses"]
        },
        handler: async (args: any) => {
            const { rules, taken_courses } = args;
            if (!rules || !Array.isArray(rules.categories) || !Array.isArray(taken_courses)) {
                throw new ValidationError("rules/taken_courses", "請提供完整的 rules 規格物件與 taken_courses 陣列。");
            }
            if (typeof rules.total_credits !== "number" || !Number.isFinite(rules.total_credits) || rules.total_credits < 0) {
                throw new ValidationError("rules.total_credits", "total_credits 必須為大於等於 0 的有效數值。");
            }
            for (const cat of rules.categories) {
                if (!cat || typeof cat !== "object" || !toCleanString(cat.name)) {
                    throw new ValidationError("rules.categories", "每個類別皆必須提供有效的 name。");
                }
                if (typeof cat.min_credits !== "number" || !Number.isFinite(cat.min_credits) || cat.min_credits < 0) {
                    throw new ValidationError("rules.categories.min_credits", `類別「${cat.name}」的 min_credits 必須為大於等於 0 的有效數值。`);
                }
                if (
                    cat.max_credits !== undefined &&
                    (typeof cat.max_credits !== "number" || !Number.isFinite(cat.max_credits) || cat.max_credits < 0)
                ) {
                    throw new ValidationError("rules.categories.max_credits", `類別「${cat.name}」的 max_credits 必須為大於等於 0 的有效數值。`);
                }
            }

            const cleanTaken = taken_courses.map(toCleanString).filter(Boolean);
            const allCourses = await defaultCourseService.getAllCourses();
            return GraduationAuditor.audit(rules, cleanTaken, allCourses);
        }
    },
    {
        name: "check_prerequisites",
        description: "Parse course prerequisites and restrictions via structured syntactic analysis. Checks against student taken courses and department/grade profile, avoiding false positives.",
        inputSchema: {
            type: "object",
            properties: {
                year: { type: "string", description: "Academic year (e.g. '112')" },
                sem: { type: "string", description: "Semester ('1' or '2')" },
                course_codes: {
                    type: "array",
                    items: { type: "string" },
                    description: "Target course identifiers to inspect (7-char code like '3002011' or unique 6-digit section id like '319712')"
                },
                taken_courses: {
                    type: "array",
                    items: { type: "string" },
                    description: "Optional: student completed course codes or names to audit prerequisite fulfillment"
                },
                student_profile: {
                    type: "object",
                    description: "Optional: student profile for enrollment restriction check",
                    properties: {
                        department: { type: "string", description: "e.g. '資訊工程系'" },
                        grade: { type: "string", description: "e.g. '大二', '大三', '碩一'" },
                        division: { type: "string", description: "e.g. '日間部', '進修部'" }
                    }
                }
            },
            required: ["year", "sem", "course_codes"]
        },
        handler: async (args: any) => {
            const { year: rawYear, sem: rawSem, course_codes, taken_courses, student_profile } = args;
            const { year, sem } = normalizeYearSem(rawYear, rawSem);
            if (!Array.isArray(course_codes)) {
                throw new ValidationError("course_codes", "請提供課號清單陣列。");
            }
            const cleanCourseCodes = course_codes.map(toCleanString).filter(Boolean);

            const courses = await defaultCourseService.getSemesterCourses(year, sem);

            // Resolve any course codes/IDs inside taken_courses to their zh/en names
            const rawTaken: string[] = Array.isArray(taken_courses)
                ? taken_courses.map(toCleanString).filter(Boolean)
                : [];
            const effectiveTaken: string[] = [];
            const unresolvedCodes: string[] = [];

            for (const entry of rawTaken) {
                if (typeof entry !== "string" || !entry.trim()) continue;
                effectiveTaken.push(entry);
                const matches = findMatchingCourses(courses, entry);
                if (matches.length > 0) {
                    const m = matches[0];
                    if (m.name?.zh) effectiveTaken.push(m.name.zh);
                    if (m.name?.en) effectiveTaken.push(m.name.en);
                } else if (/^[A-Za-z0-9]{6,8}$/.test(entry.trim())) {
                    unresolvedCodes.push(entry);
                }
            }

            if (unresolvedCodes.length > 0) {
                try {
                    const allCourses = await defaultCourseService.getAllCourses();
                    for (const entry of unresolvedCodes) {
                        const matches = findMatchingCourses(allCourses, entry);
                        if (matches.length > 0) {
                            const m = matches[0];
                            if (m.name?.zh) effectiveTaken.push(m.name.zh);
                            if (m.name?.en) effectiveTaken.push(m.name.en);
                        }
                    }
                } catch {
                    // Non-fatal: continue with semester-resolved names
                }
            }

            const audits = [];
            const warnings: string[] = [];
            let totalWarnings = 0;

            for (const code of cleanCourseCodes) {
                const matches = findMatchingCourses(courses, code);
                if (matches.length === 0) {
                    audits.push({
                        course_code: code,
                        course_name: "查無此課程",
                        has_restrictions: false,
                        risk_level: "HIGH" as const,
                        parsed_rules: [],
                        unmet_requirements: [`在 ${year}/${sem} 學期中查無課號 ${code}`]
                    });
                    totalWarnings++;
                    continue;
                }

                if (matches.length > 1) {
                    warnings.push(
                        `代碼 '${code}' 對應 ${matches.length} 個班別，已全部納入檢查；若只需檢查特定班別請改傳 6 碼開課課號 (id)。`
                    );
                }

                for (const c of matches) {
                    const audit = PrerequisiteParser.auditCourse(c, effectiveTaken, student_profile);
                    if (audit.risk_level !== "NONE") {
                        totalWarnings++;
                    }
                    audits.push(audit);
                }
            }

            return {
                audited_count: audits.length,
                total_risk_courses: totalWarnings,
                overall_status: totalWarnings === 0 ? "PASSED_NO_RESTRICTIONS" : "RESTRICTIONS_DETECTED",
                warnings,
                courses: audits
            };
        }
    },
    {
        name: "check_course_restrictions",
        description: "Check if courses belong to extension division (進修部) or graduate level (碩博班), alerting daytime undergraduate students.",
        inputSchema: {
            type: "object",
            properties: {
                course_codes: {
                    type: "array",
                    items: { type: "string" },
                    description: "List of 7-char subject codes (code) or unique 6-digit section IDs (id)."
                },
                year: {
                    type: "string",
                    description: "Optional academic year (e.g. '115'). Provide with sem to scope lookup to a single semester."
                },
                sem: {
                    type: "string",
                    description: "Optional semester ('1' or '2'). Provide with year to scope lookup to a single semester."
                }
            },
            required: ["course_codes"]
        },
        handler: async (args: any) => {
            const { course_codes, year: rawYear, sem: rawSem } = args;
            const cleanCodes = Array.isArray(course_codes) ? course_codes.map(toCleanString).filter(Boolean) : [];
            if (cleanCodes.length === 0) {
                throw new ValidationError("course_codes", "請提供欲檢查的課號陣列。");
            }

            const hasYear = rawYear !== undefined && rawYear !== null && toCleanString(rawYear) !== "";
            const hasSem = rawSem !== undefined && rawSem !== null && toCleanString(rawSem) !== "";
            if (hasYear !== hasSem) {
                throw new ValidationError("year/sem", "若欲限定單一學期，請同時提供 year 與 sem。");
            }
            const useSemester = hasYear && hasSem;
            const { year, sem } = useSemester ? normalizeYearSem(rawYear, rawSem) : { year: "", sem: "" };
            const sourceCourses = useSemester
                ? await defaultCourseService.getSemesterCourses(year, sem)
                : await defaultCourseService.getAllCourses();
            const results = [];

            for (const code of cleanCodes) {
                const matches = useSemester
                    ? findMatchingCourses(sourceCourses, code)
                    : findMatchingCoursesInLatestSemester(sourceCourses, code);

                if (matches.length === 0) {
                    results.push({
                        code,
                        status: "NOT_FOUND",
                        message: useSemester
                            ? `在 ${year}/${sem} 學期中查無課號 ${code}`
                            : `在歷史資料庫中查無課號 ${code}`
                    });
                    continue;
                }

                for (const course of matches) {
                    const level = getCourseLevelInfo(course);
                    results.push({
                        id: course.id,
                        code: course.code,
                        name: course.name.zh,
                        year_sem: course._yearSem,
                        division: course._division,
                        divisions: course._divisions,
                        is_extension_division: isExtensionCourse(course),
                        is_graduate_level: level.isGraduateLevel,
                        is_graduate_only: level.isGraduateOnly,
                        is_cross_listed_with_undergrad: level.isCrossListedWithUndergrad,
                        ...(level.levelNote ? { level_note: level.levelNote } : {}),
                        classes: (course.class || []).map((cls) => cls.name).join(", "),
                        ...(matches.length > 1
                            ? {
                                  matched_sections_count: matches.length,
                                  warning: `代碼 '${code}' 對應 ${matches.length} 個班別，已列出全部班別；若只需檢查特定班別請改傳 6 碼開課課號 (id)。`
                              }
                            : {})
                    });
                }
            }

            // Deduplicate results by semester + section id (fallback to code)
            return Array.from(
                new Map(
                    results.map((item) => [
                        `${"year_sem" in item ? item.year_sem || "" : ""}:${"id" in item ? item.id || item.code : item.code}`,
                        item
                    ])
                ).values()
            );
        }
    }
];
