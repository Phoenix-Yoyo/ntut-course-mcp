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
    normalizeCourseTitleKey,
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
                                    exclude_codes: {
                                        type: "array",
                                        items: { type: "string" },
                                        description: "Course codes (7-char code or 6-digit id) explicitly excluded from this category"
                                    },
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
                        repeatable_codes: {
                            type: "array",
                            items: { type: "string" },
                            description: "Optional list of course codes (7-char code or 6-digit id) explicitly permitted to count across multiple semesters (e.g. repeatable studio/seminar courses). Same-semester duplicate sections are still always excluded."
                        },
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
                    description: "List of completed course codes (7-char code like '3002011'/'2B05003' or 6-digit section id like '319712'). For multi-semester (fall/spring) courses sharing the same 7-char code, pass each semester's 6-digit section id and omit failed/retaken offerings."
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
            const seenCatIds = new Set<string>();
            for (const cat of rules.categories) {
                if (!cat || typeof cat !== "object" || !toCleanString(cat.name)) {
                    throw new ValidationError("rules.categories", "每個類別皆必須提供有效的 name。");
                }
                const catId = toCleanString(cat.id);
                if (catId) {
                    if (seenCatIds.has(catId)) {
                        throw new ValidationError("rules.categories.id", `偵測到重複的類別 ID「${catId}」，每個畢業類別必須使用唯一 ID。`);
                    }
                    seenCatIds.add(catId);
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
                if (cat.max_credits !== undefined && cat.max_credits < cat.min_credits) {
                    throw new ValidationError(
                        "rules.categories.max_credits",
                        `類別「${cat.name}」的 max_credits (${cat.max_credits}) 不可小於 min_credits (${cat.min_credits})。`
                    );
                }
                if (cat.priority !== undefined && (typeof cat.priority !== "number" || !Number.isFinite(cat.priority))) {
                    throw new ValidationError("rules.categories.priority", `類別「${cat.name}」的 priority 必須為有效數值。`);
                }
                for (const arrayField of ["codes", "exclude_codes", "course_names", "course_types", "departments"] as const) {
                    if (cat[arrayField] !== undefined && !Array.isArray(cat[arrayField])) {
                        throw new ValidationError(
                            `rules.categories.${arrayField}`,
                            `類別「${cat.name}」的 ${arrayField} 必須為字串陣列。`
                        );
                    }
                }
            }
            if (rules.repeatable_codes !== undefined && !Array.isArray(rules.repeatable_codes)) {
                throw new ValidationError("rules.repeatable_codes", "repeatable_codes 必須為課號字串陣列。");
            }
            if (rules.non_credit_requirements !== undefined) {
                if (!Array.isArray(rules.non_credit_requirements)) {
                    throw new ValidationError("rules.non_credit_requirements", "non_credit_requirements 必須為陣列。");
                }
                for (const req of rules.non_credit_requirements) {
                    if (!req || typeof req !== "object" || !toCleanString(req.name)) {
                        throw new ValidationError("rules.non_credit_requirements", "每項非學分門檻皆必須為包含有效 name 的物件。");
                    }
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
            if (taken_courses !== undefined && !Array.isArray(taken_courses)) {
                throw new ValidationError("taken_courses", "taken_courses 必須為已修課程代碼或名稱的字串陣列。");
            }
            if (
                student_profile !== undefined &&
                (typeof student_profile !== "object" || student_profile === null || Array.isArray(student_profile))
            ) {
                throw new ValidationError("student_profile", "student_profile 必須為包含 department/grade/division 的物件。");
            }
            const cleanCourseCodes = Array.from(
                new Map(
                    course_codes
                        .map(toCleanString)
                        .filter(Boolean)
                        .map((c) => [c.toUpperCase(), c] as const)
                ).values()
            );

            const courses = await defaultCourseService.getSemesterCourses(year, sem);

            // Resolve any course codes/IDs/names inside taken_courses to their code, id, zh, and en names
            const rawTaken: string[] = Array.isArray(taken_courses)
                ? taken_courses.map(toCleanString).filter(Boolean)
                : [];
            const effectiveTakenSet = new Set<string>();
            const addEffectiveTaken = (val?: string) => {
                const clean = toCleanString(val);
                if (clean) effectiveTakenSet.add(clean);
            };
            const addCourseIdentifiers = (c: any) => {
                addEffectiveTaken(c.code);
                addEffectiveTaken(c.id);
                addEffectiveTaken(c.name?.zh);
                addEffectiveTaken(c.name?.en);
            };
            const findByCodeOrExactName = (catalog: any[], entry: string) => {
                const byCode = findMatchingCourses(catalog, entry);
                if (byCode.length > 0) return { matches: byCode, matchedByCode: true };
                const entryNorm = normalizeCourseTitleKey(entry);
                if (!entryNorm) return { matches: [], matchedByCode: false };
                return {
                    matches: catalog.filter(
                        (c) =>
                            normalizeCourseTitleKey(c.name?.zh) === entryNorm ||
                            normalizeCourseTitleKey(c.name?.en) === entryNorm
                    ),
                    matchedByCode: false
                };
            };
            const historyLookupEntries: string[] = [];

            for (const entry of rawTaken) {
                addEffectiveTaken(entry);
                const { matches, matchedByCode } = findByCodeOrExactName(courses, entry);
                if (matches.length > 0) {
                    for (const m of matches) {
                        addCourseIdentifiers(m);
                    }
                    // Name-based matches may share the same title with different historical 7-char codes across departments/semesters
                    if (!matchedByCode) {
                        historyLookupEntries.push(entry);
                    }
                } else {
                    historyLookupEntries.push(entry);
                }
            }

            if (historyLookupEntries.length > 0) {
                try {
                    const allCourses = await defaultCourseService.getAllCourses();
                    for (const entry of historyLookupEntries) {
                        const { matches } = findByCodeOrExactName(allCourses, entry);
                        if (matches.length > 0) {
                            for (const m of matches) {
                                addCourseIdentifiers(m);
                            }
                        }
                    }
                } catch {
                    // Non-fatal: continue with semester-resolved names
                }
            }
            const effectiveTaken = Array.from(effectiveTakenSet);

            const audits = [];
            const warnings: string[] = [];
            let totalWarnings = 0;
            const seenSectionKeys = new Set<string>();
            const seenNotFoundKeys = new Set<string>();

            for (const code of cleanCourseCodes) {
                const matches = findMatchingCourses(courses, code);
                if (matches.length === 0) {
                    const nfKey = code.toUpperCase();
                    if (seenNotFoundKeys.has(nfKey)) continue;
                    seenNotFoundKeys.add(nfKey);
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
                    const secKey = (c.id || c.code || "").toUpperCase();
                    if (secKey && seenSectionKeys.has(secKey)) continue;
                    if (secKey) seenSectionKeys.add(secKey);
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
                        name: course.name?.zh || course.code,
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

            // Deduplicate results case-insensitively by semester + section id (fallback to code)
            return Array.from(
                new Map(
                    results.map((item) => [
                        `${"year_sem" in item ? (item.year_sem || "").toUpperCase() : ""}:${("id" in item ? item.id || item.code : item.code || "").toUpperCase()}`,
                        item
                    ])
                ).values()
            );
        }
    }
];
