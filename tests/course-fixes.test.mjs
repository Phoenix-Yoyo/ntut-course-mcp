// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    departmentsReferToSame,
    extractProgramCourseIds,
    findMatchingCourses,
    findMatchingCoursesInLatestSemester,
    getCourseLevelInfo,
    getCourseTypeLabel,
    hasSingleTermSequenceSuffix,
    hasUndergradCrossListNote,
    isExtensionCourse,
    isGraduateClassName,
    isGraduateCourse,
    isUndergraduateClassName,
    matchesCourseType,
    matchesDepartment,
    matchesLanguage,
    normalizeTimeSlotsMap,
    parseYearSem
} from "../dist/src/utils/courseHelpers.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CourseNotFoundError, UpstreamNetworkError } from "../dist/src/types/errors.js";
import { CourseService, defaultCourseService } from "../dist/src/services/courseService.js";
import { defaultApiClient } from "../dist/src/services/apiClient.js";
import { defaultRegulationService, RegulationService } from "../dist/src/services/regulationService.js";
import { createServer } from "../dist/src/server.js";
import { GraduationAuditor } from "../dist/src/utils/graduationAuditor.js";
import { PrerequisiteParser } from "../dist/src/utils/prerequisiteParser.js";
import { createSuccessResponse } from "../dist/src/utils/response.js";
import { courseSearchTools } from "../dist/src/tools/courseSearchTools.js";
import { departmentTools } from "../dist/src/tools/departmentTools.js";
import { regulationTools } from "../dist/src/tools/regulationTools.js";
import { scheduleTools } from "../dist/src/tools/scheduleTools.js";
import { academicAuditTools } from "../dist/src/tools/academicAuditTools.js";
import { internationalTools } from "../dist/src/tools/internationalTools.js";
import { cacheTools } from "../dist/src/tools/cacheTools.js";

function makeCourse(overrides = {}) {
    return {
        id: "319712",
        code: "3002011",
        name: { zh: "工程數學(一)", en: "Engineering Mathematics (I)" },
        credit: "3.0",
        hours: "3",
        courseType: "▲",
        teacher: [{ name: "許書涵" }],
        time: { mon: ["2"], wed: ["3", "4"] },
        classroom: [{ name: "二教207", room: "207" }],
        people: 49,
        peopleWithdraw: 3,
        class: [{ name: "機械二甲" }],
        notes: "",
        _division: "日間部",
        _yearSem: "115/1",
        ...overrides
    };
}

function getTool(list, name) {
    const tool = list.find((t) => t.name === name);
    assert.ok(tool, `Tool not found: ${name}`);
    return tool;
}

async function withStubbedService(stubs, fn) {
    const originals = {};
    for (const key of Object.keys(stubs)) {
        originals[key] = defaultCourseService[key];
        defaultCourseService[key] = stubs[key];
    }
    try {
        return await fn();
    } finally {
        for (const key of Object.keys(originals)) {
            defaultCourseService[key] = originals[key];
        }
    }
}

describe("Issue 1: liberal arts vs graduate classification", () => {
    it("does not classify liberal arts (博雅) classes as graduate", () => {
        for (const cls of [
            "博雅課程(一)",
            "博雅課程(十四)",
            "職博雅課程(一)",
            "職博雅課程(二)",
            "博雅選修—跨校"
        ]) {
            assert.equal(isGraduateClassName(cls), false, `Expected ${cls} not to be graduate`);
            const c = makeCourse({
                class: [{ name: cls }],
                _division: cls.startsWith("職") ? "進修部" : "日間部"
            });
            assert.equal(isGraduateCourse(c), false, `Expected course in ${cls} not to be graduate`);
        }

        const extBoya = makeCourse({ class: [{ name: "職博雅課程(一)" }], _division: "進修部" });
        assert.equal(isExtensionCourse(extBoya), true);
        assert.equal(isGraduateCourse(extBoya), false);
    });

    it("classifies real graduate classes and graduate divisions accurately", () => {
        for (const cls of [
            "管理博所",
            "機電博所",
            "資工所",
            "職電機所",
            "資工碩一",
            "博士班",
            "電資學院(研)",
            "遠距教學班(研究所)",
            "跨校選課(研)",
            "管理EMBA"
        ]) {
            assert.equal(isGraduateClassName(cls), true, `Expected ${cls} to be graduate`);
            assert.equal(isGraduateCourse(makeCourse({ class: [{ name: cls }] })), true);
        }

        // Course whose class name has no keyword, but appears in graduate dataset
        const specialGrad = makeCourse({
            class: [{ name: "半導體學位學程" }],
            _division: "日間部",
            _divisions: ["日間部", "研究所"]
        });
        assert.equal(isGraduateCourse(specialGrad), true);
    });

    it("preserves _divisions when CourseService merges overlapping division datasets", async () => {
        const shared = makeCourse({ id: "363315", code: "3105001", class: [{ name: "半導體學位學程" }] });
        const boya = makeCourse({ id: "360900", code: "1416019", name: { zh: "Python概論" }, class: [{ name: "博雅課程(一)" }] });

        const mockClient = {
            fetchJson: async (p) => {
                if (p === "/115/1/main.json") return [shared, boya];
                if (p === "/115/1/進修部.json") return [];
                if (p === "/115/1/研究所(日間部、進修部、週末碩士班).json") return [shared];
                return null;
            },
            getAvailableSemesters: async () => ["115/1"]
        };

        const svc = new CourseService(mockClient);
        const courses = await svc.getSemesterCourses("115", "1");
        assert.equal(courses.length, 2);

        const mergedShared = courses.find((c) => c.id === "363315");
        assert.deepEqual(mergedShared._divisions, ["日間部", "研究所"]);
        assert.equal(isGraduateCourse(mergedShared), true);

        const mergedBoya = courses.find((c) => c.id === "360900");
        assert.deepEqual(mergedBoya._divisions, ["日間部"]);
        assert.equal(isGraduateCourse(mergedBoya), false);
    });
});

describe("Issue 2 & 5: multi-section handling, 6-digit id lookup, and CourseNotFoundError", () => {
    const secA = makeCourse({
        id: "319712",
        code: "3002011",
        class: [{ name: "機械二甲" }],
        teacher: [{ name: "許書涵" }],
        time: { mon: ["2"], wed: ["3", "4"] },
        classroom: [{ name: "二教207", room: "207" }]
    });
    const secB = makeCourse({
        id: "319713",
        code: "3002011",
        class: [{ name: "機械二乙" }],
        teacher: [{ name: "許志明" }],
        time: { mon: ["5", "6"], tue: ["8"] },
        classroom: [{ name: "二教305", room: "305" }]
    });
    const boya = makeCourse({
        id: "360900",
        code: "2B05003",
        name: { zh: "人工智慧" },
        class: [{ name: "博雅課程(一)" }],
        courseType: "△"
    });
    const olderSec = makeCourse({
        id: "310001",
        code: "3002011",
        _yearSem: "114/1"
    });

    it("matches by 6-digit id and 7-char code case-insensitively", () => {
        const list = [secA, secB, boya];
        assert.equal(findMatchingCourses(list, "3002011").length, 2);
        assert.deepEqual(findMatchingCourses(list, "319713").map((c) => c.id), ["319713"]);
        assert.deepEqual(findMatchingCourses(list, "2b05003").map((c) => c.id), ["360900"]);
        assert.equal(findMatchingCoursesInLatestSemester([secA, secB, olderSec], "3002011").length, 2);
    });

    it("CourseNotFoundError mentions both 7-char code and 6-digit id", () => {
        const err = new CourseNotFoundError(["000000"], "115", "1");
        assert.equal(err.code, "COURSE_NOT_FOUND");
        assert.ok(err.suggestion.includes("7 碼"));
        assert.ok(err.suggestion.includes("6 碼"));
        assert.ok(err.suggestion.includes("code"));
        assert.ok(err.suggestion.includes("id"));
    });

    it("tools return all sections or explicit warnings for multi-section codes", async () => {
        const dataset = [secA, secB, boya];
        await withStubbedService(
            {
                getSemesterCourses: async () => dataset,
                getAllCourses: async () => dataset
            },
            async () => {
                // get_course_details with 7-char code -> multiple_sections_found + warning + all sections
                const detailsTool = getTool(courseSearchTools, "get_course_details");
                const multiDetails = await detailsTool.handler({ year: "115", sem: "1", course_code: "3002011" });
                assert.equal(multiDetails.multiple_sections_found, true);
                assert.equal(multiDetails.matched_count, 2);
                assert.equal(multiDetails.sections.length, 2);
                assert.ok(multiDetails.warning.includes("6 碼"));

                // get_course_details with 6-digit id -> single exact section
                const exactDetails = await detailsTool.handler({ year: "115", sem: "1", course_code: "319713" });
                assert.equal(exactDetails.id, "319713");
                assert.equal(exactDetails.multiple_sections_found, undefined);

                // compare_courses returns all matched sections with warning
                const compareTool = getTool(courseSearchTools, "compare_courses");
                const compared = await compareTool.handler({ year: "115", sem: "1", course_codes: ["3002011"] });
                assert.equal(compared.length, 2);
                assert.equal(compared[0].matched_sections_count, 2);
                assert.ok(compared[0].warning);

                // validate_schedule flags ambiguity and lists all sections
                const validateTool = getTool(scheduleTools, "validate_schedule");
                const validated = await validateTool.handler({ year: "115", sem: "1", course_codes: ["3002011"] });
                assert.equal(validated.status, "VALID");
                assert.equal(validated.warnings.length, 1);
                assert.equal(validated.ambiguous_codes.length, 1);
                assert.equal(validated.ambiguous_codes[0].all_sections.length, 2);

                // export_schedule_ics includes warning header for ambiguous code
                const icsTool = getTool(scheduleTools, "export_schedule_ics");
                const ics = await icsTool.handler({ year: "115", sem: "1", course_codes: ["3002011"] });
                assert.ok(ics.includes("X-NTUT-WARNING:"));

                // get_classroom_location returns all sections
                const locTool = getTool(scheduleTools, "get_classroom_location");
                const locs = await locTool.handler({ year: "115", sem: "1", course_codes: ["3002011"] });
                assert.equal(locs.length, 2);
                assert.ok(locs[0].warning);

                // check_prerequisites audits all sections and emits warning
                const prereqTool = getTool(academicAuditTools, "check_prerequisites");
                const prereq = await prereqTool.handler({ year: "115", sem: "1", course_codes: ["3002011"] });
                assert.equal(prereq.audited_count, 2);
                assert.equal(prereq.warnings.length, 1);
                assert.deepEqual(prereq.courses.map((c) => c.course_id), ["319712", "319713"]);

                // check_course_restrictions returns all sections, handles boya properly, and reports NOT_FOUND
                const restrictTool = getTool(academicAuditTools, "check_course_restrictions");
                const restricted = await restrictTool.handler({
                    year: "115",
                    sem: "1",
                    course_codes: ["3002011", "360900", "999999"]
                });
                assert.equal(restricted.length, 4);
                const boyaCheck = restricted.find((r) => r.id === "360900");
                assert.equal(boyaCheck.is_graduate_level, false);
                const notFound = restricted.find((r) => r.code === "999999");
                assert.equal(notFound.status, "NOT_FOUND");
            }
        );
    });
});

describe("Issue 3: courseType Chinese and symbol matching", () => {
    it("maps NTUT symbols and matches Chinese/English queries", () => {
        assert.equal(getCourseTypeLabel("△"), "校訂共同必修");
        assert.equal(getCourseTypeLabel("▲"), "校訂專業必修");
        assert.equal(getCourseTypeLabel("☆"), "共同選修");
        assert.equal(getCourseTypeLabel("★"), "專業選修");

        for (const sym of ["○", "●", "△", "▲"]) {
            assert.equal(matchesCourseType(sym, "必修"), true, `${sym} should match 必修`);
            assert.equal(matchesCourseType(sym, "選修"), false, `${sym} should not match 選修`);
        }
        for (const sym of ["☆", "★"]) {
            assert.equal(matchesCourseType(sym, "選修"), true, `${sym} should match 選修`);
            assert.equal(matchesCourseType(sym, "必修"), false, `${sym} should not match 必修`);
        }

        assert.equal(matchesCourseType("△", "共同必修"), true);
        assert.equal(matchesCourseType("▲", "專業必修"), true);
        assert.equal(matchesCourseType("☆", "共同選修"), true);
        assert.equal(matchesCourseType("★", "專業選修"), true);
        assert.equal(matchesCourseType("▲", "▲"), true);
    });

    it("supports courseType='必修'/'選修' and case-insensitive keyword code search in search_courses", async () => {
        const reqCourse = makeCourse({ id: "100001", code: "2B05003", courseType: "▲", name: { zh: "人工智慧" } });
        const eleCourse = makeCourse({ id: "100002", code: "3604056", courseType: "★", name: { zh: "深度學習" } });

        await withStubbedService(
            { getSemesterCourses: async () => [reqCourse, eleCourse] },
            async () => {
                const searchTool = getTool(courseSearchTools, "search_courses");
                const reqRes = await searchTool.handler({ year: "115", sem: "1", courseType: "必修" });
                assert.deepEqual(reqRes.map((c) => c.id), ["100001"]);
                assert.equal(reqRes[0].courseTypeLabel, "校訂專業必修");

                const eleRes = await searchTool.handler({ year: "115", sem: "1", courseType: "選修" });
                assert.deepEqual(eleRes.map((c) => c.id), ["100002"]);
                assert.equal(eleRes[0].courseTypeLabel, "專業選修");

                // Lowercase keyword matches uppercase alphanumeric code and 6-digit id
                const codeRes = await searchTool.handler({ year: "115", sem: "1", keyword: "2b05003" });
                assert.deepEqual(codeRes.map((c) => c.id), ["100001"]);
                const idRes = await searchTool.handler({ year: "115", sem: "1", keyword: "100002" });
                assert.deepEqual(idRes.map((c) => c.id), ["100002"]);
            }
        );
    });

    it("GraduationAuditor matches NTUT symbols via Chinese course_types", () => {
        const catalog = [
            makeCourse({ id: "1", code: "C1", name: { zh: "必修課" }, credit: "3.0", courseType: "▲" }),
            makeCourse({ id: "2", code: "C2", name: { zh: "選修課" }, credit: "3.0", courseType: "★" })
        ];
        const report = GraduationAuditor.audit(
            {
                total_credits: 6,
                categories: [
                    { id: "req", name: "必修", min_credits: 3, course_types: ["必修"] },
                    { id: "ele", name: "選修", min_credits: 3, course_types: ["選修"] }
                ]
            },
            ["C1", "C2"],
            catalog
        );
        assert.equal(report.is_graduating_eligible, true);
        assert.equal(report.total_credits_achieved, 6);
    });
});

describe("Issue 4: micro-program courses (plural) parsing and empty-vs-schema distinction", () => {
    it("extracts plural courses and distinguishes legacy/missing fields", () => {
        assert.deepEqual(extractProgramCourseIds({ id: "P1", name: "A", courses: ["362777"] }), {
            ids: ["362777"],
            sourceField: "courses"
        });
        assert.deepEqual(extractProgramCourseIds({ id: "P2", name: "B", course: ["111111"] }), {
            ids: ["111111"],
            sourceField: "course"
        });
        assert.deepEqual(extractProgramCourseIds({ id: "P3", name: "C" }), {
            ids: [],
            sourceField: "missing"
        });
    });

    it("returns matched courses and distinguishes upstream-empty vs schema-mismatch", async () => {
        const c1 = makeCourse({ id: "362777", code: "3100001", name: { zh: "光電導論" } });
        const mockClient = {
            fetchJson: async (p) => {
                if (p === "/115/1/mprogram.json") {
                    return [
                        { id: "AV2", name: "面板微學程", link: "https://example.com/AV2", courses: ["362777", "999999"] },
                        { id: "EMPTY", name: "空微學程", courses: [] },
                        { id: "BAD", name: "格式異常微學程" }
                    ];
                }
                if (p === "/115/1/main.json") return [c1];
                return [];
            },
            getAvailableSemesters: async () => ["115/1"]
        };

        const svc = new CourseService(mockClient);

        const av2 = await svc.getProgramCourses("115", "1", "AV2");
        assert.equal(av2.upstream_course_count, 2);
        assert.equal(av2.matched_course_count, 1);
        assert.deepEqual(av2.unmatched_course_ids, ["999999"]);
        assert.equal(av2.courses[0].id, "362777");
        assert.ok(av2.note?.includes("unmatched_course_ids"));

        const empty = await svc.getProgramCourses("115", "1", "EMPTY");
        assert.equal(empty.upstream_course_count, 0);
        assert.equal(empty.matched_course_count, 0);
        assert.ok(empty.note?.includes("無開課清單"));

        const bad = await svc.getProgramCourses("115", "1", "BAD");
        assert.equal(bad.upstream_course_count, 0);
        assert.ok(bad.note?.includes("缺少 courses"));

        // Verify get_programs tool returns real course_count
        await withStubbedService(
            { getPrograms: async () => svc.getPrograms("115", "1") },
            async () => {
                const programsTool = getTool(departmentTools, "get_programs");
                const list = await programsTool.handler({ year: "115", sem: "1" });
                assert.equal(list[0].course_count, 2);
                assert.equal(list[0].link, "https://example.com/AV2");
                assert.equal(list[1].course_count, 0);
            }
        );
    });
});

describe("Issue 6: ECTS deduplication, warnings, and markdown export", () => {
    it("deduplicates same 6-digit id and mixed id/code while preserving distinct multi-semester offerings", async () => {
        const ai = makeCourse({
            id: "318274",
            code: "2B05003",
            name: { zh: "人工智慧" },
            credit: "3.0",
            _yearSem: "112/1"
        });
        const aiOtherCode = makeCourse({
            id: "319999",
            code: "3604056",
            name: { zh: "人工智慧" },
            credit: "3.0",
            _yearSem: "112/1"
        });
        const archSem1 = makeCourse({
            id: "349106",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            _yearSem: "114/1"
        });
        const archSem2 = makeCourse({
            id: "353793",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            _yearSem: "114/2"
        });
        const archSameSemOtherSection = makeCourse({
            id: "353794",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            _yearSem: "114/2"
        });

        await withStubbedService(
            { getAllCourses: async () => [ai, aiOtherCode, archSem1, archSem2, archSameSemOtherSection] },
            async () => {
                const ectsTool = getTool(internationalTools, "evaluate_ects_plan");

                // 1. Same 6-digit id repeated -> excluded
                const sameIdRes = await ectsTool.handler({
                    conversion_rate: 1.5,
                    categories: { AI: ["318274", "318274"] }
                });
                assert.equal(sameIdRes.Grand_Total_ECTS, 4.5);
                assert.equal(sameIdRes.duplicated_courses_excluded.length, 1);
                assert.equal(sameIdRes.AI.courses[1].status, "DUPLICATE_EXCLUDED");

                // 2. Mixed 6-digit id + 7-char code (both orders) -> excluded with hint to pass 6-digit id
                for (const order of [["318274", "2B05003"], ["2B05003", "318274"]]) {
                    const mixedRes = await ectsTool.handler({
                        conversion_rate: 1.5,
                        categories: { AI: order }
                    });
                    assert.equal(mixedRes.Grand_Total_ECTS, 4.5);
                    assert.equal(mixedRes.duplicated_courses_excluded.length, 1);
                    assert.ok(mixedRes.warnings[0].includes("6 碼"));
                }

                // 3. Same 7-char code across two different semesters with DIFFERENT 6-digit ids -> BOTH counted + warning
                const multiSemRes = await ectsTool.handler({
                    conversion_rate: 1.5,
                    categories: { Design: ["349106", "353793"] }
                });
                assert.equal(multiSemRes.Design.total_tw_credits, 8);
                assert.equal(multiSemRes.Design.total_ects, 12);
                assert.equal(multiSemRes.Grand_Total_ECTS, 12);
                assert.equal(multiSemRes.duplicated_courses_excluded.length, 0);
                assert.equal(multiSemRes.warnings.length, 1);
                assert.ok(multiSemRes.warnings[0].includes("跨學期同代碼提醒"));

                // 4. Bare 7-char code passed twice -> excluded with warning recommending 6-digit id
                const bareCodeRes = await ectsTool.handler({
                    conversion_rate: 1.5,
                    categories: { Design: ["3900008", "3900008"] }
                });
                assert.equal(bareCodeRes.Design.total_tw_credits, 4);
                assert.equal(bareCodeRes.Grand_Total_ECTS, 6);
                assert.equal(bareCodeRes.duplicated_courses_excluded.length, 1);
                assert.ok(bareCodeRes.warnings[0].includes("無法分辨為重修／誤填或上下學期"));
                assert.ok(bareCodeRes.warnings[0].includes("6 碼"));

                // 5. Same 7-char code, different 6-digit ids in SAME semester -> both counted + same-semester warning
                const sameSemDiffSec = await ectsTool.handler({
                    conversion_rate: 1.5,
                    categories: { Design: ["353793", "353794"] }
                });
                assert.equal(sameSemDiffSec.Grand_Total_ECTS, 12);
                assert.equal(sameSemDiffSec.duplicated_courses_excluded.length, 0);
                assert.ok(sameSemDiffSec.warnings[0].includes("同學期同代碼提醒"));

                // 6. Cross-category duplicate + distinct-code same-name soft warning + markdown export
                const res = await ectsTool.handler({
                    conversion_rate: 1.5,
                    categories: {
                        "AI Core": ["318274", "2B05003"],
                        "CS Electives": ["318274", "3604056"]
                    }
                });
                assert.equal(res["AI Core"].total_tw_credits, 3);
                assert.equal(res["AI Core"].total_ects, 4.5);
                assert.equal(res["AI Core"].courses[1].status, "DUPLICATE_EXCLUDED");
                assert.equal(res["CS Electives"].total_tw_credits, 3);
                assert.equal(res["CS Electives"].total_ects, 4.5);
                assert.equal(res["CS Electives"].courses[0].status, "DUPLICATE_EXCLUDED");
                assert.equal(res.Grand_Total_ECTS, 9);
                assert.equal(res.duplicated_courses_excluded.length, 2);
                assert.equal(res.warnings.length, 3);
                assert.ok(res.warnings.some((w) => w.includes("同名課程提醒")));

                const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ntut-ects-md-"));
                const prevDir = process.env.NTUT_COURSE_EXPORT_DIR;
                process.env.NTUT_COURSE_EXPORT_DIR = tmpDir;
                try {
                    const exportTool = getTool(internationalTools, "export_markdown_appendix");
                    const out = await exportTool.handler({ file_path: "plan.md", ects_plan_result: res });
                    const md = fs.readFileSync(out.destination, "utf8");
                    assert.ok(!md.includes("### Category: warnings"));
                    assert.ok(!md.includes("### Category: duplicated_courses_excluded"));
                    assert.ok(md.includes("## Warnings"));
                    assert.ok(md.includes("Duplicate Excluded"));
                } finally {
                    if (prevDir === undefined) delete process.env.NTUT_COURSE_EXPORT_DIR;
                    else process.env.NTUT_COURSE_EXPORT_DIR = prevDir;
                    fs.rmSync(tmpDir, { recursive: true, force: true });
                }
            }
        );
    });
});

describe("Issue 7: cross-listed and graduate-only division refinement", () => {
    it("distinguishes undergrad-only, cross-listed (by class or note), and graduate-only courses", () => {
        assert.equal(isUndergraduateClassName("資工四"), true);
        assert.equal(isUndergraduateClassName("博雅課程(一)"), true);
        assert.equal(isUndergraduateClassName("半導體學位學程"), false);
        assert.equal(isUndergraduateClassName("創新AI學位學程"), false);

        assert.equal(hasUndergradCrossListNote("資工四、資工所、電資外生所和創新資安合開"), true);
        assert.equal(hasUndergradCrossListNote("機電所和機電外生所合開"), false);
        assert.equal(hasUndergradCrossListNote("碩一、碩二合開"), false);

        // Undergrad-only class must not be classified as graduate even if listed in grad dataset
        const undergradInGrad = makeCourse({
            class: [{ name: "資工四" }],
            _division: "日間部",
            _divisions: ["日間部", "研究所"]
        });
        assert.equal(isGraduateCourse(undergradInGrad), false);
        assert.deepEqual(
            {
                isGraduateLevel: getCourseLevelInfo(undergradInGrad).isGraduateLevel,
                isGraduateOnly: getCourseLevelInfo(undergradInGrad).isGraduateOnly,
                isCrossListedWithUndergrad: getCourseLevelInfo(undergradInGrad).isCrossListedWithUndergrad
            },
            { isGraduateLevel: false, isGraduateOnly: false, isCrossListedWithUndergrad: false }
        );

        // Mixed class[] -> graduate level, NOT graduate-only, cross-listed
        const mixedByClass = makeCourse({
            class: [{ name: "資工四" }, { name: "資工所" }],
            _division: "日間部",
            _divisions: ["日間部", "研究所"]
        });
        const mixedInfo = getCourseLevelInfo(mixedByClass);
        assert.equal(mixedInfo.isGraduateLevel, true);
        assert.equal(mixedInfo.isGraduateOnly, false);
        assert.equal(mixedInfo.isCrossListedWithUndergrad, true);
        assert.ok(mixedInfo.levelNote?.includes("合開"));

        // Grad class with undergrad 合開 note -> graduate level, NOT graduate-only, cross-listed
        const mixedByNote = makeCourse({
            class: [{ name: "資工所" }],
            notes: "資工四、資工所合開",
            _division: "日間部",
            _divisions: ["日間部", "研究所"]
        });
        const noteInfo = getCourseLevelInfo(mixedByNote);
        assert.equal(noteInfo.isGraduateLevel, true);
        assert.equal(noteInfo.isGraduateOnly, false);
        assert.equal(noteInfo.isCrossListedWithUndergrad, true);
        assert.ok(noteInfo.levelNote?.includes("對應的大學部課號"));

        // Grad-only with grad-only 合開 note -> graduate-only
        const gradOnlyCross = makeCourse({
            class: [{ name: "機電所" }, { name: "機械自動化外生專班" }],
            notes: "機電所和機電外生所合開",
            _division: "日間部",
            _divisions: ["日間部", "研究所"]
        });
        const gradOnlyCrossInfo = getCourseLevelInfo(gradOnlyCross);
        assert.equal(gradOnlyCrossInfo.isGraduateLevel, true);
        assert.equal(gradOnlyCrossInfo.isGraduateOnly, true);
        assert.equal(gradOnlyCrossInfo.isCrossListedWithUndergrad, false);

        // Pure graduate special program without keyword in class name
        const specialGrad = makeCourse({
            class: [{ name: "半導體學位學程" }],
            _division: "日間部",
            _divisions: ["日間部", "研究所"]
        });
        const specialInfo = getCourseLevelInfo(specialGrad);
        assert.equal(specialInfo.isGraduateLevel, true);
        assert.equal(specialInfo.isGraduateOnly, true);
        assert.equal(specialInfo.isCrossListedWithUndergrad, false);
    });

    it("check_course_restrictions returns cross-listing and graduate-only fields", async () => {
        const crossCourse = makeCourse({
            id: "364172",
            code: "5905203",
            name: { zh: "軟體安全與逆向工程" },
            class: [{ name: "資工所" }, { name: "電資外生所" }],
            notes: "資工四、資工所、電資外生所和創新資安合開",
            _division: "日間部",
            _divisions: ["日間部", "研究所"]
        });
        const pureGrad = makeCourse({
            id: "363315",
            code: "3105001",
            name: { zh: "論文" },
            class: [{ name: "電機所" }],
            notes: "",
            _division: "日間部",
            _divisions: ["日間部", "研究所"]
        });

        await withStubbedService(
            { getSemesterCourses: async () => [crossCourse, pureGrad] },
            async () => {
                const restrictTool = getTool(academicAuditTools, "check_course_restrictions");
                const res = await restrictTool.handler({
                    year: "115",
                    sem: "1",
                    course_codes: ["364172", "363315"]
                });
                const cross = res.find((r) => r.id === "364172");
                assert.equal(cross.is_graduate_level, true);
                assert.equal(cross.is_graduate_only, false);
                assert.equal(cross.is_cross_listed_with_undergrad, true);
                assert.ok(cross.level_note);

                const pure = res.find((r) => r.id === "363315");
                assert.equal(pure.is_graduate_level, true);
                assert.equal(pure.is_graduate_only, true);
                assert.equal(pure.is_cross_listed_with_undergrad, false);
                assert.equal(pure.level_note, undefined);
            }
        );
    });
});

describe("Audit Fixes: departments, ICS N-period, classrooms, prerequisites, graduation, cache, validation", () => {
    it("matches full department names to NTUT short names in departments and search_courses", async () => {
        const csDept = { name: "資工系", category: "電資學院", class: [{ id: "1", name: "資工三" }] };
        const eeDept = { name: "電機系", category: "電資學院", class: [{ id: "2", name: "電機三" }] };
        const ieDept = { name: "工管系", category: "管理學院", class: [{ id: "3", name: "工管三" }] };
        assert.equal(matchesDepartment(csDept, "資訊工程系"), true);
        assert.equal(matchesDepartment(eeDept, "電機工程系"), true);
        assert.equal(matchesDepartment(ieDept, "工業工程與管理系"), true);
        assert.equal(matchesDepartment(csDept, "電機工程系"), false);
        assert.equal(departmentsReferToSame("資訊工程系", "資工系"), true);

        const c1 = makeCourse({ id: "111111", code: "5900001", class: [{ name: "資工三" }] });
        const c2 = makeCourse({ id: "222222", code: "3100001", class: [{ name: "電機三" }] });
        await withStubbedService(
            {
                getSemesterCourses: async () => [c1, c2],
                getDepartments: async () => [csDept, eeDept, ieDept]
            },
            async () => {
                const searchTool = getTool(courseSearchTools, "search_courses");
                const found = await searchTool.handler({
                    year: "115",
                    sem: "1",
                    target_departments: ["資訊工程系"]
                });
                assert.deepEqual(found.map((c) => c.id), ["111111"]);
            }
        );
    });

    it("export_schedule_ics handles period N, deduplicates, warns on missing codes; get_classroom_location omits bogus room suffix", async () => {
        const noonCourse = makeCourse({
            id: "555001",
            code: "1000001",
            name: { zh: "午間專題" },
            time: { wed: ["N"] },
            classroom: [{ name: "六教526" }]
        });
        await withStubbedService({ getSemesterCourses: async () => [noonCourse] }, async () => {
            const icsTool = getTool(scheduleTools, "export_schedule_ics");
            const ics = await icsTool.handler({
                year: "115",
                sem: "1",
                course_codes: ["555001", "1000001", "NONEXIST"]
            });
            assert.ok(ics.includes("T121000"), "Expected noon period N start time 121000");
            assert.ok(ics.includes("Duplicate course"), "Expected duplicate warning");
            assert.ok(ics.includes("not found"), "Expected missing code warning");

            const locTool = getTool(scheduleTools, "get_classroom_location");
            const locs = await locTool.handler({ year: "115", sem: "1", course_codes: ["555001"] });
            assert.deepEqual(locs[0].classrooms, ["六教526"]);
            assert.ok(!locs[0].classrooms[0].includes("無特定教室編號"));
        });
    });

    it("validate_schedule normalizes case/numeric custom_busy_slots and search_courses handles unscheduled/language/pagination", async () => {
        const scheduled = makeCourse({
            id: "101",
            code: "C101",
            time: { mon: ["1", "2"] },
            language: ""
        });
        const unscheduled = makeCourse({
            id: "102",
            code: "C102",
            name: { zh: "論文" },
            time: { mon: [], tue: [] },
            language: "英語"
        });
        assert.deepEqual(normalizeTimeSlotsMap({ Mon: [1, 2], 週三: ["n"] }), {
            mon: ["1", "2"],
            wed: ["N"]
        });
        assert.equal(matchesLanguage("", "中文"), true);
        assert.equal(matchesLanguage("英語", "中文"), false);
        assert.equal(matchesLanguage("英語", "English"), true);
        assert.equal(matchesLanguage("中英雙語", "EMI"), true);

        await withStubbedService({ getSemesterCourses: async () => [scheduled, unscheduled] }, async () => {
            const valTool = getTool(scheduleTools, "validate_schedule");
            const val = await valTool.handler({
                year: "115",
                sem: "1",
                course_codes: ["101"],
                custom_busy_slots: { Mon: [2] }
            });
            assert.equal(val.is_conflict_free, false);
            assert.equal(val.conflicts.length, 1);

            const searchTool = getTool(courseSearchTools, "search_courses");
            const freeDefault = await searchTool.handler({
                year: "115",
                sem: "1",
                free_time_slots: { Mon: [1, 2] }
            });
            assert.deepEqual(freeDefault.map((c) => c.id), ["101"]);

            const freeWithUnsched = await searchTool.handler({
                year: "115",
                sem: "1",
                free_time_slots: { Mon: [1, 2] },
                include_unscheduled: true
            });
            assert.deepEqual(freeWithUnsched.map((c) => c.id), ["101", "102"]);

            const paged = await searchTool.handler({ year: "115", sem: "1", limit: 1, offset: 0 });
            const resp = createSuccessResponse(paged);
            assert.equal(JSON.parse(resp.content[0].text).length, 1);
            assert.ok(resp.content[1].text.includes("Showing 1 of 2"));
        });
    });

    it("PrerequisiteParser fixes false positives, recommended order, risk levels, profile checks, and code resolution", async () => {
        // False positives eliminated
        for (const notes of ["化工大四合開", "此課程為本系大學部之最終統整課程"]) {
            const audit = PrerequisiteParser.auditCourse(makeCourse({ notes }), [], undefined);
            assert.equal(audit.parsed_rules.length, 0, `Expected no rules for: ${notes}`);
            assert.equal(audit.risk_level, "NONE");
        }

        // RECOMMENDED_BACKGROUND precedes HARD_PREREQUISITE
        const recAudit = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "建議先修微積分" }),
            [],
            undefined
        );
        assert.equal(recAudit.parsed_rules[0].type, "RECOMMENDED_BACKGROUND");
        assert.equal(recAudit.risk_level, "LOW");

        const recAudit2 = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "修過資料結構為佳" }),
            [],
            undefined
        );
        assert.equal(recAudit2.parsed_rules[0].type, "RECOMMENDED_BACKGROUND");

        // Unchecked dept/grade restrictions are MEDIUM, not NONE
        const unchecked = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限資工系大三以上選修" }),
            [],
            undefined
        );
        assert.equal(unchecked.risk_level, "MEDIUM");

        // Profile alias & grade rank check
        const unmetGrade = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限資工系大三以上選修" }),
            [],
            { department: "資訊工程系", grade: "大二" }
        );
        assert.equal(unmetGrade.risk_level, "HIGH");
        assert.equal(unmetGrade.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION").is_satisfied, true);
        assert.equal(unmetGrade.parsed_rules.find((r) => r.type === "GRADE_RESTRICTION").is_satisfied, false);

        // check_prerequisites resolves course codes in taken_courses
        const calcCourse = makeCourse({ id: "310001", code: "1000010", name: { zh: "微積分" } });
        const targetCourse = makeCourse({
            id: "310002",
            code: "1000020",
            name: { zh: "工程數學" },
            notes: "先修微積分"
        });
        await withStubbedService(
            { getSemesterCourses: async () => [calcCourse, targetCourse], getAllCourses: async () => [calcCourse, targetCourse] },
            async () => {
                const prereqTool = getTool(academicAuditTools, "check_prerequisites");
                const res = await prereqTool.handler({
                    year: "115",
                    sem: "1",
                    course_codes: ["310002"],
                    taken_courses: ["1000010"]
                });
                assert.equal(res.courses[0].risk_level, "NONE");
                assert.equal(res.courses[0].parsed_rules[0].is_satisfied, true);
            }
        );
    });

    it("GraduationAuditor supports overflow_to by name, updates capped_credits, and enforces max_credits in all stages", () => {
        const catalog = [
            makeCourse({ id: "1", code: "A1", name: { zh: "課A1" }, credit: "3.0" }),
            makeCourse({ id: "2", code: "A2", name: { zh: "課A2" }, credit: "3.0" }),
            makeCourse({ id: "3", code: "B1", name: { zh: "課B1" }, credit: "3.0" })
        ];
        const report = GraduationAuditor.audit(
            {
                total_credits: 6,
                allow_elective_overflow: true,
                categories: [
                    { id: "core", name: "核心", min_credits: 3, codes: ["A1", "A2"], overflow_to: "自由選修" },
                    { id: "free", name: "自由選修", min_credits: 3, max_credits: 3, allow_any_course: true }
                ]
            },
            ["A1", "A2", "B1"],
            catalog
        );
        const core = report.categories.find((c) => c.category_id === "core");
        const free = report.categories.find((c) => c.category_id === "free");
        assert.equal(core.achieved_credits, 3);
        assert.equal(free.achieved_credits, 3);
        assert.equal(free.capped_credits, 3);
        assert.equal(report.total_credits_achieved, 6);
    });

    it("getProgramCourses (case-insensitive & multi-match), getRegulationDetails (multi-match), refresh_cache, getPrograms error, and NaN guards", async () => {
        const mockClient = {
            fetchJson: async (p) => {
                if (p === "/115/1/mprogram.json") {
                    return [
                        { id: "AV2", name: "半導體設備微學程", courses: ["1"] },
                        { id: "AV3", name: "半導體製程微學程", courses: ["1"] }
                    ];
                }
                if (p === "/115/1/main.json") return [makeCourse({ id: "1", code: "C1" })];
                return null;
            },
            getAvailableSemesters: async () => ["115/1"]
        };
        const svc = new CourseService(mockClient);
        const av2 = await svc.getProgramCourses("115", "1", "av2");
        assert.equal(av2.program_id, "AV2");

        const multiProg = await svc.getProgramCourses("115", "1", "半導體");
        assert.equal(multiProg.multiple_programs_matched, true);
        assert.equal(multiProg.other_matched_programs.length, 1);
        assert.ok(multiProg.warning);

        await assert.rejects(
            () => svc.getPrograms("999", "1"),
            { name: "McpError", code: "SEMESTER_NOT_FOUND" }
        );

        const regSvc = new RegulationService();
        const regDetails = await regSvc.getRegulationDetails("選課");
        assert.equal(regDetails.multiple_matches_found, true);
        assert.ok(regDetails.other_matches.length > 0);
        assert.ok(regDetails.warning);

        // refresh_cache must NOT report SUCCESS when regulations fall back to static snapshot
        const origBg = defaultApiClient.backgroundUpdate;
        const origClear = defaultApiClient.clearCache;
        const origGetRegs = defaultRegulationService.getRegulations;
        const origFresh = defaultRegulationService.getFreshnessReport;
        defaultApiClient.clearCache = () => {};
        defaultApiClient.backgroundUpdate = async () => true;
        defaultRegulationService.getRegulations = async () => [{ id: "A1" }];
        defaultRegulationService.getFreshnessReport = () => ({
            is_cached: true,
            total_regulations: 1,
            last_fetch_source: "fallback",
            last_updated: null,
            last_error: "network error",
            source_url: "https://example.com"
        });
        try {
            const refreshTool = getTool(cacheTools, "refresh_cache");
            const refreshRes = await refreshTool.handler({});
            assert.equal(refreshRes.status, "PARTIAL_SUCCESS");
            assert.equal(refreshRes.regulation_refresh_success, false);
        } finally {
            defaultApiClient.backgroundUpdate = origBg;
            defaultApiClient.clearCache = origClear;
            defaultRegulationService.getRegulations = origGetRegs;
            defaultRegulationService.getFreshnessReport = origFresh;
        }

        // NaN / non-positive guards
        const gradeTool = getTool(internationalTools, "convert_grade_scale");
        await assert.rejects(() => gradeTool.handler({ score: NaN }), { code: "INVALID_PARAMETER" });
        const ectsTool = getTool(internationalTools, "evaluate_ects_plan");
        await assert.rejects(
            () => ectsTool.handler({ conversion_rate: NaN, categories: {} }),
            { code: "INVALID_PARAMETER" }
        );
        await assert.rejects(
            () => ectsTool.handler({ conversion_rate: 0, categories: {} }),
            { code: "INVALID_PARAMETER" }
        );
        await assert.rejects(
            () => ectsTool.handler({ conversion_rate: -1.5, categories: {} }),
            { code: "INVALID_PARAMETER" }
        );
    });
});

describe("Deep Adversarial Audit Fixes", () => {
    it("sorts semesters descending (115/2 before 115/1) in CourseService.getAllCourses", async () => {
        const cSem1 = makeCourse({ id: "360001", code: "C999", _yearSem: "115/1" });
        const cSem2 = makeCourse({ id: "369001", code: "C999", _yearSem: "115/2" });
        const mockClient = {
            fetchJson: async (p) => {
                if (p === "/main.json") return { "115": ["1", "2"] };
                if (p === "/115/1/main.json") return [cSem1];
                if (p === "/115/2/main.json") return [cSem2];
                return [];
            },
            getAvailableSemesters: async () => ["115/2", "115/1"]
        };
        const svc = new CourseService(mockClient);
        const all = await svc.getAllCourses();
        assert.deepEqual(all.map((c) => c._yearSem), ["115/2", "115/1"]);
        const latest = await svc.findCourses("C999");
        assert.deepEqual(latest.map((c) => c.id), ["369001"]);
    });

    it("evaluate_ects_plan routes mixed latest-sem 6-digit id + bare 7-char code to Case 3 warning", async () => {
        const aiLatest = makeCourse({
            id: "360754",
            code: "2B05003",
            name: { zh: "人工智慧" },
            credit: "3.0",
            _yearSem: "115/1"
        });
        await withStubbedService({ getAllCourses: async () => [aiLatest] }, async () => {
            const ectsTool = getTool(internationalTools, "evaluate_ects_plan");
            const res = await ectsTool.handler({
                conversion_rate: 1.5,
                categories: { AI: ["360754", "2B05003"] }
            });
            assert.equal(res.Grand_Total_ECTS, 4.5);
            assert.equal(res.duplicated_courses_excluded.length, 1);
            assert.ok(res.warnings[0].includes("混用 6 碼課號與 7 碼代碼"));
        });
    });

    it("departmentsReferToSame eliminates false substring matches while keeping valid aliases", () => {
        assert.equal(departmentsReferToSame("工業工程與管理系", "管理所"), false);
        assert.equal(departmentsReferToSame("資訊與財金管理系", "管理所"), false);
        assert.equal(departmentsReferToSame("環境工程與管理研究所", "管理所"), false);
        assert.equal(departmentsReferToSame("資訊工程系", "資工三"), true);
        assert.equal(departmentsReferToSame("互動設計系", "互動外生四"), true);
    });

    it("PrerequisiteParser fixes double negation, greedy 界限...系統, 上限40人/限25人, and DIVISION_RESTRICTION", () => {
        // Double negation: 非資工系請勿選修 => ONLY 資工系 allowed
        const csOk = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "非資工系請勿選修" }),
            [],
            { department: "資訊工程系" }
        );
        assert.equal(csOk.risk_level, "NONE");
        assert.equal(csOk.parsed_rules[0].is_satisfied, true);

        const meFail = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "非資工系請勿選修" }),
            [],
            { department: "機械工程系" }
        );
        assert.equal(meFail.risk_level, "HIGH");
        assert.equal(meFail.parsed_rules[0].is_satisfied, false);

        // Single negation: 不開放資工系選修 => 資工系 excluded
        const csExcluded = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "不開放資工系選修" }),
            [],
            { department: "資訊工程系" }
        );
        assert.equal(csExcluded.risk_level, "HIGH");
        assert.equal(csExcluded.parsed_rules[0].is_satisfied, false);

        const meAllowed = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "不開放資工系選修" }),
            [],
            { department: "機械工程系" }
        );
        assert.equal(meAllowed.risk_level, "NONE");

        // Live 115/1 false positives must emit 0 rules
        for (const notes of [
            "剝土比及露天開採界限之計算、露天開採爆破設計、邊坡穩定設計、物料搬運機械選擇、現場實習、捲揚系統設計",
            "土木三甲乙合開/上限40人/適合大三大四修讀",
            "網路預選限25人(大學部)"
        ]) {
            const a = PrerequisiteParser.auditCourse(makeCourse({ notes }), [], undefined);
            assert.equal(a.parsed_rules.length, 0, `Expected 0 rules for: ${notes}`);
            assert.equal(a.risk_level, "NONE");
        }

        // DIVISION_RESTRICTION with student_profile.division
        const divFail = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限進修部學生選修" }),
            [],
            { division: "日間部" }
        );
        assert.equal(divFail.risk_level, "HIGH");
        assert.equal(divFail.parsed_rules[0].type, "DIVISION_RESTRICTION");
        assert.equal(divFail.parsed_rules[0].is_satisfied, false);

        const divOk = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限進修部學生選修" }),
            [],
            { division: "進修部" }
        );
        assert.equal(divOk.risk_level, "NONE");
        assert.equal(divOk.parsed_rules[0].is_satisfied, true);
    });

    it("validate_schedule deduplicates repeated course without self-conflict", async () => {
        const ai = makeCourse({
            id: "318274",
            code: "2B05003",
            name: { zh: "人工智慧" },
            credit: "3.0",
            hours: "3",
            time: { mon: ["3"] }
        });
        await withStubbedService({ getSemesterCourses: async () => [ai] }, async () => {
            const valTool = getTool(scheduleTools, "validate_schedule");
            const res = await valTool.handler({
                year: "112",
                sem: "1",
                course_codes: ["318274", "2B05003"]
            });
            assert.equal(res.status, "VALID");
            assert.equal(res.is_conflict_free, true);
            assert.equal(res.totalCredits, 3);
            assert.equal(res.conflicts.length, 0);
            assert.equal(res.warnings.length, 1);
        });
    });

    it("GraduationAuditor enforces fallbackCat.max_credits and resolves department aliases", () => {
        const catalog = [
            makeCourse({ id: "1", code: "C1", name: { zh: "課1" }, credit: "3.0", class: [{ name: "資工三" }] }),
            makeCourse({ id: "2", code: "F1", name: { zh: "自由1" }, credit: "3.0", class: [{ name: "英文二" }] }),
            makeCourse({ id: "3", code: "F2", name: { zh: "自由2" }, credit: "3.0", class: [{ name: "英文二" }] })
        ];
        const report = GraduationAuditor.audit(
            {
                total_credits: 6,
                categories: [
                    { id: "cs", name: "資工", min_credits: 3, departments: ["資訊工程系"] },
                    { id: "free", name: "自由選修", min_credits: 3, max_credits: 3, allow_any_course: true }
                ]
            },
            ["C1", "F1", "F2"],
            catalog
        );
        const cs = report.categories.find((c) => c.category_id === "cs");
        const free = report.categories.find((c) => c.category_id === "free");
        assert.equal(cs.achieved_credits, 3);
        assert.equal(free.achieved_credits, 3);
        assert.equal(free.capped_credits, 3);
        assert.equal(report.total_credits_achieved, 6);
    });

    it("get_course_history paginates with notice and RegulationService handles NaN limit safely", async () => {
        const hist = [
            makeCourse({ id: "1", code: "C1", name: { zh: "演算法" }, _yearSem: "115/1" }),
            makeCourse({ id: "2", code: "C1", name: { zh: "演算法" }, _yearSem: "114/1" }),
            makeCourse({ id: "3", code: "C1", name: { zh: "演算法" }, _yearSem: "113/1" })
        ];
        await withStubbedService({ getAllCourses: async () => hist }, async () => {
            const histTool = getTool(courseSearchTools, "get_course_history");
            const res = await histTool.handler({ course_name: "演算法", limit: 2, offset: 0 });
            const wrapped = createSuccessResponse(res);
            assert.equal(JSON.parse(wrapped.content[0].text).length, 2);
            assert.ok(wrapped.content[1].text.includes("Showing 2 of 3"));
        });

        const regSvc = new RegulationService();
        const regs = await regSvc.searchRegulations({ limit: NaN });
        assert.ok(regs.length > 0 && regs.length <= 50);
    });

    it("PrerequisiteParser eliminates PE/Accounting/no-prereq/English-prose/instructor-consent/glued-syllabus bugs", () => {
        for (const noRuleText of [
            "四技四年級上學期實施選修專項分組教學，課程修畢有一學分並計入畢業學分內",
            "修畢本課程之後能瞭解會計學之基本原理，會計資料處理及財務報表產生之整個過程",
            "先修課程：無",
            "Prerequisite: None",
            "Having an intimate relationship is a prerequisite for growing mature."
        ]) {
            const a = PrerequisiteParser.auditCourse(makeCourse({ notes: noRuleText }), [], undefined);
            assert.equal(a.parsed_rules.length, 0, `Expected 0 rules for: ${noRuleText}`);
            assert.equal(a.risk_level, "NONE");
        }

        // Instructor consent only -> ENROLLMENT_RESTRICTION, not fake HARD_PREREQUISITE
        for (const consentText of ["先修課程：負責教授同意", "Prerequisite: Consent of Instructor"]) {
            const a = PrerequisiteParser.auditCourse(makeCourse({ notes: consentText }), [], undefined);
            assert.equal(a.parsed_rules.length, 1);
            assert.equal(a.parsed_rules[0].type, "ENROLLMENT_RESTRICTION");
            assert.equal(a.parsed_rules[0].course_candidates, undefined);
        }

        // Glued syllabus text truncated cleanly at instructor consent
        const gluedZh = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修課程:4402025或負責教授同意底盤動力系統，行駛阻力、驅動力" }),
            [],
            undefined
        );
        assert.equal(gluedZh.parsed_rules[0].type, "HARD_PREREQUISITE");
        assert.deepEqual(gluedZh.parsed_rules[0].course_candidates, ["4402025"]);
        assert.equal(gluedZh.parsed_rules[0].logic_operator, "AND");
        assert.ok(gluedZh.parsed_rules[0].description.includes("負責教授同意"));

        // Instructor consent must not flip multi-course AND prerequisite into OR
        const andWithConsent = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修課程：動態分析與模擬或負責教授同意" }),
            [],
            undefined
        );
        assert.equal(andWithConsent.parsed_rules[0].type, "HARD_PREREQUISITE");
        assert.deepEqual(andWithConsent.parsed_rules[0].course_candidates, ["動態分析", "模擬"]);
        assert.equal(andWithConsent.parsed_rules[0].logic_operator, "AND");
        assert.ok(andWithConsent.parsed_rules[0].description.includes("且"));
        assert.ok(andWithConsent.parsed_rules[0].description.includes("負責教授同意"));

        // Short combined text containing "先修課程：無" must NOT drop a real restriction in another clause
        const shortMixed = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限本系生", description: { zh: "先修課程：無" } }),
            [],
            undefined
        );
        assert.equal(shortMixed.parsed_rules.length, 1);
        assert.equal(shortMixed.parsed_rules[0].type, "DEPARTMENT_RESTRICTION");
        assert.equal(shortMixed.risk_level, "MEDIUM");

        const gluedEn = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "Prerequisite: ME111 or Consent of InstructorIntroduction of the deformation, strain" }),
            [],
            undefined
        );
        assert.equal(gluedEn.parsed_rules[0].type, "HARD_PREREQUISITE");
        assert.deepEqual(gluedEn.parsed_rules[0].course_candidates, ["ME111"]);

        // Clean target_restriction capture without 主修 or parentheses
        const arch = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "建築一和創意一合開(限主修建築系選課)" }),
            [],
            undefined
        );
        assert.equal(arch.parsed_rules[0].type, "DEPARTMENT_RESTRICTION");
        assert.equal(arch.parsed_rules[0].target_restriction, "建築系");
    });

    it("export_schedule_ics aligns DTSTART to the event weekday instead of semester opening day", async () => {
        const monCourse = makeCourse({
            id: "1001",
            code: "MON1",
            name: { zh: "週一課" },
            time: { mon: ["1"], wed: ["2"] }
        });
        const origFetch = defaultApiClient.fetchJson;
        defaultApiClient.fetchJson = async (p) => {
            if (p === "/calendar.json") {
                return [{ summary: "開學正式上課", start: "2026-09-07T00:00:00.000Z" }]; // Monday
            }
            return null;
        };
        try {
            await withStubbedService({ getSemesterCourses: async () => [monCourse] }, async () => {
                const icsTool = getTool(scheduleTools, "export_schedule_ics");
                const ics = await icsTool.handler({ year: "115", sem: "1", course_codes: ["1001"] });
                assert.ok(ics.includes("BYDAY=MO\nDTSTART:20260907T081000"), "Expected Monday start on 2026-09-07");
                assert.ok(ics.includes("BYDAY=WE\nDTSTART:20260909T091000"), "Expected Wednesday start on 2026-09-09");
            });
        } finally {
            defaultApiClient.fetchJson = origFetch;
        }
    });

    it("coerces numeric inputs, rejects malformed year/sem, and validates graduation category credits", async () => {
        const sample = makeCourse({ id: "318274", code: "2B05003", name: { zh: "人工智慧" } });
        await withStubbedService({ getSemesterCourses: async () => [sample] }, async () => {
            const searchTool = getTool(courseSearchTools, "search_courses");
            const sRes = await searchTool.handler({ year: 115, sem: 1, keyword: 318274 });
            assert.deepEqual(sRes.map((c) => c.id), ["318274"]);

            const detailsTool = getTool(courseSearchTools, "get_course_details");
            const dRes = await detailsTool.handler({ year: 115, sem: 1, course_code: 318274 });
            assert.equal(dRes.id, "318274");

            await assert.rejects(
                () => searchTool.handler({ year: "../etc", sem: "1" }),
                { code: "INVALID_PARAMETER" }
            );
            await assert.rejects(
                () => searchTool.handler({ year: "115", sem: "9" }),
                { code: "INVALID_PARAMETER" }
            );
        });

        const gradTool = getTool(academicAuditTools, "check_graduation_requirements");
        await assert.rejects(
            () =>
                gradTool.handler({
                    rules: {
                        total_credits: 3,
                        categories: [{ name: "必修", min_credits: NaN }]
                    },
                    taken_courses: []
                }),
            { code: "INVALID_PARAMETER" }
        );
        await assert.rejects(
            () =>
                gradTool.handler({
                    rules: {
                        total_credits: 3,
                        categories: [{ name: "必修", min_credits: -1 }]
                    },
                    taken_courses: []
                }),
            { code: "INVALID_PARAMETER" }
        );
    });
});

describe("GraduationAuditor multi-semester shared-code vs retake handling", () => {
    it("parseYearSem and hasSingleTermSequenceSuffix parse valid/invalid inputs accurately", () => {
        assert.deepEqual(parseYearSem("114/1"), { year: 114, term: "1" });
        assert.deepEqual(parseYearSem("114/2"), { year: 114, term: "2" });
        assert.deepEqual(parseYearSem("114/3"), { year: 114, term: "3" });
        assert.equal(parseYearSem(""), null);
        assert.equal(parseYearSem("114/4"), null);
        assert.equal(parseYearSem("invalid"), null);

        for (const name of [
            "工程數學(一)",
            "微積分（二）",
            "物理(上)",
            "化學（下）",
            "英文(1)",
            "Calculus (I)",
            "Physics (II)",
            "體育(一)－羽球"
        ]) {
            assert.equal(hasSingleTermSequenceSuffix(name), true, `Expected true for ${name}`);
        }
        for (const name of [
            "建築設計",
            "實務專題",
            "建築設計(甲)",
            "人工智慧(英語授課)",
            "近代物理(上、下)",
            "資訊安全(EMI)"
        ]) {
            assert.equal(hasSingleTermSequenceSuffix(name), false, `Expected false for ${name}`);
        }
    });

    it("counts fall+spring shared-code offerings across Stages 4.1, 4.2, and 4.4 while filtering retakes", async () => {
        const archSem1 = makeCourse({
            id: "349106",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            courseType: "▲",
            _yearSem: "114/1"
        });
        const archSem2 = makeCourse({
            id: "353793",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            courseType: "▲",
            _yearSem: "114/2"
        });
        const archSameSemOtherSec = makeCourse({
            id: "353794",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            courseType: "▲",
            _yearSem: "114/2"
        });
        const archPrevYearFall = makeCourse({
            id: "339001",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            courseType: "▲",
            _yearSem: "113/1"
        });
        const archNextYearFall = makeCourse({
            id: "369001",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            courseType: "▲",
            _yearSem: "115/1"
        });
        const archSummer = makeCourse({
            id: "355001",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            courseType: "▲",
            _yearSem: "114/3"
        });
        const archNoSem1 = makeCourse({
            id: "399101",
            code: "3900009",
            name: { zh: "都市設計" },
            credit: "3.0",
            _yearSem: ""
        });
        const archNoSem2 = makeCourse({
            id: "399102",
            code: "3900009",
            name: { zh: "都市設計" },
            credit: "3.0",
            _yearSem: ""
        });
        const engMath1Fall = makeCourse({
            id: "340011",
            code: "3002011",
            name: { zh: "工程數學(一)" },
            credit: "3.0",
            _yearSem: "114/1"
        });
        const engMath1Spring = makeCourse({
            id: "345011",
            code: "3002011",
            name: { zh: "工程數學(一)" },
            credit: "3.0",
            _yearSem: "114/2"
        });
        const sameNameOtherCode = makeCourse({
            id: "360999",
            code: "3999999",
            name: { zh: "建築設計" },
            credit: "4.0",
            _yearSem: "114/2"
        });
        const archNextYearSpring = makeCourse({
            id: "375001",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            courseType: "▲",
            _yearSem: "115/2"
        });

        const catalog = [
            archSem1,
            archSem2,
            archSameSemOtherSec,
            archPrevYearFall,
            archNextYearFall,
            archNextYearSpring,
            archSummer,
            archNoSem1,
            archNoSem2,
            engMath1Fall,
            engMath1Spring,
            sameNameOtherCode
        ];

        // 1a. Stage 4.1 explicit codes: fall + spring counted twice with id/sem and audit note
        const stage41 = GraduationAuditor.audit(
            {
                total_credits: 8,
                categories: [{ id: "design", name: "設計核心", min_credits: 8, codes: ["3900008"] }]
            },
            ["349106", "353793"],
            catalog
        );
        assert.equal(stage41.is_graduating_eligible, true);
        assert.equal(stage41.total_credits_achieved, 8);
        assert.equal(stage41.duplicated_courses_excluded.length, 0);
        assert.equal(stage41.categories[0].applied_courses.length, 2);
        assert.deepEqual(
            stage41.categories[0].applied_courses.map((c) => ({ id: c.id, sem: c.sem })),
            [
                { id: "349106", sem: "114/1" },
                { id: "353793", sem: "114/2" }
            ]
        );
        assert.ok(stage41.audit_notes.some((n) => n.includes("上下學期同代碼採計提醒")));

        // 1b. Stage 4.2 multi-match (matches both design and required)
        const stage42 = GraduationAuditor.audit(
            {
                total_credits: 8,
                categories: [
                    { id: "design", name: "設計核心", min_credits: 4, codes: ["3900008"], overflow_to: "req" },
                    { id: "req", name: "專業必修", min_credits: 4, course_types: ["必修"] }
                ]
            },
            ["349106", "353793"],
            catalog
        );
        assert.equal(stage42.is_graduating_eligible, true);
        assert.equal(stage42.total_credits_achieved, 8);

        // 1c. Stage 4.4 fallback free elective
        const stage44 = GraduationAuditor.audit(
            {
                total_credits: 8,
                categories: [
                    { id: "other", name: "其他", min_credits: 0, codes: ["NO_MATCH"] },
                    { id: "free", name: "自由選修", min_credits: 8, allow_any_course: true }
                ]
            },
            ["349106", "353793"],
            catalog
        );
        assert.equal(stage44.is_graduating_eligible, true);
        assert.equal(stage44.total_credits_achieved, 8);
        assert.equal(stage44.categories.find((c) => c.category_id === "free").applied_courses.length, 2);

        // 1d. Cross-year opposite semesters (114/1 + 115/2) emits cross-year warning
        const crossYear = GraduationAuditor.audit(
            {
                total_credits: 8,
                categories: [{ id: "design", name: "設計核心", min_credits: 8, codes: ["3900008"] }]
            },
            ["349106", "375001"],
            catalog
        );
        assert.equal(crossYear.total_credits_achieved, 8);
        assert.ok(crossYear.audit_notes.some((n) => n.includes("跨學年")));

        // 2. Repeated identical 6-digit id -> excluded
        const sameId = GraduationAuditor.audit(
            { total_credits: 8, categories: [{ id: "design", name: "設計", min_credits: 4, codes: ["3900008"] }] },
            ["349106", "349106"],
            catalog
        );
        assert.equal(sameId.total_credits_achieved, 4);
        assert.equal(sameId.duplicated_courses_excluded.length, 1);

        // 3. Repeated bare 7-char code -> excluded with 6-digit id hint
        const bareCode = GraduationAuditor.audit(
            { total_credits: 8, categories: [{ id: "design", name: "設計", min_credits: 4, codes: ["3900008"] }] },
            ["3900008", "3900008"],
            catalog
        );
        assert.equal(bareCode.total_credits_achieved, 4);
        assert.equal(bareCode.duplicated_courses_excluded.length, 1);
        assert.ok(bareCode.duplicated_courses_excluded[0].reason.includes("6 碼"));

        // 4. Mixed 6-digit id + 7-char code (both orders) -> excluded with mixed-input hint
        for (const order of [
            ["349106", "3900008"],
            ["3900008", "349106"]
        ]) {
            const mixed = GraduationAuditor.audit(
                { total_credits: 8, categories: [{ id: "design", name: "設計", min_credits: 4, codes: ["3900008"] }] },
                order,
                catalog
            );
            assert.equal(mixed.total_credits_achieved, 4);
            assert.equal(mixed.duplicated_courses_excluded.length, 1);
            assert.ok(mixed.duplicated_courses_excluded[0].reason.includes("混用 6 碼課號與 7 碼代碼"));
        }

        // 5. Same-semester different 6-digit ids -> excluded
        const sameSem = GraduationAuditor.audit(
            { total_credits: 8, categories: [{ id: "design", name: "設計", min_credits: 4, codes: ["3900008"] }] },
            ["353793", "353794"],
            catalog
        );
        assert.equal(sameSem.total_credits_achieved, 4);
        assert.equal(sameSem.duplicated_courses_excluded.length, 1);
        assert.ok(sameSem.duplicated_courses_excluded[0].reason.includes("同學期"));

        // 6. Missing _yearSem with different ids sharing code -> excluded
        const noSem = GraduationAuditor.audit(
            { total_credits: 6, categories: [{ id: "urban", name: "都市", min_credits: 3, codes: ["3900009"] }] },
            ["399101", "399102"],
            catalog
        );
        assert.equal(noSem.total_credits_achieved, 3);
        assert.equal(noSem.duplicated_courses_excluded.length, 1);
        assert.ok(noSem.duplicated_courses_excluded[0].reason.includes("缺少完整學期資訊"));

        // 7. Same term across different years (113/1 + 114/1) and 3-semester (114/1 + 114/2 + 115/1) -> retake excluded
        const sameTermCrossYear = GraduationAuditor.audit(
            { total_credits: 8, categories: [{ id: "design", name: "設計", min_credits: 4, codes: ["3900008"] }] },
            ["339001", "349106"],
            catalog
        );
        assert.equal(sameTermCrossYear.total_credits_achieved, 4);
        assert.equal(sameTermCrossYear.duplicated_courses_excluded.length, 1);
        assert.ok(sameTermCrossYear.duplicated_courses_excluded[0].reason.includes("重修"));

        const threeSem = GraduationAuditor.audit(
            { total_credits: 12, categories: [{ id: "design", name: "設計", min_credits: 8, codes: ["3900008"] }] },
            ["349106", "353793", "369001"],
            catalog
        );
        assert.equal(threeSem.total_credits_achieved, 8);
        assert.equal(threeSem.duplicated_courses_excluded.length, 1);
        assert.equal(threeSem.duplicated_courses_excluded[0].id, "369001");

        // 8. Summer session (114/1 + 114/3) -> retake excluded
        const summerRetake = GraduationAuditor.audit(
            { total_credits: 8, categories: [{ id: "design", name: "設計", min_credits: 4, codes: ["3900008"] }] },
            ["349106", "355001"],
            catalog
        );
        assert.equal(summerRetake.total_credits_achieved, 4);
        assert.equal(summerRetake.duplicated_courses_excluded.length, 1);
        assert.ok(summerRetake.duplicated_courses_excluded[0].reason.includes("暑修"));

        // 9. Single-semester sequenced course name across opposite semesters -> retake excluded
        const seqRetake = GraduationAuditor.audit(
            { total_credits: 6, categories: [{ id: "math", name: "數學", min_credits: 3, codes: ["3002011"] }] },
            ["340011", "345011"],
            catalog
        );
        assert.equal(seqRetake.total_credits_achieved, 3);
        assert.equal(seqRetake.duplicated_courses_excluded.length, 1);
        assert.ok(seqRetake.duplicated_courses_excluded[0].reason.includes("單學期序號"));

        // 10. rules.repeatable_codes allows multi-year repeats while STILL excluding same-semester duplicate sections
        const repeatable = GraduationAuditor.audit(
            {
                total_credits: 12,
                repeatable_codes: ["3900008"],
                categories: [{ id: "design", name: "設計", min_credits: 12, codes: ["3900008"] }]
            },
            ["339001", "349106", "353793", "353794"],
            catalog
        );
        assert.equal(repeatable.total_credits_achieved, 12);
        assert.equal(repeatable.duplicated_courses_excluded.length, 1);
        assert.equal(repeatable.duplicated_courses_excluded[0].id, "353794");
        assert.ok(repeatable.audit_notes.some((n) => n.includes("可重複採計課程提醒")));

        // 11. Different 7-char code with identical Chinese name -> still excluded
        const diffCodeSameName = GraduationAuditor.audit(
            { total_credits: 8, categories: [{ id: "free", name: "自由選修", min_credits: 4, allow_any_course: true }] },
            ["349106", "360999"],
            catalog
        );
        assert.equal(diffCodeSameName.total_credits_achieved, 4);
        assert.equal(diffCodeSameName.duplicated_courses_excluded.length, 1);
        assert.ok(diffCodeSameName.duplicated_courses_excluded[0].reason.includes("同名課程"));

        // Tool validation: non-array repeatable_codes rejected
        const gradTool = getTool(academicAuditTools, "check_graduation_requirements");
        await assert.rejects(
            () =>
                gradTool.handler({
                    rules: {
                        total_credits: 4,
                        repeatable_codes: "3900008",
                        categories: [{ name: "設計", min_credits: 4 }]
                    },
                    taken_courses: []
                }),
            { code: "INVALID_PARAMETER" }
        );
    });
});

describe("Full-codebase adversarial audit fixes", () => {
    it("GraduationAuditor is order-independent across summer/missing-sem inputs, repeatable_codes ids, and 全校選修 fallback", () => {
        const archFall = makeCourse({
            id: "349106",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            _yearSem: "114/1"
        });
        const archSpring = makeCourse({
            id: "353793",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            _yearSem: "114/2"
        });
        const archSummer = makeCourse({
            id: "355001",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            _yearSem: "114/3"
        });
        const archNoSem = makeCourse({
            id: "399900",
            code: "3900008",
            name: { zh: "建築設計" },
            credit: "4.0",
            _yearSem: ""
        });
        const catalog = [archFall, archSpring, archSummer, archNoSem];
        const rules = {
            total_credits: 8,
            categories: [{ id: "design", name: "設計", min_credits: 8, codes: ["3900008"] }]
        };

        // Summer first vs regular first must yield identical 8 credits and exclude summer
        const summerFirst = GraduationAuditor.audit(rules, ["355001", "349106", "353793"], catalog);
        const regularFirst = GraduationAuditor.audit(rules, ["349106", "353793", "355001"], catalog);
        assert.equal(summerFirst.total_credits_achieved, 8);
        assert.equal(regularFirst.total_credits_achieved, 8);
        assert.equal(summerFirst.duplicated_courses_excluded[0].id, "355001");
        assert.equal(regularFirst.duplicated_courses_excluded[0].id, "355001");

        // Missing-sem first must also yield 8 credits and exclude missing-sem entry
        const noSemFirst = GraduationAuditor.audit(rules, ["399900", "349106", "353793"], catalog);
        assert.equal(noSemFirst.total_credits_achieved, 8);
        assert.equal(noSemFirst.duplicated_courses_excluded[0].id, "399900");

        // repeatable_codes with 6-digit id must work regardless of order
        const repeatRules = {
            total_credits: 8,
            repeatable_codes: ["355001"],
            categories: [{ id: "design", name: "設計", min_credits: 8, codes: ["3900008"] }]
        };
        const repOrderA = GraduationAuditor.audit(repeatRules, ["355001", "349106"], catalog);
        const repOrderB = GraduationAuditor.audit(repeatRules, ["349106", "355001"], catalog);
        assert.equal(repOrderA.total_credits_achieved, 8);
        assert.equal(repOrderB.total_credits_achieved, 8);

        // Stage 4.4 fallback recognizes 全校選修 just like Stage 4.3
        const schoolWideFallback = GraduationAuditor.audit(
            {
                total_credits: 8,
                categories: [
                    { id: "other", name: "其他", min_credits: 0, codes: ["NONE"] },
                    { id: "wide", name: "全校選修", min_credits: 8 }
                ]
            },
            ["349106", "353793"],
            catalog
        );
        assert.equal(schoolWideFallback.total_credits_achieved, 8);
        assert.equal(schoolWideFallback.categories.find((c) => c.category_id === "wide").applied_courses.length, 2);
    });

    it("check_prerequisites resolves 6-digit id and Chinese course name to satisfy numeric 7-char code prerequisites", async () => {
        const prereqCourse = makeCourse({
            id: "340123",
            code: "4402025",
            name: { zh: "底盤動力學", en: "Chassis Dynamics" }
        });
        const targetCourse = makeCourse({
            id: "340999",
            code: "4403010",
            name: { zh: "車輛操控穩定分析" },
            notes: "先修課程:4402025"
        });

        await withStubbedService(
            {
                getSemesterCourses: async () => [prereqCourse, targetCourse],
                getAllCourses: async () => [prereqCourse, targetCourse]
            },
            async () => {
                const prereqTool = getTool(academicAuditTools, "check_prerequisites");
                for (const taken of [["340123"], ["底盤動力學"]]) {
                    const res = await prereqTool.handler({
                        year: "115",
                        sem: "1",
                        course_codes: ["340999"],
                        taken_courses: taken
                    });
                    assert.equal(res.courses[0].risk_level, "NONE", `Expected NONE for taken=${JSON.stringify(taken)}`);
                    assert.equal(res.courses[0].parsed_rules[0].is_satisfied, true);
                }
            }
        );
    });

    it("PrerequisiteParser fixes 外系/非本系 inversion, recommended OR, safe substring matching, and grade/division double negation", () => {
        // 限外系選修 / 限非本系學生選修 -> blocks own dept, allows outside dept
        for (const notes of ["限外系選修", "限非本系學生選修", "本系學生不得選修"]) {
            const ownDept = PrerequisiteParser.auditCourse(
                makeCourse({ class: [{ name: "資工三" }], notes }),
                [],
                { department: "資訊工程系" }
            );
            assert.equal(ownDept.risk_level, "HIGH", `Expected HIGH for own dept on: ${notes}`);
            assert.equal(ownDept.parsed_rules[0].is_satisfied, false);

            const otherDept = PrerequisiteParser.auditCourse(
                makeCourse({ class: [{ name: "資工三" }], notes }),
                [],
                { department: "機械工程系" }
            );
            assert.equal(otherDept.risk_level, "NONE", `Expected NONE for other dept on: ${notes}`);
            assert.equal(otherDept.parsed_rules[0].is_satisfied, true);
        }

        // 非本系請勿選修 -> allows own dept, blocks outside dept
        const ownAllowed = PrerequisiteParser.auditCourse(
            makeCourse({ class: [{ name: "資工三" }], notes: "非本系請勿選修" }),
            [],
            { department: "資訊工程系" }
        );
        assert.equal(ownAllowed.risk_level, "NONE");
        const otherBlocked = PrerequisiteParser.auditCourse(
            makeCourse({ class: [{ name: "資工三" }], notes: "非本系請勿選修" }),
            [],
            { department: "機械工程系" }
        );
        assert.equal(otherBlocked.risk_level, "HIGH");

        // 建議先修微積分或線性代數 -> OR satisfied by just 微積分
        const recOr = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "建議先修微積分或線性代數" }),
            ["微積分"],
            undefined
        );
        assert.equal(recOr.parsed_rules[0].type, "RECOMMENDED_BACKGROUND");
        assert.equal(recOr.parsed_rules[0].logic_operator, "OR");
        assert.equal(recOr.parsed_rules[0].is_satisfied, true);
        assert.equal(recOr.risk_level, "NONE");

        // Safe substring matching: 微積分 must NOT satisfy 微積分(二) or 高等微積分
        const calc2 = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修微積分(二)" }),
            ["微積分"],
            undefined
        );
        assert.equal(calc2.parsed_rules[0].is_satisfied, false);
        assert.equal(calc2.risk_level, "HIGH");

        const advCalc = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修高等微積分" }),
            ["微積分"],
            undefined
        );
        assert.equal(advCalc.parsed_rules[0].is_satisfied, false);
        assert.equal(advCalc.risk_level, "HIGH");

        // Double negation on division and grade restrictions
        const divPass = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "非日間部請勿選修" }),
            [],
            { division: "日間部" }
        );
        assert.equal(divPass.risk_level, "NONE");
        const divFail = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "非日間部請勿選修" }),
            [],
            { division: "進修部" }
        );
        assert.equal(divFail.risk_level, "HIGH");

        const gradePass = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "非大四請勿選修" }),
            [],
            { grade: "大四" }
        );
        assert.equal(gradePass.risk_level, "NONE");
        const gradeFail = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "非大四請勿選修" }),
            [],
            { grade: "大二" }
        );
        assert.equal(gradeFail.risk_level, "HIGH");
    });

    it("regulationTools coerces numeric inputs without throwing TypeError", async () => {
        const searchReg = getTool(regulationTools, "search_regulations");
        const sRes = await searchReg.handler({ keyword: 1, category: 1, unit: 1 });
        assert.ok(Array.isArray(sRes.regulations));

        const detailsReg = getTool(regulationTools, "get_regulation_details");
        await assert.rejects(
            () => detailsReg.handler({ id_or_name: 999999 }),
            { name: "McpError", code: "REGULATION_NOT_FOUND" }
        );
    });

    it("validate_schedule and export_schedule_ics warn on same-semester duplicate subject codes and escape ICS fields", async () => {
        const secA = makeCourse({
            id: "319712",
            code: "3002011",
            name: { zh: "工程數學;進階,班" },
            time: { mon: ["1"] },
            classroom: [{ name: "二教,207;甲" }]
        });
        const secB = makeCourse({
            id: "319713",
            code: "3002011",
            name: { zh: "工程數學;進階,班" },
            time: { tue: ["2"] },
            classroom: [{ name: "二教305" }]
        });

        await withStubbedService({ getSemesterCourses: async () => [secA, secB] }, async () => {
            const valTool = getTool(scheduleTools, "validate_schedule");
            const valRes = await valTool.handler({
                year: "115",
                sem: "1",
                course_codes: ["319712", "319713"]
            });
            assert.equal(valRes.warnings.length, 1);
            assert.ok(valRes.warnings[0].includes("重複科目警告"));

            const icsTool = getTool(scheduleTools, "export_schedule_ics");
            const ics = await icsTool.handler({
                year: "115",
                sem: "1",
                course_codes: ["319712", "319713", "BAD\r\nINJECTED:LINE"]
            });
            assert.ok(ics.includes("Duplicate subject code '3002011'"));
            assert.ok(ics.includes("SUMMARY:工程數學\\;進階\\,班"));
            assert.ok(ics.includes("LOCATION:二教\\,207\\;甲"));
            assert.ok(!ics.includes("\nINJECTED:LINE"));
        });
    });

    it("search_courses and get_course_history handle case-insensitive teacher search, missing name, and department fallback", async () => {
        const engTeacher = makeCourse({
            id: "700001",
            code: "7000011",
            name: { zh: "控制系統" },
            teacher: [{ name: "John Smith" }],
            class: [{ name: "資工三" }]
        });
        const missingName = makeCourse({
            id: "700002",
            code: "7000022",
            name: undefined,
            teacher: [{ name: "Jane Doe" }],
            class: [{ name: "電機三" }]
        });

        await withStubbedService(
            {
                getSemesterCourses: async () => [engTeacher, missingName],
                getAllCourses: async () => [engTeacher, missingName],
                getDepartments: async () => []
            },
            async () => {
                const searchTool = getTool(courseSearchTools, "search_courses");
                const byTeacher = await searchTool.handler({ year: "115", sem: "1", teacher: "smith" });
                assert.deepEqual(byTeacher.map((c) => c.id), ["700001"]);

                const byDeptFallback = await searchTool.handler({
                    year: "115",
                    sem: "1",
                    target_departments: ["資訊工程系"]
                });
                assert.deepEqual(byDeptFallback.map((c) => c.id), ["700001"]);

                const byKeywordSafe = await searchTool.handler({ year: "115", sem: "1", keyword: "7000022" });
                assert.deepEqual(byKeywordSafe.map((c) => c.id), ["700002"]);

                const histTool = getTool(courseSearchTools, "get_course_history");
                const histRes = await histTool.handler({ course_name: "控制系統", teacher: "john" });
                assert.deepEqual(histRes.map((c) => c.id), ["700001"]);
            }
        );
    });

    it("evaluate_ects_plan rejects reserved report metadata keys as category names", async () => {
        await withStubbedService({ getAllCourses: async () => [] }, async () => {
            const ectsTool = getTool(internationalTools, "evaluate_ects_plan");
            for (const reserved of ["Grand_Total_ECTS", "warnings", "duplicated_courses_excluded"]) {
                await assert.rejects(
                    () =>
                        ectsTool.handler({
                            conversion_rate: 1.5,
                            categories: { [reserved]: ["318274"] }
                        }),
                    { code: "INVALID_PARAMETER" }
                );
            }
        });
    });
});

describe("Live NTUT upstream data regression fixes", () => {
    it("PrerequisiteParser handles real 115/1 勿選 outsider clauses and '為...之基礎先修課程' prose", () => {
        // Real 115/1 courses 362160 and 363295: own-dept only, outsiders must NOT select
        for (const notes of [
            "排一般教室,限本系生修,外系/交換生勿選",
            "一般教室,限本系生20人修(外系/交換生勿選)"
        ]) {
            const outsider = PrerequisiteParser.auditCourse(
                makeCourse({ class: [{ name: "互動外生三" }], notes }),
                [],
                { department: "資訊工程系" }
            );
            assert.equal(outsider.risk_level, "HIGH", `Expected HIGH for outsider on: ${notes}`);
            assert.equal(outsider.parsed_rules[0].is_satisfied, false);

            const ownDept = PrerequisiteParser.auditCourse(
                makeCourse({ class: [{ name: "互動外生三" }], notes }),
                [],
                { department: "互動設計系" }
            );
            assert.equal(ownDept.risk_level, "NONE", `Expected NONE for own dept on: ${notes}`);
            assert.equal(ownDept.parsed_rules[0].is_satisfied, true);
        }

        // Real 115/1 course 361934 照明學: prose describing itself as prerequisite for another course
        const lighting = PrerequisiteParser.auditCourse(
            makeCourse({
                id: "361934",
                name: { zh: "照明學" },
                notes: "照明設計基本原理之介紹為'照明設計'之基礎先修課程.以期學生能獲得照明設計之正確觀點與知識"
            }),
            [],
            undefined
        );
        assert.equal(lighting.parsed_rules.length, 0);
        assert.equal(lighting.risk_level, "NONE");
    });

    it("hasSingleTermSequenceSuffix does not treat track marker (V) as Roman numeral 5", () => {
        assert.equal(hasSingleTermSequenceSuffix("專題設計(V)"), false);
        assert.equal(hasSingleTermSequenceSuffix("專題設計(M)"), false);
        for (const name of ["專題(I)", "專題(II)", "專題(III)", "專題(IV)", "專題(VI)"]) {
            assert.equal(hasSingleTermSequenceSuffix(name), true, `Expected true for ${name}`);
        }
    });

    it("GraduationAuditor preserves AC24001 專題設計(V) and distinct-name 0199998 cross-school courses", () => {
        const visualFall = makeCourse({
            id: "347416",
            code: "AC24001",
            name: { zh: "專題設計(V)" },
            credit: "4.0",
            _yearSem: "114/1"
        });
        const visualSpring = makeCourse({
            id: "353963",
            code: "AC24001",
            name: { zh: "專題設計(V)" },
            credit: "4.0",
            _yearSem: "114/2"
        });
        const crossSchool1 = makeCourse({
            id: "358175",
            code: "0199998",
            name: { zh: "商業與管理群教材教法" },
            credit: "2.0",
            _yearSem: "114/1"
        });
        const crossSchool2 = makeCourse({
            id: "367072",
            code: "0199998",
            name: { zh: "建築設計(二)" },
            credit: "4.0",
            _yearSem: "114/2"
        });

        const visualReport = GraduationAuditor.audit(
            {
                total_credits: 8,
                categories: [{ id: "studio", name: "專題設計", min_credits: 8, codes: ["AC24001"] }]
            },
            ["347416", "353963"],
            [visualFall, visualSpring]
        );
        assert.equal(visualReport.total_credits_achieved, 8);
        assert.equal(visualReport.duplicated_courses_excluded.length, 0);

        const crossReport = GraduationAuditor.audit(
            {
                total_credits: 6,
                categories: [{ id: "free", name: "自由選修", min_credits: 6, allow_any_course: true }]
            },
            ["358175", "367072"],
            [crossSchool1, crossSchool2]
        );
        assert.equal(crossReport.total_credits_achieved, 6);
        assert.equal(crossReport.duplicated_courses_excluded.length, 0);
        assert.ok(crossReport.audit_notes.some((n) => n.includes("共用通用／跨校科目代碼")));
    });
});

describe("Parallel adversarial review regression fixes (12 issues)", () => {
    it("PrerequisiteParser fixes 非本系請勿選修/不得選修/勿選, English word isCodeLike, comma-joined prohibitions, 限非大學部, and 不開放非資工系", () => {
        // Issue #1: 非本系請勿選修 / 非本系不得選修 / 非本系勿選
        for (const notes of ["非本系請勿選修", "非本系不得選修", "非本系勿選", "非本系學生請勿選修"]) {
            const own = PrerequisiteParser.auditCourse(
                makeCourse({ class: [{ name: "資工三" }], notes }),
                [],
                { department: "資訊工程系" }
            );
            assert.equal(own.risk_level, "NONE", `Expected NONE for own dept on: ${notes}`);
            assert.equal(own.parsed_rules[0].is_satisfied, true);

            const outsider = PrerequisiteParser.auditCourse(
                makeCourse({ class: [{ name: "資工三" }], notes }),
                [],
                { department: "電機工程系" }
            );
            assert.equal(outsider.risk_level, "HIGH", `Expected HIGH for outsider on: ${notes}`);
            assert.equal(outsider.parsed_rules[0].is_satisfied, false);
        }

        // Issue #2: 5-8 letter English words are NOT exact-match course codes
        const calcEn = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "Prerequisites: Calculus" }),
            ["Calculus (I)"],
            undefined
        );
        assert.equal(calcEn.parsed_rules[0].is_satisfied, true);
        assert.equal(calcEn.risk_level, "NONE");

        const pyCourse = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修：Python" }),
            ["Python程式設計"],
            undefined
        );
        assert.equal(pyCourse.parsed_rules[0].is_satisfied, true);
        assert.equal(pyCourse.risk_level, "NONE");

        // Issue #5: comma-joined prohibitions must not invert grade/division rules, and 限非大學部
        const gradeComma = PrerequisiteParser.auditCourse(
            makeCourse({ class: [{ name: "資工三" }], notes: "限大三以上選修，外系勿選" }),
            [],
            { department: "資訊工程系", grade: "大三" }
        );
        assert.equal(gradeComma.risk_level, "NONE");
        assert.equal(gradeComma.parsed_rules.find((r) => r.type === "GRADE_RESTRICTION").is_satisfied, true);

        const gradeCommaFail = PrerequisiteParser.auditCourse(
            makeCourse({ class: [{ name: "資工三" }], notes: "限大三以上選修，外系勿選" }),
            [],
            { department: "資訊工程系", grade: "大一" }
        );
        assert.equal(gradeCommaFail.parsed_rules.find((r) => r.type === "GRADE_RESTRICTION").is_satisfied, false);

        const divComma = PrerequisiteParser.auditCourse(
            makeCourse({ class: [{ name: "資工三" }], notes: "限日間部選修，外系勿選" }),
            [],
            { department: "資訊工程系", division: "日間部" }
        );
        assert.equal(divComma.risk_level, "NONE");
        assert.equal(divComma.parsed_rules.find((r) => r.type === "DIVISION_RESTRICTION").is_satisfied, true);

        const notUndergradPass = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限非大學部學生選修" }),
            [],
            { grade: "碩一" }
        );
        assert.equal(notUndergradPass.risk_level, "NONE");
        const notUndergradFail = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限非大學部學生選修" }),
            [],
            { grade: "大三" }
        );
        assert.equal(notUndergradFail.risk_level, "HIGH");

        // Issue #6: 不開放非資工系學生選修 -> allows only 資工系
        const allowCs = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "不開放非資工系學生選修" }),
            [],
            { department: "資訊工程系" }
        );
        assert.equal(allowCs.risk_level, "NONE");
        const blockMe = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "不開放非資工系學生選修" }),
            [],
            { department: "機械工程系" }
        );
        assert.equal(blockMe.risk_level, "HIGH");
    });

    it("GraduationAuditor fixes fallback exclude_codes, generic-code scoping, missing name.zh retake guard, repeatable_codes leak, and numeric codes", () => {
        // Issue #3: Stage 4.4 fallbackCat must honor exclude_codes
        const excludedFree = GraduationAuditor.audit(
            {
                total_credits: 3,
                categories: [
                    { id: "free", name: "自由選修", min_credits: 3, allow_any_course: true, exclude_codes: ["3002011"] }
                ]
            },
            ["3002011"],
            [makeCourse({ id: "340011", code: "3002011", name: { zh: "工程數學(一)" }, credit: "3.0", _yearSem: "114/1" })]
        );
        assert.equal(excludedFree.total_credits_achieved, 0);
        assert.equal(excludedFree.status, "FAILED");
        assert.equal(excludedFree.unused_courses.length, 1);

        // Issue #7: Mixed generic placeholder code (distinct 113/2 + fall/spring pair 114/1 & 114/2) -> 10 credits in BOTH orders
        const cA = makeCourse({ id: "100001", code: "0199998", name: { zh: "商業與管理群教材教法" }, credit: "2.0", _yearSem: "113/2" });
        const cB1 = makeCourse({ id: "100002", code: "0199998", name: { zh: "建築設計" }, credit: "4.0", _yearSem: "114/1" });
        const cB2 = makeCourse({ id: "100003", code: "0199998", name: { zh: "建築設計" }, credit: "4.0", _yearSem: "114/2" });
        const genericRules = {
            total_credits: 10,
            categories: [{ id: "free", name: "自由選修", min_credits: 10, allow_any_course: true }]
        };
        const order1 = GraduationAuditor.audit(genericRules, ["100001", "100002", "100003"], [cA, cB1, cB2]);
        const order2 = GraduationAuditor.audit(genericRules, ["100002", "100003", "100001"], [cA, cB1, cB2]);
        assert.equal(order1.total_credits_achieved, 10);
        assert.equal(order2.total_credits_achieved, 10);
        assert.equal(order1.duplicated_courses_excluded.length, 0);
        assert.equal(order2.duplicated_courses_excluded.length, 0);

        // Issue #8: Missing name.zh must not bypass retake guards
        const noZh1 = makeCourse({ id: "111111", code: "3000001", name: { zh: "", en: "Algorithms" }, credit: "3.0", _yearSem: "114/1" });
        const noZhSummer = makeCourse({ id: "222222", code: "3000001", name: { zh: "", en: "Algorithms" }, credit: "3.0", _yearSem: "114/3" });
        const noZhSameTerm = makeCourse({ id: "333333", code: "3000001", name: { zh: "", en: "Algorithms" }, credit: "3.0", _yearSem: "115/1" });
        const noZhReport = GraduationAuditor.audit(
            { total_credits: 3, categories: [{ id: "cs", name: "資工", min_credits: 3, codes: ["3000001"] }] },
            ["111111", "222222", "333333"],
            [noZh1, noZhSummer, noZhSameTerm]
        );
        assert.equal(noZhReport.total_credits_achieved, 3);
        assert.equal(noZhReport.duplicated_courses_excluded.length, 2);

        // Issue #9: repeatable_codes with a single 6-digit id must not leak to later unlisted offerings
        const rep1 = makeCourse({ id: "350001", code: "3900008", name: { zh: "建築設計" }, credit: "4.0", _yearSem: "114/1" });
        const rep2 = makeCourse({ id: "350002", code: "3900008", name: { zh: "建築設計" }, credit: "4.0", _yearSem: "115/1" });
        const rep3 = makeCourse({ id: "350003", code: "3900008", name: { zh: "建築設計" }, credit: "4.0", _yearSem: "116/1" });
        const repRules = {
            total_credits: 12,
            repeatable_codes: ["350002"],
            categories: [{ id: "d", name: "設計", min_credits: 12, codes: ["3900008"] }]
        };
        const repA = GraduationAuditor.audit(repRules, ["350001", "350002", "350003"], [rep1, rep2, rep3]);
        const repB = GraduationAuditor.audit(repRules, ["350001", "350003", "350002"], [rep1, rep2, rep3]);
        assert.equal(repA.total_credits_achieved, 8);
        assert.equal(repB.total_credits_achieved, 8);
        assert.equal(repA.duplicated_courses_excluded[0].id, "350003");
        assert.equal(repB.duplicated_courses_excluded[0].id, "350003");

        // Issue #10: Numeric codes entry in Stage 4.1 must not crash
        const numericCodeReport = GraduationAuditor.audit(
            { total_credits: 3, categories: [{ id: "c", name: "必修", min_credits: 3, codes: [3002011] }] },
            ["3002011"],
            [makeCourse({ id: "340011", code: "3002011", name: { zh: "工程數學(一)" }, credit: "3.0" })]
        );
        assert.equal(numericCodeReport.total_credits_achieved, 3);
    });

    it("search_courses preserves 系 vs 所 specificity in target_departments", async () => {
        const csDept = { name: "資工系", category: "電資學院", class: [{ id: "1", name: "資工三" }] };
        const csInst = { name: "資工所", category: "電資學院", class: [{ id: "2", name: "資工所一" }, { id: "3", name: "資工碩士班" }] };
        const undergrad = makeCourse({ id: "800001", code: "5900011", class: [{ name: "資工三" }] });
        const grad1 = makeCourse({ id: "800002", code: "5900012", class: [{ name: "資工所一" }] });
        const grad2 = makeCourse({ id: "800003", code: "5900013", class: [{ name: "資工碩士班" }] });

        await withStubbedService(
            {
                getSemesterCourses: async () => [undergrad, grad1, grad2],
                getDepartments: async () => [csDept, csInst]
            },
            async () => {
                const searchTool = getTool(courseSearchTools, "search_courses");
                const onlyInst = await searchTool.handler({ year: "115", sem: "1", target_departments: ["資工所"] });
                assert.deepEqual(onlyInst.map((c) => c.id), ["800002", "800003"]);

                const onlyDept = await searchTool.handler({ year: "115", sem: "1", target_departments: ["資工系"] });
                assert.deepEqual(onlyDept.map((c) => c.id), ["800001"]);
            }
        );
    });

    it("check_prerequisites matches Chinese/Arabic numeral variants and all same-name codes; schedule/audit tools tolerate missing name", async () => {
        // Issue #11
        const calcA = makeCourse({ id: "900001", code: "1401001", name: { zh: "微積分(一)" } });
        const calcB = makeCourse({ id: "900002", code: "1401005", name: { zh: "微積分(一)" } });
        const targetA = makeCourse({ id: "900010", code: "1402001", name: { zh: "進階微積分A" }, notes: "先修科目：1401001" });
        const targetB = makeCourse({ id: "900011", code: "1402002", name: { zh: "進階微積分B" }, notes: "先修科目：1401005" });
        const nameless = makeCourse({ id: "900020", code: "9999001", name: undefined, time: { mon: ["1"] } });

        await withStubbedService(
            {
                getSemesterCourses: async () => [calcA, calcB, targetA, targetB, nameless],
                getAllCourses: async () => [calcA, calcB, targetA, targetB, nameless]
            },
            async () => {
                const prereqTool = getTool(academicAuditTools, "check_prerequisites");
                const res1 = await prereqTool.handler({
                    year: "115",
                    sem: "1",
                    course_codes: ["900010"],
                    taken_courses: ["微積分(1)"]
                });
                assert.equal(res1.courses[0].risk_level, "NONE");
                assert.equal(res1.courses[0].parsed_rules[0].is_satisfied, true);

                const res2 = await prereqTool.handler({
                    year: "115",
                    sem: "1",
                    course_codes: ["900011"],
                    taken_courses: ["微積分(一)"]
                });
                assert.equal(res2.courses[0].risk_level, "NONE");
                assert.equal(res2.courses[0].parsed_rules[0].is_satisfied, true);

                // Issue #12: validate_schedule, export_schedule_ics, evaluate_ects_plan must not crash on missing name
                const valTool = getTool(scheduleTools, "validate_schedule");
                const vRes = await valTool.handler({ year: "115", sem: "1", course_codes: ["900020"] });
                assert.equal(vRes.status, "VALID");

                const icsTool = getTool(scheduleTools, "export_schedule_ics");
                const ics = await icsTool.handler({ year: "115", sem: "1", course_codes: ["900020"] });
                assert.ok(ics.includes("SUMMARY:9999001"));

                const ectsTool = getTool(internationalTools, "evaluate_ects_plan");
                const eRes = await ectsTool.handler({ conversion_rate: 1.5, categories: { Misc: ["900020"] } });
                assert.equal(eRes.Misc.courses[0].name, "9999001");
            }
        );
    });
});

describe("Security & Deep Logic Audit Fixes (15 items)", () => {
    it("prevents prototype-key crashes and __proto__ category drops across helpers and tools", async () => {
        assert.equal(matchesCourseType("▲", "toString"), false);
        assert.equal(matchesCourseType("▲", "constructor"), false);
        assert.equal(getCourseTypeLabel("toString"), "toString");
        assert.equal(departmentsReferToSame("toString", "資工系"), false);
        assert.equal(departmentsReferToSame("constructor", "資工系"), false);
        assert.deepEqual(
            normalizeTimeSlotsMap(JSON.parse('{"__proto__":["1"],"constructor":["2"],"Mon":[3]}')),
            { mon: ["3"] }
        );

        await withStubbedService({ getAllCourses: async () => [] }, async () => {
            const ectsTool = getTool(internationalTools, "evaluate_ects_plan");
            await assert.rejects(
                () =>
                    ectsTool.handler({
                        conversion_rate: 1.5,
                        categories: JSON.parse('{"__proto__":["3002011"]}')
                    }),
                { code: "INVALID_PARAMETER" }
            );
            await assert.rejects(
                () =>
                    ectsTool.handler({
                        conversion_rate: 1.5,
                        categories: { Math: "3002011" }
                    }),
                { code: "INVALID_PARAMETER" }
            );
        });

        // export_markdown_appendix tolerates null items inside courses array
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ntut-md-null-"));
        const prevDir = process.env.NTUT_COURSE_EXPORT_DIR;
        process.env.NTUT_COURSE_EXPORT_DIR = tmpDir;
        try {
            const exportTool = getTool(internationalTools, "export_markdown_appendix");
            const out = await exportTool.handler({
                file_path: "safe.md",
                ects_plan_result: {
                    Grand_Total_ECTS: 3,
                    CS: { total_tw_credits: 2, total_ects: 3, courses: [null, { code: "C1", name: "課", tw_credits: 2, ects: 3 }] }
                }
            });
            assert.equal(out.status, "SUCCESS");
        } finally {
            if (prevDir === undefined) delete process.env.NTUT_COURSE_EXPORT_DIR;
            else process.env.NTUT_COURSE_EXPORT_DIR = prevDir;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("PrerequisiteParser fixes comma-clause department inversions, false-positive drops, grade negation, 大五, 在職專班, and numeric profile", () => {
        // Comma-joined DEPARTMENT_RESTRICTION must NOT invert
        const exclCs = makeCourse({ class: [{ name: "電機三" }], notes: "不開放資工系選修，限大三以上" });
        const csAudit = PrerequisiteParser.auditCourse(exclCs, [], { department: "資訊工程系", grade: "大三" });
        assert.equal(csAudit.risk_level, "HIGH");
        assert.equal(csAudit.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION").is_satisfied, false);

        const eeAudit = PrerequisiteParser.auditCourse(exclCs, [], { department: "電機工程系", grade: "大三" });
        assert.equal(eeAudit.risk_level, "NONE");
        assert.equal(eeAudit.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION").is_satisfied, true);

        const doubleNegOther = makeCourse({ class: [{ name: "電機三" }], notes: "非大三不得選修，資工系勿選" });
        const csBlocked = PrerequisiteParser.auditCourse(doubleNegOther, [], { department: "資訊工程系", grade: "大三" });
        assert.equal(csBlocked.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION").is_satisfied, false);
        assert.equal(csBlocked.risk_level, "HIGH");

        // Benign comma segments must NOT drop real restrictions
        const capWithPrereq = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修資料結構，人數上限40人" }),
            [],
            undefined
        );
        assert.equal(capWithPrereq.parsed_rules.length, 1);
        assert.equal(capWithPrereq.parsed_rules[0].type, "HARD_PREREQUISITE");
        assert.deepEqual(capWithPrereq.parsed_rules[0].course_candidates, ["資料結構"]);

        const noGradeLimitWithSelfDept = PrerequisiteParser.auditCourse(
            makeCourse({ class: [{ name: "資工三" }], notes: "限本系學生選修，不限年級" }),
            [],
            { department: "機械工程系" }
        );
        assert.equal(noGradeLimitWithSelfDept.risk_level, "HIGH");
        assert.equal(noGradeLimitWithSelfDept.parsed_rules[0].type, "DEPARTMENT_RESTRICTION");

        const femWithPrereq = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修材料力學，本課程介紹有限元素分析" }),
            [],
            undefined
        );
        assert.equal(femWithPrereq.parsed_rules[0].type, "HARD_PREREQUISITE");
        assert.deepEqual(femWithPrereq.parsed_rules[0].course_candidates, ["材料力學"]);

        // 限非大三以上選修 -> blocks 大四, allows 大二
        const notJuniorUp = makeCourse({ notes: "限非大三以上選修" });
        assert.equal(PrerequisiteParser.auditCourse(notJuniorUp, [], { grade: "大四" }).risk_level, "HIGH");
        assert.equal(PrerequisiteParser.auditCourse(notJuniorUp, [], { grade: "大二" }).risk_level, "NONE");

        // 大五 support (5-year undergrad architecture)
        assert.equal(PrerequisiteParser.auditCourse(makeCourse({ notes: "限大學部選修" }), [], { grade: "大五" }).risk_level, "NONE");
        assert.equal(PrerequisiteParser.auditCourse(makeCourse({ notes: "限研究所選修" }), [], { grade: "大五" }).risk_level, "HIGH");

        // 在職專班 prohibition & numeric profile safety
        assert.equal(
            PrerequisiteParser.auditCourse(makeCourse({ notes: "在職專班不得選修" }), [], { division: "在職專班" }).risk_level,
            "HIGH"
        );
        assert.doesNotThrow(() =>
            PrerequisiteParser.auditCourse(makeCourse({ notes: "限大三以上，限日間部" }), [], { grade: 3, division: 1 })
        );
    });

    it("GraduationAuditor preserves uncapped overflow credits, fires Stage 4.1 with allow_any_course, rejects duplicate category ids, and honors repeatable_codes in Case 5", async () => {
        const mk = (id, code, name, credit, cls = "資工三", sem = "114/1") =>
            makeCourse({ id, code, name: { zh: name }, credit: String(credit), class: [{ name: cls }], _yearSem: sem });

        // 1. Uncapped major + capped free_elective must retain all 18 valid credits in BOTH input orders
        const catalog1 = [
            mk("1", "M1", "專1", 3),
            mk("2", "M2", "專2", 3),
            mk("3", "M3", "專3", 3),
            mk("4", "M4", "專4", 3),
            mk("5", "F1", "自1", 3, "英文二"),
            mk("6", "F2", "自2", 3, "英文二")
        ];
        const rules1 = {
            total_credits: 18,
            allow_elective_overflow: true,
            categories: [
                { id: "major", name: "專業選修", min_credits: 6, codes: ["M1", "M2", "M3", "M4"] },
                { id: "free", name: "自由選修", min_credits: 6, max_credits: 6, allow_any_course: true }
            ]
        };
        for (const order of [
            ["M1", "M2", "M3", "M4", "F1", "F2"],
            ["F1", "F2", "M1", "M2", "M3", "M4"]
        ]) {
            const rep = GraduationAuditor.audit(rules1, order, catalog1);
            assert.equal(rep.total_credits_achieved, 18);
            assert.equal(rep.is_graduating_eligible, true);
            assert.equal(rep.capped_courses.length, 0);
        }

        // 2. Stage 4.1 assigns explicit-code courses even when allow_any_course exists
        const repStage41 = GraduationAuditor.audit(
            {
                total_credits: 6,
                categories: [
                    { id: "dept", name: "系選修", min_credits: 3, departments: ["資工系"] },
                    { id: "req", name: "指定必修", min_credits: 3, codes: ["C1"] },
                    { id: "free", name: "自由選修", min_credits: 0, allow_any_course: true }
                ]
            },
            ["C1", "C2"],
            [mk("1", "C1", "演算法", 3), mk("2", "C2", "影像處理", 3)]
        );
        assert.equal(repStage41.categories.find((c) => c.category_id === "req").status, "PASSED");
        assert.equal(repStage41.is_graduating_eligible, true);

        // 3. Duplicate category ID rejected; auto-ID skips collision with explicit cat_2
        assert.throws(
            () =>
                GraduationAuditor.audit(
                    {
                        total_credits: 6,
                        categories: [
                            { id: "dup", name: "A", min_credits: 3 },
                            { id: "dup", name: "B", min_credits: 3 }
                        ]
                    },
                    [],
                    []
                ),
            { code: "INVALID_PARAMETER" }
        );
        const autoNoCollide = GraduationAuditor.audit(
            {
                total_credits: 3,
                categories: [
                    { id: "cat_1", name: "A", min_credits: 3, codes: ["C1"] },
                    { name: "B", min_credits: 0 }
                ]
            },
            ["C1"],
            [mk("1", "C1", "演算法", 3)]
        );
        assert.equal(autoNoCollide.total_credits_achieved, 3);
        assert.notEqual(autoNoCollide.categories[0].category_id, autoNoCollide.categories[1].category_id);

        // 4. Case 5 honors repeatable_codes across different semesters while excluding same-semester duplicates
        const repCase5 = GraduationAuditor.audit(
            {
                total_credits: 4,
                repeatable_codes: ["S1", "S2"],
                categories: [{ id: "sem", name: "專題", min_credits: 4, codes: ["S1", "S2"] }]
            },
            ["101", "102"],
            [mk("101", "S1", "專題研討", 2, "資工所", "114/1"), mk("102", "S2", "專題研討", 2, "資工所", "114/2")]
        );
        assert.equal(repCase5.total_credits_achieved, 4);
        assert.equal(repCase5.is_graduating_eligible, true);

        // 5. Empty course_names string must not match every course; tool rejects max_credits < min_credits
        const emptyKw = GraduationAuditor.audit(
            { total_credits: 3, categories: [{ id: "x", name: "X", min_credits: 3, course_names: [""] }] },
            ["C1"],
            [mk("1", "C1", "演算法", 3)]
        );
        assert.equal(emptyKw.total_credits_achieved, 0);

        const gradTool = getTool(academicAuditTools, "check_graduation_requirements");
        await assert.rejects(
            () =>
                gradTool.handler({
                    rules: { total_credits: 6, categories: [{ name: "A", min_credits: 6, max_credits: 3 }] },
                    taken_courses: []
                }),
            { code: "INVALID_PARAMETER" }
        );
        await assert.rejects(
            () =>
                gradTool.handler({
                    rules: { total_credits: 3, categories: [{ name: "A", min_credits: 3, codes: "C1" }] },
                    taken_courses: []
                }),
            { code: "INVALID_PARAMETER" }
        );
    });

    it("fixes ICS Taiwan timezone date parsing, unrecognized weekdays, regulation truncation metadata, CourseService partial failure, search/prereq edge cases, and createServer isolation", async () => {
        // 1. ICS Taiwan timezone date parsing (+08:00 and UTC-equivalent midnight) & unrecognized weekday warning
        const courseIcs = makeCourse({
            id: "1001",
            code: "MON1",
            name: { zh: "週一課" },
            time: { mon: ["1"], bogusday: ["2"] }
        });
        const origFetch = defaultApiClient.fetchJson;
        defaultApiClient.fetchJson = async (p) => {
            if (p === "/calendar.json") {
                return [
                    { summary: "開學正式上課", start: "invalid-date" },
                    { summary: "開學正式上課", start: "2026-09-07T00:00:00+08:00" }
                ];
            }
            return null;
        };
        try {
            await withStubbedService({ getSemesterCourses: async () => [courseIcs] }, async () => {
                const icsTool = getTool(scheduleTools, "export_schedule_ics");
                const ics = await icsTool.handler({ year: "115", sem: "1", course_codes: ["1001"] });
                assert.ok(ics.includes("BYDAY=MO\nDTSTART:20260907T081000"), "Expected Taiwan +08:00 date 2026-09-07 without 1-day UTC shift");
                assert.ok(ics.includes("DTSTAMP:"));
                assert.ok(ics.includes("Unrecognized weekday 'bogusday'"));
            });
        } finally {
            defaultApiClient.fetchJson = origFetch;
        }

        // 2. validate_schedule rejects array custom_busy_slots
        const valTool = getTool(scheduleTools, "validate_schedule");
        await assert.rejects(
            () => valTool.handler({ year: "115", sem: "1", course_codes: [], custom_busy_slots: ["mon"] }),
            { code: "INVALID_PARAMETER" }
        );

        // 3. search_regulations reports real total_matches & truncation notice
        const searchRegTool = getTool(regulationTools, "search_regulations");
        const regWrapped = await searchRegTool.handler({ limit: 3 });
        const regResp = createSuccessResponse(regWrapped);
        const regBody = JSON.parse(regResp.content[0].text);
        assert.equal(regBody.returned_count, 3);
        assert.ok(regBody.total_matches > 3);
        assert.equal(regBody.truncated, true);
        assert.ok(regResp.content[1].text.includes("Showing 3 of"));

        // 4. CourseService throws on partial division network failure and throws DepartmentNotFoundError on valid sem
        const partialFailClient = {
            fetchJson: async (p) => {
                if (p === "/115/1/main.json") return [makeCourse()];
                if (p === "/115/1/進修部.json") return null;
                if (p.includes("研究所")) throw new UpstreamNetworkError("https://example.com/grad.json");
                if (p === "/115/1/department.json") return null;
                return null;
            },
            getAvailableSemesters: async () => ["115/1"]
        };
        const partialSvc = new CourseService(partialFailClient);
        await assert.rejects(() => partialSvc.getSemesterCourses("115", "1"), { code: "UPSTREAM_NETWORK_ERROR" });
        await assert.rejects(() => partialSvc.getDepartments("115", "1"), { code: "DEPARTMENT_NOT_FOUND" });

        // 5. search_courses: description.en, case-insensitive target_classes, invalid free_time_slots
        const enDescCourse = makeCourse({
            id: "777001",
            code: "7770001",
            name: { zh: "系統導論" },
            description: { en: "Covers distributed consensus protocols" },
            class: [{ name: "管理EMBA" }]
        });
        await withStubbedService({ getSemesterCourses: async () => [enDescCourse] }, async () => {
            const searchTool = getTool(courseSearchTools, "search_courses");
            const byEnDesc = await searchTool.handler({ year: "115", sem: "1", keyword: "consensus" });
            assert.deepEqual(byEnDesc.map((c) => c.id), ["777001"]);

            const byClassCase = await searchTool.handler({ year: "115", sem: "1", target_classes: ["emba"] });
            assert.deepEqual(byClassCase.map((c) => c.id), ["777001"]);

            await assert.rejects(
                () => searchTool.handler({ year: "115", sem: "1", free_time_slots: ["mon"] }),
                { code: "INVALID_PARAMETER" }
            );

            // 6. check_prerequisites deduplicates repeated course_codes
            const prereqTool = getTool(academicAuditTools, "check_prerequisites");
            const dedupPrereq = await prereqTool.handler({
                year: "115",
                sem: "1",
                course_codes: ["777001", "7770001"]
            });
            assert.equal(dedupPrereq.audited_count, 1);
        });

        // 7. createServer() creates isolated registries without duplicate-registration warnings
        const origWarn = console.warn;
        const warns = [];
        console.warn = (...a) => warns.push(a.join(" "));
        try {
            createServer();
            createServer();
            assert.equal(warns.filter((w) => w.includes("Overwriting existing tool")).length, 0);
        } finally {
            console.warn = origWarn;
        }
    });

    it("handles chained multi-hop overflow, direct fallback courses ahead of overflow, empty-class self-dept check, and 四/fullwidth numeral normalization", () => {
        const mk = (id, code, name, credit, cls = "資工三") =>
            makeCourse({ id, code, name: { zh: name }, credit: String(credit), class: [{ name: cls }], _yearSem: "114/1" });

        // 1. Multi-hop chained overflow (A priority 2 -> B priority 1 -> C priority 3) + cycle safety
        const chainReport = GraduationAuditor.audit(
            {
                total_credits: 9,
                allow_elective_overflow: true,
                categories: [
                    { id: "catB", name: "中介類別", min_credits: 3, codes: ["B1"], overflow_to: "catC", priority: 1 },
                    { id: "catA", name: "來源類別", min_credits: 3, codes: ["A1", "A2"], overflow_to: "catB", priority: 2 },
                    { id: "catC", name: "終點類別", min_credits: 3, codes: [], priority: 3 }
                ]
            },
            ["A1", "A2", "B1"],
            [mk("1", "A1", "課A1", 3), mk("2", "A2", "課A2", 3), mk("3", "B1", "課B1", 3)]
        );
        assert.equal(chainReport.is_graduating_eligible, true);
        assert.equal(chainReport.categories.find((c) => c.category_id === "catC").achieved_credits, 3);
        assert.equal(chainReport.total_credits_achieved, 9);

        // 2. Direct uncategorized course occupies capped fallback 自由選修 (without allow_any_course) before overflow
        const fallbackOrder = GraduationAuditor.audit(
            {
                total_credits: 12,
                allow_elective_overflow: true,
                categories: [
                    { id: "major", name: "專業選修", min_credits: 3, codes: ["M1", "M2", "M3"] },
                    { id: "free", name: "自由選修", min_credits: 3, max_credits: 3 }
                ]
            },
            ["M1", "M2", "M3", "U1"],
            [mk("1", "M1", "專1", 3), mk("2", "M2", "專2", 3), mk("3", "M3", "專3", 3), mk("4", "U1", "外系課", 3, "英文二")]
        );
        assert.equal(fallbackOrder.total_credits_achieved, 12);
        assert.equal(fallbackOrder.is_graduating_eligible, true);
        assert.equal(fallbackOrder.capped_courses.length, 0);

        // 3. PrerequisiteParser: empty course.class on 限本系 yields MEDIUM (unverifiable) instead of false HIGH
        const noClassSelfDept = PrerequisiteParser.auditCourse(
            makeCourse({ class: [], notes: "限本系選修" }),
            [],
            { department: "資訊工程系" }
        );
        assert.equal(noClassSelfDept.risk_level, "MEDIUM");
        assert.equal(noClassSelfDept.parsed_rules[0].is_satisfied, undefined);

        // 4. PrerequisiteParser: normalizes 四 and fullwidth digits (４)
        const fourthTerm = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修工程數學(四)" }),
            ["工程數學(４)"],
            undefined
        );
        assert.equal(fourthTerm.risk_level, "NONE");
        assert.equal(fourthTerm.parsed_rules[0].is_satisfied, true);
    });
});
