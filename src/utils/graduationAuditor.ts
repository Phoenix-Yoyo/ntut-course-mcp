// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import {
    Course,
    GraduationRulesInput,
    GraduationAuditReport,
    CategoryAuditResult,
    AppliedCourseRecord,
    GraduationCategoryRule
} from "../types/index.js";
import { ValidationError } from "../types/errors.js";
import {
    departmentsReferToSame,
    findMatchingCourses,
    hasSingleTermSequenceSuffix,
    matchesCourseType,
    normalizeCourseTitleKey,
    parseYearSem,
    toCleanString
} from "./courseHelpers.js";

const roundCredits = (n: number): number => Math.round(n * 10000) / 10000;

interface CourseWithCredit {
    course: Course;
    credit: number;
    normName: string;
    input: string;
    matchedBy: "id" | "code";
}

interface SeenCourseEntry {
    input: string;
    matchedBy: "id" | "code";
    id?: string;
    code: string;
    sem?: string;
    parsedSem: { year: number; term: "1" | "2" | "3" } | null;
    name: string;
    normName: string;
}

export class GraduationAuditor {
    /**
     * Audit a student's taken courses against comprehensive graduation rules.
     */
    public static audit(
        rules: GraduationRulesInput,
        takenCourseCodes: string[],
        allCoursesCatalog: Course[]
    ): GraduationAuditReport {
        const auditNotes: string[] = [];
        const allowOverflow = rules.allow_elective_overflow ?? true;
        const repeatableCodes = new Set(
            Array.isArray(rules.repeatable_codes)
                ? rules.repeatable_codes.map((c) => toCleanString(c).toUpperCase()).filter(Boolean)
                : []
        );

        // 1. Resolve taken courses from catalog
        const resolvedCourses: CourseWithCredit[] = [];
        const notFoundCodes: string[] = [];

        for (const rawCode of takenCourseCodes) {
            const code = toCleanString(rawCode);
            if (!code) continue;
            const match = findMatchingCourses(allCoursesCatalog, code)[0];
            if (match) {
                const parsedCredit = parseFloat(match.credit);
                const credit = Number.isFinite(parsedCredit) && parsedCredit > 0 ? roundCredits(parsedCredit) : 0;
                const rawUpper = code.toUpperCase();
                const idUpper = (match.id || "").trim().toUpperCase();
                const matchedBy: "id" | "code" = idUpper && idUpper === rawUpper ? "id" : "code";
                const primaryName = toCleanString(match.name?.zh) || toCleanString(match.name?.en);
                resolvedCourses.push({
                    course: match,
                    credit,
                    normName: normalizeCourseTitleKey(primaryName),
                    input: code,
                    matchedBy
                });
            } else {
                notFoundCodes.push(code);
            }
        }

        if (notFoundCodes.length > 0) {
            auditNotes.push(`有 ${notFoundCodes.length} 門課程在歷史資料庫中查無詳細資料：${notFoundCodes.join(", ")}，無法解析學分數，已列於 unused_courses。`);
        }

        // 2. Deduplicate: distinguish multi-semester shared-code courses (via distinct 6-digit ids) from retakes
        // Stabilize order among items sharing the same codeKey (putting "id" before "code", regular terms before summer,
        // repeatable_codes entries after non-repeatable entries, and missing-sem last) so input ordering never alters results.
        const orderedCourses = [...resolvedCourses];
        const isItemRepeatable = (item: CourseWithCredit): boolean => {
            const idKey = (item.course.id || "").trim().toUpperCase();
            const codeKey = (item.course.code || "").trim().toUpperCase();
            return Boolean((idKey && repeatableCodes.has(idKey)) || (codeKey && repeatableCodes.has(codeKey)));
        };
        const idOrderPriority = (item: CourseWithCredit): number => {
            if (item.matchedBy !== "id") return 4;
            const parsed = parseYearSem(item.course._yearSem);
            if (!parsed) return 3;
            const idKey = (item.course.id || "").trim().toUpperCase();
            if (idKey && repeatableCodes.has(idKey)) return 2;
            return parsed.term === "3" ? 1 : 0;
        };

        const slotsByCode = new Map<string, number[]>();
        for (let i = 0; i < orderedCourses.length; i++) {
            const item = orderedCourses[i];
            if (item.credit === 0) continue;
            const codeKey = (item.course.code || "").trim().toUpperCase();
            if (!codeKey) continue;
            const slots = slotsByCode.get(codeKey) || [];
            slots.push(i);
            slotsByCode.set(codeKey, slots);
        }
        for (const slots of slotsByCode.values()) {
            if (slots.length <= 1) continue;
            const sortedItems = slots
                .map((idx, pos) => ({
                    item: orderedCourses[idx],
                    prio: idOrderPriority(orderedCourses[idx]),
                    pos
                }))
                .sort((a, b) => a.prio - b.prio || a.pos - b.pos)
                .map((entry) => entry.item);
            for (let k = 0; k < slots.length; k++) {
                orderedCourses[slots[k]] = sortedItems[k];
            }
        }

        // Also stabilize same-normName entries across different codes so repeatable_codes items run after non-repeatable items
        const slotsByName = new Map<string, number[]>();
        for (let i = 0; i < orderedCourses.length; i++) {
            const item = orderedCourses[i];
            if (item.credit === 0 || !item.normName) continue;
            const slots = slotsByName.get(item.normName) || [];
            slots.push(i);
            slotsByName.set(item.normName, slots);
        }
        for (const slots of slotsByName.values()) {
            if (slots.length <= 1) continue;
            const distinctCodes = new Set(slots.map((idx) => (orderedCourses[idx].course.code || "").trim().toUpperCase()));
            if (distinctCodes.size <= 1) continue;
            const sortedItems = slots
                .map((idx, pos) => ({
                    item: orderedCourses[idx],
                    repPrio: isItemRepeatable(orderedCourses[idx]) ? 1 : 0,
                    pos
                }))
                .sort((a, b) => a.repPrio - b.repPrio || a.pos - b.pos)
                .map((entry) => entry.item);
            for (let k = 0; k < slots.length; k++) {
                orderedCourses[slots[k]] = sortedItems[k];
            }
        }

        const getCourseName = (item: CourseWithCredit): string =>
            toCleanString(item.course.name?.zh) ||
            toCleanString(item.course.name?.en) ||
            toCleanString(item.course.code) ||
            item.input;

        const validCourses: CourseWithCredit[] = [];
        const seenBySemId = new Map<string, SeenCourseEntry>();
        const seenByCode = new Map<string, SeenCourseEntry[]>();
        const seenByName = new Map<string, SeenCourseEntry[]>();
        const duplicatedExcluded: Array<{ id?: string; code: string; name: string; credit: number; sem?: string; reason: string }> = [];

        const pushExcluded = (item: CourseWithCredit, credit: number, reason: string) => {
            duplicatedExcluded.push({
                ...(item.course.id ? { id: item.course.id } : {}),
                code: item.course.code,
                name: getCourseName(item),
                credit,
                ...(item.course._yearSem ? { sem: item.course._yearSem } : {}),
                reason
            });
        };

        for (const item of orderedCourses) {
            const courseName = getCourseName(item);
            // Zero-credit courses (e.g. Physical Education, Military Training) do not count towards total graduation credits
            if (item.credit === 0) {
                pushExcluded(item, 0, "0 學分課程（如體育、軍訓、服務學習），依規定不計入畢業總學分數。");
                continue;
            }

            const idKey = (item.course.id || "").trim().toUpperCase();
            const codeKey = (item.course.code || "").trim().toUpperCase();
            const semKey = toCleanString(item.course._yearSem);
            const parsedSem = parseYearSem(semKey);
            const semIdKey = idKey ? `${semKey}:${idKey}` : "";

            const exactOffering = semIdKey ? seenBySemId.get(semIdKey) : undefined;
            const prevCodeEntries = codeKey ? seenByCode.get(codeKey) || [] : [];

            // Case 1: Exact same (semester, 6-digit id) offering (both passed by 6-digit id)
            if (exactOffering && item.matchedBy === "id" && exactOffering.matchedBy === "id") {
                pushExcluded(
                    item,
                    item.credit,
                    `重複修習相同開課 (${item.course.id}${semKey ? `，${semKey}` : ""})，依學則僅採計一次學分。`
                );
                continue;
            }

            // Case 2: Same bare 7-char code passed twice (ambiguous: retake vs multi-semester)
            const prevBareCode = prevCodeEntries.find((e) => e.matchedBy === "code");
            if (item.matchedBy === "code" && prevBareCode) {
                pushExcluded(
                    item,
                    item.credit,
                    `7 碼科目代碼 '${item.course.code}'（${courseName}）重複傳入，系統無法分辨為重修／誤填或上下學期共用代碼之不同修課，依學則暫排除不重複採計；若為上下學期各修一次（皆須計入），請改傳各學期的 6 碼開課課號 (id)。`
                );
                continue;
            }

            // Case 3: Mixed 6-digit id and bare 7-char code for the same subject
            if (
                (item.matchedBy === "code" && prevCodeEntries.length > 0) ||
                (item.matchedBy === "id" && prevBareCode)
            ) {
                const existing = item.matchedBy === "code" ? prevCodeEntries[0] : prevBareCode!;
                pushExcluded(
                    item,
                    item.credit,
                    `課程「${courseName}」（輸入: ${item.input}，code: ${item.course.code}${item.course.id ? `, id: ${item.course.id}` : ""}）與已採計項目（輸入: ${existing.input}）混用 6 碼課號與 7 碼代碼，暫排除避免重複採計；若為上下學期各修一次，請兩筆皆改傳各自學期的 6 碼開課課號 (id)。`
                );
                continue;
            }

            const pendingAuditNotes: string[] = [];

            // Case 4: Both passed as DIFFERENT (semester, 6-digit id) sharing the same 7-char code
            if (item.matchedBy === "id" && prevCodeEntries.length > 0) {
                const isExplicitRepeatable =
                    (Boolean(codeKey) && repeatableCodes.has(codeKey)) ||
                    (Boolean(idKey) && repeatableCodes.has(idKey));

                // 4a: Missing valid semester info on current or any previous entry
                if (!parsedSem || prevCodeEntries.some((prev) => !prev.parsedSem)) {
                    pushExcluded(
                        item,
                        item.credit,
                        `課程「${courseName}」（6 碼課號: ${item.course.id}，code: ${item.course.code}）缺少完整學期資訊，無法確認是否為跨學期修課，暫排除不重複採計學分。`
                    );
                    continue;
                }

                // 4b: Same-semester different section -> ALWAYS exclude (even if repeatable_codes)
                const sameSemEntry = prevCodeEntries.find((prev) => prev.sem === semKey);
                if (sameSemEntry) {
                    pushExcluded(
                        item,
                        item.credit,
                        `同學期相同科目代碼 (${item.course.code}) 之不同班別 (${item.course.id} / ${sameSemEntry.id})，不可重複採計畢業學分。`
                    );
                    continue;
                }

                // 4c: Automatic retake guards when not explicitly listed in rules.repeatable_codes
                // Only compare against previous entries with the same course name (or unknown name),
                // so unrelated courses sharing a generic placeholder code (e.g. cross-school 0199998) do not interfere.
                const sameNamePrevEntries = prevCodeEntries.filter(
                    (prev) => !prev.normName || !item.normName || prev.normName === item.normName
                );
                if (!isExplicitRepeatable && sameNamePrevEntries.length > 0) {
                    // 4c-i: Summer session ("3") -> treat as retake
                    if (parsedSem.term === "3" || sameNamePrevEntries.some((prev) => prev.parsedSem!.term === "3")) {
                        pushExcluded(
                            item,
                            item.credit,
                            `課程「${courseName}」（6 碼課號: ${item.course.id}，${semKey}）涉及暑修學期與相同科目代碼 (${item.course.code}) 之其他修課，推定為重修不重複採計；若確為可重複採計課程，請加入 rules.repeatable_codes。`
                        );
                        continue;
                    }

                    // 4c-ii: Same term across different years (1+1 or 2+2) -> treat as retake
                    const sameTermPrev = sameNamePrevEntries.find((prev) => prev.parsedSem!.term === parsedSem.term);
                    if (sameTermPrev) {
                        pushExcluded(
                            item,
                            item.credit,
                            `課程「${courseName}」（6 碼課號: ${item.course.id}，${semKey}）與 ${sameTermPrev.sem} 之「${sameTermPrev.name}」（${sameTermPrev.id}）同為第 ${parsedSem.term} 學期且共用科目代碼 (${item.course.code})，推定為重修不重複採計；若確為可重複採計課程，請加入 rules.repeatable_codes。`
                        );
                        continue;
                    }

                    // 4c-iii: Explicit single-semester sequence suffix (e.g. 工程數學(一), Calculus (I)) -> treat as retake
                    const currentTitle = toCleanString(item.course.name?.zh) || toCleanString(item.course.name?.en);
                    const hasSeqCurrent = hasSingleTermSequenceSuffix(currentTitle);
                    const seqPrev = hasSeqCurrent
                        ? sameNamePrevEntries[0]
                        : sameNamePrevEntries.find((prev) => hasSingleTermSequenceSuffix(prev.name));
                    if (seqPrev) {
                        pushExcluded(
                            item,
                            item.credit,
                            `課程「${courseName}」（6 碼課號: ${item.course.id}，${semKey}）與 ${seqPrev.sem} 之「${seqPrev.name}」（${seqPrev.id}）共用科目代碼 (${item.course.code}) 且課名含單學期序號，推定為重修不重複採計；若確為可重複採計課程，請加入 rules.repeatable_codes。`
                        );
                        continue;
                    }
                }

                // Allowed multi-semester offering -> defer audit note until Case 5 also passes
                for (const prev of prevCodeEntries) {
                    const isDistinctName =
                        Boolean(item.normName) && Boolean(prev.normName) && prev.normName !== item.normName;
                    if (isExplicitRepeatable) {
                        pendingAuditNotes.push(
                            `可重複採計課程提醒：「${courseName}」（6 碼課號: ${item.course.id}，${semKey}）與 ${prev.sem} 之「${prev.name}」（${prev.id}）共用科目代碼 ${item.course.code}，因已列入 rules.repeatable_codes，兩筆皆採計畢業學分。`
                        );
                    } else if (isDistinctName) {
                        pendingAuditNotes.push(
                            `共用通用／跨校科目代碼採計提醒：「${courseName}」（6 碼課號: ${item.course.id}，${semKey}）與 ${prev.sem} 之「${prev.name}」（${prev.id}）共用科目代碼 ${item.course.code} 但課名不同，已視為不同課程兩筆皆採計畢業學分；請確認非同課更名重修。`
                        );
                    } else if (prev.parsedSem!.year !== parsedSem.year) {
                        pendingAuditNotes.push(
                            `上下學期同代碼採計提醒（跨學年）：「${courseName}」（6 碼課號: ${item.course.id}，${semKey}）與跨學年 ${prev.sem} 之「${prev.name}」（${prev.id}）共用 7 碼科目代碼 ${item.course.code}，目前暫皆採計畢業學分；請特別確認是否為單學期課程跨學年重修（若是，請移除其中一筆）。`
                        );
                    } else {
                        pendingAuditNotes.push(
                            `上下學期同代碼採計提醒：「${courseName}」（6 碼課號: ${item.course.id}，${semKey}）與 ${prev.sem} 之「${prev.name}」（${prev.id}）共用 7 碼科目代碼 ${item.course.code}，目前上下學期皆採計畢業學分；若其中一筆為重修，請移除重複之開課課號。`
                        );
                    }
                }
            }

            // Case 5: Same normalized course name across all prior accepted entries
            // Always exclude same-semester duplicates (even across different codes or repeatable_codes),
            // and exclude cross-semester different-code same-name duplicates unless explicitly listed in repeatable_codes.
            const prevByNameEntries = item.normName ? seenByName.get(item.normName) || [] : [];
            if (prevByNameEntries.length > 0) {
                const sameSemNameEntry = semKey
                    ? prevByNameEntries.find((prev) => prev.sem && prev.sem === semKey)
                    : undefined;
                if (sameSemNameEntry) {
                    pushExcluded(
                        item,
                        item.credit,
                        `同學期重複修習同名課程「${courseName}」（${item.course.code} 與 ${sameSemNameEntry.code}），不可重複採計學分。`
                    );
                    continue;
                }

                const diffCodeNameEntry = prevByNameEntries.find(
                    (prev) => !codeKey || (prev.code || "").trim().toUpperCase() !== codeKey
                );
                if (diffCodeNameEntry) {
                    const isExplicitRepeatable =
                        (Boolean(codeKey) && repeatableCodes.has(codeKey)) ||
                        (Boolean(idKey) && repeatableCodes.has(idKey));
                    if (!isExplicitRepeatable) {
                        pushExcluded(
                            item,
                            item.credit,
                            `重複修習同名課程「${courseName}」（${item.course.code} 與 ${diffCodeNameEntry.code}），依學則僅採計一次學分。`
                        );
                        continue;
                    }
                    pendingAuditNotes.push(
                        `可重複採計課程提醒：「${courseName}」（${item.course.code}${semKey ? `，${semKey}` : ""}）與先前同名課程（${diffCodeNameEntry.code}${diffCodeNameEntry.sem ? `，${diffCodeNameEntry.sem}` : ""}）因已列入 rules.repeatable_codes，兩筆皆採計畢業學分。`
                    );
                }
            }

            for (const note of pendingAuditNotes) {
                auditNotes.push(note);
            }

            const entry: SeenCourseEntry = {
                input: item.input,
                matchedBy: item.matchedBy,
                ...(item.course.id ? { id: item.course.id } : {}),
                code: item.course.code,
                ...(semKey ? { sem: semKey } : {}),
                parsedSem,
                name: courseName,
                normName: item.normName
            };
            if (semIdKey) seenBySemId.set(semIdKey, entry);
            if (codeKey) {
                if (!seenByCode.has(codeKey)) {
                    seenByCode.set(codeKey, []);
                }
                seenByCode.get(codeKey)!.push(entry);
            }
            if (item.normName) {
                if (!seenByName.has(item.normName)) {
                    seenByName.set(item.normName, []);
                }
                seenByName.get(item.normName)!.push(entry);
            }
            validCourses.push(item);
        }

        // 3. Prepare categories data structure with guaranteed unique IDs
        const usedCatIds = new Set<string>();
        for (const cat of rules.categories) {
            const explicitId = toCleanString(cat.id);
            if (explicitId) {
                if (usedCatIds.has(explicitId)) {
                    throw new ValidationError(
                        "rules.categories.id",
                        `偵測到重複的類別 ID「${explicitId}」，每個畢業類別必須使用唯一 ID。`
                    );
                }
                usedCatIds.add(explicitId);
            }
        }
        let autoIdSeq = 1;
        const categories: Array<GraduationCategoryRule & { id: string }> = rules.categories.map((cat, idx) => {
            let id = toCleanString(cat.id);
            if (!id) {
                while (usedCatIds.has(`cat_${autoIdSeq}`)) {
                    autoIdSeq++;
                }
                id = `cat_${autoIdSeq++}`;
                usedCatIds.add(id);
            }
            return {
                ...cat,
                id,
                priority: cat.priority ?? (idx + 1)
            };
        });

        // Sort categories by priority (lower number = higher precedence)
        categories.sort((a, b) => (a.priority || 0) - (b.priority || 0));

        const categoryResults = new Map<string, CategoryAuditResult>();
        for (const cat of categories) {
            categoryResults.set(cat.id, {
                category_id: cat.id,
                name: cat.name,
                required_credits: cat.min_credits,
                achieved_credits: 0,
                capped_credits: 0,
                status: "FAILED",
                shortfall: cat.min_credits,
                overflow_credits_out: 0,
                overflow_credits_in: 0,
                applied_courses: []
            });
        }

        const usedCourseIndices = new Set<number>();
        const cappedCourses: Array<{ id?: string; code: string; name: string; credit: number; sem?: string; category: string; reason: string }> = [];

        // Helper to check explicit exclude_codes on a category
        const isExcludedByCategory = (item: CourseWithCredit, cat: GraduationCategoryRule): boolean => {
            if (!Array.isArray(cat.exclude_codes) || cat.exclude_codes.length === 0) return false;
            const codeUpper = (item.course.code || "").trim().toUpperCase();
            const idUpper = (item.course.id || "").trim().toUpperCase();
            const excluded = cat.exclude_codes.map((x) => toCleanString(x).toUpperCase()).filter(Boolean);
            return excluded.includes(codeUpper) || (Boolean(idUpper) && excluded.includes(idUpper));
        };

        // Helper to check whether a course is explicitly listed in a category's codes array
        const isInExplicitCodes = (item: CourseWithCredit, cat: GraduationCategoryRule): boolean => {
            if (!Array.isArray(cat.codes) || cat.codes.length === 0) return false;
            if (isExcludedByCategory(item, cat)) return false;
            const codeUpper = (item.course.code || "").trim().toUpperCase();
            const idUpper = (item.course.id || "").trim().toUpperCase();
            return cat.codes.some((x) => {
                const u = toCleanString(x).toUpperCase();
                return Boolean(u) && (u === codeUpper || (Boolean(idUpper) && u === idUpper));
            });
        };

        // Helper to check category matching:
        // Fast paths: exclude_codes -> false, explicit codes -> true, allow_any_course -> true.
        // Otherwise require EVERY active attribute filter (course_names, course_types, departments) to match (AND).
        const matchesCategory = (item: CourseWithCredit, cat: GraduationCategoryRule): boolean => {
            const courseName = getCourseName(item);
            const enName = toCleanString(item.course.name?.en);
            if (isExcludedByCategory(item, cat)) return false;
            if (isInExplicitCodes(item, cat)) return true;
            if (cat.allow_any_course) return true;

            const nameKeywords = Array.isArray(cat.course_names)
                ? cat.course_names.map((kw) => toCleanString(kw)).filter(Boolean)
                : [];
            const typeFilters = Array.isArray(cat.course_types)
                ? cat.course_types.map((t) => toCleanString(t)).filter(Boolean)
                : [];
            const deptFilters = Array.isArray(cat.departments)
                ? cat.departments.map((d) => toCleanString(d)).filter(Boolean)
                : [];

            if (nameKeywords.length === 0 && typeFilters.length === 0 && deptFilters.length === 0) {
                return false;
            }
            if (
                nameKeywords.length > 0 &&
                !nameKeywords.some((kw) => {
                    const kwLower = kw.toLowerCase();
                    return (
                        courseName.toLowerCase().includes(kwLower) ||
                        (Boolean(enName) && enName.toLowerCase().includes(kwLower))
                    );
                })
            ) {
                return false;
            }
            if (typeFilters.length > 0 && !typeFilters.some((t) => matchesCourseType(item.course.courseType, t))) {
                return false;
            }
            if (deptFilters.length > 0) {
                const courseClasses = item.course.class || [];
                if (!courseClasses.some((c) => deptFilters.some((d) => departmentsReferToSame(d, c?.name || "")))) {
                    return false;
                }
            }
            return true;
        };

        const categoryById = new Map(categories.map((c) => [c.id, c]));
        const resolveCategoryResult = (ref: string): { cat: GraduationCategoryRule & { id: string }; res: CategoryAuditResult } | undefined => {
            const cleanedRef = toCleanString(ref);
            if (!cleanedRef) return undefined;
            const byId = categoryResults.get(cleanedRef);
            if (byId) {
                return { cat: categoryById.get(cleanedRef)!, res: byId };
            }
            const byName = categories.find((c) => toCleanString(c.name) === cleanedRef);
            if (byName) {
                return { cat: byName, res: categoryResults.get(byName.id)! };
            }
            return undefined;
        };

        const addCourseToCategory = (
            item: CourseWithCredit,
            targetCat: GraduationCategoryRule & { id: string },
            note?: string,
            isOverflow = false
        ) => {
            const res = categoryResults.get(targetCat.id)!;
            const courseName = getCourseName(item);
            const optionalMeta = {
                ...(item.course.id ? { id: item.course.id } : {}),
                ...(item.course._yearSem ? { sem: item.course._yearSem } : {})
            };
            if (
                targetCat.max_credits !== undefined &&
                roundCredits(res.achieved_credits + item.credit) > targetCat.max_credits
            ) {
                const allowable = Math.max(0, roundCredits(targetCat.max_credits - res.achieved_credits));
                if (allowable > 0) {
                    res.achieved_credits = roundCredits(res.achieved_credits + allowable);
                    res.applied_courses.push({
                        ...optionalMeta,
                        code: item.course.code,
                        name: courseName,
                        credit: allowable,
                        applied_to_category: targetCat.name,
                        is_overflow: isOverflow,
                        note: `部分認列（達上限 ${targetCat.max_credits} 學分）`
                    });
                }
                const excess = roundCredits(item.credit - allowable);
                if (excess > 0) {
                    res.capped_credits = roundCredits((res.capped_credits || 0) + excess);
                    cappedCourses.push({
                        ...optionalMeta,
                        code: item.course.code,
                        name: courseName,
                        credit: excess,
                        category: targetCat.name,
                        reason: `超過該類別採計上限 (${targetCat.max_credits} 學分)，超出之 ${excess} 學分不計入。`
                    });
                }
                return;
            }

            res.achieved_credits = roundCredits(res.achieved_credits + item.credit);
            res.applied_courses.push({
                ...optionalMeta,
                code: item.course.code,
                name: courseName,
                credit: item.credit,
                applied_to_category: targetCat.name,
                is_overflow: isOverflow,
                ...(note ? { note } : {})
            });
        };

        // 4. Multi-Stage Course Assignment
        // Stage 4.1: Strictly required courses explicitly listed in exactly one category's `codes`
        // (ignoring catch-all allow_any_course categories) while that category still has a shortfall.
        for (let i = 0; i < validCourses.length; i++) {
            const item = validCourses[i];
            const explicitCodeCats = categories.filter((cat) => isInExplicitCodes(item, cat));
            if (explicitCodeCats.length === 1) {
                const targetCat = explicitCodeCats[0];
                const res = categoryResults.get(targetCat.id)!;
                if (res.achieved_credits < targetCat.min_credits) {
                    addCourseToCategory(item, targetCat, "指定核心必修認列");
                    usedCourseIndices.add(i);
                }
            }
        }

        // Stage 4.2: Minimum-Remaining-Values (most-constrained courses first) + Deficit-First Assignment
        // Assigning single-match courses before multi-match courses prevents flexible courses from consuming
        // capped catch-all categories (e.g. free electives with max_credits) needed by single-match courses.
        const stage42Indices: Array<{ idx: number; matchCount: number }> = [];
        for (let i = 0; i < validCourses.length; i++) {
            if (usedCourseIndices.has(i)) continue;
            const matchCount = categories.filter((cat) => matchesCategory(validCourses[i], cat)).length;
            if (matchCount > 0) {
                stage42Indices.push({ idx: i, matchCount });
            }
        }
        stage42Indices.sort((a, b) => a.matchCount - b.matchCount || a.idx - b.idx);

        for (const { idx: i } of stage42Indices) {
            const item = validCourses[i];
            const matchedCats = categories.filter((cat) => matchesCategory(item, cat));
            if (matchedCats.length === 0) continue;

            const catsWithHeadroom = matchedCats.filter((cat) => {
                const res = categoryResults.get(cat.id)!;
                return cat.max_credits === undefined || res.achieved_credits < cat.max_credits;
            });
            const candidates = catsWithHeadroom.length > 0 ? catsWithHeadroom : matchedCats;

            // Prioritize category with positive shortfall (needs credits)
            const deficientCats = candidates.filter((cat) => {
                const res = categoryResults.get(cat.id)!;
                return res.achieved_credits < cat.min_credits;
            });

            const chosenCat = deficientCats.length > 0 ? deficientCats[0] : candidates[0];
            addCourseToCategory(item, chosenCat);
            usedCourseIndices.add(i);
        }

        // Stage 4.3: Process remaining unused courses into fallback free electives BEFORE overflow
        // so direct courses occupy any capped fallback category ahead of overflow credits.
        const unusedCourses: Array<{ id?: string; code: string; name?: string; credit?: number; sem?: string; reason: string }> = [];
        const fallbackCat = categories.find((c) => {
            const name = toCleanString(c.name);
            return c.allow_any_course || name.includes("自由選修") || name.includes("全校選修");
        });

        for (let i = 0; i < validCourses.length; i++) {
            if (usedCourseIndices.has(i)) continue;
            const item = validCourses[i];
            if (fallbackCat && !isExcludedByCategory(item, fallbackCat)) {
                addCourseToCategory(item, fallbackCat, "未受特定限制，自動認列為自由選修", true);
                usedCourseIndices.add(i);
            } else {
                unusedCourses.push({
                    ...(item.course.id ? { id: item.course.id } : {}),
                    code: item.course.code,
                    name: getCourseName(item),
                    credit: item.credit,
                    ...(item.course._yearSem ? { sem: item.course._yearSem } : {}),
                    reason: "不符合現有任何設定之必選修分類規則，且無通用自由選修類別可認列。"
                });
            }
        }

        // Stage 4.4: Excess Credit Overflow Handling (supports multi-hop acyclic chains with exact transitive cycle protection)
        if (allowOverflow) {
            const freeElectiveCat = fallbackCat;
            const firedEdges = new Map<string, Set<string>>();
            const canReach = (start: string, goal: string): boolean => {
                if (start === goal) return true;
                const visited = new Set<string>([start]);
                const queue: string[] = [start];
                while (queue.length > 0) {
                    const curr = queue.shift()!;
                    const nexts = firedEdges.get(curr);
                    if (!nexts) continue;
                    for (const next of nexts) {
                        if (next === goal) return true;
                        if (!visited.has(next)) {
                            visited.add(next);
                            queue.push(next);
                        }
                    }
                }
                return false;
            };

            for (let pass = 0; pass < categories.length; pass++) {
                let anyTransferred = false;

                for (const cat of categories) {
                    const res = categoryResults.get(cat.id)!;
                    const excessCredits = roundCredits(res.achieved_credits - cat.min_credits);
                    if (excessCredits <= 0) continue;

                    const explicitOverflowRef = toCleanString(cat.overflow_to);
                    const hasExplicitOverflow = Boolean(explicitOverflowRef);
                    const targetRef = explicitOverflowRef || (freeElectiveCat ? freeElectiveCat.id : undefined);
                    if (!targetRef) continue;
                    const resolvedTarget = resolveCategoryResult(targetRef);
                    if (!resolvedTarget || resolvedTarget.cat.id === cat.id) continue;

                    const targetCat = resolvedTarget.cat;
                    const targetRes = resolvedTarget.res;
                    // Guard against true cycles (e.g. A -> B -> ... -> A) while allowing acyclic multi-hop chains & convergence
                    if (canReach(targetCat.id, cat.id)) continue;

                    const transferable =
                        targetCat.max_credits !== undefined
                            ? Math.max(0, Math.min(excessCredits, roundCredits(targetCat.max_credits - targetRes.achieved_credits)))
                            : excessCredits;
                    const dropped = hasExplicitOverflow ? roundCredits(excessCredits - transferable) : 0;

                    if (transferable <= 0 && dropped <= 0) continue;

                    if (transferable > 0) {
                        if (!firedEdges.has(cat.id)) {
                            firedEdges.set(cat.id, new Set<string>());
                        }
                        firedEdges.get(cat.id)!.add(targetCat.id);
                    }

                    res.overflow_credits_out = roundCredits(res.overflow_credits_out + transferable);
                    res.achieved_credits = hasExplicitOverflow
                        ? roundCredits(cat.min_credits)
                        : roundCredits(res.achieved_credits - transferable);

                    if (transferable > 0) {
                        targetRes.achieved_credits = roundCredits(targetRes.achieved_credits + transferable);
                        targetRes.overflow_credits_in = roundCredits(targetRes.overflow_credits_in + transferable);
                        anyTransferred = true;
                        auditNotes.push(`類別「${cat.name}」超修 ${transferable} 學分，已依折抵規定自動溢出認列至「${targetRes.name}」。`);
                    }
                    if (dropped > 0) {
                        targetRes.capped_credits = roundCredits((targetRes.capped_credits || 0) + dropped);
                        cappedCourses.push({
                            code: `${cat.id}->${targetCat.id}`,
                            name: `「${cat.name}」溢流學分`,
                            credit: dropped,
                            category: targetCat.name,
                            reason: `目標類別「${targetCat.name}」已達採計上限 (${targetCat.max_credits} 學分)，超出之 ${dropped} 學分不計入。`
                        });
                    }
                }

                if (!anyTransferred) break;
            }
        }

        // Also add raw codes that were not found in database to unused
        for (const code of notFoundCodes) {
            unusedCourses.push({
                code,
                reason: "上游歷史課程資料庫查無此課號，無法解析學分與課名。"
            });
        }

        // 5. Final Calculation & Status Resolution
        let totalCreditsEarned = 0;
        const categoryReportList: CategoryAuditResult[] = [];
        let allCategoriesPassed = true;

        for (const cat of categories) {
            const res = categoryResults.get(cat.id)!;
            res.achieved_credits = roundCredits(res.achieved_credits);
            res.shortfall = Math.max(0, roundCredits(res.required_credits - res.achieved_credits));
            res.status = res.shortfall === 0 ? "PASSED" : "FAILED";
            if (res.status === "FAILED") {
                allCategoriesPassed = false;
            }
            totalCreditsEarned = roundCredits(totalCreditsEarned + res.achieved_credits);
            categoryReportList.push(res);
        }

        const totalShortfall = Math.max(0, roundCredits(rules.total_credits - totalCreditsEarned));
        const isEligible = allCategoriesPassed && totalShortfall === 0;

        // 6. Non-credit status
        const nonCreditStatus = rules.non_credit_requirements?.map((req) => ({
            name: req.name,
            status: (req.required ? "PENDING" : "PASSED") as "PASSED" | "PENDING"
        }));

        return {
            is_graduating_eligible: isEligible,
            total_credits_required: rules.total_credits,
            total_credits_achieved: totalCreditsEarned,
            total_credits_shortfall: totalShortfall,
            status: isEligible ? "PASSED" : "FAILED",
            categories: categoryReportList,
            duplicated_courses_excluded: duplicatedExcluded,
            capped_courses: cappedCourses,
            unused_courses: unusedCourses,
            non_credit_status: nonCreditStatus,
            audit_notes: auditNotes
        };
    }
}
