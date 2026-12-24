// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { writeSafeMarkdownExport } from "../dist/src/utils/exportPath.js";
import { RegulationService } from "../dist/src/services/regulationService.js";
import { GraduationAuditor } from "../dist/src/utils/graduationAuditor.js";

function withTempDir(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ntut-mcp-unit-"));
    try {
        return fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

describe("writeSafeMarkdownExport", () => {
    it("writes flat and nested .md files inside the export directory", () => {
        withTempDir((tmp) => {
            const exportDir = path.join(tmp, "exports");
            const flat = writeSafeMarkdownExport("appendix.md", "# Flat\n", { exportDir });
            assert.equal(fs.readFileSync(flat, "utf8"), "# Flat\n");
            assert.ok(path.resolve(flat).startsWith(fs.realpathSync(exportDir) + path.sep));

            const nested = writeSafeMarkdownExport("2026/study-plan.md", "# Nested\n", { exportDir });
            assert.equal(fs.readFileSync(nested, "utf8"), "# Nested\n");
            assert.ok(path.resolve(nested).startsWith(fs.realpathSync(exportDir) + path.sep));
        });
    });

    it("rejects path traversal, sibling prefix, and outside absolute paths", () => {
        withTempDir((tmp) => {
            const exportDir = path.join(tmp, "exports");
            fs.mkdirSync(exportDir, { recursive: true });

            assert.throws(
                () => writeSafeMarkdownExport("../escape.md", "nope", { exportDir }),
                { name: "McpError", code: "INVALID_PARAMETER" }
            );
            assert.throws(
                () => writeSafeMarkdownExport("../exports_evil/a.md", "nope", { exportDir }),
                { name: "McpError", code: "INVALID_PARAMETER" }
            );
            assert.throws(
                () => writeSafeMarkdownExport(path.join(tmp, "outside.md"), "nope", { exportDir }),
                { name: "McpError", code: "INVALID_PARAMETER" }
            );
        });
    });

    it("rejects non-.md extensions, bare .md, null bytes, and drive-relative paths", () => {
        withTempDir((tmp) => {
            const exportDir = path.join(tmp, "exports");
            for (const bad of ["a.txt", "a.js", "a.md.txt", ".md", "bad\0name.md", "C:evil.md", ""]) {
                assert.throws(
                    () => writeSafeMarkdownExport(bad, "nope", { exportDir }),
                    { name: "McpError", code: "INVALID_PARAMETER" },
                    `Expected rejection for ${JSON.stringify(bad)}`
                );
            }
        });
    });

    it("refuses to overwrite an existing file", () => {
        withTempDir((tmp) => {
            const exportDir = path.join(tmp, "exports");
            const file = writeSafeMarkdownExport("report.md", "original", { exportDir });
            assert.throws(
                () => writeSafeMarkdownExport("report.md", "overwritten", { exportDir }),
                { name: "McpError", code: "INVALID_PARAMETER" }
            );
            assert.equal(fs.readFileSync(file, "utf8"), "original");
        });
    });
});

describe("RegulationService.parseRegulationsHtml", () => {
    it("parses category headers inside <th> rowspan cells including fullwidth letters", () => {
        const html = `
        <table>
            <tr>
                <th class="cat-cell" rowspan="2" scope="rowgroup">（A）學則與章程</th>
                <td class="cell-center">A1</td>
                <td class="cell-left">國立臺北科技大學學則</td>
                <td class="cell-left">115.08.05</td>
                <td class="cell-center">教務處</td>
                <td><a href="/var/file/8/1008/img/2966/A1.pdf">zh</a></td>
                <td><a href="/var/file/8/1008/img/2981/A1en.pdf">en</a></td>
            </tr>
            <tr>
                <td class="cell-center">A2</td>
                <td class="cell-left">國立臺北科技大學教務會議議事規則</td>
                <td class="cell-left">111.06.17</td>
                <td class="cell-center">教務處</td>
                <td><a href="../var/file/8/1008/img/2966/A2.pdf">zh</a></td>
                <td></td>
            </tr>
            <tr>
                <th class="cat-cell" rowspan="1" scope="rowgroup">（Ｂ）招生專區</th>
                <td class="cell-center">B1</td>
                <td class="cell-left">國立臺北科技大學招生委員會設置要點</td>
                <td class="cell-left">114.05.28</td>
                <td class="cell-center">綜合企劃組</td>
                <td><a href="/var/file/8/1008/img/B1.pdf">zh</a></td>
                <td><a href="/var/file/8/1008/img/2981/B1en.pdf">en</a></td>
            </tr>
        </table>`;

        const svc = new RegulationService();
        const regs = svc.parseRegulationsHtml(html);

        assert.equal(regs.length, 3);
        assert.deepEqual(
            {
                id: regs[0].id,
                category: regs[0].category,
                category_code: regs[0].category_code,
                name: regs[0].name,
                updated_at: regs[0].updated_at,
                unit: regs[0].unit,
                url_zh: regs[0].url_zh,
                url_en: regs[0].url_en
            },
            {
                id: "A1",
                category: "（A）學則與章程",
                category_code: "A",
                name: "國立臺北科技大學學則",
                updated_at: "115.08.05",
                unit: "教務處",
                url_zh: "https://oaa.ntut.edu.tw/var/file/8/1008/img/2966/A1.pdf",
                url_en: "https://oaa.ntut.edu.tw/var/file/8/1008/img/2981/A1en.pdf"
            }
        );
        assert.equal(regs[1].category_code, "A");
        assert.equal(regs[1].url_zh, "https://oaa.ntut.edu.tw/var/file/8/1008/img/2966/A2.pdf");
        assert.equal(regs[1].url_en, null);
        assert.equal(regs[2].category_code, "B");
        assert.equal(regs[2].category, "（Ｂ）招生專區");
    });
});

describe("GraduationAuditor.audit", () => {
    const makeCourse = (code, name, credit) => ({
        id: code,
        code,
        name: { zh: name, en: name },
        credit: String(credit),
        hours: String(credit),
        courseType: "選修",
        teacher: [],
        class: [],
        time: {},
        classroom: []
    });

    it("deduplicates retakes, overflows excess credits to free electives, and enforces max_credits caps", () => {
        const catalog = [
            makeCourse("C1", "微積分", 3),
            makeCourse("C2", "線性代數", 3),
            makeCourse("C3", "微積分", 3),
            makeCourse("E1", "通識一", 2),
            makeCourse("E2", "通識二", 2)
        ];

        const report = GraduationAuditor.audit(
            {
                total_credits: 9,
                allow_elective_overflow: true,
                categories: [
                    { id: "math", name: "數學基礎", min_credits: 3, codes: ["C1", "C2"], overflow_to: "free" },
                    { id: "gen", name: "通識", min_credits: 2, max_credits: 3, codes: ["E1", "E2"] },
                    { id: "free", name: "自由選修", min_credits: 3, allow_any_course: true }
                ]
            },
            ["C1", "C1", "C3", "C2", "E1", "E2"],
            catalog
        );

        assert.equal(report.duplicated_courses_excluded.length, 2);
        const math = report.categories.find((c) => c.category_id === "math");
        const gen = report.categories.find((c) => c.category_id === "gen");
        const free = report.categories.find((c) => c.category_id === "free");

        assert.equal(math.achieved_credits, 3);
        assert.equal(math.overflow_credits_out, 0);
        assert.equal(gen.achieved_credits, 2);
        assert.equal(gen.overflow_credits_out, 1);
        assert.equal(free.overflow_credits_in, 1);
        assert.equal(free.achieved_credits, 4);
        assert.equal(report.capped_courses.length, 1);
        assert.equal(report.capped_courses[0].credit, 1);
        assert.equal(report.total_credits_achieved, 9);
        assert.equal(report.is_graduating_eligible, true);
    });
});
