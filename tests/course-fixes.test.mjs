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
    hasUndergradCrossListNote,
    isExtensionCourse,
    isGraduateClassName,
    isGraduateCourse,
    isUndergraduateClassName,
    matchesCourseType,
    matchesDepartment,
    matchesLanguage,
    normalizeTimeSlotsMap
} from "../dist/src/utils/courseHelpers.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CourseNotFoundError } from "../dist/src/types/errors.js";
import { CourseService, defaultCourseService } from "../dist/src/services/courseService.js";
import { defaultApiClient } from "../dist/src/services/apiClient.js";
import { defaultRegulationService, RegulationService } from "../dist/src/services/regulationService.js";
import { GraduationAuditor } from "../dist/src/utils/graduationAuditor.js";
import { PrerequisiteParser } from "../dist/src/utils/prerequisiteParser.js";
import { createSuccessResponse } from "../dist/src/utils/response.js";
import { courseSearchTools } from "../dist/src/tools/courseSearchTools.js";
import { departmentTools } from "../dist/src/tools/departmentTools.js";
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
    it("deduplicates same course passed via 6-digit id and 7-char code and warns across categories", async () => {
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

        await withStubbedService({ getAllCourses: async () => [ai, aiOtherCode] }, async () => {
            const ectsTool = getTool(internationalTools, "evaluate_ects_plan");
            const res = await ectsTool.handler({
                conversion_rate: 1.5,
                categories: {
                    "AI Core": ["318274", "2B05003"],
                    "CS Electives": ["318274", "3604056"]
                }
            });

            // ai counted once (3 cr = 4.5 ECTS), aiOtherCode counted once (3 cr = 4.5 ECTS)
            assert.equal(res["AI Core"].total_tw_credits, 3);
            assert.equal(res["AI Core"].total_ects, 4.5);
            assert.equal(res["AI Core"].courses[1].status, "DUPLICATE_EXCLUDED");

            assert.equal(res["CS Electives"].total_tw_credits, 3);
            assert.equal(res["CS Electives"].total_ects, 4.5);
            assert.equal(res["CS Electives"].courses[0].status, "DUPLICATE_EXCLUDED");

            assert.equal(res.Grand_Total_ECTS, 9);
            assert.equal(res.duplicated_courses_excluded.length, 2);
            // 2 duplicate warnings + 1 same-name soft warning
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
        });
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
