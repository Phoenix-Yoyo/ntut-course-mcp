// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import {
    Course,
    CoursePrerequisiteAudit,
    ParsedPrerequisiteItem,
    PrerequisiteType
} from "../types/index.js";
import { departmentsReferToSame, normalizeCourseTitleKey, toCleanString } from "./courseHelpers.js";

interface StudentProfile {
    department?: string;
    grade?: string;
    division?: string;
}

const RULE_MATCHED_FRAGMENTS = new WeakMap<ParsedPrerequisiteItem, string>();
const NON_DEPARTMENT_TARGETS = new Set([
    "研究所",
    "在職專班",
    "碩士在職專班",
    "進修部",
    "日間部",
    "大學部",
    "碩士班",
    "博士班"
]);
const LIMIT_VERB = `(?:(?<![界上下極期權年人數有無不局侷受超時寬門])限|僅限|只限|只開放|僅開放)`;
const LEADING_NON_DEPT_PREFIX_RE =
    /^(?:日間部|進修部|碩士在職專班|在職專班|大學部|研究所|碩士班|博士班|大[一二三四五](?:以上|以下)?|碩[一二三](?:以上|以下)?|博[一二三](?:以上|以下)?)+/;
const GRADE_UNIT_SOURCE = `(?:大[一二三四五](?:以上|以下)?|碩[一二三](?:以上|以下)?|博[一二三](?:以上|以下)?|大學部|研究所|碩士班|博士班)`;
const GRADE_RANGE_SOURCE = `(?:大[一二三四五]|碩[一二三]|博[一二三])[至到~～\\-－](?:大[一二三四五]|碩[一二三]|博[一二三])`;
const GRADE_TARGET_SOURCE = `(?:${GRADE_RANGE_SOURCE}|${GRADE_UNIT_SOURCE}(?:(?:[、/／及與和]|(?=[大碩博][一二三四五]))${GRADE_UNIT_SOURCE})*)`;

export class PrerequisiteParser {
    // Whole-segment false positive phrases that indicate "no prerequisite / self-description"
    private static readonly WHOLE_SEGMENT_FALSE_POSITIVES = [
        /無(?:特別|特殊)?(?:先修|擋修|限制)/i,
        /(?:先修(?:科目|課程|條件)?|Prerequisites?)\s*[:：]\s*(?:無|沒有|不限|none|n\/a)(?:[\s,，。;；]|$)/i,
        /為[^，,。\n;；]{1,20}之(?:基礎)?先修(?:課程|科目)/,
        /(?:課程修畢|修畢本課程|修畢後|修完本課程|本課程修畢)/,
        /不擋修/i,
        /不需先修/i,
        /免先修/i
    ];

    // Inline benign phrases to strip without discarding co-occurring real restrictions
    private static readonly INLINE_BENIGN_PHRASES = [
        /[（(]\s*(?:選課)?(?:人數|名額)?上限\s*\d*\s*[人名]?\s*[）)]/gi,
        /[（(]\s*名額限制\s*\d*\s*[人名]?\s*[）)]/gi,
        /[（(]\s*不(?:限|限制)(?:系所|科系|年級|對象|身分)\s*[）)]/gi,
        /[（(]\s*限(?:修|額)?\s*\d+\s*[人名]\s*[）)]/gi,
        /(?:選課)?人數上限\s*\d*\s*[人名]?/gi,
        /名額限制\s*\d*\s*[人名]?/gi,
        /不(?:限|限制)(?:系所|科系|年級|對象|身分)/gi,
        /極限運動/gi,
        /極限理論/gi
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
                            const isCodeLike = /^(?=.*\d)[a-z0-9]{5,8}$/.test(normCandidate);
                            for (const taken of normalizedTaken) {
                                if (!taken) continue;
                                if (isCodeLike ? taken === normCandidate : taken.includes(normCandidate)) {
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
                const studentDept = toCleanString(studentProfile?.department);
                if (!studentDept) {
                    rule.is_satisfied = undefined;
                    rule.satisfaction_reason = "尚未提供學生系所資料，無法自動驗證系所限制。";
                    hasMediumRisk = true;
                } else {
                    const rawTarget = (rule.target_restriction || "").trim();
                    const relevantSeg =
                        RULE_MATCHED_FRAGMENTS.get(rule) ||
                        this.extractRelevantClauseSegment(rule.raw_clause, rawTarget);
                    const isSelfDeptRule =
                        rawTarget.includes("本系") ||
                        rawTarget.includes("外系") ||
                        relevantSeg.includes("本系") ||
                        relevantSeg.includes("外系");

                    if (isSelfDeptRule) {
                        const courseClasses = (course.class || []).map((cls) => toCleanString(cls?.name)).filter(Boolean);
                        if (courseClasses.length === 0) {
                            rule.is_satisfied = undefined;
                            rule.satisfaction_reason = "此課程缺少開課班級資訊，無法自動比對是否屬本系，請人工核對。";
                            hasMediumRisk = true;
                        } else {
                            const isStudentInCourseDept = courseClasses.some((clsName) =>
                                departmentsReferToSame(studentDept, clsName)
                            );
                            const allowsOnlyOutsiders = new RegExp(`${LIMIT_VERB}(?:給|予)?\\s*(?:外系|非本系)`).test(relevantSeg);
                            const prohibitsSelfDept =
                                /(?:(?<!非)(?:不開放|禁止|不得)(?:給|予|由)?本系|(?<!非)本系(?:學生|同學|生)?(?:請勿|勿選|勿修|不得|禁止|不開放))/.test(
                                    relevantSeg
                                );
                            const excludesSelfDept = allowsOnlyOutsiders || prohibitsSelfDept;

                            if (excludesSelfDept) {
                                if (isStudentInCourseDept) {
                                    rule.is_satisfied = false;
                                    rule.satisfaction_reason = `身分不符：此課程限定外系／非本系學生修習（排除本系），學生所屬系所為【${studentDept}】`;
                                    unmetRequirements.push(rule.satisfaction_reason);
                                    hasHighRisk = true;
                                } else {
                                    rule.is_satisfied = true;
                                }
                            } else {
                                if (!isStudentInCourseDept) {
                                    rule.is_satisfied = false;
                                    rule.satisfaction_reason = `身分不符：此課程限本系修習，學生所屬系所為【${studentDept}】`;
                                    unmetRequirements.push(rule.satisfaction_reason);
                                    hasHighRisk = true;
                                } else {
                                    rule.is_satisfied = true;
                                }
                            }
                        }
                    } else {
                        const targetStartsNegated = rawTarget.startsWith("非");
                        const cleanTarget = targetStartsNegated ? rawTarget.slice(1).trim() : rawTarget;
                        const deptTargets = cleanTarget
                            .split(/[、/／]|(?<=系|所|學院|學程|專班|科)[及與和]/)
                            .map((t) => t.trim().replace(/^(?:給|予|由|主修)/, ""))
                            .filter(Boolean);
                        const isStudentDept = deptTargets.some((dt) => departmentsReferToSame(studentDept, dt));
                        const isDoubleNegation =
                            /非[^，,。\n;；]{1,24}(?:請勿|勿選|勿修|不得|禁止)/.test(relevantSeg) ||
                            /(?:不開放|禁止|不得)(?:給|予|由)?非[^，,。\n;；]{1,24}/.test(relevantSeg);
                        const isAllowOnlyTarget =
                            isDoubleNegation ||
                            (!targetStartsNegated &&
                                new RegExp(
                                    `(?:(?<![界上下極期權年人數有無不局侷受超時寬門])限(?!\\s*\\d+\\s*[人名])|僅限|只限|只開放|僅開放)`
                                ).test(relevantSeg));
                        const isExcludeTarget =
                            !isAllowOnlyTarget && (targetStartsNegated || /(?:不開放|請勿|勿選|勿修|不得|禁止)/.test(relevantSeg));

                        if (isExcludeTarget) {
                            if (isStudentDept) {
                                rule.is_satisfied = false;
                                rule.satisfaction_reason = `身分不符：該課程排除 ${cleanTarget || "指定系所"} 學生。`;
                                unmetRequirements.push(rule.satisfaction_reason);
                                hasHighRisk = true;
                            } else {
                                rule.is_satisfied = true;
                            }
                        } else {
                            if (!isStudentDept) {
                                rule.is_satisfied = false;
                                rule.satisfaction_reason = `身分不符：該課程限定【${cleanTarget}】，學生所屬系所為【${studentDept}】`;
                                unmetRequirements.push(rule.satisfaction_reason);
                                hasHighRisk = true;
                            } else {
                                rule.is_satisfied = true;
                            }
                        }
                    }
                }
            }

            // Audit division restrictions (日間部 / 進修部 / 在職專班)
            if (rule.type === "DIVISION_RESTRICTION") {
                const studentDivision = toCleanString(studentProfile?.division);
                if (!studentDivision) {
                    rule.is_satisfied = undefined;
                    rule.satisfaction_reason = "尚未提供學生部別資料，無法自動驗證部別限制。";
                    hasMediumRisk = true;
                } else {
                    const rawTarget = (rule.target_restriction || "").trim();
                    const targetStartsNegated = rawTarget.startsWith("非");
                    const target = targetStartsNegated ? rawTarget.slice(1).trim() : rawTarget;
                    const relevantSeg =
                        RULE_MATCHED_FRAGMENTS.get(rule) ||
                        this.extractRelevantClauseSegment(rule.raw_clause, rawTarget);
                    const isMatch =
                        studentDivision.includes(target) || target.includes(studentDivision);
                    const isDoubleNegation =
                        /非(?:日間部|進修部|在職專班)[^，,。\n;；、]{0,6}(?:請勿|勿選|勿修|不得|禁止)/.test(relevantSeg) ||
                        /(?:不開放|禁止|不得)(?:給|予|由)?非(?:日間部|進修部|在職專班)/.test(relevantSeg);
                    const isProhibition =
                        !isDoubleNegation && (targetStartsNegated || /(?:不得|請勿|勿選|勿修|禁止|不開放)/.test(relevantSeg));
                    const passed = isProhibition ? !isMatch : isMatch;
                    rule.is_satisfied = passed;
                    if (!passed) {
                        rule.satisfaction_reason = `部別不符：${rule.raw_clause}（學生部別：${studentDivision}）`;
                        unmetRequirements.push(rule.satisfaction_reason);
                        hasHighRisk = true;
                    }
                }
            }

            // Audit grade/division restrictions
            if (rule.type === "GRADE_RESTRICTION") {
                const studentGrade = toCleanString(studentProfile?.grade);
                if (!studentGrade) {
                    rule.is_satisfied = undefined;
                    rule.satisfaction_reason = "尚未提供學生年級／學制資料，無法自動驗證年級限制。";
                    hasMediumRisk = true;
                } else {
                    const matchedFrag = RULE_MATCHED_FRAGMENTS.get(rule);
                    const gradeCheck = this.evaluateGradeRestriction(
                        matchedFrag || rule.raw_clause,
                        rule.target_restriction || "",
                        studentGrade
                    );
                    if (gradeCheck === false) {
                        rule.is_satisfied = false;
                        rule.satisfaction_reason = `年級／學制不符：${rule.raw_clause}（學生年級：${studentGrade}）`;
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
            course_name: course.name?.zh || course.code,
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

        const RESTRICTION_BOUNDARY_RE = new RegExp(
            `[,，]\\s*(?:${LIMIT_VERB}|不開放|禁止|不得(?:給|予|由)?(?!選修|修讀|修習|加選|抵免)|非(?:本系|外系|大[一二三四五]|碩|博|日間部|進修部|在職專班|[^，,]{1,12}[系所])|外系|本系|(?:需|須)?(?:同時(?:修習|選修)|併選)|(?:需|須|請|欲)?[^，,]{0,6}?(?:授權碼|人工加簽|不接受加簽|第一週未到)|[^，,]{1,12}?(?:系|所|學院|學程|專班)(?:學生|同學|生)?(?:請勿|勿選|勿修|不得|禁止|不開放)|(?:${GRADE_TARGET_SOURCE}|日間部|進修部|在職專班)(?:學生|同學|生)?(?:請勿|勿選|勿修|不得|禁止|不開放))`
        );

        for (const rawClause of rawClauses) {
            // Strip benign inline phrases (e.g. "(人數上限40人)", "(不限年級)") and drop whole-segment false positives
            // while preserving co-occurring real prerequisites/restrictions.
            const commaSegments = rawClause
                .split(/[,，]/)
                .map((s) => s.trim())
                .filter((s) => s.length > 0);
            const keptSegments: string[] = [];
            let modified = false;

            for (const seg of commaSegments) {
                if (this.WHOLE_SEGMENT_FALSE_POSITIVES.some((fp) => fp.test(seg))) {
                    modified = true;
                    continue;
                }
                if (
                    /有限元素/i.test(seg) &&
                    !/(?:先修|修過|修畢|需修|須修|應修|Prerequisites?)/i.test(seg)
                ) {
                    modified = true;
                    continue;
                }
                let cleanedSeg = seg;
                for (const benign of this.INLINE_BENIGN_PHRASES) {
                    cleanedSeg = cleanedSeg.replace(benign, "");
                }
                cleanedSeg = cleanedSeg.trim();
                if (cleanedSeg !== seg) {
                    modified = true;
                }
                if (cleanedSeg.length > 0) {
                    keptSegments.push(cleanedSeg);
                }
            }

            if (keptSegments.length === 0) continue;
            const clause = !modified ? rawClause : keptSegments.join("，");

            let matchedAnyRule = false;
            let matchedPrereqRule = false;

            // 1. RECOMMENDED BACKGROUND (建議先修 / 建議具備基礎 / 修過...為佳) - MUST precede HARD_PREREQUISITE
            const recMatch =
                clause.match(/(?:建議先修|建議具備|建議修過)[:：\s]*([^\n;。]+)/) ||
                clause.match(/(?:修過|具備)\s*([^\n;。]+?)\s*(?:基礎|背景|知識|能力)?(?:者)?(?:為?佳|較佳)/);
            if (recMatch) {
                let rawTarget = (recMatch[1] || "").trim();
                const boundary = rawTarget.search(RESTRICTION_BOUNDARY_RE);
                if (boundary >= 0) {
                    rawTarget = rawTarget.slice(0, boundary).trim();
                }
                rawTarget = rawTarget
                    .replace(/(?:之)?(?:基礎|背景|知識|能力)?(?:者)?(?:為?佳|較佳)$/u, "")
                    .replace(/(?:之)?(?:基礎|背景|知識|能力)$/u, "")
                    .trim();
                const candidates = this.extractCourseNames(rawTarget);
                const isOr = rawTarget.includes("或") || /\bor\b/i.test(rawTarget) || rawTarget.includes("擇一");
                rules.push({
                    type: "RECOMMENDED_BACKGROUND",
                    raw_clause: clause,
                    course_candidates: candidates.length > 0 ? candidates : undefined,
                    ...(candidates.length > 1 ? { logic_operator: isOr ? "OR" : "AND" } : {}),
                    description: candidates.length > 0
                        ? `建議先修背景：建議具備 ${candidates.join(isOr ? " 或 " : "、")} 基礎`
                        : `建議先修背景：${clause}`
                });
                matchedAnyRule = true;
                matchedPrereqRule = true;
            }

            // 2. HARD PREREQUISITE (先修 / 擋修)
            if (!matchedPrereqRule) {
                const hardPrereqMatch =
                    clause.match(/(?:先修科目|先修課程|先修條件)(?:[:：\s]+|為\s*|(?=[【\[「『(（]))([^\n;。]+)/) ||
                    clause.match(/(?:需先修|須先修|應先修|先修(?!科目|課程|條件)|需修過|須修過|應修過|需修畢|須修畢|應修畢)[:：\s]*([^\n;。]+)/) ||
                    clause.match(/(?:未修過|未修習|未通過)([^，,。\n;；]+)(?:者不得選修|擋修|不予選修|不得選修)/) ||
                    clause.match(/Prerequisites?\s*[:：]\s*([^\n;。]+)/i);

                if (hardPrereqMatch) {
                    let rawTarget = (hardPrereqMatch[1] || hardPrereqMatch[0]).trim();
                    const boundary = rawTarget.search(RESTRICTION_BOUNDARY_RE);
                    if (boundary >= 0) {
                        rawTarget = rawTarget.slice(0, boundary).trim();
                    }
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
                        matchedAnyRule = true;
                        matchedPrereqRule = true;
                    } else if (!(candidates.length === 0 && /^(?:無|沒有|不限|none|n\/a)?$/i.test(coursePart))) {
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
                        matchedAnyRule = true;
                        matchedPrereqRule = true;
                    }
                }
            }

            // 3. CO-REQUISITE (同時修習 / 須併選)
            const coMatch = clause.match(/(?:[需須]?同時(?:修習|選修)|[需須]?併選)[:：\s]*([^\n;。]+)/);
            if (coMatch) {
                let rawCo = coMatch[1].trim();
                const boundary = rawCo.search(RESTRICTION_BOUNDARY_RE);
                if (boundary >= 0) {
                    rawCo = rawCo.slice(0, boundary).trim();
                }
                const candidates = this.extractCourseNames(rawCo);
                rules.push({
                    type: "CO_REQUISITE",
                    raw_clause: clause,
                    course_candidates: candidates.length > 0 ? candidates : undefined,
                    description: `併修規定：需同時修習 ${candidates.join(" 與 ")}`
                });
                matchedAnyRule = true;
            }

            // 4. DEPARTMENT RESTRICTION (系所限制) — supports multi-department lists and ignores standalone 研究所/在職專班
            const DEPT_UNIT = `(?:(?:系|所)(?!統|列|數|以|有|得|在|需|謂)|學院|學程|專班)`;
            const DEPT_LIST = `([^，,。\\n;；()（）]{0,16}?${DEPT_UNIT}(?:[、/／及與和][^，,。\\n;；()（）]{1,14}?${DEPT_UNIT})*)`;
            const deptMatch =
                clause.match(new RegExp(`${LIMIT_VERB}(?:給|予)?${DEPT_LIST}(?:學生|同學|生)?(?:選修|修讀|修習)?`)) ||
                clause.match(new RegExp(`非${DEPT_LIST}(?:學生|同學|生)?(?:請勿|勿選|勿修|不得|禁止)(?:選修|修讀|修習)?`)) ||
                clause.match(
                    new RegExp(
                        `(?:不開放|禁止|不得)(?:給|予|由)?(?!選修|修讀|修習|加選|抵免)${DEPT_LIST}(?:學生|同學|生)?(?:請勿|勿選|勿修|不得)?(?:選修|修讀|修習)?`
                    )
                ) ||
                clause.match(
                    new RegExp(
                        `([^，,。\\n;；、()（）]{1,12}?${DEPT_UNIT}(?:[、/／及與和][^，,。\\n;；()（）]{1,12}?${DEPT_UNIT})*)(?:學生|同學|生)?(?:請勿|勿選|勿修|不得|禁止|不開放)(?:選修|修讀|修習)?`
                    )
                ) ||
                clause.match(
                    /(限本系生?|非本系(?:學生|同學|生)?(?:請勿|勿選|勿修|不得|禁止)(?:選修|修讀|修習)?|外系(?:[、/／][^，,。\n;；()（）]{1,8})?(?:學生|同學|生)?(?:請勿|勿選|勿修|不得|禁止|不開放)(?:選修|修讀|修習)?)/
                );

            if (deptMatch) {
                const rawCaptured = (deptMatch[1] || "").trim().replace(/^(?:給|予|由|主修)/, "");
                const hasNeg = rawCaptured.startsWith("非") && !rawCaptured.startsWith("非本系");
                const strippedBody = hasNeg ? rawCaptured.slice(1).trim() : rawCaptured;
                const isSpecialSelfClause =
                    rawCaptured.includes("本系") || rawCaptured.includes("外系");
                let normalizedTarget = rawCaptured;

                if (!isSpecialSelfClause) {
                    const deptParts = strippedBody
                        .split(/[、/／]|(?<=系|所|學院|學程|專班|科)[及與和]/)
                        .map((part) => part.trim().replace(/^(?:給|予|由|主修)/, ""))
                        .map((part) => {
                            if (NON_DEPARTMENT_TARGETS.has(part)) return "";
                            const withoutPrefix = part.replace(LEADING_NON_DEPT_PREFIX_RE, "").trim();
                            return NON_DEPARTMENT_TARGETS.has(withoutPrefix) ? "" : withoutPrefix;
                        })
                        .filter(Boolean);
                    normalizedTarget = deptParts.length > 0 ? `${hasNeg ? "非" : ""}${deptParts.join("、")}` : "";
                }

                if (normalizedTarget && !NON_DEPARTMENT_TARGETS.has(normalizedTarget.replace(/^非/, "").trim())) {
                    const deptRule: ParsedPrerequisiteItem = {
                        type: "DEPARTMENT_RESTRICTION",
                        raw_clause: clause,
                        target_restriction: normalizedTarget,
                        description: `系所選課限制：${deptMatch[0]}`
                    };
                    RULE_MATCHED_FRAGMENTS.set(deptRule, deptMatch[0]);
                    rules.push(deptRule);
                    matchedAnyRule = true;
                }
            }

            // 5. GRADE RESTRICTION (年級限制) — supports 以上/以下, ranges/lists, leading 不開放/禁止/不得, and longer department prefixes
            const gradeMatch =
                clause.match(
                    new RegExp(
                        `${LIMIT_VERB}(?:給|予)?[^，,。\\n;；/人名非]{0,16}?((?:非)?${GRADE_TARGET_SOURCE})(?:學生|同學|生)?(?:選修|修讀|修習)?`
                    )
                ) ||
                clause.match(
                    new RegExp(`非(${GRADE_TARGET_SOURCE})(?:學生|同學|生)?(?:請勿|勿選|勿修|不得|禁止)(?:選修|修讀|修習)?`)
                ) ||
                clause.match(
                    new RegExp(`(${GRADE_TARGET_SOURCE})(?:學生|同學|生)?(?:不得|請勿|勿選|勿修|禁止|不開放)(?:選修|修讀|修習)?`)
                ) ||
                clause.match(
                    new RegExp(
                        `(?:不開放|禁止|不得)(?:給|予|由)?(?!選修|修讀|修習|加選|抵免)[^，,。\\n;；/人名]{0,12}?((?:非)?${GRADE_TARGET_SOURCE})(?:學生|同學|生)?(?:選修|修讀|修習)?`
                    )
                );

            if (gradeMatch) {
                const gradeRule: ParsedPrerequisiteItem = {
                    type: "GRADE_RESTRICTION",
                    raw_clause: clause,
                    target_restriction: gradeMatch[1] || gradeMatch[0],
                    description: `年級/學制選課限制：${gradeMatch[0]}`
                };
                RULE_MATCHED_FRAGMENTS.set(gradeRule, gradeMatch[0]);
                rules.push(gradeRule);
                matchedAnyRule = true;
            }

            // 5b. DIVISION RESTRICTION (部別限制)
            const DIV_TARGET = `(?:日間部|進修部|在職專班)`;
            const divMatch =
                clause.match(
                    new RegExp(
                        `${LIMIT_VERB}(?:給|予)?[^，,。\\n;；/人名非]{0,16}?((?:非)?${DIV_TARGET})(?:學生|同學|生)?(?:選修|修讀|修習)?`
                    )
                ) ||
                clause.match(new RegExp(`非(${DIV_TARGET})(?:學生|同學|生)?(?:請勿|勿選|勿修|不得|禁止)(?:選修|修讀|修習)?`)) ||
                clause.match(new RegExp(`(${DIV_TARGET})(?:學生|同學|生)?(?:不得|請勿|勿選|勿修|禁止|不開放)(?:選修|修讀|修習)?`)) ||
                clause.match(
                    new RegExp(
                        `(?:不開放|禁止|不得)(?:給|予|由)?(?!選修|修讀|修習|加選|抵免)[^，,。\\n;；/人名]{0,12}?((?:非)?${DIV_TARGET})(?:學生|同學|生)?(?:選修|修讀|修習)?`
                    )
                );

            if (divMatch) {
                const divRule: ParsedPrerequisiteItem = {
                    type: "DIVISION_RESTRICTION",
                    raw_clause: clause,
                    target_restriction: divMatch[1],
                    description: `部別選課限制：${divMatch[0]}`
                };
                RULE_MATCHED_FRAGMENTS.set(divRule, divMatch[0]);
                rules.push(divRule);
                matchedAnyRule = true;
            }

            // 6. ENROLLMENT RESTRICTION (加簽 / 授權碼)
            if (/(?:授權碼|人工加簽|不接受加簽|第一週未到視同放棄)/.test(clause)) {
                rules.push({
                    type: "ENROLLMENT_RESTRICTION",
                    raw_clause: clause,
                    description: `加簽與名額規則：${clause}`
                });
                matchedAnyRule = true;
            }

            if (matchedAnyRule) continue;

            // 7. EXPLICIT "擋修" GENERAL CLAUSE (fallback only when no structured rule matched)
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

        // If no brackets, strip trailing condition/score phrases (preserving words like 高等微積分)
        const cleaned = text
            .replace(/[（(]\s*(?:成績)?(?:[須需應]?達)?\d+分以上\s*[）)]/g, "")
            .replace(/[（(]\s*(?:成績)?及格\s*[）)]/g, "")
            .replace(/(?:成績)?(?:[須需應]?達)?\d+分以上|成績及格|及格/g, "")
            .replace(/始得選修|始可選修|始能修習|方可選修|才能選修|不得選修/g, "")
            .replace(/(?:[二三四五]?(?:擇一|選一)|任一|之一)(?:科目|課程)?(?=$|[、,，/\s者])/g, "")
            .replace(/等(?:相關)?(?:科目|課程)?(?=$|[、,，/或及與\s者])/g, "")
            .replace(/科目|課程|學分/g, "")
            .trim();

        const parts = cleaned.split(/[、,，/或及與]|(?:\s+and\s+)|\s+or\s+/i);
        for (const p of parts) {
            const clean = p.trim().replace(/^[:：\s]+/, "").replace(/者$/, "").trim();
            if (clean.length >= 2 && clean.length <= 60 && !/(?:學生|規定|條件|原則)/.test(clean)) {
                names.push(clean);
            }
        }

        return names;
    }

    private static parseStudentGradeRank(grade: string): number | null {
        const g = toCleanString(grade);
        const exactMap: Record<string, number> = {
            "大一": 1,
            "大二": 2,
            "大三": 3,
            "大四": 4,
            "大五": 5,
            "碩一": 6,
            "碩二": 7,
            "碩三": 8,
            "博一": 9,
            "博二": 10,
            "博三": 11
        };
        for (const [k, v] of Object.entries(exactMap)) {
            if (g.includes(k)) return v;
        }
        if (g.includes("博士")) return 9;
        if (g.includes("碩士") || g.includes("研究所") || g.includes("研")) return 6;
        if (g.includes("大學")) return 1;
        return null;
    }

    private static extractRelevantClauseSegment(rawClause: string, target: string): string {
        const segments = rawClause
            .split(/[,，]/)
            .map((s) => s.trim())
            .filter(Boolean);
        if (segments.length <= 1) return rawClause;
        const cleanTarget = target.replace(/^非/, "").trim();
        const matched =
            segments.find((s) => target && s.includes(target)) ||
            segments.find((s) => cleanTarget && s.includes(cleanTarget));
        return matched || rawClause;
    }

    private static matchesGradeUnit(unit: string, rank: number): boolean | undefined {
        const rangeMatch = unit.match(
            /^(大[一二三四五]|碩[一二三]|博[一二三])[至到~～\-－](大[一二三四五]|碩[一二三]|博[一二三])$/
        );
        if (rangeMatch) {
            const r1 = this.parseStudentGradeRank(rangeMatch[1]);
            const r2 = this.parseStudentGradeRank(rangeMatch[2]);
            if (r1 === null || r2 === null) return undefined;
            return rank >= Math.min(r1, r2) && rank <= Math.max(r1, r2);
        }
        const minMatch = unit.match(/^(大[一二三四五]|碩[一二三]|博[一二三])以上$/);
        if (minMatch) {
            const minRank = this.parseStudentGradeRank(minMatch[1]);
            return minRank !== null ? rank >= minRank : undefined;
        }
        const maxMatch = unit.match(/^(大[一二三四五]|碩[一二三]|博[一二三])以下$/);
        if (maxMatch) {
            const maxRank = this.parseStudentGradeRank(maxMatch[1]);
            return maxRank !== null ? rank <= maxRank : undefined;
        }
        if (unit === "大學部") return rank <= 5;
        if (unit === "研究所" || unit === "碩士班") return rank >= 6;
        if (unit === "博士班") return rank >= 9;

        const exactRank = this.parseStudentGradeRank(unit);
        if (exactRank !== null) return rank === exactRank;
        return undefined;
    }

    private static evaluateGradeRestriction(
        rawClause: string,
        rawTarget: string,
        studentGrade: string
    ): boolean | undefined {
        const rank = this.parseStudentGradeRank(studentGrade);
        if (rank === null) return undefined;

        const targetStartsNegated = rawTarget.startsWith("非");
        const target = targetStartsNegated ? rawTarget.slice(1).trim() : rawTarget;
        const relevantSeg = this.extractRelevantClauseSegment(rawClause, rawTarget);
        const isDoubleNegation =
            new RegExp(`非${GRADE_TARGET_SOURCE}[^，,。\\n;；、]{0,6}(?:請勿|勿選|勿修|不得|禁止)`).test(relevantSeg) ||
            new RegExp(`(?:不開放|禁止|不得)(?:給|予|由)?非${GRADE_TARGET_SOURCE}`).test(relevantSeg);
        const isProhibition =
            !isDoubleNegation && (targetStartsNegated || /(?:不得|請勿|勿選|勿修|禁止|不開放)/.test(relevantSeg));

        const rawUnits = target
            .split(/[、/／及與和]/)
            .flatMap((part) => {
                const clean = part.trim();
                if (!clean) return [];
                if (/[至到~～\-－]/.test(clean)) return [clean];
                return clean.split(/(?=[大碩博][一二三四五])/).filter(Boolean);
            });

        if (rawUnits.length === 0) return undefined;

        const unitResults = rawUnits.map((u) => this.matchesGradeUnit(u, rank));
        if (unitResults.some((r) => r === undefined)) return undefined;

        const matchesAnyTarget = unitResults.some((r) => r === true);
        return isProhibition ? !matchesAnyTarget : matchesAnyTarget;
    }

    private static normalizeCourseName(name: string): string {
        return normalizeCourseTitleKey(name);
    }
}
