// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { ToolDefinition } from "../types/index.js";
import { defaultCourseService } from "../services/courseService.js";
import { ValidationError, CourseNotFoundError } from "../types/errors.js";
import {
    departmentsReferToSame,
    findMatchingCourses,
    getCourseLevelInfo,
    getCourseTypeLabel,
    isGraduateClassName,
    isGraduateCourse,
    matchesCourseType,
    matchesDepartment,
    matchesLanguage,
    normalizeDayKey,
    normalizeTimeSlotsMap,
    normalizeYearSem,
    toCleanString,
    validateTimeSlotsMap
} from "../utils/courseHelpers.js";
import { attachResponseNotice } from "../utils/response.js";

export const courseSearchTools: ToolDefinition[] = [
    {
        name: "search_courses",
        description: "Search for NTUT courses with multi-dimensional filtering (keyword, department, schedule, credits, teacher, etc.).",
        inputSchema: {
            type: "object",
            properties: {
                year: { type: "string", description: "Academic year (Taiwan calendar, e.g. '112')" },
                sem: { type: "string", description: "Semester ('1' or '2')" },
                keyword: { type: "string", description: "Search keyword in course name, description, or code" },
                teacher: { type: "string", description: "Teacher name filter" },
                courseType: {
                    type: "string",
                    description: "Course type filter: accepts Chinese labels ('必修', '選修', '共同必修', '專業必修', '共同選修', '專業選修') or NTUT raw symbols ('○', '●', '△', '▲', '☆', '★')."
                },
                target_departments: {
                    type: "array",
                    items: { type: "string" },
                    description: "Target department names; accepts both full names (e.g. ['資訊工程系']) and NTUT short names (e.g. ['資工系'])."
                },
                target_classes: { type: "array", items: { type: "string" }, description: "Target class names (e.g. ['資工三'])" },
                graduate_only: { type: "boolean", description: "Filter for graduate-level courses only" },
                min_credit: { type: "number", description: "Minimum credits" },
                max_credit: { type: "number", description: "Maximum credits" },
                language: {
                    type: "string",
                    description: "Course language filter: accepts '英語'/'English'/'EMI', '中英雙語'/'bilingual', or '中文'/'Chinese'."
                },
                free_time_slots: {
                    type: "object",
                    description: "Only include courses whose time slots fall within these available slots (e.g. {'mon':['1','2','3']}). Case-insensitive day keys and numeric periods are accepted."
                },
                exclude_time_slots: {
                    type: "object",
                    description: "Exclude courses that collide with these busy time slots (e.g. {'wed':['5','6']}). Case-insensitive day keys and numeric periods are accepted."
                },
                include_unscheduled: {
                    type: "boolean",
                    description: "When using free_time_slots, set true to also include courses without fixed weekly time slots (default: false)."
                },
                limit: {
                    type: "number",
                    description: "Maximum number of results to return (default: 100, max: 500)."
                },
                offset: {
                    type: "number",
                    description: "Pagination offset (default: 0)."
                }
            },
            required: ["year", "sem"]
        },
        handler: async (args: any) => {
            const {
                year: rawYear,
                sem: rawSem,
                keyword: rawKeyword,
                teacher: rawTeacher,
                courseType: rawCourseType,
                target_departments,
                target_classes,
                graduate_only,
                min_credit,
                max_credit,
                language: rawLanguage,
                free_time_slots,
                exclude_time_slots,
                include_unscheduled = false,
                limit,
                offset
            } = args;

            const { year, sem } = normalizeYearSem(rawYear, rawSem);
            const keyword = toCleanString(rawKeyword);
            const teacher = toCleanString(rawTeacher);
            const courseType = toCleanString(rawCourseType);
            const language = toCleanString(rawLanguage);
            if (target_departments !== undefined && !Array.isArray(target_departments)) {
                throw new ValidationError("target_departments", "target_departments 必須為系所名稱字串陣列。");
            }
            if (target_classes !== undefined && !Array.isArray(target_classes)) {
                throw new ValidationError("target_classes", "target_classes 必須為班級名稱字串陣列。");
            }
            if (graduate_only !== undefined && typeof graduate_only !== "boolean") {
                throw new ValidationError("graduate_only", "graduate_only 必須為布林值 (true/false)。");
            }
            if (args.include_unscheduled !== undefined && typeof args.include_unscheduled !== "boolean") {
                throw new ValidationError("include_unscheduled", "include_unscheduled 必須為布林值 (true/false)。");
            }

            const cleanDepts = Array.isArray(target_departments) ? target_departments.map(toCleanString).filter(Boolean) : [];
            const cleanClasses = Array.isArray(target_classes) ? target_classes.map(toCleanString).filter(Boolean) : [];
            if (min_credit !== undefined && (typeof min_credit !== "number" || !Number.isFinite(min_credit))) {
                throw new ValidationError("min_credit", "min_credit 必須為有效數值。");
            }
            if (max_credit !== undefined && (typeof max_credit !== "number" || !Number.isFinite(max_credit))) {
                throw new ValidationError("max_credit", "max_credit 必須為有效數值。");
            }
            if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1)) {
                throw new ValidationError("limit", "limit 必須為大於等於 1 的有效數值。");
            }
            if (offset !== undefined && (typeof offset !== "number" || !Number.isFinite(offset) || offset < 0)) {
                throw new ValidationError("offset", "offset 必須為大於等於 0 的有效數值。");
            }
            const normFree =
                free_time_slots !== undefined ? validateTimeSlotsMap("free_time_slots", free_time_slots) : null;
            const normExclude =
                exclude_time_slots !== undefined ? validateTimeSlotsMap("exclude_time_slots", exclude_time_slots) : null;

            const courses = await defaultCourseService.getSemesterCourses(year, sem);
            let results = courses;

            if (keyword) {
                const kw = keyword.toLowerCase();
                results = results.filter(
                    (c) =>
                        (c.name?.zh && c.name.zh.toLowerCase().includes(kw)) ||
                        (c.name?.en && c.name.en.toLowerCase().includes(kw)) ||
                        (c.description?.zh && c.description.zh.toLowerCase().includes(kw)) ||
                        (c.description?.en && c.description.en.toLowerCase().includes(kw)) ||
                        (c.code && c.code.toLowerCase().includes(kw)) ||
                        (c.id && c.id.toLowerCase().includes(kw))
                );
            }

            if (teacher) {
                const tLower = teacher.toLowerCase();
                results = results.filter((c) =>
                    (c.teacher || []).some((t) => t?.name && t.name.toLowerCase().includes(tLower))
                );
            }

            if (courseType) {
                results = results.filter((c) => matchesCourseType(c.courseType, courseType));
            }

            if (cleanDepts.length > 0) {
                const validClassNames = new Set<string>();
                try {
                    const deps = await defaultCourseService.getDepartments(year, sem);
                    for (const dep of deps) {
                        if (cleanDepts.some((td: string) => matchesDepartment(dep, td))) {
                            for (const cls of dep.class || []) {
                                if (cls?.name) validClassNames.add(cls.name);
                            }
                        }
                    }
                } catch {
                    // Fallback to direct class-name matching when department metadata is unavailable
                }
                const matchesDeptFallback = (td: string, className: string): boolean => {
                    if (!departmentsReferToSame(td, className)) return false;
                    const wantsDept = /(?:學士班|學系|系|學科|科)$/u.test(td);
                    const wantsInst = /(?:研究所|碩士班|博士班|所)$/u.test(td);
                    if (wantsDept && !wantsInst) return !isGraduateClassName(className);
                    if (wantsInst && !wantsDept) return isGraduateClassName(className);
                    return true;
                };
                results = results.filter((c) =>
                    (c.class || []).some(
                        (cls) =>
                            Boolean(cls?.name) &&
                            (validClassNames.has(cls.name) ||
                                cleanDepts.some((td: string) => matchesDeptFallback(td, cls.name)))
                    )
                );
            }

            if (cleanClasses.length > 0) {
                const cleanClassesLower = cleanClasses.map((tc) => tc.toLowerCase());
                results = results.filter((c) =>
                    (c.class || []).some((cls) => {
                        const clsLower = toCleanString(cls?.name).toLowerCase();
                        return Boolean(clsLower) && cleanClassesLower.some((tc) => clsLower.includes(tc));
                    })
                );
            }

            if (graduate_only) {
                results = results.filter((c) => isGraduateCourse(c));
            }

            if (min_credit !== undefined) {
                results = results.filter((c) => parseFloat(c.credit) >= min_credit);
            }

            if (max_credit !== undefined) {
                results = results.filter((c) => parseFloat(c.credit) <= max_credit);
            }

            if (language) {
                results = results.filter((c) => matchesLanguage(c.language, language));
            }

            if (normFree) {
                results = results.filter((c) => {
                    let hasAnyPeriod = false;
                    for (const day of Object.keys(c.time || {})) {
                        const dayKey = normalizeDayKey(day);
                        const rawPeriods = c.time[day];
                        const periods = Array.isArray(rawPeriods)
                            ? rawPeriods.map((p: string) => toCleanString(p).toUpperCase()).filter(Boolean)
                            : [];
                        if (periods.length === 0) continue;
                        hasAnyPeriod = true;
                        const allowed = dayKey && Object.hasOwn(normFree, dayKey) ? normFree[dayKey] : undefined;
                        if (!allowed || !periods.every((p: string) => allowed.includes(p))) {
                            return false;
                        }
                    }
                    if (!hasAnyPeriod && !include_unscheduled) {
                        return false;
                    }
                    return true;
                });
            }

            if (normExclude) {
                results = results.filter((c) => {
                    const normCourseTime = normalizeTimeSlotsMap(c.time);
                    for (const day of Object.keys(normExclude)) {
                        if ((normCourseTime[day] || []).some((p: string) => normExclude[day].includes(p))) {
                            return false;
                        }
                    }
                    return true;
                });
            }

            const totalMatches = results.length;
            const safeOffset = Math.max(0, Math.floor(offset ?? 0));
            const safeLimit = Math.min(500, Math.max(1, Math.floor(limit ?? 100)));
            const sliced = results.slice(safeOffset, safeOffset + safeLimit);

            const mapped = sliced.map((c) => {
                const level = getCourseLevelInfo(c);
                return {
                    id: c.id,
                    code: c.code,
                    name: c.name,
                    credit: c.credit,
                    time: c.time,
                    courseType: c.courseType,
                    courseTypeLabel: getCourseTypeLabel(c.courseType),
                    classes: (c.class || []).map((cls) => cls?.name).filter(Boolean),
                    teacher: c.teacher || [],
                    division: c._division,
                    ...(c._divisions && c._divisions.length > 0 ? { divisions: c._divisions } : {}),
                    ...(level.isCrossListedWithUndergrad ? { is_cross_listed_with_undergrad: true } : {})
                };
            });

            if (totalMatches > safeOffset + mapped.length) {
                const notice = `Notice: Showing ${mapped.length} of ${totalMatches} matching courses (offset=${safeOffset}, limit=${safeLimit}). Pass offset=${safeOffset + mapped.length} or narrow your filters to see remaining courses.`;
                return attachResponseNotice(mapped, notice);
            }

            return mapped;
        }
    },
    {
        name: "get_course_details",
        description: "Get comprehensive details for a specific course code (syllabus, notes, schedule, classroom).",
        inputSchema: {
            type: "object",
            properties: {
                year: { type: "string" },
                sem: { type: "string" },
                course_code: {
                    type: "string",
                    description: "7-char subject code (code, e.g. '3002011') or unique 6-digit section ID (id, e.g. '319712')."
                }
            },
            required: ["year", "sem", "course_code"]
        },
        handler: async (args: any) => {
            const { year: rawYear, sem: rawSem, course_code: rawCode } = args;
            const { year, sem } = normalizeYearSem(rawYear, rawSem);
            const course_code = toCleanString(rawCode);
            if (!course_code) {
                throw new ValidationError("course_code", "課號為必填參數。");
            }
            const courses = await defaultCourseService.getSemesterCourses(year, sem);
            const matches = findMatchingCourses(courses, course_code);
            if (matches.length === 0) {
                throw new CourseNotFoundError([course_code], year, sem);
            }
            if (matches.length === 1) {
                return matches[0];
            }
            return {
                ...matches[0],
                multiple_sections_found: true,
                matched_count: matches.length,
                warning: `代碼 '${course_code}' 在 ${year}/${sem} 共對應 ${matches.length} 個班別，已於 sections 回傳全部班別（頂層欄位僅為第一筆預覽）。若需精準指定單一班別，請改傳 6 碼開課課號 (id)，例如：${matches.slice(0, 5).map((m) => m.id).join(", ")}。`,
                sections: matches
            };
        }
    },
    {
        name: "compare_courses",
        description: "Side-by-side comparison of multiple courses (credits, teachers, schedules, student capacity, withdrawal rate).",
        inputSchema: {
            type: "object",
            properties: {
                year: { type: "string" },
                sem: { type: "string" },
                course_codes: {
                    type: "array",
                    items: { type: "string" },
                    description: "List of 7-char subject codes (code) or unique 6-digit section IDs (id)."
                }
            },
            required: ["year", "sem", "course_codes"]
        },
        handler: async (args: any) => {
            const { year: rawYear, sem: rawSem, course_codes } = args;
            const { year, sem } = normalizeYearSem(rawYear, rawSem);
            const cleanCodes = Array.isArray(course_codes) ? course_codes.map(toCleanString).filter(Boolean) : [];
            if (cleanCodes.length === 0) {
                throw new ValidationError("course_codes", "請提供欲比較的課號清單陣列。");
            }

            const courses = await defaultCourseService.getSemesterCourses(year, sem);
            return cleanCodes.flatMap<any>((code: string) => {
                const matches = findMatchingCourses(courses, code);
                if (matches.length === 0) {
                    return [{
                        code,
                        status: "NOT_FOUND",
                        message: `在 ${year}/${sem} 學期中查無課號 ${code}`
                    }];
                }
                return matches.map((c) => ({
                    id: c.id,
                    code: c.code,
                    name: toCleanString(c.name?.zh) || toCleanString(c.name?.en) || toCleanString(c.code),
                    classes: (c.class || []).map((cls) => cls?.name).filter(Boolean).join(", "),
                    credit: c.credit,
                    hours: c.hours,
                    courseType: c.courseType,
                    courseTypeLabel: getCourseTypeLabel(c.courseType),
                    teachers: (c.teacher || []).map((t) => t?.name).filter(Boolean).join(", "),
                    time: c.time,
                    people: `${c.people} (Withdraw: ${c.peopleWithdraw})`,
                    ...(matches.length > 1
                        ? {
                              matched_sections_count: matches.length,
                              warning: `代碼 '${code}' 對應 ${matches.length} 個班別，已列出全部班別；若只需比較特定班別請改傳 6 碼開課課號 (id)。`
                          }
                        : {})
                }));
            });
        }
    },
    {
        name: "get_course_history",
        description: "Get historical offering and enrollment data across all recorded semesters by course name or teacher.",
        inputSchema: {
            type: "object",
            properties: {
                course_name: { type: "string", description: "Course name keyword or course code" },
                teacher: { type: "string", description: "Optional teacher name filter" },
                limit: { type: "number", description: "Maximum number of results to return (default: 200, max: 1000)." },
                offset: { type: "number", description: "Pagination offset (default: 0)." }
            },
            required: ["course_name"]
        },
        handler: async (args: any) => {
            const { course_name: rawCourseName, teacher: rawTeacher, limit, offset } = args;
            const course_name = toCleanString(rawCourseName);
            const teacher = toCleanString(rawTeacher);
            if (!course_name) {
                throw new ValidationError("course_name", "請提供欲查詢的課程名稱關鍵字或代碼。");
            }
            if (limit !== undefined && (typeof limit !== "number" || !Number.isFinite(limit) || limit < 1)) {
                throw new ValidationError("limit", "limit 必須為大於等於 1 的有效數值。");
            }
            if (offset !== undefined && (typeof offset !== "number" || !Number.isFinite(offset) || offset < 0)) {
                throw new ValidationError("offset", "offset 必須為大於等於 0 的有效數值。");
            }

            const allCourses = await defaultCourseService.getAllCourses();
            const kw = course_name.toLowerCase();
            let matches = allCourses.filter(
                (c) =>
                    (c.name?.zh && c.name.zh.toLowerCase().includes(kw)) ||
                    (c.name?.en && c.name.en.toLowerCase().includes(kw)) ||
                    (c.code && c.code.toLowerCase().includes(kw)) ||
                    (c.id && c.id.toLowerCase().includes(kw))
            );

            if (teacher) {
                const tLower = teacher.toLowerCase();
                matches = matches.filter((c) =>
                    (c.teacher || []).some((t) => t?.name && t.name.toLowerCase().includes(tLower))
                );
            }

            const totalMatches = matches.length;
            const safeOffset = Math.max(0, Math.floor(offset ?? 0));
            const safeLimit = Math.min(1000, Math.max(1, Math.floor(limit ?? 200)));
            const sliced = matches.slice(safeOffset, safeOffset + safeLimit);

            const mapped = sliced.map((m) => ({
                sem: m._yearSem,
                id: m.id,
                code: m.code,
                name: toCleanString(m.name?.zh) || toCleanString(m.name?.en) || toCleanString(m.code),
                classes: (m.class || []).map((cls) => cls?.name).filter(Boolean).join(", "),
                teachers: (m.teacher || []).map((t) => t?.name).filter(Boolean).join(", "),
                people: m.people,
                peopleWithdraw: m.peopleWithdraw
            }));

            if (totalMatches > safeOffset + mapped.length) {
                return attachResponseNotice(
                    mapped,
                    `Notice: Showing ${mapped.length} of ${totalMatches} historical records (offset=${safeOffset}, limit=${safeLimit}). Pass offset=${safeOffset + mapped.length} or narrow filters to see more.`
                );
            }

            return mapped;
        }
    }
];
