// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import {
    Course,
    CoursePrerequisiteAudit,
    ParsedPrerequisiteItem,
    PrerequisiteType
} from "../types/index.js";
import { departmentsReferToSame } from "./courseHelpers.js";

interface StudentProfile {
    department?: string;
    grade?: string;
    division?: string;
}

export class PrerequisiteParser {
    // False positive phrases that should NEVER trigger prerequisite warnings
    private static readonly FALSE_POSITIVE_PATTERNS = [
        /無(?:特別|特殊)?(?:先修|擋修|限制)/i,
        /(?:先修(?:科目|課程|條件)?|Prerequisites?)\s*[:：]\s*(?:無|沒有|不限|none|n\/a)(?:[\s,，。;；]|$)/i,
        /(?:課程修畢|修畢本課程|修畢後|修完本課程|本課程修畢)/,
        /不(?:限|限制)(?:系所|科系|年級|對象|身分)/i,
        /不擋修/i,
        /不需先修/i,
        /免先修/i,
        /極限運動/i,
        /有限元素/i,
        /極限理論/i,
        /名額限制/i,
        /選課人數上限/i,
        /人數上限/i
    ];

    /**
     * Audit prerequisites and restrictions for a course.
     * @param course Course object
     * @param takenCourses Optional list of courses already completed by student (codes or names)
     * @param studentProfile Optional student background
     */
    public static auditCourse(
        course: Course,
        takenCourses: string[] = [],
        studentProfile?: StudentProfile
    ): CoursePrerequisiteAudit {
        const textToAnalyze = [
            course.notes || "",
            course.description?.zh || "",
            course.description?.en || ""
        ].join("\n");

        const parsedRules = this.parseRules(textToAnalyze);
        const unmetRequirements: string[] = [];
        let hasHighRisk = false;
        let hasMediumRisk = false;
        let hasLowRisk = false;

        const normalizedTaken = new Set(
            takenCourses.map((c) => this.normalizeCourseName(c))
        );

        for (const rule of parsedRules) {
            // Audit against taken courses if rule specifies course candidates
            if (rule.type === "HARD_PREREQUISITE" || rule.type === "RECOMMENDED_BACKGROUND") {
                if (rule.course_candidates && rule.course_candidates.length > 0) {
                    if (takenCourses.length === 0) {
                        rule.is_satisfied = undefined;
                        rule.satisfaction_reason = "尚未提供已修課程清單，無法自動驗證先修是否達成。";
                        if (rule.type === "HARD_PREREQUISITE") hasMediumRisk = true;
                        if (rule.type === "RECOMMENDED_BACKGROUND") hasLowRisk = true;
                    } else {
                        const matchedCandidates = rule.course_candidates.filter((candidate) => {
                            const normCandidate = this.normalizeCourseName(candidate);
                            if (!normCandidate) return false;
                            for (const taken of normalizedTaken) {
                                if (!taken) continue;
                                if (taken.includes(normCandidate) || normCandidate.includes(taken)) {
                                    return true;
                                }
                            }
                            return false;
                        });

                        const isOr = rule.logic_operator === "OR";
                        const isPassed = isOr
                            ? matchedCandidates.length > 0
                            : matchedCandidates.length === rule.course_candidates.length;

                        rule.is_satisfied = isPassed;
                        if (isPassed) {
                            rule.satisfaction_reason = `已滿足先修條件 (已修習: ${matchedCandidates.join(", ")})`;
                        } else {
                            const missing = isOr
                                ? rule.course_candidates.join(" 或 ")
                                : rule.course_candidates
                                      .filter((c) => !matchedCandidates.includes(c))
                                      .join(", ");
                            rule.satisfaction_reason = `未滿足先修條件：缺漏【${missing}】`;

                            if (rule.type === "HARD_PREREQUISITE") {
                                unmetRequirements.push(`未滿足先修科目要求：需修畢【${missing}】`);
                                hasHighRisk = true;
                            } else {
                                hasLowRisk = true;
                            }
                        }
                    }
                } else {
                    rule.is_satisfied = undefined;
                    rule.satisfaction_reason = "請人工核對原始備註以確認先修規定。";
                    if (rule.type === "HARD_PREREQUISITE") hasMediumRisk = true;
                    if (rule.type === "RECOMMENDED_BACKGROUND") hasLowRisk = true;
                }
            }

            if (rule.type === "CO_REQUISITE") {
                hasMediumRisk = true;
            }

            // Audit department restrictions
            if (rule.type === "DEPARTMENT_RESTRICTION") {
                if (!studentProfile?.department) {
                    rule.is_satisfied = undefined;
                    rule.satisfaction_reason = "尚未提供學生系所資料，無法自動驗證系所限制。";
                    hasMediumRisk = true;
                } else {
                    const target = (rule.target_restriction || "").trim();
                    const isSelfDeptRule =
                        target.includes("本系") ||
                        rule.raw_clause.includes("本系") ||
                        rule.raw_clause.includes("外系");
                    const isStudentDept = isSelfDeptRule
                        ? (course.class || []).some((cls) => departmentsReferToSame(studentProfile.department!, cls.name))
                        : departmentsReferToSame(studentProfile.department, target);

                    const isAllowOnlyTarget =
                        rule.raw_clause.includes("非本系") ||
                        rule.raw_clause.includes("外系") ||
                        /(?:(?<![界上下極期權年人數])限|僅限|只限|只開放|僅開放)/.test(rule.raw_clause) ||
                        /非[^，,。\n;；、]{1,16}(?:請勿|不得)/.test(rule.raw_clause);
                    const isExcludeTarget =
                        !isAllowOnlyTarget && /(?:不開放|請勿|不得|禁止)/.test(rule.raw_clause);

                    if (isExcludeTarget) {
                        if (isStudentDept) {
                            rule.is_satisfied = false;
                            rule.satisfaction_reason = `身分不符：該課程排除 ${target || "指定系所"} 學生。`;
                            unmetRequirements.push(rule.satisfaction_reason);
                            hasHighRisk = true;
                        } else {
                            rule.is_satisfied = true;
                        }
                    } else {
                        if (!isStudentDept) {
                            rule.is_satisfied = false;
                            rule.satisfaction_reason = isSelfDeptRule
                                ? `身分不符：此課程限本系修習，學生所屬系所為【${studentProfile.department}】`
                                : `身分不符：該課程限定【${target}】，學生所屬系所為【${studentProfile.department}】`;
                            unmetRequirements.push(rule.satisfaction_reason);
                            hasHighRisk = true;
                        } else {
                            rule.is_satisfied = true;
                        }
                    }
                }
            }

            // Audit division restrictions (日間部 / 進修部 / 在職專班)
            if (rule.type === "DIVISION_RESTRICTION") {
                if (!studentProfile?.division) {
                    rule.is_satisfied = undefined;
                    rule.satisfaction_reason = "尚未提供學生部別資料，無法自動驗證部別限制。";
                    hasMediumRisk = true;
                } else {
                    const target = rule.target_restriction || "";
                    const isMatch =
                        studentProfile.division.includes(target) || target.includes(studentProfile.division);
                    const isProhibition = /(?:不得|請勿|禁止|不開放)/.test(rule.raw_clause);
                    const passed = isProhibition ? !isMatch : isMatch;
                    rule.is_satisfied = passed;
                    if (!passed) {
                        rule.satisfaction_reason = `部別不符：${rule.raw_clause}（學生部別：${studentProfile.division}）`;
                        unmetRequirements.push(rule.satisfaction_reason);
                        hasHighRisk = true;
                    }
                }
            }

            // Audit grade/division restrictions
            if (rule.type === "GRADE_RESTRICTION") {
                if (!studentProfile?.grade) {
                    rule.is_satisfied = undefined;
                    rule.satisfaction_reason = "尚未提供學生年級／學制資料，無法自動驗證年級限制。";
                    hasMediumRisk = true;
                } else {
                    const gradeCheck = this.evaluateGradeRestriction(rule.raw_clause, rule.target_restriction || "", studentProfile.grade);
                    if (gradeCheck === false) {
                        rule.is_satisfied = false;
                        rule.satisfaction_reason = `年級／學制不符：${rule.raw_clause}（學生年級：${studentProfile.grade}）`;
                        unmetRequirements.push(rule.satisfaction_reason);
                        hasHighRisk = true;
                    } else if (gradeCheck === true) {
                        rule.is_satisfied = true;
                    } else {
                        rule.is_satisfied = undefined;
                        rule.satisfaction_reason = "請人工核對年級／學制限制。";
                        hasMediumRisk = true;
                    }
                }
            }

            if (rule.type === "ENROLLMENT_RESTRICTION") {
                hasMediumRisk = true;
            }

            if (rule.type === "GENERAL_NOTE") {
                hasLowRisk = true;
            }
        }

        const riskLevel: "HIGH" | "MEDIUM" | "LOW" | "NONE" = hasHighRisk
            ? "HIGH"
            : hasMediumRisk
            ? "MEDIUM"
            : hasLowRisk
            ? "LOW"
            : "NONE";

        return {
            course_id: course.id,
            course_code: course.code,
            course_name: course.name.zh,
            department_classes: course.class?.map((c) => c.name),
            has_restrictions: parsedRules.length > 0,
            risk_level: riskLevel,
            parsed_rules: parsedRules,
            unmet_requirements: unmetRequirements,
            raw_notes: course.notes || undefined,
            raw_description: course.description?.zh || undefined
        };
    }

    /**
     * Parse structured rules from text clauses
     */
    private static parseRules(text: string): ParsedPrerequisiteItem[] {
        if (!text || text.trim().length === 0) {
            return [];
        }

        // Split text into meaningful clauses
        const rawClauses = text
            .split(/[\r\n；;。]+/)
            .map((s) => s.trim())
            .filter((s) => s.length > 0);

        const rules: ParsedPrerequisiteItem[] = [];

        for (const clause of rawClauses) {
            // Check false positive per clause
            let isFalsePositive = false;
            for (const fp of this.FALSE_POSITIVE_PATTERNS) {
                if (fp.test(clause)) {
                    isFalsePositive = true;
                    break;
                }
            }
            if (isFalsePositive) continue;

            // 1. RECOMMENDED BACKGROUND (建議先修 / 建議具備基礎) - MUST precede HARD_PREREQUISITE
            const recMatch = clause.match(
                /(?:建議先修|建議具備|建議修過|修過.+?為佳|修過.+?佳|具備.+?基礎為佳)[:：\s]*([^\n;。]*)/
            );
            if (recMatch) {
                const candidates = this.extractCourseNames(recMatch[1] || clause);
                rules.push({
                    type: "RECOMMENDED_BACKGROUND",
                    raw_clause: clause,
                    course_candidates: candidates.length > 0 ? candidates : undefined,
                    description: candidates.length > 0
                        ? `建議先修背景：建議具備 ${candidates.join("、")} 基礎`
                        : `建議先修背景：${clause}`
                });
                continue;
            }

            // 2. HARD PREREQUISITE (先修 / 擋修)
            const hardPrereqMatch =
                clause.match(/(?:先修科目|先修課程|先修條件|需先修|須先修|應先修|先修|需修過|須修過|應修過|需修畢|須修畢|應修畢)[:：\s]*([^\n;。]+)/) ||
                clause.match(/(?:未修過|未修習|未通過)([^，,。\n;；]+)(?:者不得選修|擋修|不予選修|不得選修)/) ||
                clause.match(/Prerequisites?\s*[:：]\s*([^\n;。]+)/i);

            if (hardPrereqMatch) {
                const rawTarget = (hardPrereqMatch[1] || hardPrereqMatch[0]).trim();
                const consentRegex =
                    /(?:或|\/|\bor\b)?\s*(?:經)?(?:負責教授|授課教師|任課教師|指導教授|老師|教師)同意|(?:\bor\s+)?consent\s+of\s+(?:the\s+)?instructor/i;
                const hasInstructorConsent = consentRegex.test(rawTarget);

                // Truncate glued syllabus text starting at instructor consent or equivalence phrases
                let coursePart = rawTarget;
                const consentBoundary = rawTarget.search(consentRegex);
                if (consentBoundary >= 0) {
                    coursePart = rawTarget.slice(0, consentBoundary);
                }
                const equivBoundary = coursePart.search(/(?:或|\/)\s*(?:相當之課程|同等程度|equivalent)/i);
                if (equivBoundary >= 0) {
                    coursePart = coursePart.slice(0, equivBoundary);
                }
                coursePart = coursePart.replace(/(?:或|\/|\bor\b|\band\b|與|及|,|，)\s*$/i, "").trim();

                const candidates = this.extractCourseNames(coursePart).filter(
                    (c) => !/^(?:無|沒有|不限|none|n\/a|負責教授同意|授課教師同意|同意)$/i.test(c.trim())
                );

                if (candidates.length === 0 && hasInstructorConsent) {
                    rules.push({
                        type: "ENROLLMENT_RESTRICTION",
                        raw_clause: clause,
                        description: "選課條件：需經負責教授／授課教師同意"
                    });
                    continue;
                }

                // Ignore empty/no-prereq clauses such as "先修課程：無"
                if (candidates.length === 0 && /^(?:無|沒有|不限|none|n\/a)?$/i.test(coursePart)) {
                    continue;
                }

                const isOr =
                    coursePart.includes("或") ||
                    /\bor\b/i.test(coursePart) ||
                    coursePart.includes("擇一");
                const minScoreMatch = clause.match(/(\d+)分以上|及格/);

                rules.push({
                    type: "HARD_PREREQUISITE",
                    raw_clause: clause,
                    course_candidates: candidates.length > 0 ? candidates : undefined,
                    logic_operator: isOr ? "OR" : "AND",
                    minimum_score: minScoreMatch ? minScoreMatch[0] : undefined,
                    description: `強制先修規定：需修過 ${candidates.join(isOr ? " 或 " : " 且 ")}${
                        hasInstructorConsent ? "（或經負責教授同意）" : ""
                    }${minScoreMatch ? `（標準: ${minScoreMatch[0]}）` : ""}`
                });
                continue;
            }

            // 3. CO-REQUISITE (同時修習 / 須併選)
            const coMatch = clause.match(/(?:需同時修習|須併選|併選|同時修習|須同時選修)[:：\s]*([^\n;。]+)/);
            if (coMatch) {
                const candidates = this.extractCourseNames(coMatch[1]);
                rules.push({
                    type: "CO_REQUISITE",
                    raw_clause: clause,
                    course_candidates: candidates.length > 0 ? candidates : undefined,
                    description: `併修規定：需同時修習 ${candidates.join(" 與 ")}`
                });
                continue;
            }

            let matchedStructuredRule = false;

            // 4. DEPARTMENT RESTRICTION (系所限制)
            const deptMatch =
                clause.match(/(?:(?<![界上下極期權年人數])限|僅限|只限|只開放|僅開放)([^，,。\n;；、()（）]{0,16}?(?:(?:系|所)(?!統|列|數|以|有|得|在|需|謂)|學院|學程|專班))(?:學生|同學)?(?:選修|修讀|修習)?/) ||
                clause.match(/非([^，,。\n;；、()（）]{0,16}?(?:系|所)(?!統|列|數|以|有|得|在|需|謂))(?:學生|同學)?(?:請勿|不得)(?:選修|修讀|修習)/) ||
                clause.match(/不開放([^，,。\n;；、()（）]{0,16}?(?:系|所)(?!統|列|數|以|有|得|在|需|謂))(?:學生|同學)?(?:請勿|不得)?(?:選修|修讀|修習)/) ||
                clause.match(/([^，,。\n;；、()（）]{1,12}?(?:系|所)(?!統|列|數|以|有|得|在|需|謂))(?:學生|同學)?(?:請勿|不得)(?:選修|修讀|修習)/) ||
                clause.match(/(限本系|限本系生|非本系請勿選修|非本系不得選修|外系生請勿選修|外系不得選修)/);

            if (deptMatch) {
                const rawTarget = (deptMatch[1] || "").trim().replace(/^主修/, "");
                rules.push({
                    type: "DEPARTMENT_RESTRICTION",
                    raw_clause: clause,
                    target_restriction: rawTarget,
                    description: `系所選課限制：${deptMatch[0]}`
                });
                matchedStructuredRule = true;
            }

            // 5. GRADE RESTRICTION (年級限制) - require explicit restriction or prohibition keyword, never cross 人 or /
            const gradeMatch =
                clause.match(/(?:(?<![界上下極期權年人數])限|僅限|只限|只開放|僅開放)[^，,。\n;；/人]{0,6}?(大[一二三四]以上|大[一二三四]|碩[一二三]以上|碩[一二三]|博[一二三]|大學部|研究所|碩士班|博士班)(?:學生|同學)?(?:選修|修讀|修習)?/) ||
                clause.match(/(大學部|研究所|碩士班|博士班|大[一二三四])(?:學生|同學)?(?:不得|請勿|禁止|不開放)(?:選修|修讀|修習)/);

            if (gradeMatch) {
                rules.push({
                    type: "GRADE_RESTRICTION",
                    raw_clause: clause,
                    target_restriction: gradeMatch[1] || gradeMatch[0],
                    description: `年級/學制選課限制：${gradeMatch[0]}`
                });
                matchedStructuredRule = true;
            }

            // 5b. DIVISION RESTRICTION (部別限制)
            const divMatch =
                clause.match(/(?:(?<![界上下極期權年人數])限|僅限|只限|只開放|僅開放)(日間部|進修部|在職專班)(?:學生|同學)?(?:選修|修讀|修習)?/) ||
                clause.match(/(日間部|進修部)(?:學生|同學)?(?:不得|請勿|禁止|不開放)(?:選修|修讀|修習)/);

            if (divMatch) {
                rules.push({
                    type: "DIVISION_RESTRICTION",
                    raw_clause: clause,
                    target_restriction: divMatch[1],
                    description: `部別選課限制：${divMatch[0]}`
                });
                matchedStructuredRule = true;
            }

            if (matchedStructuredRule) continue;

            // 6. ENROLLMENT RESTRICTION (加簽 / 授權碼)
            if (/(?:授權碼|人工加簽|不接受加簽|第一週未到視同放棄)/.test(clause)) {
                rules.push({
                    type: "ENROLLMENT_RESTRICTION",
                    raw_clause: clause,
                    description: `加簽與名額規則：${clause}`
                });
                continue;
            }

            // 7. EXPLICIT "擋修" GENERAL CLAUSE
            if (clause.includes("擋修") || clause.includes("先修")) {
                rules.push({
                    type: "GENERAL_NOTE",
                    raw_clause: clause,
                    description: `選課注意事項：${clause}`
                });
            }
        }

        return rules;
    }

    /**
     * Extract clean course names from raw text string
     */
    private static extractCourseNames(text: string): string[] {
        const names: string[] = [];

        // Match bracketed names: 【微積分(一)】 or [計算機概論] or 「資料結構」
        const bracketMatches = text.matchAll(/[【\[「『]([^】\]」』]+)[】\]」』]/g);
        for (const m of bracketMatches) {
            names.push(m[1].trim());
        }

        if (names.length > 0) {
            return names;
        }

        // If no brackets, split by commas, "或", "及", "與"
        const cleaned = text
            .replace(/科目|課程|學分|等|始得選修|始可選修|不得選修|始能修習/g, "")
            .trim();

        const parts = cleaned.split(/[、,，/或及與]|(?:\s+and\s+)|\s+or\s+/i);
        for (const p of parts) {
            const clean = p.trim().replace(/^[:：\s]+/, "");
            if (clean.length >= 2 && clean.length <= 25 && !/(?:學生|規定|條件|原則)/.test(clean)) {
                names.push(clean);
            }
        }

        return names;
    }

    private static parseStudentGradeRank(grade: string): number | null {
        const g = (grade || "").trim();
        const exactMap: Record<string, number> = {
            "大一": 1,
            "大二": 2,
            "大三": 3,
            "大四": 4,
            "碩一": 5,
            "碩二": 6,
            "碩三": 7,
            "博一": 8,
            "博二": 9,
            "博三": 10
        };
        for (const [k, v] of Object.entries(exactMap)) {
            if (g.includes(k)) return v;
        }
        if (g.includes("博士")) return 8;
        if (g.includes("碩士") || g.includes("研究所") || g.includes("研")) return 5;
        if (g.includes("大學")) return 1;
        return null;
    }

    private static evaluateGradeRestriction(
        rawClause: string,
        target: string,
        studentGrade: string
    ): boolean | undefined {
        const rank = this.parseStudentGradeRank(studentGrade);
        if (rank === null) return undefined;

        const isProhibition = /(?:不得|請勿|禁止|不開放)/.test(rawClause);
        if (isProhibition) {
            if (target.includes("大學部") || rawClause.includes("大學部不得") || rawClause.includes("大學部請勿")) {
                return rank >= 5;
            }
            if (target.includes("研究所") || target.includes("碩士") || rawClause.includes("研究所不得")) {
                return rank <= 4;
            }
            if (target.includes("博士")) {
                return rank <= 7;
            }
            const tRank = this.parseStudentGradeRank(target);
            if (tRank !== null) return rank !== tRank;
            return undefined;
        }

        const minMatch = target.match(/(大[一二三四]|碩[一二三]|博[一二三])以上/);
        if (minMatch) {
            const minRank = this.parseStudentGradeRank(minMatch[1]);
            return minRank !== null ? rank >= minRank : undefined;
        }
        if (target === "大學部") return rank <= 4;
        if (target === "研究所" || target === "碩士班") return rank >= 5;
        if (target === "博士班") return rank >= 8;

        const exactRank = this.parseStudentGradeRank(target);
        if (exactRank !== null) return rank === exactRank;
        return undefined;
    }

    private static normalizeCourseName(name: string): string {
        return name
            .replace(/[()（）\s_-]/g, "")
            .replace(/一/g, "1")
            .replace(/二/g, "2")
            .replace(/三/g, "3")
            .toLowerCase();
    }
}
