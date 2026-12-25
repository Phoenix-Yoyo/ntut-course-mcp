// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { GraduationAuditor } from "../dist/src/utils/graduationAuditor.js";
import {
    departmentsReferToSame,
    expandDepartmentQuery,
    hasSingleTermSequenceSuffix,
    hasUndergradCrossListNote,
    isGraduateClassName,
    isUndergraduateClassName,
    normalizeCourseTitleKey,
    validateTimeSlotsMap
} from "../dist/src/utils/courseHelpers.js";
import { defaultCourseService } from "../dist/src/services/courseService.js";
import { defaultApiClient } from "../dist/src/services/apiClient.js";
import { scheduleTools } from "../dist/src/tools/scheduleTools.js";
import { internationalTools } from "../dist/src/tools/internationalTools.js";
import { courseSearchTools } from "../dist/src/tools/courseSearchTools.js";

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
        class: [{ name: "資工三" }],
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

describe("GraduationAuditor regression suite", () => {
    it("enforces AND-semantics across departments, course_types, and course_names while keeping codes/exclude_codes precedence", () => {
        const csReqAi = makeCourse({
            id: "100001",
            code: "CS10001",
            name: { zh: "人工智慧導論", en: "Intro to AI" },
            courseType: "▲",
            class: [{ name: "資工三" }]
        });
        const csEleAi = makeCourse({
            id: "100002",
            code: "CS10002",
            name: { zh: "人工智慧專題", en: "AI Seminar" },
            courseType: "★",
            class: [{ name: "資工三" }]
        });
        const eeReqAi = makeCourse({
            id: "100003",
            code: "EE10003",
            name: { zh: "人工智慧應用", en: "AI Applications" },
            courseType: "▲",
            class: [{ name: "電機三" }]
        });
        const csReqOther = makeCourse({
            id: "100004",
            code: "CS10004",
            name: { zh: "計算機組織", en: "Computer Organization" },
            courseType: "▲",
            class: [{ name: "資工三" }]
        });
        const explicitCode = makeCourse({
            id: "100005",
            code: "EX10005",
            name: { zh: "外系指定課" },
            courseType: "☆",
            class: [{ name: "英文二" }]
        });
        const excluded = makeCourse({
            id: "100006",
            code: "CS10006",
            name: { zh: "人工智慧排除課" },
            courseType: "▲",
            class: [{ name: "資工三" }]
        });

        const report = GraduationAuditor.audit(
            {
                total_credits: 6,
                categories: [
                    {
                        id: "cs_ai_req",
                        name: "資工AI必修",
                        min_credits: 6,
                        departments: ["資訊工程系"],
                        course_types: ["必修"],
                        course_names: ["人工智慧"],
                        codes: ["EX10005"],
                        exclude_codes: ["CS10006"]
                    }
                ]
            },
            ["100001", "100002", "100003", "100004", "100005", "100006"],
            [csReqAi, csEleAi, eeReqAi, csReqOther, explicitCode, excluded]
        );

        const cat = report.categories[0];
        assert.deepEqual(
            cat.applied_courses.map((c) => c.code).sort(),
            ["CS10001", "EX10005"]
        );
        assert.equal(cat.achieved_credits, 6);
        assert.equal(report.is_graduating_eligible, true);
        assert.equal(report.unused_courses.length, 4);
    });

    it("supports multi-hop acyclic overflow, converging chains, and blocks 2/3/4-node cycles regardless of priority order", () => {
        const mk = (id, code, name, credit) =>
            makeCourse({ id, code, name: { zh: name }, credit: String(credit), _yearSem: "114/1" });

        // Converging acyclic DAG: A -> C, B -> C, C -> D
        const dag = GraduationAuditor.audit(
            {
                total_credits: 12,
                allow_elective_overflow: true,
                categories: [
                    { id: "D", name: "終點D", min_credits: 6, codes: [], priority: 1 },
                    { id: "C", name: "匯流C", min_credits: 0, codes: [], overflow_to: "D", priority: 2 },
                    { id: "A", name: "來源A", min_credits: 3, codes: ["A1", "A2"], overflow_to: "C", priority: 3 },
                    { id: "B", name: "來源B", min_credits: 3, codes: ["B1", "B2"], overflow_to: "C", priority: 4 }
                ]
            },
            ["A1", "A2", "B1", "B2"],
            [mk("1", "A1", "A1", 3), mk("2", "A2", "A2", 3), mk("3", "B1", "B1", 3), mk("4", "B2", "B2", 3)]
        );
        assert.equal(dag.is_graduating_eligible, true);
        assert.equal(dag.categories.find((c) => c.category_id === "D").achieved_credits, 6);
        assert.equal(dag.categories.find((c) => c.category_id === "D").overflow_credits_in, 6);
        assert.equal(dag.total_credits_achieved, 12);

        // 2-node cycle A <-> B must terminate and conserve credits
        const cycle2 = GraduationAuditor.audit(
            {
                total_credits: 6,
                allow_elective_overflow: true,
                categories: [
                    { id: "A", name: "A", min_credits: 3, codes: ["A1", "A2"], overflow_to: "B", priority: 1 },
                    { id: "B", name: "B", min_credits: 3, codes: [], overflow_to: "A", priority: 2 }
                ]
            },
            ["A1", "A2"],
            [mk("1", "A1", "A1", 3), mk("2", "A2", "A2", 3)]
        );
        assert.equal(cycle2.total_credits_achieved, 6);
        assert.equal(cycle2.categories.find((c) => c.category_id === "A").achieved_credits, 3);
        assert.equal(cycle2.categories.find((c) => c.category_id === "B").achieved_credits, 3);

        // 4-node cycle A -> B -> C -> D -> A in tricky order [C, B, A, D]: D -> A must be blocked once A -> B -> C -> D forms
        const cycle4 = GraduationAuditor.audit(
            {
                total_credits: 15,
                allow_elective_overflow: true,
                categories: [
                    { id: "C", name: "C", min_credits: 3, codes: ["C1"], overflow_to: "D", priority: 1 },
                    { id: "B", name: "B", min_credits: 3, codes: ["B1", "B2"], overflow_to: "C", priority: 2 },
                    { id: "A", name: "A", min_credits: 3, codes: ["A1", "A2"], overflow_to: "B", priority: 3 },
                    { id: "D", name: "D", min_credits: 0, codes: [], overflow_to: "A", priority: 4 }
                ]
            },
            ["A1", "A2", "B1", "B2", "C1"],
            [
                mk("1", "A1", "A1", 3),
                mk("2", "A2", "A2", 3),
                mk("3", "B1", "B1", 3),
                mk("4", "B2", "B2", 3),
                mk("5", "C1", "C1", 3)
            ]
        );
        assert.equal(cycle4.total_credits_achieved, 15);
        assert.equal(cycle4.categories.find((c) => c.category_id === "D").overflow_credits_out, 0);
        assert.equal(cycle4.categories.find((c) => c.category_id === "D").achieved_credits, 6);
        assert.equal(cycle4.categories.find((c) => c.category_id === "A").overflow_credits_in, 0);
    });

    it("handles seenByName array same-semester exclusion, cross-code repeatability, and avoids phantom Case 4 audit notes", () => {
        const s1Fall = makeCourse({ id: "101", code: "S1", name: { zh: "專題研討" }, credit: "2.0", _yearSem: "114/1" });
        const s1Spring = makeCourse({ id: "102", code: "S1", name: { zh: "專題研討" }, credit: "2.0", _yearSem: "114/2" });
        const s2Spring = makeCourse({ id: "201", code: "S2", name: { zh: "專題研討" }, credit: "2.0", _yearSem: "114/2" });
        const s2NextFall = makeCourse({ id: "202", code: "S2", name: { zh: "專題研討" }, credit: "2.0", _yearSem: "115/1" });
        const noCodeCourse = makeCourse({ id: "301", code: "", name: { zh: "無代碼課" }, credit: "2.0", _yearSem: "114/1" });
        const withCodeSameName = makeCourse({ id: "302", code: "NC1", name: { zh: "無代碼課" }, credit: "2.0", _yearSem: "114/2" });

        // Same-semester different-code duplicate must ALWAYS be excluded even when both are in repeatable_codes
        const rules = {
            total_credits: 6,
            repeatable_codes: ["S1", "S2"],
            categories: [{ id: "sem", name: "研討", min_credits: 6, codes: ["S1", "S2"] }]
        };
        const r1 = GraduationAuditor.audit(rules, ["101", "201", "102", "202"], [s1Fall, s1Spring, s2Spring, s2NextFall]);
        assert.equal(r1.total_credits_achieved, 6);
        assert.equal(r1.duplicated_courses_excluded.length, 1);
        assert.equal(r1.duplicated_courses_excluded[0].id, "102");
        assert.ok(r1.duplicated_courses_excluded[0].reason.includes("同學期重複修習同名課程"));
        // Must NOT emit a phantom Case 4 note claiming excluded id 102 was counted
        assert.equal(
            r1.audit_notes.some((n) => n.includes("102")),
            false,
            `Unexpected phantom audit note mentioning excluded 102: ${JSON.stringify(r1.audit_notes)}`
        );

        // Order independence across different codes when only one code is in repeatable_codes
        const partialRepRules = {
            total_credits: 4,
            repeatable_codes: ["S2"],
            categories: [{ id: "sem", name: "研討", min_credits: 4, codes: ["S1", "S2"] }]
        };
        const orderA = GraduationAuditor.audit(partialRepRules, ["201", "101"], [s1Fall, s2Spring]);
        const orderB = GraduationAuditor.audit(partialRepRules, ["101", "201"], [s1Fall, s2Spring]);
        assert.equal(orderA.total_credits_achieved, 4);
        assert.equal(orderB.total_credits_achieved, 4);

        // Missing prev.code in Case 5 must not throw
        const safeNoCode = GraduationAuditor.audit(
            { total_credits: 2, categories: [{ id: "free", name: "自由選修", min_credits: 2, allow_any_course: true }] },
            ["301", "302"],
            [noCodeCourse, withCodeSameName]
        );
        assert.equal(safeNoCode.total_credits_achieved, 2);
        assert.equal(safeNoCode.duplicated_courses_excluded.length, 1);
    });

    it("eliminates floating-point drift, stabilizes Stage 2 ordering, handles name.en suffix/fallback, and ignores whitespace overflow_to", () => {
        // Floating-point precision (0.1 + 0.2 === 0.3) and non-finite credit guard
        const fpCatalog = [
            makeCourse({ id: "1", code: "FP1", name: { zh: "微學分1" }, credit: "0.1", _yearSem: "114/1" }),
            makeCourse({ id: "2", code: "FP2", name: { zh: "微學分2" }, credit: "0.2", _yearSem: "114/1" }),
            makeCourse({ id: "3", code: "FP3", name: { zh: "超修微學分" }, credit: "0.2", _yearSem: "114/1" }),
            makeCourse({ id: "4", code: "INF", name: { zh: "異常學分" }, credit: "Infinity", _yearSem: "114/1" })
        ];
        const fpReport = GraduationAuditor.audit(
            {
                total_credits: 0.5,
                allow_elective_overflow: true,
                categories: [
                    // Whitespace-only overflow_to should fall back to free elective cleanly
                    { id: "m", name: "微學分", min_credits: 0.3, codes: ["FP1", "FP2", "FP3"], overflow_to: "   " },
                    { id: "free", name: "自由選修", min_credits: 0.2, max_credits: 0.2, allow_any_course: true }
                ]
            },
            ["FP1", "FP2", "FP3", "INF"],
            fpCatalog
        );
        assert.equal(fpReport.total_credits_achieved, 0.5);
        assert.equal(fpReport.total_credits_shortfall, 0);
        assert.equal(fpReport.is_graduating_eligible, true);
        assert.equal(fpReport.categories.find((c) => c.category_id === "m").achieved_credits, 0.3);
        assert.equal(fpReport.categories.find((c) => c.category_id === "free").achieved_credits, 0.2);
        assert.equal(fpReport.duplicated_courses_excluded.length, 1); // INF treated as 0-credit

        // Stage 2 stabilization: bare code before 6-digit id must yield same result as id before code
        const fall = makeCourse({ id: "500001", code: "STG0001", name: { zh: "建築設計" }, credit: "4.0", _yearSem: "114/1" });
        const spring = makeCourse({ id: "500002", code: "STG0001", name: { zh: "建築設計" }, credit: "4.0", _yearSem: "114/2" });
        const stgRules = { total_credits: 8, categories: [{ id: "d", name: "設計", min_credits: 8, codes: ["STG0001"] }] };
        const codeFirst = GraduationAuditor.audit(stgRules, ["STG0001", "500001", "500002"], [fall, spring]);
        const idFirst = GraduationAuditor.audit(stgRules, ["500001", "500002", "STG0001"], [fall, spring]);
        assert.equal(codeFirst.total_credits_achieved, 8);
        assert.equal(idFirst.total_credits_achieved, 8);
        assert.equal(codeFirst.duplicated_courses_excluded.length, 1);
        assert.equal(idFirst.duplicated_courses_excluded.length, 1);

        // name.en sequence suffix and normalized normName when name.zh is empty or whitespace-only
        const enFall = makeCourse({
            id: "600001",
            code: "ENG0001",
            name: { zh: "   ", en: "Calculus (Ⅰ)" },
            credit: "3.0",
            _yearSem: "114/1"
        });
        const enSpring = makeCourse({
            id: "600002",
            code: "ENG0001",
            name: { zh: "", en: "Calculus (Ⅰ)" },
            credit: "3.0",
            _yearSem: "114/2"
        });
        const enReport = GraduationAuditor.audit(
            { total_credits: 6, categories: [{ id: "math", name: "數學", min_credits: 6, codes: ["ENG0001"] }] },
            ["600001", "600002"],
            [enFall, enSpring]
        );
        assert.equal(enReport.total_credits_achieved, 3);
        assert.equal(enReport.duplicated_courses_excluded.length, 1);
        assert.ok(enReport.duplicated_courses_excluded[0].reason.includes("單學期序號"));

        // Normalized normName cross-script deduplication (微積分(一) vs 微積分（１）)
        const zhOne = makeCourse({ id: "700001", code: "M001", name: { zh: "微積分(一)" }, credit: "3.0", _yearSem: "114/1" });
        const fwOne = makeCourse({ id: "700002", code: "M002", name: { zh: "微積分（１）" }, credit: "3.0", _yearSem: "114/2" });
        const normReport = GraduationAuditor.audit(
            { total_credits: 6, categories: [{ id: "m", name: "數學", min_credits: 6, allow_any_course: true }] },
            ["700001", "700002"],
            [zhOne, fwOne]
        );
        assert.equal(normReport.total_credits_achieved, 3);
        assert.equal(normReport.duplicated_courses_excluded.length, 1);
    });
});

describe("courseHelpers regression suite", () => {
    it("handles graduate class names, department stems, and aliases for 資工碩一, 機電博所, and 資訊工程碩士班", () => {
        for (const grad of ["資工碩一", "機電博所", "資訊工程碩士班"]) {
            assert.equal(isGraduateClassName(grad), true, `Expected ${grad} to be graduate`);
            assert.equal(isUndergraduateClassName(grad), false, `Expected ${grad} not to be undergraduate`);
        }

        assert.equal(departmentsReferToSame("資訊工程碩士班", "資工碩一"), true);
        assert.equal(departmentsReferToSame("資訊工程研究所", "資工碩一"), true);
        assert.equal(departmentsReferToSame("機械工程研究所", "機電博所"), true);
        assert.equal(departmentsReferToSame("機電所", "機電博所"), true);
        assert.deepEqual(expandDepartmentQuery("資訊工程碩士班"), ["資訊工程碩士班", "資工所"]);
        assert.deepEqual(expandDepartmentQuery("資訊工程學士班"), ["資訊工程學士班", "資工系"]);
    });

    it("prevents false positives in hasUndergradCrossListNote for 每週三合開, 每周三合開, and 每週三四合開", () => {
        for (const nonUndergrad of [
            "每週三合開",
            "每周三合開",
            "每週三四合開",
            "週三四與資工所合開",
            "星期四與機電所合開",
            "第三節合開",
            "碩三與博三合開"
        ]) {
            assert.equal(
                hasUndergradCrossListNote(nonUndergrad),
                false,
                `Expected false for ${nonUndergrad}`
            );
        }

        for (const undergrad of [
            "資工四、資工所合開",
            "資工三甲與資工所合開",
            "大學部與研究所合開",
            "四技合開"
        ]) {
            assert.equal(
                hasUndergradCrossListNote(undergrad),
                true,
                `Expected true for ${undergrad}`
            );
        }
    });

    it("handles Unicode Roman numerals (Ⅰ..Ⅷ) and fullwidth digits (０..９)", () => {
        for (const title of ["工程數學(Ⅰ)", "工程數學（Ⅱ）", "微積分(Ⅲ)", "物理(Ⅳ)", "化學(Ⅵ)", "英文(１)", "英文（９）"]) {
            assert.equal(hasSingleTermSequenceSuffix(title), true, `Expected true for ${title}`);
        }
        assert.equal(hasSingleTermSequenceSuffix("專題設計(V)"), false);
        assert.equal(hasSingleTermSequenceSuffix("專題設計(Ⅴ)"), false);

        assert.equal(normalizeCourseTitleKey("ＣＳ１００（０）"), "ｃｓ1000");
        assert.equal(normalizeCourseTitleKey("程式設計(０)"), "程式設計0");
        assert.equal(normalizeCourseTitleKey("微積分（一）"), normalizeCourseTitleKey("微積分(１)"));
    });

    it("validates and normalizes time slots strictly in validateTimeSlotsMap", () => {
        assert.deepEqual(
            validateTimeSlotsMap("free_time_slots", { Mon: [1, "1", "2"], 週一: ["2", "n"], 星期五: ["a"] }),
            { mon: ["1", "2", "N"], fri: ["A"] }
        );

        const invalidInputs = [
            null,
            "mon",
            ["mon"],
            { bogus: ["1"] },
            JSON.parse('{"__proto__": ["1"]}'),
            { constructor: ["1"] },
            { mon: "1" },
            { mon: [""] },
            { mon: ["   "] },
            { mon: [null] },
            { mon: [NaN] },
            { mon: [Infinity] },
            { mon: [true] },
            { mon: [false] },
            { mon: [{}] }
        ];
        for (const bad of invalidInputs) {
            assert.throws(
                () => validateTimeSlotsMap("slots", bad),
                { name: "McpError", code: "INVALID_PARAMETER" },
                `Expected rejection for ${JSON.stringify(bad)}`
            );
        }
    });
});

describe("scheduleTools regression suite", () => {
    it("prevents duplicate-period self-conflict, rounds fractional totals, and deduplicates ICS UIDs", async () => {
        const dupPeriodCourse = makeCourse({
            id: "880001",
            code: "8800011",
            name: { zh: "重複節次課" },
            credit: "0.1",
            hours: "0.1",
            time: { mon: ["1", "1"], Mon: [1, "2"] },
            classroom: [null, { name: "二教207", room: "207" }, { name: "" }]
        });
        const secondCourse = makeCourse({
            id: "880002",
            code: "8800022",
            name: { zh: "", en: "Micro Seminar" },
            credit: "0.2",
            hours: "0.2",
            time: { tue: ["3"] },
            classroom: [null]
        });

        await withStubbedService({ getSemesterCourses: async () => [dupPeriodCourse, secondCourse] }, async () => {
            const valTool = getTool(scheduleTools, "validate_schedule");
            const val = await valTool.handler({ year: "115", sem: "1", course_codes: ["880001", "880002"] });
            assert.equal(val.status, "VALID");
            assert.equal(val.is_conflict_free, true);
            assert.equal(val.conflicts.length, 0);
            assert.equal(val.totalCredits, 0.3);
            assert.equal(val.totalHours, 0.3);
            assert.equal(val.schedule[1].name, "Micro Seminar");

            const icsTool = getTool(scheduleTools, "export_schedule_ics");
            const ics = await icsTool.handler({ year: "115", sem: "1", course_codes: ["880001"] });
            const uids = [...ics.matchAll(/^UID:(.+)$/gm)].map((m) => m[1]);
            assert.deepEqual(uids, ["880001-mon-1@ntut", "880001-mon-2@ntut"]);

            const locTool = getTool(scheduleTools, "get_classroom_location");
            const locs = await locTool.handler({ year: "115", sem: "1", course_codes: ["880001", "880002"] });
            assert.deepEqual(locs[0].classrooms, ["二教207 (207)"]);
            assert.deepEqual(locs[1].classrooms, []);
            assert.equal(locs[1].name, "Micro Seminar");
        });
    });

    it("matches summer calendar events exclusively for sem=3 and prevents summer events from leaking into sem=1", async () => {
        const monCourse = makeCourse({
            id: "890001",
            code: "SUM0001",
            name: { zh: "暑修微積分" },
            time: { mon: ["1"] }
        });
        const origFetch = defaultApiClient.fetchJson;
        defaultApiClient.fetchJson = async (p) => {
            if (p === "/calendar.json") {
                return [
                    null,
                    { summary: "暑修第二期開學正式上課", start: "2026-08-03T00:00:00+08:00" },
                    { summary: "第一學期開學正式上課", start: "2026-09-07T00:00:00+08:00" }
                ];
            }
            return null;
        };
        try {
            await withStubbedService({ getSemesterCourses: async () => [monCourse] }, async () => {
                const icsTool = getTool(scheduleTools, "export_schedule_ics");

                // sem="3" (114/3 -> 2026-07 +/- 1 -> matches 2026-08-03 summer event)
                const summerIcs = await icsTool.handler({ year: "114", sem: "3", course_codes: ["890001"] });
                assert.ok(summerIcs.includes("DTSTART:20260803T081000"), `Expected 2026-08-03 for summer: ${summerIcs}`);

                // sem="1" (115/1 -> 2026-09) must skip August summer event and pick 2026-09-07
                const fallIcs = await icsTool.handler({ year: "115", sem: "1", course_codes: ["890001"] });
                assert.ok(fallIcs.includes("DTSTART:20260907T081000"), `Expected 2026-09-07 for fall: ${fallIcs}`);
            });
        } finally {
            defaultApiClient.fetchJson = origFetch;
        }
    });
});

describe("internationalTools regression suite", () => {
    it("safely escapes null-prototype objects, circular objects, standalone CR, and pipes in export_markdown_appendix", async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ntut-intl-md-"));
        const prevDir = process.env.NTUT_COURSE_EXPORT_DIR;
        process.env.NTUT_COURSE_EXPORT_DIR = tmpDir;
        try {
            const nullProto = Object.create(null);
            nullProto.tag = "a|b\rc";
            const circular = {};
            circular.self = circular;

            const exportTool = getTool(internationalTools, "export_markdown_appendix");
            const out = await exportTool.handler({
                file_path: "escaped.md",
                ects_plan_result: {
                    Grand_Total_ECTS: 4.5,
                    "AI|ML\rCore": {
                        total_tw_credits: 3,
                        total_ects: 4.5,
                        courses: [
                            { code: nullProto, name: "Line1\rLine2|Col", tw_credits: 3, ects: 4.5, sem: circular }
                        ]
                    },
                    warnings: [nullProto, "Warn\rNext|Part"]
                }
            });
            assert.equal(out.status, "SUCCESS");
            const md = fs.readFileSync(out.destination, "utf8");
            assert.ok(!md.includes("\r"), "Standalone CR must be stripped/normalized");
            assert.ok(md.includes("Line1 Line2\\|Col"));
            assert.ok(md.includes("[Object]"));
            assert.ok(md.includes("Warn Next\\|Part"));
        } finally {
            if (prevDir === undefined) delete process.env.NTUT_COURSE_EXPORT_DIR;
            else process.env.NTUT_COURSE_EXPORT_DIR = prevDir;
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it("tolerates missing prev.code and avoids floating-point credit drift in evaluate_ects_plan", async () => {
        const noCode = makeCourse({ id: "910001", code: undefined, name: { zh: "人工智慧" }, credit: "0.1", _yearSem: "114/1" });
        const withCode = makeCourse({ id: "910002", code: "AI0002", name: { zh: "人工智慧" }, credit: "0.2", _yearSem: "114/2" });

        await withStubbedService({ getAllCourses: async () => [noCode, withCode] }, async () => {
            const ectsTool = getTool(internationalTools, "evaluate_ects_plan");
            const res = await ectsTool.handler({
                conversion_rate: 1.5,
                categories: { AI: ["910001", "910002"] }
            });
            assert.equal(res.AI.total_tw_credits, 0.3);
            assert.equal(res.AI.total_ects, 0.45);
            assert.equal(res.Grand_Total_ECTS, 0.45);
            assert.ok(res.warnings.some((w) => w.includes("同名課程提醒")));
        });
    });
});

describe("courseSearchTools regression suite", () => {
    it("strictly validates target_departments, target_classes, graduate_only, include_unscheduled, free_time_slots, and exclude_time_slots", async () => {
        await withStubbedService({ getSemesterCourses: async () => [] }, async () => {
            const searchTool = getTool(courseSearchTools, "search_courses");
            const badCalls = [
                { year: "115", sem: "1", target_departments: "資工系" },
                { year: "115", sem: "1", target_classes: "資工三" },
                { year: "115", sem: "1", graduate_only: "true" },
                { year: "115", sem: "1", include_unscheduled: "true" },
                { year: "115", sem: "1", free_time_slots: { invalidDay: ["1"] } },
                { year: "115", sem: "1", free_time_slots: { mon: [true] } },
                { year: "115", sem: "1", exclude_time_slots: ["mon"] },
                { year: "115", sem: "1", exclude_time_slots: { mon: "1" } },
                { year: "115", sem: "1", exclude_time_slots: { mon: [""] } }
            ];
            for (const params of badCalls) {
                await assert.rejects(
                    () => searchTool.handler(params),
                    { name: "McpError", code: "INVALID_PARAMETER" },
                    `Expected rejection for ${JSON.stringify(params)}`
                );
            }
        });
    });

    it("preserves 碩士班 vs 學士班 specificity in target_departments fallback and tolerates malformed course entries", async () => {
        const csUndergrad = makeCourse({
            id: "950001",
            code: "CS001",
            class: [{ name: "資工三" }],
            teacher: [null, { name: "王老師" }],
            time: { mon: "bad-non-array" }
        });
        const csMaster = makeCourse({
            id: "950002",
            code: "CS002",
            class: [{ name: "資工碩一" }],
            time: { mon: ["1", "2"] }
        });

        await withStubbedService(
            {
                getSemesterCourses: async () => [csUndergrad, csMaster],
                getDepartments: async () => []
            },
            async () => {
                const searchTool = getTool(courseSearchTools, "search_courses");

                const onlyMaster = await searchTool.handler({
                    year: "115",
                    sem: "1",
                    target_departments: ["資訊工程碩士班"]
                });
                assert.deepEqual(onlyMaster.map((c) => c.id), ["950002"]);

                const onlyBachelor = await searchTool.handler({
                    year: "115",
                    sem: "1",
                    target_departments: ["資訊工程學士班"]
                });
                assert.deepEqual(onlyBachelor.map((c) => c.id), ["950001"]);

                // Non-array time[day] and null teacher entry must not throw
                const byFree = await searchTool.handler({
                    year: "115",
                    sem: "1",
                    free_time_slots: { mon: ["1", "2"] }
                });
                assert.deepEqual(byFree.map((c) => c.id), ["950002"]);

                const byTeacher = await searchTool.handler({
                    year: "115",
                    sem: "1",
                    teacher: "王"
                });
                assert.deepEqual(byTeacher.map((c) => c.id), ["950001"]);
            }
        );
    });
});
