// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { Course, MicroProgram } from "../types/index.js";
import { ValidationError } from "../types/errors.js";

/**
 * Normalize a course title or code for cross-script matching (strips brackets/spaces/hyphens,
 * maps Chinese numerals 一..四 and fullwidth digits １..９ to ASCII digits, lowercases).
 */
export function normalizeCourseTitleKey(name?: unknown): string {
    return toCleanString(name)
        .replace(/[()（）\s_-]/g, "")
        .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
        .replace(/一/g, "1")
        .replace(/二/g, "2")
        .replace(/三/g, "3")
        .replace(/四/g, "4")
        .toLowerCase();
}

/**
 * Safely coerce primitive values (string/number/boolean) to a trimmed string.
 * Returns empty string for null, undefined, objects, or arrays.
 */
export function toCleanString(value: unknown): string {
    if (typeof value === "string") return value.trim();
    if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
    if (typeof value === "boolean") return String(value);
    return "";
}

/**
 * Normalize and validate academic year (2-4 digits) and semester ('1', '2', or '3').
 * Accepts strings or finite numbers and rejects path-traversal / malformed values.
 */
export function normalizeYearSem(year: unknown, sem: unknown): { year: string; sem: string } {
    const y = toCleanString(year);
    const s = toCleanString(sem);
    if (!y || !s) {
        throw new ValidationError("year/sem", "學年 (year) 與學期 (sem) 為必填參數。");
    }
    if (!/^\d{2,4}$/.test(y)) {
        throw new ValidationError("year", `學年格式無效：'${y}'。請輸入民國年數字（如 '112'、'115'）。`);
    }
    if (!/^[123]$/.test(s)) {
        throw new ValidationError("sem", `學期格式無效：'${s}'。請輸入 '1'、'2' 或 '3'。`);
    }
    return { year: y, sem: s };
}

/**
 * Parse a normalized `_yearSem` string such as "114/1" into numeric year and term ("1" | "2" | "3").
 * Returns null if missing or malformed.
 */
export function parseYearSem(yearSem?: string): { year: number; term: "1" | "2" | "3" } | null {
    const cleaned = toCleanString(yearSem);
    const match = /^(\d{2,4})\/([123])$/.exec(cleaned);
    if (!match) return null;
    return { year: parseInt(match[1], 10), term: match[2] as "1" | "2" | "3" };
}

/**
 * Detect whether a course name contains an explicit single-semester sequence marker
 * such as (一), （二）, (上), (下), (1), (I), or (II), indicating it should not be
 * automatically treated as a multi-semester shared-code course across fall/spring.
 */
export function hasSingleTermSequenceSuffix(courseName?: string): boolean {
    const clean = toCleanString(courseName);
    if (!clean) return false;
    return /[（(]\s*(?:[一二三四五六七八九十]|[1-9１-９]|I{1,3}|IV|VI{1,3}|[ⅠⅡⅢⅣⅥⅦⅧ]|上|下)\s*[）)]/u.test(clean);
}

export const COURSE_TYPE_LABELS: Record<string, string> = {
    "○": "部訂共同必修",
    "●": "部訂專業必修",
    "△": "校訂共同必修",
    "▲": "校訂專業必修",
    "☆": "共同選修",
    "★": "專業選修"
};

const COURSE_TYPE_QUERY_MAP: Record<string, Set<string>> = {
    "必修": new Set([
        "○", "●", "△", "▲",
        "必修", "共同必修", "專業必修", "校訂必修", "部訂必修",
        "校訂共同必修", "校訂專業必修", "部訂共同必修", "部訂專業必修"
    ]),
    "required": new Set([
        "○", "●", "△", "▲",
        "必修", "共同必修", "專業必修", "校訂必修", "部訂必修",
        "校訂共同必修", "校訂專業必修", "部訂共同必修", "部訂專業必修"
    ]),
    "選修": new Set(["☆", "★", "選修", "共同選修", "專業選修"]),
    "elective": new Set(["☆", "★", "選修", "共同選修", "專業選修"]),
    "共同必修": new Set(["○", "△", "共同必修", "校訂共同必修", "部訂共同必修"]),
    "校訂共同必修": new Set(["△", "校訂共同必修"]),
    "部訂共同必修": new Set(["○", "部訂共同必修"]),
    "專業必修": new Set(["●", "▲", "專業必修", "校訂專業必修", "部訂專業必修"]),
    "校訂專業必修": new Set(["▲", "校訂專業必修"]),
    "部訂專業必修": new Set(["●", "部訂專業必修"]),
    "校訂必修": new Set(["△", "▲", "校訂必修", "校訂共同必修", "校訂專業必修"]),
    "部訂必修": new Set(["○", "●", "部訂必修", "部訂共同必修", "部訂專業必修"]),
    "共同選修": new Set(["☆", "共同選修"]),
    "專業選修": new Set(["★", "專業選修"])
};

/**
 * Determine whether a class name represents a graduate-level class,
 * avoiding false positives on undergraduate liberal arts classes such as "博雅課程(一)".
 */
export function isGraduateClassName(className: string): boolean {
    const cleaned = toCleanString(className).replace(/博雅/g, "");
    if (!cleaned) return false;
    return (
        /(?:碩|博士|博班|博所|博[一二三四五六七]|研究所|\(研\)|（研）|EMBA|在職專班)/i.test(cleaned) ||
        /所(?=[一二三四甲乙丙丁(（]|$)/.test(cleaned)
    );
}

export interface CourseLevelInfo {
    isGraduateLevel: boolean;
    isGraduateOnly: boolean;
    isCrossListedWithUndergrad: boolean;
    hasGraduateClass: boolean;
    hasUndergraduateClass: boolean;
    levelNote?: string;
}

/**
 * Determine whether a class name represents an undergraduate class.
 */
export function isUndergraduateClassName(className: string): boolean {
    const cleaned = toCleanString(className);
    if (!cleaned || isGraduateClassName(cleaned)) return false;
    return /(?:博雅|大學部|\(大\)|（大）|四技|二技|五專|外生[一二三四]|[\u4e00-\u9fff]+[一二三四五][甲乙丙丁]?$)/.test(
        cleaned
    );
}

/**
 * Detect whether course notes indicate cross-listing (合開) with undergraduate classes.
 */
export function hasUndergradCrossListNote(notes?: string): boolean {
    if (!notes || !/合開/.test(notes)) return false;
    const cleaned = notes
        .replace(/(?:碩|博|研)[一二三四五六七]/g, "")
        .replace(/(?:每?[週周]|星期)[一二三四五六日天]+/g, " ");
    return /(?:大學部|大[一二三四]|四技|二技|[\u4e00-\u9fff]{1,4}(?<![碩博研第週周節年人樓室棟館期教])[三四][甲乙丙丁]?(?=[、,，/／&＆+＋與和及\s(（]|合開))/.test(
        cleaned
    );
}

/**
 * Compute detailed graduate / undergraduate / cross-listed classification for a course.
 * Avoids treating undergrad-only courses or cross-listed courses as graduate-only.
 */
export function getCourseLevelInfo(course: Course): CourseLevelInfo {
    const classNames = (course.class || []).map((cls) => cls.name || "").filter(Boolean);
    const hasGraduateClass = classNames.some((n) => isGraduateClassName(n));
    const hasUndergraduateClass = classNames.some((n) => isUndergraduateClassName(n));
    const inGradDataset =
        course._division === "研究所" || Boolean(course._divisions?.includes("研究所"));

    const isGraduateLevel = hasGraduateClass || (inGradDataset && !hasUndergraduateClass);
    const crossListedByClass = hasGraduateClass && hasUndergraduateClass;
    const crossListedByNote =
        isGraduateLevel && !hasUndergraduateClass && hasUndergradCrossListNote(course.notes);
    const isCrossListedWithUndergrad = crossListedByClass || crossListedByNote;
    const isGraduateOnly = isGraduateLevel && !isCrossListedWithUndergrad;

    let levelNote: string | undefined;
    if (crossListedByClass) {
        levelNote = "此課同時包含大學部與研究所開課班級，屬於合開課程，非研究所限定。";
    } else if (crossListedByNote) {
        levelNote = "此課為研究所班級課號，但備註顯示與大學部合開；大學部學生選課時請確認是否應改選對應的大學部課號。";
    }

    return {
        isGraduateLevel,
        isGraduateOnly,
        isCrossListedWithUndergrad,
        hasGraduateClass,
        hasUndergraduateClass,
        levelNote
    };
}

/**
 * Determine whether a course belongs to graduate level using division metadata and class names.
 */
export function isGraduateCourse(course: Course): boolean {
    return getCourseLevelInfo(course).isGraduateLevel;
}

/**
 * Determine whether a course belongs to the extension division (進修部).
 */
export function isExtensionCourse(course: Course): boolean {
    return (
        course._division === "進修部" ||
        Boolean(course._divisions?.includes("進修部")) ||
        (course.class || []).some((cls) => {
            const name = toCleanString(cls?.name);
            return name.includes("進修") || name.includes("夜");
        })
    );
}

/**
 * Convert raw NTUT courseType symbol to a human-readable Chinese label.
 */
export function getCourseTypeLabel(rawCourseType?: string): string {
    if (!rawCourseType) return "";
    return Object.hasOwn(COURSE_TYPE_LABELS, rawCourseType) ? COURSE_TYPE_LABELS[rawCourseType] : rawCourseType;
}

/**
 * Match a raw courseType value against NTUT symbols, Chinese labels, or English aliases.
 */
export function matchesCourseType(rawCourseType: string | undefined, query: string): boolean {
    const raw = toCleanString(rawCourseType);
    const q = toCleanString(query);
    if (!raw || !q) return false;
    if (raw === q) return true;

    const normalizedQuery = q.toLowerCase();
    const accepted = Object.hasOwn(COURSE_TYPE_QUERY_MAP, normalizedQuery)
        ? COURSE_TYPE_QUERY_MAP[normalizedQuery]
        : Object.hasOwn(COURSE_TYPE_QUERY_MAP, q)
        ? COURSE_TYPE_QUERY_MAP[q]
        : undefined;
    if (accepted) {
        return accepted.has(raw) || accepted.has(getCourseTypeLabel(raw));
    }

    return getCourseTypeLabel(raw) === q;
}

/**
 * Find courses by either unique 6-digit section id (id) or 7-char subject code (code), case-insensitively.
 * Prioritizes exact id match before falling back to code match.
 */
export function findMatchingCourses(courses: Course[], identifier: string): Course[] {
    const key = toCleanString(identifier).toUpperCase();
    if (!key) return [];

    const byId = courses.filter((c) => c.id && c.id.toUpperCase() === key);
    if (byId.length > 0) {
        return byId;
    }

    return courses.filter((c) => c.code && c.code.toUpperCase() === key);
}

/**
 * Find courses matching an identifier in the newest semester present among matches.
 * Expects allCourses to be ordered newest semester first (as returned by CourseService.getAllCourses).
 */
export function findMatchingCoursesInLatestSemester(allCourses: Course[], identifier: string): Course[] {
    const matches = findMatchingCourses(allCourses, identifier);
    if (matches.length <= 1) {
        return matches;
    }
    const latestYearSem = matches[0]._yearSem;
    if (!latestYearSem) {
        return matches;
    }
    return matches.filter((c) => c._yearSem === latestYearSem);
}

/**
 * Extract course IDs from a micro-program object.
 * Upstream mprogram.json uses "courses" (plural); falls back to legacy "course" (singular).
 */
export function extractProgramCourseIds(program: MicroProgram): {
    ids: string[];
    sourceField: "courses" | "course" | "missing";
} {
    if (Array.isArray(program.courses)) {
        return { ids: program.courses, sourceField: "courses" };
    }
    if (Array.isArray(program.course)) {
        return { ids: program.course, sourceField: "course" };
    }
    return { ids: [], sourceField: "missing" };
}

/**
 * NTUT department full-name <-> short-name aliases matching upstream department.json.
 */
export const DEPARTMENT_ALIAS_MAP: Record<string, string[]> = {
    "資訊工程": ["資工系", "資工所"],
    "資工": ["資工系", "資工所"],
    "電機工程": ["電機系", "電機所"],
    "電機": ["電機系", "電機所"],
    "電子工程": ["電子系", "電子所"],
    "電子": ["電子系", "電子所"],
    "光電工程": ["光電系", "光電所"],
    "光電": ["光電系", "光電所"],
    "機械工程": ["機械系", "機電所"],
    "機械": ["機械系", "機電所"],
    "車輛工程": ["車輛系", "車輛所"],
    "車輛": ["車輛系", "車輛所"],
    "能源與冷凍空調工程": ["能源冷凍空調系", "能源所"],
    "能源冷凍空調": ["能源冷凍空調系", "能源所"],
    "化學工程與生物科技": ["化工系", "化工所", "生化所"],
    "化學工程": ["化工系", "化工所", "生化所"],
    "化工與生技": ["化工系", "化工所", "生化所"],
    "材料及資源工程": ["材資系", "材料所", "資源所"],
    "材料與資源工程": ["材資系", "材料所", "資源所"],
    "材資": ["材資系", "材料所", "資源所"],
    "土木工程": ["土木系", "防災所"],
    "土木": ["土木系", "防災所"],
    "分子科學與工程": ["分子系", "高分所"],
    "分子": ["分子系", "高分所"],
    "工業工程與管理": ["工管系", "工管所"],
    "工管": ["工管系", "工管所"],
    "經營管理": ["經管系", "經管所"],
    "經管": ["經管系", "經管所"],
    "資訊與財金管理": ["資財系", "資財所"],
    "資財": ["資財系", "資財所"],
    "工業設計": ["工設系", "創新所"],
    "工設": ["工設系", "創新所"],
    "建築": ["建築系", "建都所"],
    "互動設計": ["互動系"],
    "互動": ["互動系"],
    "應用英文": ["英文系", "英文所"],
    "英文": ["英文系", "英文所"],
    "文化事業發展": ["文發系"],
    "文發": ["文發系"],
    "智慧自動化工程": ["智動科"],
    "智動": ["智動科"],
    "智慧財產權": ["智財所"],
    "智財": ["智財所"],
    "技術及職業教育": ["技職所"],
    "技職": ["技職所"],
    "製造科技": ["製科所"],
    "製科": ["製科所"],
    "自動化科技": ["自動化所"],
    "自動化": ["自動化所"],
    "環境工程與管理": ["環境所"],
    "環工": ["環境所"],
    "太空系統工程": ["太空所"],
    "太空": ["太空所"],
    "通識教育中心": ["通識中心"],
    "通識": ["通識中心"],
    "人文與社會科學學院": ["人文與社會科學學院"],
    "人社學院": ["人文與社會科學學院"]
};

function stripDepartmentSuffix(name: string): string {
    return name
        .replace(/(?:學士學位學程|碩士學位學程|博士學位學程|學位學程|學士班|碩士班|博士班|研究所|學系|學科|系|所|科)$/u, "")
        .trim();
}

/**
 * Expand a department query into equivalent NTUT department.json tokens,
 * respecting explicit 系 / 所 / 碩博班 suffix specificity when present.
 */
export function expandDepartmentQuery(query: string): string[] {
    const trimmed = toCleanString(query);
    if (!trimmed) return [];

    const wantsDept = /(?:學士班|學系|系|學科|科)$/u.test(trimmed);
    const wantsInst = /(?:研究所|碩士班|博士班|所)$/u.test(trimmed);
    const stem = stripDepartmentSuffix(trimmed);

    const out = new Set<string>([trimmed]);
    const aliases = Object.hasOwn(DEPARTMENT_ALIAS_MAP, trimmed)
        ? DEPARTMENT_ALIAS_MAP[trimmed]
        : Object.hasOwn(DEPARTMENT_ALIAS_MAP, stem)
        ? DEPARTMENT_ALIAS_MAP[stem]
        : undefined;
    if (aliases) {
        if (wantsDept && !wantsInst) {
            const deptOnly = aliases.filter((a) => /[系科]$/u.test(a));
            for (const a of deptOnly.length > 0 ? deptOnly : aliases) out.add(a);
        } else if (wantsInst && !wantsDept) {
            const instOnly = aliases.filter((a) => /所$/u.test(a));
            for (const a of instOnly.length > 0 ? instOnly : aliases) out.add(a);
        } else {
            for (const a of aliases) out.add(a);
        }
    }

    return Array.from(out);
}

/**
 * Match a department.json entry against a user query supporting full names and short aliases.
 */
export function matchesDepartment(
    dep: { name?: string; category?: string; class?: Array<{ name?: string }> },
    query: string
): boolean {
    const tokens = expandDepartmentQuery(query).map((t) => t.toLowerCase());
    if (tokens.length === 0) return false;

    const depName = (dep.name || "").toLowerCase();
    const depCategory = (dep.category || "").toLowerCase();
    const classNames = (dep.class || []).map((c) => (c.name || "").toLowerCase());

    return tokens.some(
        (tok) =>
            depName.includes(tok) ||
            depCategory.includes(tok) ||
            classNames.some((cn) => cn.includes(tok))
    );
}

function stripClassOrDeptSuffix(name: string): string {
    let current = name.replace(/^職/u, "").trim();
    for (let i = 0; i < 4; i++) {
        const next = current
            .replace(/(?:外國學生專班|外生專班|外生|專班)?[一二三四五六七][甲乙丙丁]?$/u, "")
            .replace(/(?:外國學生專班|外生專班|外生|學士班|碩士班|博士班|學士學位學程|碩士學位學程|博士學位學程|學位學程|研究所|博所|碩所|學系|學科|[系所科碩博])$/u, "")
            .trim();
        if (next === current || !next) break;
        current = next;
    }
    return current;
}

/**
 * Determine whether two department/class strings refer to the same NTUT department
 * (e.g. '資訊工程系' vs '資工系'/'資工三', '互動設計系' vs '互動外生四'),
 * without false substring matches like '工業工程與管理系' <-> '管理所'.
 */
export function departmentsReferToSame(deptA: string, deptB: string): boolean {
    const a = toCleanString(deptA);
    const b = toCleanString(deptB);
    if (!a || !b) return false;
    if (a.toLowerCase() === b.toLowerCase()) return true;

    const expandStems = (s: string): Set<string> => {
        const result = new Set<string>();
        const cleaned = stripClassOrDeptSuffix(s);
        if (cleaned) {
            result.add(cleaned.toLowerCase());
            for (const tok of expandDepartmentQuery(cleaned)) {
                const tokStem = stripClassOrDeptSuffix(tok);
                if (tokStem) result.add(tokStem.toLowerCase());
            }
        }
        for (const tok of expandDepartmentQuery(s)) {
            const tokStem = stripClassOrDeptSuffix(tok);
            if (tokStem) result.add(tokStem.toLowerCase());
        }
        return result;
    };

    const stemsA = expandStems(a);
    const stemsB = expandStems(b);
    for (const s of stemsA) {
        if (stemsB.has(s)) return true;
    }
    return false;
}

const DAY_KEY_MAP: Record<string, string> = {
    sun: "sun",
    sunday: "sun",
    "日": "sun",
    "星期日": "sun",
    "星期天": "sun",
    "週日": "sun",
    "周日": "sun",
    mon: "mon",
    monday: "mon",
    "一": "mon",
    "星期一": "mon",
    "週一": "mon",
    "周一": "mon",
    tue: "tue",
    tues: "tue",
    tuesday: "tue",
    "二": "tue",
    "星期二": "tue",
    "週二": "tue",
    "周二": "tue",
    wed: "wed",
    wednesday: "wed",
    "三": "wed",
    "星期三": "wed",
    "週三": "wed",
    "周三": "wed",
    thu: "thu",
    thur: "thu",
    thurs: "thu",
    thursday: "thu",
    "四": "thu",
    "星期四": "thu",
    "週四": "thu",
    "周四": "thu",
    fri: "fri",
    friday: "fri",
    "五": "fri",
    "星期五": "fri",
    "週五": "fri",
    "周五": "fri",
    sat: "sat",
    saturday: "sat",
    "六": "sat",
    "星期六": "sat",
    "週六": "sat",
    "周六": "sat"
};

const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_CANONICAL_DAYS = new Set(["sun", "mon", "tue", "wed", "thu", "fri", "sat"]);

/**
 * Normalize a single day key (e.g. 'Mon', '週三', '星期五') to a 3-letter lowercase key ('mon'..'sun').
 * Returns empty string for unsafe prototype keys.
 */
export function normalizeDayKey(rawDay: string): string {
    const lower = toCleanString(rawDay).toLowerCase();
    if (!lower || UNSAFE_OBJECT_KEYS.has(lower)) return "";
    return Object.hasOwn(DAY_KEY_MAP, lower) ? DAY_KEY_MAP[lower] : lower;
}

/**
 * Strictly validate and normalize a user-supplied weekday->periods map (e.g. free_time_slots, custom_busy_slots).
 * Rejects non-objects, unrecognized weekday keys, and non-array period values.
 */
export function validateTimeSlotsMap(paramName: string, slots: unknown): Record<string, string[]> {
    if (!slots || typeof slots !== "object" || Array.isArray(slots)) {
        throw new ValidationError(
            paramName,
            `${paramName} 必須為星期對節次陣列的物件，例如 {'mon': ['1', '2']}。`
        );
    }

    const normalized: Record<string, string[]> = {};
    for (const [rawDay, rawPeriods] of Object.entries(slots)) {
        const dayKey = normalizeDayKey(rawDay);
        if (!dayKey || !VALID_CANONICAL_DAYS.has(dayKey)) {
            throw new ValidationError(
                paramName,
                `${paramName} 包含無效的星期鍵值 '${rawDay}'，請使用 sun/mon/tue/wed/thu/fri/sat 或 週一～週日。`
            );
        }
        if (!Array.isArray(rawPeriods)) {
            throw new ValidationError(
                paramName,
                `${paramName}['${rawDay}'] 必須為節次陣列，例如 ['1', '2']。`
            );
        }
        const periods: string[] = [];
        for (const p of rawPeriods) {
            if (typeof p !== "string" && (typeof p !== "number" || !Number.isFinite(p))) {
                throw new ValidationError(
                    paramName,
                    `${paramName}['${rawDay}'] 包含無效的節次值，請提供有效字串或數字節次。`
                );
            }
            const cleanP = toCleanString(p).toUpperCase();
            if (!cleanP) {
                throw new ValidationError(
                    paramName,
                    `${paramName}['${rawDay}'] 包含無效的節次值，請提供有效字串或數字節次。`
                );
            }
            if (!periods.includes(cleanP)) {
                periods.push(cleanP);
            }
        }
        if (!Object.hasOwn(normalized, dayKey)) {
            normalized[dayKey] = [];
        }
        for (const p of periods) {
            if (!normalized[dayKey].includes(p)) {
                normalized[dayKey].push(p);
            }
        }
    }
    return normalized;
}

/**
 * Normalize a day->periods map to lowercase 3-letter day keys and trimmed uppercase string periods.
 */
export function normalizeTimeSlotsMap(slots: Record<string, any> | undefined): Record<string, string[]> {
    const normalized: Record<string, string[]> = {};
    if (!slots || typeof slots !== "object" || Array.isArray(slots)) return normalized;

    for (const [rawDay, rawPeriods] of Object.entries(slots)) {
        const dayKey = normalizeDayKey(rawDay);
        if (!dayKey || !Array.isArray(rawPeriods)) continue;
        const periods = rawPeriods
            .map((p) => toCleanString(p).toUpperCase())
            .filter((p) => p.length > 0);
        if (!Object.hasOwn(normalized, dayKey)) {
            normalized[dayKey] = [];
        }
        for (const p of periods) {
            if (!normalized[dayKey].includes(p)) {
                normalized[dayKey].push(p);
            }
        }
    }
    return normalized;
}

/**
 * Match upstream course language values ('', '英語', '中英雙語') against user queries
 * including '中文', '英語', 'English', 'EMI', '雙語', etc.
 */
export function matchesLanguage(rawLanguage: string | undefined, query: string): boolean {
    const raw = toCleanString(rawLanguage);
    const q = toCleanString(query);
    if (!q) return true;
    const ql = q.toLowerCase();

    if (["中文", "國語", "華語", "chinese", "zh", "zh-tw", "zh_tw"].includes(ql)) {
        return raw === "" || raw.includes("中");
    }
    if (["英語", "英文", "全英語", "全英文", "emi", "english", "en"].includes(ql)) {
        return raw.includes("英") || raw.toLowerCase().includes("english");
    }
    if (["雙語", "中英雙語", "bilingual"].includes(ql)) {
        return raw.includes("雙語") || raw.toLowerCase().includes("bilingual");
    }

    return raw.toLowerCase().includes(ql);
}
