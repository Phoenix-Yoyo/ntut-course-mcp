// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { ToolDefinition } from "../types/index.js";
import { defaultCourseService } from "../services/courseService.js";
import { defaultApiClient } from "../services/apiClient.js";
import { ValidationError } from "../types/errors.js";
import {
    findMatchingCourses,
    normalizeDayKey,
    normalizeTimeSlotsMap,
    normalizeYearSem,
    toCleanString,
    validateTimeSlotsMap
} from "../utils/courseHelpers.js";

const roundMetric = (n: number): number => Math.round(n * 10000) / 10000;
const parseNonNegativeMetric = (raw: unknown): number => {
    const n = parseFloat(toCleanString(raw));
    return Number.isFinite(n) && n > 0 ? roundMetric(n) : 0;
};

const DAY_INDEX_MAP: Record<string, number> = {
    sun: 0,
    mon: 1,
    tue: 2,
    wed: 3,
    thu: 4,
    fri: 5,
    sat: 6
};

/**
 * Align a YYYYMMDD semester start date forward to the first occurrence of the target weekday.
 */
function alignStartDateToDay(startDateStr: string, dayKey: string): string {
    if (!Object.hasOwn(DAY_INDEX_MAP, dayKey) || !/^\d{8}$/.test(startDateStr)) {
        return startDateStr;
    }
    const targetDow = DAY_INDEX_MAP[dayKey];
    const y = parseInt(startDateStr.slice(0, 4), 10);
    const m = parseInt(startDateStr.slice(4, 6), 10) - 1;
    const d = parseInt(startDateStr.slice(6, 8), 10);
    const date = new Date(Date.UTC(y, m, d));
    const delta = (targetDow - date.getUTCDay() + 7) % 7;
    date.setUTCDate(date.getUTCDate() + delta);
    return `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(
        date.getUTCDate()
    ).padStart(2, "0")}`;
}

/**
 * Parse a calendar event start date in Taiwan time (UTC+8), supporting both date-only strings
 * (e.g. "2026-09-07") and ISO timestamps ("2026-09-07T00:00:00+08:00" or "2026-09-06T16:00:00.000Z").
 */
function parseTaiwanCalendarDate(raw: unknown): { year: number; month: number; day: number } | null {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
    if (dateOnly) {
        return {
            year: parseInt(dateOnly[1], 10),
            month: parseInt(dateOnly[2], 10),
            day: parseInt(dateOnly[3], 10)
        };
    }
    const parsed = new Date(trimmed);
    if (Number.isNaN(parsed.getTime())) return null;
    const taiwan = new Date(parsed.getTime() + 8 * 60 * 60 * 1000);
    return {
        year: taiwan.getUTCFullYear(),
        month: taiwan.getUTCMonth() + 1,
        day: taiwan.getUTCDate()
    };
}

const PERIOD_TIMES: Record<string, { s: string; e: string }> = {
    "1": { s: "081000", e: "090000" },
    "2": { s: "091000", e: "100000" },
    "3": { s: "101000", e: "110000" },
    "4": { s: "111000", e: "120000" },
    "N": { s: "121000", e: "130000" },
    "Z": { s: "121000", e: "130000" },
    "5": { s: "131000", e: "140000" },
    "6": { s: "141000", e: "150000" },
    "7": { s: "151000", e: "160000" },
    "8": { s: "161000", e: "170000" },
    "9": { s: "171000", e: "180000" },
    "A": { s: "183000", e: "192000" },
    "B": { s: "192000", e: "201000" },
    "C": { s: "202000", e: "211000" },
    "D": { s: "211000", e: "220000" }
};

const DAY_MAP: Record<string, string> = {
    sun: "SU",
    mon: "MO",
    tue: "TU",
    wed: "WE",
    thu: "TH",
    fri: "FR",
    sat: "SA"
};

export const scheduleTools: ToolDefinition[] = [
    {
        name: "validate_schedule",
        description: "Validates a schedule (checks time conflicts against courses and custom busy slots, computes credits and hours).",
        inputSchema: {
            type: "object",
            properties: {
                year: { type: "string" },
                sem: { type: "string" },
                course_codes: {
                    type: "array",
                    items: { type: "string" },
                    description: "List of 7-char subject codes (code) or unique 6-digit section IDs (id). For multi-section courses, pass the 6-digit id to specify an exact section."
                },
                custom_busy_slots: {
                    type: "object",
                    description: "User busy times to check against, e.g. {'wed':['3','4'], 'fri':['5']}"
                }
            },
            required: ["year", "sem", "course_codes"]
        },
        handler: async (args: any) => {
            const { year: rawYear, sem: rawSem, course_codes, custom_busy_slots } = args;
            const { year, sem } = normalizeYearSem(rawYear, rawSem);
            if (!Array.isArray(course_codes)) {
                throw new ValidationError("course_codes", "請輸入完整的選課代碼陣列。");
            }
            const normBusy =
                custom_busy_slots !== undefined
                    ? validateTimeSlotsMap("custom_busy_slots", custom_busy_slots)
                    : null;
            const cleanCodes = course_codes.map(toCleanString).filter(Boolean);

            const courses = await defaultCourseService.getSemesterCourses(year, sem);
            const schedule: any[] = [];
            let totalCredits = 0;
            let totalHours = 0;
            const notFound: string[] = [];
            const conflicts: string[] = [];
            const warnings: string[] = [];
            const ambiguousCodes: any[] = [];
            const seenSectionIds = new Set<string>();
            const seenSubjectCodes = new Map<string, { id: string; name: string }>();
            const timeMap: Record<string, Record<string, string>> = Object.create(null);

            // Register custom busy slots (validated and normalized day keys / uppercase string periods)
            if (normBusy) {
                for (const day of Object.keys(normBusy)) {
                    if (!timeMap[day]) timeMap[day] = Object.create(null);
                    for (const period of normBusy[day]) {
                        timeMap[day][period] = "自訂忙碌時段 (USER_BUSY_SLOT)";
                    }
                }
            }

            for (const code of cleanCodes) {
                const matches = findMatchingCourses(courses, code);
                if (matches.length === 0) {
                    notFound.push(code);
                    continue;
                }

                const c = matches[0];
                const courseName = toCleanString(c.name?.zh) || toCleanString(c.name?.en) || toCleanString(c.code);
                const dedupKey = c.id || c.code;
                if (seenSectionIds.has(dedupKey)) {
                    warnings.push(
                        `代碼 '${code}' 對應之課程「${courseName}」（id: ${dedupKey}）已在課表中，已略過重複計入與自我衝堂檢查。`
                    );
                    continue;
                }
                seenSectionIds.add(dedupKey);
                const codeKey = (c.code || "").trim().toUpperCase();
                if (codeKey) {
                    const prevSameCode = seenSubjectCodes.get(codeKey);
                    if (prevSameCode && prevSameCode.id !== (c.id || c.code)) {
                        warnings.push(
                            `重複科目警告：課表中同時包含同學期相同科目代碼 (${c.code}) 的不同班別（${courseName} id: ${c.id} 與 ${prevSameCode.name} id: ${prevSameCode.id}），請確認是否誤選同課兩班。`
                        );
                    } else if (!prevSameCode) {
                        seenSubjectCodes.set(codeKey, { id: c.id || c.code, name: courseName });
                    }
                }

                if (matches.length > 1) {
                    warnings.push(
                        `代碼 '${code}' 對應 ${matches.length} 個班別，目前僅暫以第一筆（id: ${c.id}，${courseName}）檢查衝堂。請改傳 6 碼開課課號 (id) 以精準指定班別。`
                    );
                    ambiguousCodes.push({
                        input: code,
                        matched_count: matches.length,
                        used_id: c.id,
                        all_sections: matches.map((m) => ({
                            id: m.id,
                            code: m.code,
                            name: toCleanString(m.name?.zh) || toCleanString(m.name?.en) || toCleanString(m.code),
                            classes: (m.class || []).map((cls) => cls?.name).filter(Boolean),
                            teachers: (m.teacher || []).map((t) => t?.name).filter(Boolean),
                            time: m.time
                        }))
                    });
                }

                schedule.push({
                    id: c.id,
                    code: c.code,
                    name: courseName,
                    classes: (c.class || []).map((cls) => cls?.name).filter(Boolean),
                    credit: c.credit,
                    hours: c.hours,
                    time: c.time
                });

                totalCredits = roundMetric(totalCredits + parseNonNegativeMetric(c.credit));
                totalHours = roundMetric(totalHours + parseNonNegativeMetric(c.hours));

                const normCourseTime = normalizeTimeSlotsMap(c.time);
                for (const day of Object.keys(normCourseTime)) {
                    if (!timeMap[day]) timeMap[day] = Object.create(null);
                    for (const period of normCourseTime[day]) {
                        if (timeMap[day][period]) {
                            conflicts.push(
                                `星期${day.toUpperCase()} 第 ${period} 節衝突：${timeMap[day][period]} 與 ${courseName} (${c.code})`
                            );
                        } else {
                            timeMap[day][period] = `${courseName} (${c.code})`;
                        }
                    }
                }
            }

            const isValid = conflicts.length === 0 && notFound.length === 0;
            return {
                status: isValid ? "VALID" : "INVALID",
                is_conflict_free: conflicts.length === 0,
                totalCredits,
                totalHours,
                conflicts,
                notFound,
                warnings,
                ambiguous_codes: ambiguousCodes,
                schedule
            };
        }
    },
    {
        name: "export_schedule_ics",
        description: "Export schedule to standard iCalendar (.ics) format compatible with Google Calendar and Apple Calendar.",
        inputSchema: {
            type: "object",
            properties: {
                year: { type: "string" },
                sem: { type: "string" },
                course_codes: { type: "array", items: { type: "string" } }
            },
            required: ["year", "sem", "course_codes"]
        },
        handler: async (args: any) => {
            const { year: rawYear, sem: rawSem, course_codes } = args;
            const { year, sem } = normalizeYearSem(rawYear, rawSem);
            if (!Array.isArray(course_codes)) {
                throw new ValidationError("course_codes", "請提供欲匯出行事曆之課號陣列。");
            }
            const cleanCodes = course_codes.map(toCleanString).filter(Boolean);

            const courses = await defaultCourseService.getSemesterCourses(year, sem);
            const now = new Date();
            let startDateStr = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(
                now.getDate()
            ).padStart(2, "0")}`;

            const baseYear = parseInt(year, 10);
            if (!isNaN(baseYear)) {
                const expectedStartYear = sem === "1" ? baseYear + 1911 : baseYear + 1912;
                const expectedStartMonth = sem === "1" ? 9 : sem === "2" ? 2 : 7;
                startDateStr =
                    sem === "1"
                        ? `${expectedStartYear}0901`
                        : sem === "2"
                        ? `${expectedStartYear}0201`
                        : `${expectedStartYear}0701`;

                try {
                    const cal = await defaultApiClient.fetchJson("/calendar.json", { allow404: true });
                    if (cal && Array.isArray(cal)) {
                        const startEvents = cal.filter(
                            (e: any) =>
                                e &&
                                typeof e.summary === "string" &&
                                (e.summary.includes("開學") || e.summary.includes("正式上課"))
                        );
                        const matchedEvent = startEvents.find((e: any) => {
                            const parsed = parseTaiwanCalendarDate(e?.start);
                            if (parsed === null || parsed.year !== expectedStartYear) return false;
                            const summary = toCleanString(e?.summary);
                            if (sem === "3") {
                                if (!summary.includes("暑")) return false;
                            } else if (summary.includes("暑")) {
                                return false;
                            }
                            return Math.abs(parsed.month - expectedStartMonth) <= 1;
                        });
                        if (matchedEvent) {
                            const parsed = parseTaiwanCalendarDate(matchedEvent.start);
                            if (parsed) {
                                startDateStr = `${parsed.year}${String(parsed.month).padStart(2, "0")}${String(
                                    parsed.day
                                ).padStart(2, "0")}`;
                            }
                        }
                    }
                } catch {
                    // Fallback to approximated date
                }
            }

            const icsWarnings: string[] = [];
            const exportedKeys = new Set<string>();
            const seenSubjectCodes = new Map<string, { id: string; name: string }>();
            let eventsIcs = "";
            const sanitizeIcsLine = (s: string) => String(s || "").replace(/[\r\n]+/g, " ");
            const escapeIcsText = (s: string) =>
                sanitizeIcsLine(s)
                    .replace(/\\/g, "\\\\")
                    .replace(/;/g, "\\;")
                    .replace(/,/g, "\\,");

            for (const code of cleanCodes) {
                const matches = findMatchingCourses(courses, code);
                if (matches.length === 0) {
                    icsWarnings.push(`Course code '${code}' not found in ${year}/${sem}.`);
                    continue;
                }
                const c = matches[0];
                const courseName = toCleanString(c.name?.zh) || toCleanString(c.name?.en) || toCleanString(c.code);
                const dedupKey = c.id || c.code;
                if (exportedKeys.has(dedupKey)) {
                    icsWarnings.push(`Duplicate course '${code}' (id: ${dedupKey}) skipped to avoid duplicate calendar events.`);
                    continue;
                }
                exportedKeys.add(dedupKey);
                const codeKey = (c.code || "").trim().toUpperCase();
                if (codeKey) {
                    const prevSameCode = seenSubjectCodes.get(codeKey);
                    if (prevSameCode && prevSameCode.id !== (c.id || c.code)) {
                        icsWarnings.push(
                            `Duplicate subject code '${c.code}' across different sections (${prevSameCode.id} and ${c.id || c.code}) in ${year}/${sem}.`
                        );
                    } else if (!prevSameCode) {
                        seenSubjectCodes.set(codeKey, { id: c.id || c.code, name: courseName });
                    }
                }

                const isAmbiguous = matches.length > 1;
                if (isAmbiguous) {
                    icsWarnings.push(
                        `Code '${code}' matched ${matches.length} sections; exported first section (id: ${c.id}). Use 6-digit id for exact section.`
                    );
                }

                const emittedDayPeriods = new Set<string>();
                for (const rawDay of Object.keys(c.time || {})) {
                    const day = normalizeDayKey(rawDay);
                    const periods = c.time[rawDay];
                    if (!Array.isArray(periods) || periods.length === 0) continue;
                    if (!day || !Object.hasOwn(DAY_MAP, day)) {
                        icsWarnings.push(`Unrecognized weekday '${rawDay}' for course ${courseName} (${c.code}); skipped.`);
                        continue;
                    }
                    const byDay = DAY_MAP[day];
                    const eventDateStr = alignStartDateToDay(startDateStr, day);
                    const dtStamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");

                    for (const rawP of periods) {
                        const p = toCleanString(rawP).toUpperCase();
                        if (!p) continue;
                        const dpKey = `${day}:${p}`;
                        if (emittedDayPeriods.has(dpKey)) continue;
                        emittedDayPeriods.add(dpKey);
                        const pt = Object.hasOwn(PERIOD_TIMES, p) ? PERIOD_TIMES[p] : undefined;
                        if (!pt) {
                            icsWarnings.push(`Unrecognized period '${p}' for course ${courseName} (${c.code}) on ${day}.`);
                            continue;
                        }
                        const locations = (c.classroom || []).map((cr: any) => cr?.name || "").filter(Boolean).join(", ");
                        const descLine = isAmbiguous
                            ? `DESCRIPTION:${escapeIcsText(`WARNING: Code '${code}' matched ${matches.length} sections; exported id ${c.id}. Pass 6-digit id to specify another section.`)}\n`
                            : "";
                        eventsIcs +=
                            `BEGIN:VEVENT\n` +
                            `UID:${sanitizeIcsLine(c.id || c.code)}-${day}-${p}@ntut\n` +
                            `DTSTAMP:${dtStamp}\n` +
                            `SUMMARY:${escapeIcsText(courseName)}\n` +
                            `RRULE:FREQ=WEEKLY;BYDAY=${byDay}\n` +
                            `DTSTART:${eventDateStr}T${pt.s}\n` +
                            `DTEND:${eventDateStr}T${pt.e}\n` +
                            `LOCATION:${escapeIcsText(locations)}\n` +
                            descLine +
                            `END:VEVENT\n`;
                    }
                }
            }

            let ics =
                "BEGIN:VCALENDAR\nVERSION:2.0\nPRODID:-//NTUT Course MCP//EN\n" +
                "X-WR-CALDESC:NTUT course data is not licensed under this project's MIT License; verify official information with NTUT.\n" +
                "URL:https://github.com/gnehs/ntut-course-crawler-node\n";
            for (const warning of icsWarnings) {
                ics += `X-NTUT-WARNING:${sanitizeIcsLine(warning)}\n`;
            }
            ics += eventsIcs;
            ics += "END:VCALENDAR";
            return ics;
        }
    },
    {
        name: "get_classroom_location",
        description: "Extract classroom and building information for specific courses.",
        inputSchema: {
            type: "object",
            properties: {
                year: { type: "string" },
                sem: { type: "string" },
                course_codes: { type: "array", items: { type: "string" } }
            },
            required: ["year", "sem", "course_codes"]
        },
        handler: async (args: any) => {
            const { year: rawYear, sem: rawSem, course_codes } = args;
            const { year, sem } = normalizeYearSem(rawYear, rawSem);
            if (!Array.isArray(course_codes)) {
                throw new ValidationError("course_codes", "請提供欲查詢的課號清單。");
            }
            const cleanCodes = course_codes.map(toCleanString).filter(Boolean);

            const courses = await defaultCourseService.getSemesterCourses(year, sem);
            return cleanCodes.flatMap<any>((code: string) => {
                const matches = findMatchingCourses(courses, code);
                if (matches.length === 0) {
                    return [{
                        code,
                        status: "NOT_FOUND",
                        message: `在 ${year}/${sem} 查無此課號`
                    }];
                }
                return matches.map((c) => ({
                    id: c.id,
                    code: c.code,
                    name: toCleanString(c.name?.zh) || toCleanString(c.name?.en) || toCleanString(c.code),
                    classes: (c.class || []).map((cls) => cls?.name).filter(Boolean).join(", "),
                    teachers: (c.teacher || []).map((t) => t?.name).filter(Boolean).join(", "),
                    time: c.time,
                    classrooms: (c.classroom || [])
                        .filter((cr: any) => cr && typeof cr === "object" && toCleanString(cr.name))
                        .map((cr: any) => {
                            const name = toCleanString(cr.name);
                            const room = toCleanString(cr.room);
                            return room ? `${name} (${room})` : name;
                        }),
                    ...(matches.length > 1
                        ? {
                              matched_sections_count: matches.length,
                              warning: `代碼 '${code}' 對應 ${matches.length} 個班別，已列出全部班別；若只需查詢特定班別請改傳 6 碼開課課號 (id)。`
                          }
                        : {})
                }));
            });
        }
    }
];
