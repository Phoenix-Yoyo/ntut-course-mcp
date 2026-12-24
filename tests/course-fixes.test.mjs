// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
    extractProgramCourseIds,
    findMatchingCourses,
    findMatchingCoursesInLatestSemester,
    getCourseTypeLabel,
    isExtensionCourse,
    isGraduateClassName,
    isGraduateCourse,
    matchesCourseType
} from "../dist/src/utils/courseHelpers.js";
import { CourseNotFoundError } from "../dist/src/types/errors.js";
import { CourseService, defaultCourseService } from "../dist/src/services/courseService.js";
import { GraduationAuditor } from "../dist/src/utils/graduationAuditor.js";
import { courseSearchTools } from "../dist/src/tools/courseSearchTools.js";
import { departmentTools } from "../dist/src/tools/departmentTools.js";
import { scheduleTools } from "../dist/src/tools/scheduleTools.js";
import { academicAuditTools } from "../dist/src/tools/academicAuditTools.js";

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
