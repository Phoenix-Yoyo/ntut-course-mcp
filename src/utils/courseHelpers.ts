// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { Course, MicroProgram } from "../types/index.js";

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
    const cleaned = (className || "").replace(/博雅/g, "");
    if (!cleaned) return false;
    return (
        /(?:碩|博士|博班|博所|博[一二三四五六七]|研究所|\(研\)|（研）|EMBA|在職專班)/i.test(cleaned) ||
        /所(?=[一二三四甲乙丙丁(（]|$)/.test(cleaned)
    );
}

/**
 * Determine whether a course belongs to graduate level using division metadata and class names.
 */
export function isGraduateCourse(course: Course): boolean {
    return (
        course._division === "研究所" ||
        Boolean(course._divisions?.includes("研究所")) ||
        (course.class || []).some((cls) => isGraduateClassName(cls.name))
    );
}

/**
 * Determine whether a course belongs to the extension division (進修部).
 */
export function isExtensionCourse(course: Course): boolean {
    return (
        course._division === "進修部" ||
        Boolean(course._divisions?.includes("進修部")) ||
        (course.class || []).some((cls) => cls.name.includes("進修") || cls.name.includes("夜"))
    );
}

/**
 * Convert raw NTUT courseType symbol to a human-readable Chinese label.
 */
export function getCourseTypeLabel(rawCourseType?: string): string {
    if (!rawCourseType) return "";
    return COURSE_TYPE_LABELS[rawCourseType] || rawCourseType;
}

/**
 * Match a raw courseType value against NTUT symbols, Chinese labels, or English aliases.
 */
export function matchesCourseType(rawCourseType: string | undefined, query: string): boolean {
    const raw = (rawCourseType || "").trim();
    const q = (query || "").trim();
    if (!raw || !q) return false;
    if (raw === q) return true;

    const normalizedQuery = q.toLowerCase();
    const accepted = COURSE_TYPE_QUERY_MAP[normalizedQuery] || COURSE_TYPE_QUERY_MAP[q];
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
    const key = (identifier || "").trim().toUpperCase();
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
