// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { PrerequisiteParser } from "../dist/src/utils/prerequisiteParser.js";
import { academicAuditTools } from "../dist/src/tools/academicAuditTools.js";
import { defaultCourseService } from "../dist/src/services/courseService.js";

function makeCourse(overrides = {}) {
    return {
        id: "319712",
        code: "3002011",
        name: { zh: "測試課程", en: "Test Course" },
        credit: "3.0",
        hours: "3",
        courseType: "★",
        teacher: [{ name: "王老師" }],
        time: { mon: ["2"], wed: ["3", "4"] },
        classroom: [{ name: "二教207", room: "207" }],
        people: 40,
        peopleWithdraw: 0,
        class: [{ name: "資工三" }],
        notes: "",
        _division: "日間部",
        _yearSem: "115/1",
        ...overrides
    };
}

function getTool(name) {
    const tool = academicAuditTools.find((t) => t.name === name);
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

describe("PrerequisiteParser: non-department targets and clean rule classification", () => {
    it("does not emit bogus DEPARTMENT_RESTRICTION for 限研究所選修 / 限在職專班 / 限碩士在職專班 / 限大學部、研究所選修", () => {
        const grad = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限研究所選修" }),
            [],
            { department: "資訊工程系", grade: "碩一" }
        );
        assert.equal(grad.parsed_rules.some((r) => r.type === "DEPARTMENT_RESTRICTION"), false);
        assert.equal(grad.parsed_rules.length, 1);
        assert.equal(grad.parsed_rules[0].type, "GRADE_RESTRICTION");
        assert.equal(grad.parsed_rules[0].is_satisfied, true);
        assert.equal(grad.risk_level, "NONE");

        const emba = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限在職專班選修" }),
            [],
            { department: "資訊工程系", division: "在職專班" }
        );
        assert.equal(emba.parsed_rules.some((r) => r.type === "DEPARTMENT_RESTRICTION"), false);
        assert.equal(emba.parsed_rules.length, 1);
        assert.equal(emba.parsed_rules[0].type, "DIVISION_RESTRICTION");
        assert.equal(emba.parsed_rules[0].is_satisfied, true);
        assert.equal(emba.risk_level, "NONE");

        const masterInService = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限碩士在職專班選修" }),
            [],
            { department: "資訊工程系", division: "在職專班" }
        );
        assert.equal(masterInService.parsed_rules.some((r) => r.type === "DEPARTMENT_RESTRICTION"), false);
        assert.equal(masterInService.parsed_rules.find((r) => r.type === "DIVISION_RESTRICTION")?.is_satisfied, true);
        assert.equal(masterInService.risk_level, "NONE");

        const undergradOrGrad = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限大學部、研究所選修" }),
            [],
            { department: "資訊工程系", grade: "大三" }
        );
        assert.equal(undergradOrGrad.parsed_rules.some((r) => r.type === "DEPARTMENT_RESTRICTION"), false);
        assert.equal(undergradOrGrad.parsed_rules.find((r) => r.type === "GRADE_RESTRICTION")?.is_satisfied, true);
        assert.equal(undergradOrGrad.risk_level, "NONE");
    });

    it("strips leading grade/division prefixes from department restrictions like 限日間部資工系選修 and 限大學部電機系選修", () => {
        const dayCs = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限日間部資工系選修" }),
            [],
            { department: "資訊工程系", division: "日間部" }
        );
        const deptRule = dayCs.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION");
        const divRule = dayCs.parsed_rules.find((r) => r.type === "DIVISION_RESTRICTION");
        assert.equal(deptRule?.target_restriction, "資工系");
        assert.equal(deptRule?.is_satisfied, true);
        assert.equal(divRule?.target_restriction, "日間部");
        assert.equal(divRule?.is_satisfied, true);
        assert.equal(dayCs.risk_level, "NONE");

        const ugEe = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限大學部電機系學生選修" }),
            [],
            { department: "電機工程系", grade: "大三" }
        );
        assert.equal(ugEe.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION")?.target_restriction, "電機系");
        assert.equal(ugEe.parsed_rules.find((r) => r.type === "GRADE_RESTRICTION")?.is_satisfied, true);
        assert.equal(ugEe.risk_level, "NONE");
    });
});

describe("PrerequisiteParser: course name extraction, recommended background, and brackets without colon", () => {
    it("preserves 高等微積分, strips score/condition suffixes, and supports >25-char English course names", () => {
        const advCalc = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修高等微積分60分以上者" }),
            ["高等微積分"],
            undefined
        );
        assert.equal(advCalc.parsed_rules[0].type, "HARD_PREREQUISITE");
        assert.deepEqual(advCalc.parsed_rules[0].course_candidates, ["高等微積分"]);
        assert.equal(advCalc.parsed_rules[0].minimum_score, "60分以上");
        assert.equal(advCalc.parsed_rules[0].is_satisfied, true);
        assert.equal(advCalc.risk_level, "NONE");

        const passSuffix = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修微積分(一)成績須達60分以上、線性代數及格者" }),
            ["微積分(一)", "線性代數"],
            undefined
        );
        assert.deepEqual(passSuffix.parsed_rules[0].course_candidates, ["微積分(一)", "線性代數"]);
        assert.equal(passSuffix.parsed_rules[0].is_satisfied, true);

        const parenScore = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修資料結構(60分以上)、演算法等課程始得選修" }),
            ["資料結構", "演算法"],
            undefined
        );
        assert.deepEqual(parenScore.parsed_rules[0].course_candidates, ["資料結構", "演算法"]);
        assert.equal(parenScore.parsed_rules[0].is_satisfied, true);

        const chooseOne = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修課程：微積分、線性代數擇一" }),
            ["線性代數"],
            undefined
        );
        assert.deepEqual(chooseOne.parsed_rules[0].course_candidates, ["微積分", "線性代數"]);
        assert.equal(chooseOne.parsed_rules[0].logic_operator, "OR");
        assert.equal(chooseOne.parsed_rules[0].is_satisfied, true);
        assert.equal(chooseOne.risk_level, "NONE");

        const longEn = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "Prerequisites: Introduction to Computer Architecture, Object-Oriented Software Engineering" }),
            ["Introduction to Computer Architecture", "Object-Oriented Software Engineering"],
            undefined
        );
        assert.equal(longEn.parsed_rules[0].type, "HARD_PREREQUISITE");
        assert.deepEqual(longEn.parsed_rules[0].course_candidates, [
            "Introduction to Computer Architecture",
            "Object-Oriented Software Engineering"
        ]);
        assert.equal(longEn.parsed_rules[0].is_satisfied, true);
        assert.equal(longEn.risk_level, "NONE");
    });

    it("captures 修過資料結構為佳 / 具備微積分基礎者為佳 / 建議具備微積分基礎 cleanly", () => {
        const rec1 = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "修過資料結構為佳" }),
            ["資料結構"],
            undefined
        );
        assert.equal(rec1.parsed_rules.length, 1);
        assert.equal(rec1.parsed_rules[0].type, "RECOMMENDED_BACKGROUND");
        assert.deepEqual(rec1.parsed_rules[0].course_candidates, ["資料結構"]);
        assert.equal(rec1.parsed_rules[0].is_satisfied, true);
        assert.equal(rec1.risk_level, "NONE");

        const rec2 = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "具備微積分基礎者為佳" }),
            ["微積分"],
            undefined
        );
        assert.equal(rec2.parsed_rules[0].type, "RECOMMENDED_BACKGROUND");
        assert.deepEqual(rec2.parsed_rules[0].course_candidates, ["微積分"]);
        assert.equal(rec2.parsed_rules[0].is_satisfied, true);

        const rec3 = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "建議具備線性代數基礎" }),
            ["線性代數"],
            undefined
        );
        assert.equal(rec3.parsed_rules[0].type, "RECOMMENDED_BACKGROUND");
        assert.deepEqual(rec3.parsed_rules[0].course_candidates, ["線性代數"]);
        assert.equal(rec3.parsed_rules[0].is_satisfied, true);
    });

    it("parses 先修科目【微積分】 without colon and 先修科目為微積分", () => {
        for (const notes of ["先修科目【微積分】", "先修科目為微積分"]) {
            const pass = PrerequisiteParser.auditCourse(makeCourse({ notes }), ["微積分"], undefined);
            assert.equal(pass.parsed_rules[0].type, "HARD_PREREQUISITE", `Expected HARD_PREREQUISITE for: ${notes}`);
            assert.deepEqual(pass.parsed_rules[0].course_candidates, ["微積分"]);
            assert.equal(pass.parsed_rules[0].is_satisfied, true);
            assert.equal(pass.risk_level, "NONE");

            const fail = PrerequisiteParser.auditCourse(makeCourse({ notes }), ["線性代數"], undefined);
            assert.equal(fail.parsed_rules[0].is_satisfied, false);
            assert.equal(fail.risk_level, "HIGH");
        }
    });
});

describe("PrerequisiteParser: negation, department lists, grade/division rules, and non-inversion", () => {
    it("does not invert 不開放資工系選修(限30人) or 資工系開課，不開放資工系學生選修", () => {
        for (const notes of [
            "不開放資工系選修(限30人)",
            "資工系開課，不開放資工系學生選修",
            "不開放給資工系學生選修"
        ]) {
            const cs = PrerequisiteParser.auditCourse(makeCourse({ notes }), [], { department: "資訊工程系" });
            assert.equal(cs.risk_level, "HIGH", `Expected HIGH for CS on: ${notes}`);
            assert.equal(cs.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION")?.is_satisfied, false);

            const me = PrerequisiteParser.auditCourse(makeCourse({ notes }), [], { department: "機械工程系" });
            assert.equal(me.risk_level, "NONE", `Expected NONE for ME on: ${notes}`);
            assert.equal(me.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION")?.is_satisfied, true);
        }
    });

    it("handles 禁止本系選修, 本系生不得選修, 非本系生不得選修, 外系生不得選修, 外系/交換生勿選, and 僅開放給/不開放給非", () => {
        for (const notes of ["禁止本系選修", "本系生不得選修"]) {
            const own = PrerequisiteParser.auditCourse(
                makeCourse({ class: [{ name: "資工三" }], notes }),
                [],
                { department: "資訊工程系" }
            );
            assert.equal(own.risk_level, "HIGH", `Expected HIGH for own dept on: ${notes}`);
            assert.equal(own.parsed_rules[0].is_satisfied, false);

            const outsider = PrerequisiteParser.auditCourse(
                makeCourse({ class: [{ name: "資工三" }], notes }),
                [],
                { department: "機械工程系" }
            );
            assert.equal(outsider.risk_level, "NONE", `Expected NONE for outsider on: ${notes}`);
            assert.equal(outsider.parsed_rules[0].is_satisfied, true);
        }

        for (const notes of ["非本系生不得選修", "外系生不得選修", "外系/交換生勿選"]) {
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
                { department: "機械工程系" }
            );
            assert.equal(outsider.risk_level, "HIGH", `Expected HIGH for outsider on: ${notes}`);
            assert.equal(outsider.parsed_rules[0].is_satisfied, false);
        }

        for (const notes of ["僅開放給資工系學生選修", "不開放給非資工系學生選修"]) {
            const cs = PrerequisiteParser.auditCourse(makeCourse({ notes }), [], { department: "資訊工程系" });
            assert.equal(cs.risk_level, "NONE", `Expected NONE for CS on: ${notes}`);
            const me = PrerequisiteParser.auditCourse(makeCourse({ notes }), [], { department: "機械工程系" });
            assert.equal(me.risk_level, "HIGH", `Expected HIGH for ME on: ${notes}`);
        }

        // 不限資工系選修 / 不限大學部選修 must NOT invert into 限資工系 / 限大學部
        for (const notes of ["不限資工系選修", "不限大學部選修"]) {
            const res = PrerequisiteParser.auditCourse(makeCourse({ notes }), [], {
                department: "機械工程系",
                grade: "碩一"
            });
            assert.equal(res.parsed_rules.length, 0, `Expected 0 rules for unrestricted note: ${notes}`);
            assert.equal(res.risk_level, "NONE");
        }
    });

    it("supports multi-department lists and preserves 與/及 inside NTUT official department names", () => {
        const multi = makeCourse({ notes: "限資工系、電機系選修" });
        assert.equal(PrerequisiteParser.auditCourse(multi, [], { department: "資訊工程系" }).risk_level, "NONE");
        assert.equal(PrerequisiteParser.auditCourse(multi, [], { department: "電機工程系" }).risk_level, "NONE");
        assert.equal(PrerequisiteParser.auditCourse(multi, [], { department: "機械工程系" }).risk_level, "HIGH");

        // Long NTUT department with 與 before grade restriction
        const ieGrade = makeCourse({ notes: "限工業工程與管理系大三以上選修" });
        const iePass = PrerequisiteParser.auditCourse(ieGrade, [], { department: "工管系", grade: "大三" });
        assert.equal(iePass.risk_level, "NONE");
        assert.equal(iePass.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION")?.target_restriction, "工業工程與管理系");
        assert.equal(iePass.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION")?.is_satisfied, true);
        assert.equal(iePass.parsed_rules.find((r) => r.type === "GRADE_RESTRICTION")?.is_satisfied, true);

        const ieLowGrade = PrerequisiteParser.auditCourse(ieGrade, [], { department: "工業工程與管理系", grade: "大二" });
        assert.equal(ieLowGrade.risk_level, "HIGH");
        assert.equal(ieLowGrade.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION")?.is_satisfied, true);
        assert.equal(ieLowGrade.parsed_rules.find((r) => r.type === "GRADE_RESTRICTION")?.is_satisfied, false);

        const ieWrongDept = PrerequisiteParser.auditCourse(ieGrade, [], { department: "資訊工程系", grade: "大四" });
        assert.equal(ieWrongDept.risk_level, "HIGH");
        assert.equal(ieWrongDept.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION")?.is_satisfied, false);

        // Two official departments containing 與 and 及
        const chemMat = makeCourse({ notes: "限化學工程與生物科技系、材料及資源工程系選修" });
        assert.equal(PrerequisiteParser.auditCourse(chemMat, [], { department: "化工系" }).risk_level, "NONE");
        assert.equal(PrerequisiteParser.auditCourse(chemMat, [], { department: "材資系" }).risk_level, "NONE");
        assert.equal(PrerequisiteParser.auditCourse(chemMat, [], { department: "資工系" }).risk_level, "HIGH");
    });

    it("supports leading 不開放/禁止/不得 for grade, division, and department, plus 限大二以下 and grade lists/ranges", () => {
        for (const notes of ["不開放大一選修", "禁止大一學生選修", "不得大一選修"]) {
            assert.equal(PrerequisiteParser.auditCourse(makeCourse({ notes }), [], { grade: "大一" }).risk_level, "HIGH", notes);
            assert.equal(PrerequisiteParser.auditCourse(makeCourse({ notes }), [], { grade: "大二" }).risk_level, "NONE", notes);
        }

        for (const notes of ["不開放進修部選修", "禁止進修部學生選修", "不得進修部選修"]) {
            assert.equal(PrerequisiteParser.auditCourse(makeCourse({ notes }), [], { division: "進修部" }).risk_level, "HIGH", notes);
            assert.equal(PrerequisiteParser.auditCourse(makeCourse({ notes }), [], { division: "日間部" }).risk_level, "NONE", notes);
        }

        for (const notes of ["不開放資工系選修", "禁止資工系學生選修", "不得資工系選修"]) {
            assert.equal(PrerequisiteParser.auditCourse(makeCourse({ notes }), [], { department: "資訊工程系" }).risk_level, "HIGH", notes);
            assert.equal(PrerequisiteParser.auditCourse(makeCourse({ notes }), [], { department: "電機工程系" }).risk_level, "NONE", notes);
        }

        // Long dept prefix before division
        const csDay = makeCourse({ notes: "限資工系日間部學生選修" });
        assert.equal(PrerequisiteParser.auditCourse(csDay, [], { department: "資訊工程系", division: "日間部" }).risk_level, "NONE");
        assert.equal(PrerequisiteParser.auditCourse(csDay, [], { department: "資訊工程系", division: "進修部" }).risk_level, "HIGH");

        // 限大二以下選修
        const maxSoph = makeCourse({ notes: "限大二以下選修" });
        assert.equal(PrerequisiteParser.auditCourse(maxSoph, [], { grade: "大一" }).risk_level, "NONE");
        assert.equal(PrerequisiteParser.auditCourse(maxSoph, [], { grade: "大二" }).risk_level, "NONE");
        assert.equal(PrerequisiteParser.auditCourse(maxSoph, [], { grade: "大三" }).risk_level, "HIGH");

        // Grade lists and ranges
        const listGrades = makeCourse({ notes: "限大三、大四選修" });
        assert.equal(PrerequisiteParser.auditCourse(listGrades, [], { grade: "大三" }).risk_level, "NONE");
        assert.equal(PrerequisiteParser.auditCourse(listGrades, [], { grade: "大四" }).risk_level, "NONE");
        assert.equal(PrerequisiteParser.auditCourse(listGrades, [], { grade: "大二" }).risk_level, "HIGH");

        const rangeGrades = makeCourse({ notes: "限大二至大四選修" });
        assert.equal(PrerequisiteParser.auditCourse(rangeGrades, [], { grade: "大三" }).risk_level, "NONE");
        assert.equal(PrerequisiteParser.auditCourse(rangeGrades, [], { grade: "大一" }).risk_level, "HIGH");
        assert.equal(PrerequisiteParser.auditCourse(rangeGrades, [], { grade: "碩一" }).risk_level, "HIGH");

        // Guard against 不得選修/不得抵免 falsely creating prohibition on trailing target
        const prereqNoDeptBan = PrerequisiteParser.auditCourse(
            makeCourse({ class: [{ name: "資工三" }], notes: "未修過微積分者不得選修本系課程" }),
            ["微積分"],
            { department: "資訊工程系" }
        );
        assert.equal(prereqNoDeptBan.parsed_rules.some((r) => r.type === "DEPARTMENT_RESTRICTION"), false);
        assert.equal(prereqNoDeptBan.risk_level, "NONE");

        const gradNoInvert = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "研究所學生不得抵免大學部學分" }),
            [],
            { grade: "大三" }
        );
        assert.equal(gradNoInvert.parsed_rules[0].type, "GRADE_RESTRICTION");
        assert.equal(gradNoInvert.parsed_rules[0].is_satisfied, true);
    });
});

describe("PrerequisiteParser: co-occurring restrictions and inline benign phrases", () => {
    it("extracts all co-occurring restrictions accurately without cross-contamination", () => {
        const selfAndPrereq = PrerequisiteParser.auditCourse(
            makeCourse({ class: [{ name: "資工三" }], notes: "限本系生選修，先修資料結構" }),
            ["資料結構"],
            { department: "機械工程系" }
        );
        assert.equal(selfAndPrereq.parsed_rules.find((r) => r.type === "HARD_PREREQUISITE")?.is_satisfied, true);
        assert.equal(selfAndPrereq.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION")?.is_satisfied, false);
        assert.equal(selfAndPrereq.risk_level, "HIGH");

        const prereqAndGrade = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修資料結構，限大三以上選修" }),
            ["資料結構"],
            { grade: "大三" }
        );
        assert.deepEqual(prereqAndGrade.parsed_rules.find((r) => r.type === "HARD_PREREQUISITE")?.course_candidates, ["資料結構"]);
        assert.equal(prereqAndGrade.parsed_rules.find((r) => r.type === "GRADE_RESTRICTION")?.is_satisfied, true);
        assert.equal(prereqAndGrade.risk_level, "NONE");

        const selfAndAuth = PrerequisiteParser.auditCourse(
            makeCourse({ class: [{ name: "資工三" }], notes: "限本系選修，需授權碼加簽" }),
            [],
            { department: "資訊工程系" }
        );
        assert.equal(selfAndAuth.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION")?.is_satisfied, true);
        assert.equal(selfAndAuth.parsed_rules.some((r) => r.type === "ENROLLMENT_RESTRICTION"), true);
        assert.equal(selfAndAuth.risk_level, "MEDIUM");

        const prereqAndAuth = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修資料結構，需授權碼加簽" }),
            ["資料結構"],
            undefined
        );
        const hardRule = prereqAndAuth.parsed_rules.find((r) => r.type === "HARD_PREREQUISITE");
        assert.deepEqual(hardRule?.course_candidates, ["資料結構"]);
        assert.equal(hardRule?.is_satisfied, true);
        assert.equal(prereqAndAuth.parsed_rules.some((r) => r.type === "ENROLLMENT_RESTRICTION"), true);
        assert.equal(prereqAndAuth.risk_level, "MEDIUM");

        const prereqAndGradeBan = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修資料結構，大一不得選修" }),
            ["資料結構"],
            { grade: "大二" }
        );
        assert.deepEqual(prereqAndGradeBan.parsed_rules.find((r) => r.type === "HARD_PREREQUISITE")?.course_candidates, ["資料結構"]);
        assert.equal(prereqAndGradeBan.parsed_rules.find((r) => r.type === "GRADE_RESTRICTION")?.is_satisfied, true);
        assert.equal(prereqAndGradeBan.risk_level, "NONE");
    });

    it("preserves 先修有限元素分析 and strips inline benign phrases without dropping real restrictions", () => {
        const fem = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修有限元素分析" }),
            ["有限元素分析"],
            undefined
        );
        assert.equal(fem.parsed_rules.length, 1);
        assert.equal(fem.parsed_rules[0].type, "HARD_PREREQUISITE");
        assert.deepEqual(fem.parsed_rules[0].course_candidates, ["有限元素分析"]);
        assert.equal(fem.parsed_rules[0].is_satisfied, true);
        assert.equal(fem.risk_level, "NONE");

        const femWithGradWord = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "先修有限元素分析(研究所)" }),
            [],
            undefined
        );
        assert.equal(femWithGradWord.parsed_rules.some((r) => r.type === "GRADE_RESTRICTION"), false);

        const capInline = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限資工系大三以上選修(人數上限40人)" }),
            [],
            { department: "資訊工程系", grade: "大三" }
        );
        assert.equal(capInline.parsed_rules.find((r) => r.type === "DEPARTMENT_RESTRICTION")?.is_satisfied, true);
        assert.equal(capInline.parsed_rules.find((r) => r.type === "GRADE_RESTRICTION")?.is_satisfied, true);
        assert.equal(capInline.risk_level, "NONE");

        const noGradeInline = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "限資工系選修(不限年級)" }),
            [],
            { department: "機械工程系" }
        );
        assert.equal(noGradeInline.parsed_rules.length, 1);
        assert.equal(noGradeInline.parsed_rules[0].type, "DEPARTMENT_RESTRICTION");
        assert.equal(noGradeInline.risk_level, "HIGH");

        const quotaSeats = PrerequisiteParser.auditCourse(
            makeCourse({ notes: "網路預選限25名(大學部)" }),
            [],
            undefined
        );
        assert.equal(quotaSeats.parsed_rules.length, 0);
        assert.equal(quotaSeats.risk_level, "NONE");
    });
});

describe("academicAuditTools: historical taken_courses lookup, validation, and deduplication", () => {
    it("resolves historical 7-char codes when taken_courses matches by course name in current semester", async () => {
        const currentCalc = makeCourse({ id: "360001", code: "1401001", name: { zh: "微積分(一)" }, _yearSem: "115/1" });
        const historicalCalc = makeCourse({ id: "310001", code: "1401005", name: { zh: "微積分(一)" }, _yearSem: "113/1" });
        const target = makeCourse({
            id: "360099",
            code: "1402001",
            name: { zh: "進階工程數學" },
            notes: "先修科目：1401005",
            _yearSem: "115/1"
        });

        await withStubbedService(
            {
                getSemesterCourses: async () => [currentCalc, target],
                getAllCourses: async () => [currentCalc, target, historicalCalc]
            },
            async () => {
                const prereqTool = getTool("check_prerequisites");
                const res = await prereqTool.handler({
                    year: "115",
                    sem: "1",
                    course_codes: ["360099"],
                    taken_courses: ["微積分(一)"]
                });
                assert.equal(res.courses[0].risk_level, "NONE");
                assert.equal(res.courses[0].parsed_rules[0].is_satisfied, true);
            }
        );
    });

    it("validates taken_courses and student_profile in check_prerequisites", async () => {
        const prereqTool = getTool("check_prerequisites");
        await assert.rejects(
            () => prereqTool.handler({ year: "115", sem: "1", course_codes: ["319712"], taken_courses: "微積分" }),
            { code: "INVALID_PARAMETER" }
        );
        await assert.rejects(
            () => prereqTool.handler({ year: "115", sem: "1", course_codes: ["319712"], student_profile: null }),
            { code: "INVALID_PARAMETER" }
        );
        await assert.rejects(
            () => prereqTool.handler({ year: "115", sem: "1", course_codes: ["319712"], student_profile: ["資工系"] }),
            { code: "INVALID_PARAMETER" }
        );
        await assert.rejects(
            () => prereqTool.handler({ year: "115", sem: "1", course_codes: ["319712"], student_profile: "資工系" }),
            { code: "INVALID_PARAMETER" }
        );
    });

    it("deduplicates multi-section warnings in check_prerequisites and case-insensitive results in check_course_restrictions", async () => {
        const secA = makeCourse({ id: "319712", code: "2B05003", name: { zh: "人工智慧" }, class: [{ name: "資工三" }] });
        const secB = makeCourse({ id: "319713", code: "2B05003", name: { zh: "人工智慧" }, class: [{ name: "資工四" }] });

        await withStubbedService(
            {
                getSemesterCourses: async () => [secA, secB],
                getAllCourses: async () => [secA, secB]
            },
            async () => {
                const prereqTool = getTool("check_prerequisites");
                const prereqRes = await prereqTool.handler({
                    year: "115",
                    sem: "1",
                    course_codes: ["2b05003", "2B05003", "319712"]
                });
                assert.equal(prereqRes.audited_count, 2);
                assert.equal(prereqRes.warnings.length, 1);

                const restrictTool = getTool("check_course_restrictions");
                const restrictRes = await restrictTool.handler({
                    year: "115",
                    sem: "1",
                    course_codes: ["2b05003", "2B05003", "nonexist", "NONEXIST"]
                });
                assert.equal(restrictRes.length, 3);
                assert.equal(restrictRes.filter((r) => r.status === "NOT_FOUND").length, 1);
                assert.deepEqual(
                    restrictRes.filter((r) => r.id).map((r) => r.id).sort(),
                    ["319712", "319713"]
                );
            }
        );
    });
});
