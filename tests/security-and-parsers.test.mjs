// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import axios from "axios";

import { getExportDirectory, writeSafeMarkdownExport } from "../dist/src/utils/exportPath.js";
import { ApiClient } from "../dist/src/services/apiClient.js";
import { CourseService } from "../dist/src/services/courseService.js";
import { RegulationService } from "../dist/src/services/regulationService.js";
import { createCacheTools } from "../dist/src/tools/cacheTools.js";
import { ToolRegistry } from "../dist/src/tools/registry.js";
import {
    attachResponseNotice,
    createErrorResponse,
    createSuccessResponse,
    DATA_SOURCE_NOTICE
} from "../dist/src/utils/response.js";
import { UpstreamNetworkError, ValidationError } from "../dist/src/types/errors.js";
import { GraduationAuditor } from "../dist/src/utils/graduationAuditor.js";
import { validateLockfileLicenses } from "../scripts/check-licenses.mjs";

function withTempDir(fn) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ntut-mcp-unit-"));
    try {
        return fn(dir);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function withMockedAxiosGet(mockFn, fn) {
    const origGet = axios.get;
    axios.get = mockFn;
    try {
        return await fn();
    } finally {
        axios.get = origGet;
    }
}

function buildValidRegulationsHtml(count = 55) {
    const rows = [`<tr><th colspan="6">（A）學則與章程</th></tr>`];
    for (let i = 1; i <= count; i++) {
        rows.push(
            `<tr><td>A${i}</td><td>法規第${i}號</td><td>115.01.01</td><td>教務處</td><td><a href="/a${i}.pdf">zh</a></td><td></td></tr>`
        );
    }
    return `<table>${rows.join("")}</table>`;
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

    it("rejects Windows NTFS ADS streams, control characters, and reserved device names", () => {
        withTempDir((tmp) => {
            const exportDir = path.join(tmp, "exports");
            fs.mkdirSync(exportDir, { recursive: true });
            const existingTxt = path.join(exportDir, "existing.txt");
            fs.writeFileSync(existingTxt, "original", "utf8");

            for (const bad of [
                `${existingTxt}:hidden.md`,
                path.join(exportDir, ":hidden.md"),
                "sub/file:stream.md",
                "report\n.md",
                "report.md\n",
                "report\x7f.md",
                "CON.md",
                "CON .md",
                "nul  .md",
                "COM1.md",
                "COM1 .md",
                "COM0.md",
                "LPT0.md",
                "COM\u00b9.md",
                "CONIN$.md",
                "CONOUT$.md",
                "CONIN$ .md",
                "CONIN$/report.md",
                "CLOCK$.md",
                "sub/ CON.md",
                "AUX/report.md",
                "sub /report.md",
                "sub./report.md",
                "report.md."
            ]) {
                assert.throws(
                    () => writeSafeMarkdownExport(bad, "nope", { exportDir }),
                    { name: "McpError", code: "INVALID_PARAMETER" },
                    `Expected rejection for ${JSON.stringify(bad)}`
                );
            }
        });
    });

    it("rejects non-string content without leaving empty files, non-directory parent collisions, and symlinks/junctions", () => {
        withTempDir((tmp) => {
            const exportDir = path.join(tmp, "exports");
            fs.mkdirSync(exportDir, { recursive: true });

            // Non-string content must be rejected before creating a 0-byte file
            assert.throws(
                () => writeSafeMarkdownExport("should-not-exist.md", undefined, { exportDir }),
                { name: "McpError", code: "INVALID_PARAMETER" }
            );
            assert.equal(fs.existsSync(path.join(exportDir, "should-not-exist.md")), false);

            // Non-directory parent segment collision
            const fileAsParent = path.join(exportDir, "not-a-dir");
            fs.writeFileSync(fileAsParent, "plain file", "utf8");
            assert.throws(
                () => writeSafeMarkdownExport("not-a-dir/child.md", "# Child", { exportDir }),
                { name: "McpError", code: "INVALID_PARAMETER" }
            );

            // Parent directory junction / symlink escape
            const outsideDir = path.join(tmp, "outside");
            fs.mkdirSync(outsideDir, { recursive: true });
            const dirLink = path.join(exportDir, "linked-dir");
            let dirLinkCreated = false;
            try {
                fs.symlinkSync(outsideDir, dirLink, process.platform === "win32" ? "junction" : "dir");
                dirLinkCreated = true;
            } catch {}
            if (dirLinkCreated) {
                assert.throws(
                    () => writeSafeMarkdownExport("linked-dir/escape.md", "nope", { exportDir }),
                    { name: "McpError", code: "INVALID_PARAMETER" }
                );
                assert.equal(fs.existsSync(path.join(outsideDir, "escape.md")), false);
            }

            // Dangling parent junction / symlink
            const missingOutsideDir = path.join(tmp, "missing-outside-dir");
            const danglingDirLink = path.join(exportDir, "dangling-dir");
            let danglingDirCreated = false;
            try {
                fs.symlinkSync(
                    missingOutsideDir,
                    danglingDirLink,
                    process.platform === "win32" ? "junction" : "dir"
                );
                danglingDirCreated = true;
            } catch {}
            if (danglingDirCreated) {
                assert.throws(
                    () => writeSafeMarkdownExport("dangling-dir/escape.md", "nope", { exportDir }),
                    { name: "McpError", code: "INVALID_PARAMETER" }
                );
                assert.equal(fs.existsSync(missingOutsideDir), false);
            }

            // Dangling target file symlink (when OS privileges allow creating file symlinks)
            const danglingTarget = path.join(exportDir, "dangling.md");
            const outsideFile = path.join(outsideDir, "dangling-target.md");
            let fileLinkCreated = false;
            try {
                fs.symlinkSync(outsideFile, danglingTarget, "file");
                fileLinkCreated = true;
            } catch {}
            if (fileLinkCreated) {
                assert.throws(
                    () => writeSafeMarkdownExport("dangling.md", "nope", { exportDir }),
                    { name: "McpError", code: "INVALID_PARAMETER" }
                );
                assert.equal(fs.existsSync(outsideFile), false);
            }

            // getExportDirectory trims whitespace override and falls back cleanly
            assert.equal(getExportDirectory("   "), path.resolve(process.cwd(), "exports"));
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

    it("handles colspan category headers, decodes HTML entities, resolves relative URLs, and blocks non-http(s) links", () => {
        const html = `
        <table>
            <tr><th colspan="6">（A）學則與章程</th></tr>
            <tr>
                <td>A1</td>
                <td>學則 &amp; 辦法</td>
                <td>115.01.01</td>
                <td>教務處</td>
                <td><a href="javascript:alert(1)">zh</a></td>
                <td><a HREF="//cdn.example.org/a1.pdf">en</a></td>
            </tr>
            <tr>
                <td>A2</td>
                <td>辦法二</td>
                <td>115.01.02</td>
                <td>課務組</td>
                <td><a href="../../var/a2.pdf?a=1&amp;b=2">zh</a></td>
                <td><a href="data:text/html,hi">en</a></td>
            </tr>
        </table>`;

        const svc = new RegulationService();
        const regs = svc.parseRegulationsHtml(html);

        assert.equal(regs.length, 2);
        assert.equal(regs[0].category, "（A）學則與章程");
        assert.equal(regs[0].category_code, "A");
        assert.equal(regs[0].name, "學則 & 辦法");
        assert.equal(regs[0].url_zh, null);
        assert.equal(regs[0].url_en, "https://cdn.example.org/a1.pdf");
        assert.equal(regs[1].category_code, "A");
        assert.equal(regs[1].url_zh, "https://oaa.ntut.edu.tw/var/a2.pdf?a=1&b=2");
        assert.equal(regs[1].url_en, null);
    });

    it("detects idIndex before category, avoids data-href/title spoofing, and never double-decodes HTML entities", () => {
        const html = `
        <table>
            <tr><th colspan="6">（A）學則與章程</th></tr>
            <tr>
                <th>（Z）標題列不應污染分類</th>
                <th>編號</th>
                <th>法規名稱</th>
                <th>修正日期</th>
                <th>承辦單位</th>
                <th>連結</th>
            </tr>
            <tr>
                <td>A1</td>
                <td>（B）特殊條文 &amp;lt;測試&amp;gt; &#38;amp; &#x4e2d;&#25991; &#99999999; &#xD800;</td>
                <td>115.02.01</td>
                <td>教務處</td>
                <td><a data-href="https://evil.example/a.pdf" title="href='https://evil2.example/b.pdf'" href="/good/O'Brien.pdf?x=1&amp;y=2">zh</a></td>
                <td><a href="javascript:void(0)">bad</a><a href='/good/en.pdf'>en</a></td>
            </tr>
            <tr>
                <td>A2</td>
                <td>後續條文</td>
                <td>115.02.02</td>
                <td>教務處</td>
                <td><a href=/good/unquoted.pdf>zh</a></td>
                <td></td>
            </tr>
        </table>`;

        const svc = new RegulationService();
        const regs = svc.parseRegulationsHtml(html);

        assert.equal(regs.length, 2);
        // Header row (>= 5 cells without ID) and regulation name starting with （B） must NOT overwrite category A
        assert.equal(regs[0].category_code, "A");
        assert.equal(regs[1].category_code, "A");
        // Single-pass HTML entity decoding: &amp;lt; -> &lt; (not <), &#38;amp; -> &amp; (not &), valid unicode decoded, invalid/surrogate dropped
        assert.equal(regs[0].name, "（B）特殊條文 &lt;測試&gt; &amp; 中文");
        // Strict <a href> extraction: ignores data-href and title, preserves apostrophe in double-quoted href, skips javascript: to next anchor
        assert.equal(regs[0].url_zh, "https://oaa.ntut.edu.tw/good/O'Brien.pdf?x=1&y=2");
        assert.equal(regs[0].url_en, "https://oaa.ntut.edu.tw/good/en.pdf");
        assert.equal(regs[1].url_zh, "https://oaa.ntut.edu.tw/good/unquoted.pdf");
    });
});

describe("RegulationService caching, backoff, stale_live, and fetchGeneration race guards", () => {
    it("uses 5-minute failure backoff on cold-start fallback instead of 60-minute TTL", async () => {
        const svc = new RegulationService();
        let calls = 0;
        const origNow = Date.now;
        let fakeNow = 1_700_000_000_000;
        Date.now = () => fakeNow;

        try {
            await withMockedAxiosGet(
                async () => {
                    calls++;
                    if (calls === 1) throw new Error("offline cold start");
                    return { data: buildValidRegulationsHtml(52) };
                },
                async () => {
                    const first = await svc.getRegulations();
                    assert.ok(first.length > 0);
                    assert.equal(calls, 1);
                    assert.equal(svc.getFreshnessReport().last_fetch_source, "fallback");
                    assert.equal(svc.getFreshnessReport().last_updated, null);

                    // Within 5-min backoff (2 minutes later): must NOT hammer upstream
                    fakeNow += 2 * 60 * 1000;
                    await svc.getRegulations();
                    assert.equal(calls, 1);

                    // After 5-min backoff (6 minutes after failure, well under 60-min TTL): must retry live
                    fakeNow += 4 * 60 * 1000;
                    const recovered = await svc.getRegulations();
                    assert.equal(calls, 2);
                    assert.equal(recovered.length, 52);
                    assert.equal(svc.getFreshnessReport().last_fetch_source, "live");
                    assert.equal(svc.getFreshnessReport().last_error, null);
                }
            );
        } finally {
            Date.now = origNow;
        }
    });

    it("transitions warm live cache to stale_live on failed refresh and guards against fetchGeneration races", async () => {
        const svc = new RegulationService();

        // 1. Populate live cache first
        await withMockedAxiosGet(
            async () => ({ data: buildValidRegulationsHtml(55) }),
            async () => {
                const live = await svc.getRegulations(true);
                assert.equal(live.length, 55);
                assert.equal(svc.getFreshnessReport().last_fetch_source, "live");
            }
        );

        // 2. Subsequent failed forceRefresh must preserve live cache and mark source as stale_live
        await withMockedAxiosGet(
            async () => ({ data: "<html><body>too short</body></html>" }),
            async () => {
                const stale = await svc.getRegulations(true);
                assert.equal(stale.length, 55);
                const report = svc.getFreshnessReport();
                assert.equal(report.last_fetch_source, "stale_live");
                assert.match(report.last_error || "", /低於預期門檻 50 條/);
            }
        );

        // 3. fetchGeneration race: slow failing fetch must NOT clobber a newer successful forceRefresh
        const raceSvc = new RegulationService();
        let rejectSlow;
        let callNum = 0;
        await withMockedAxiosGet(
            async () => {
                callNum++;
                if (callNum === 1) {
                    return await new Promise((_, reject) => {
                        rejectSlow = reject;
                    });
                }
                return { data: buildValidRegulationsHtml(60) };
            },
            async () => {
                const slowPromise = raceSvc.getRegulations(false);
                const fastForce = await raceSvc.getRegulations(true);
                assert.equal(fastForce.length, 60);
                assert.equal(raceSvc.getFreshnessReport().last_fetch_source, "live");

                // Now finish the stale slow request with an error
                rejectSlow(new Error("late failure"));
                const slowResult = await slowPromise;
                assert.equal(slowResult.length, 60);
                assert.equal(raceSvc.getFreshnessReport().last_fetch_source, "live");
                assert.equal(raceSvc.getFreshnessReport().last_error, null);
            }
        );
    });
});

describe("ApiClient security, non-JSON rejection, generation guards, and staged backgroundUpdate", () => {
    it("rejects non-JSON HTTP 200 payloads, respects cacheGeneration on clearCache, and returns defensive semester copies", async () => {
        const client = new ApiClient({ autoStart: false });
        try {
            // Non-JSON 200 payload rejected as UpstreamNetworkError
            await withMockedAxiosGet(
                async () => ({ data: "<html>Maintenance Page</html>" }),
                async () => {
                    await assert.rejects(
                        () => client.fetchJson("/main.json", { maxRetries: 0 }),
                        { name: "McpError", code: "UPSTREAM_NETWORK_ERROR" }
                    );
                    assert.equal(client.getCached("/main.json"), null);
                }
            );

            // cacheGeneration guard: clearCache while fetchJson is in flight prevents stale cache write
            let resolveSlow;
            await withMockedAxiosGet(
                async () =>
                    await new Promise((resolve) => {
                        resolveSlow = resolve;
                    }),
                async () => {
                    const p = client.fetchJson("/115/1/main.json", { maxRetries: 0 });
                    client.clearCache();
                    resolveSlow({ data: [{ id: "STALE" }] });
                    await p;
                    assert.equal(client.getCached("/115/1/main.json"), null);
                }
            );

            // getAvailableSemesters returns a defensive copy
            await withMockedAxiosGet(
                async () => ({ data: { "115": ["1", "2"], "114": ["2"] } }),
                async () => {
                    const sems = await client.getAvailableSemesters();
                    assert.deepEqual(sems, ["115/2", "115/1", "114/2"]);
                    sems.push("999/9");
                    const semsAgain = await client.getAvailableSemesters();
                    assert.deepEqual(semsAgain, ["115/2", "115/1", "114/2"]);
                }
            );
        } finally {
            client.destroy();
        }
    });

    it("detects backgroundUpdate failures (empty/array main.json or 0 fetched semesters) and preserves warm cache on failed replaceCache", async () => {
        const client = new ApiClient({ autoStart: false });
        try {
            // Seed warm cache with 114/2 and 115/1
            await withMockedAxiosGet(
                async (url) => {
                    if (url.endsWith("/115/1/main.json")) {
                        return { data: [{ id: "100001", code: "A001" }] };
                    }
                    if (url.endsWith("/114/2/main.json")) {
                        return { data: [{ id: "099001", code: "OLD1" }] };
                    }
                    if (url.endsWith("/main.json")) {
                        return { data: { "115": ["1"], "114": ["2"] } };
                    }
                    throw Object.assign(new Error("404"), { isAxiosError: true, response: { status: 404 } });
                },
                async () => {
                    assert.equal(await client.backgroundUpdate(), true);
                    const oldData = await client.fetchJson("/114/2/main.json", { maxRetries: 0 });
                    assert.equal(oldData[0].id, "099001");
                    assert.ok(client.getCached("/115/1/main.json"));
                    assert.ok(client.getCached("/114/2/main.json"));
                }
            );

            // Reject array main.json & empty {} main.json while keeping warm cache intact
            for (const badMain of [[], {}]) {
                await withMockedAxiosGet(
                    async () => ({ data: badMain }),
                    async () => {
                        const ok = await client.backgroundUpdate({ replaceCache: true });
                        assert.equal(ok, false);
                        assert.ok(client.getCached("/115/1/main.json"));
                        assert.ok(client.getCached("/114/2/main.json"));
                    }
                );
            }

            // Reject when main.json lists latest semesters but all latest semester main.json fail (staged write prevents corruption)
            await withMockedAxiosGet(
                async (url) => {
                    if (url.endsWith("/main.json") && !url.includes("/116/")) {
                        return { data: { "116": ["1"] } };
                    }
                    throw new Error("upstream 503");
                },
                async () => {
                    const ok = await client.backgroundUpdate({ replaceCache: true });
                    assert.equal(ok, false);
                    assert.equal(client.getDataFreshnessReport().last_background_sync.success, false);
                    // Previous warm cache must remain completely untouched
                    assert.deepEqual(client.getCached("/115/1/main.json"), [{ id: "100001", code: "A001" }]);
                    assert.deepEqual(client.getCached("/114/2/main.json"), [{ id: "099001", code: "OLD1" }]);
                    assert.deepEqual(client.getDataFreshnessReport().available_semesters, ["115/1", "114/2"]);
                }
            );

            // Successful replaceCache atomically replaces old cached keys with fresh latest data
            await withMockedAxiosGet(
                async (url) => {
                    if (url.endsWith("/main.json") && !url.includes("/116/")) {
                        return { data: { "116": ["1"] } };
                    }
                    if (url.endsWith("/116/1/main.json")) {
                        return { data: [{ id: "200001", code: "NEW1" }] };
                    }
                    throw new Error("404");
                },
                async () => {
                    const ok = await client.backgroundUpdate({ replaceCache: true });
                    assert.equal(ok, true);
                    assert.deepEqual(client.getCached("/116/1/main.json"), [{ id: "200001", code: "NEW1" }]);
                    assert.equal(client.getCached("/114/2/main.json"), null);
                }
            );
        } finally {
            client.destroy();
        }
    });
});

describe("CourseService generation guards, partial failures, and input validation", () => {
    it("prevents stale allCoursesCache write across clearAllCoursesCache and rejects partial network failures", async () => {
        let resolveSem;
        const mockClient = {
            fetchJson: async (p) => {
                if (p === "/main.json") return { "115": ["1"] };
                if (p === "/115/1/main.json") {
                    return await new Promise((resolve) => {
                        resolveSem = resolve;
                    });
                }
                return null;
            },
            getAvailableSemesters: async () => ["115/1"]
        };
        const svc = new CourseService(mockClient);
        const firstLoad = svc.getAllCourses();
        // Wait a tick for /main.json to resolve and reach /115/1/main.json
        await new Promise((r) => setTimeout(r, 10));
        svc.clearAllCoursesCache();
        resolveSem([{ id: "300001", code: "STALE" }]);
        await firstLoad;

        // Next call must NOT get the stale pre-clear result from cache
        let secondCalls = 0;
        mockClient.fetchJson = async (p) => {
            if (p === "/main.json") return { "115": ["1"] };
            if (p === "/115/1/main.json") {
                secondCalls++;
                return [{ id: "300002", code: "FRESH" }];
            }
            return null;
        };
        const fresh = await svc.getAllCourses();
        assert.equal(secondCalls, 1);
        assert.equal(fresh[0].id, "300002");

        // Partial upstream failure during getAllCourses must reject and not cache partial result
        svc.clearAllCoursesCache();
        mockClient.fetchJson = async (p) => {
            if (p === "/main.json") return { "115": ["2", "1"] };
            if (p === "/115/2/main.json") return [{ id: "300003", code: "OK" }];
            if (p === "/115/1/main.json") throw new UpstreamNetworkError("https://example.com/115/1/main.json");
            return null;
        };
        await assert.rejects(() => svc.getAllCourses(), { code: "UPSTREAM_NETWORK_ERROR" });

        // Rejects empty/whitespace programIdOrName instead of matching all programs
        mockClient.fetchJson = async (p) => {
            if (p === "/115/1/mprogram.json") return [{ id: "P1", name: "AI微學程", courses: ["300001"] }];
            if (p === "/115/1/department.json") return [{ id: "D1", name: "資工系", category: "電資學院", class: [] }];
            return null;
        };
        await assert.rejects(() => svc.getProgramCourses("115", "1", "   "), { code: "PROGRAM_NOT_FOUND" });

        // Whitespace-only keyword in getDepartments returns all departments; malformed year/sem rejected
        const allDepts = await svc.getDepartments("115", "1", "   ");
        assert.equal(allDepts.length, 1);
        await assert.rejects(() => svc.getSemesterCourses("../etc", "1"), { code: "INVALID_PARAMETER" });
    });
});

describe("cacheTools refresh_cache warm-cache preservation", () => {
    it("preserves warm ApiClient and CourseService caches when refresh fails and replaces them on success", async () => {
        const apiClient = new ApiClient({ autoStart: false });
        const courseService = new CourseService(apiClient);
        const regService = new RegulationService();
        const tools = createCacheTools(apiClient, courseService, regService);
        const refreshTool = tools.find((t) => t.name === "refresh_cache");
        const freshnessTool = tools.find((t) => t.name === "get_data_freshness");

        try {
            // 1. Warm up course & regulation caches
            await withMockedAxiosGet(
                async (url) => {
                    if (url.includes("oaa.ntut.edu.tw")) {
                        return { data: buildValidRegulationsHtml(52) };
                    }
                    if (url.endsWith("/115/1/main.json")) {
                        return { data: [{ id: "111001", code: "WARM1", name: { zh: "舊暖課" } }] };
                    }
                    if (url.endsWith("/main.json")) {
                        return { data: { "115": ["1"] } };
                    }
                    throw Object.assign(new Error("404"), { isAxiosError: true, response: { status: 404 } });
                },
                async () => {
                    const okRes = await refreshTool.handler({});
                    assert.equal(okRes.status, "SUCCESS");
                    assert.equal(okRes.course_refresh_success, true);
                    assert.equal(okRes.regulation_refresh_success, true);
                    assert.equal(okRes.course_cache_preserved, false);
                    const all = await courseService.getAllCourses();
                    assert.equal(all[0].id, "111001");
                }
            );

            // 2. Simulate total upstream outage during refresh_cache -> warm caches MUST remain intact
            await withMockedAxiosGet(
                async () => {
                    throw new Error("upstream unreachable");
                },
                async () => {
                    const failRes = await refreshTool.handler({});
                    assert.equal(failRes.status, "FAILED");
                    assert.equal(failRes.course_refresh_success, false);
                    assert.equal(failRes.course_cache_preserved, true);
                    assert.equal(failRes.regulation_source, "stale_live");

                    // Warm course cache is still available without hitting network
                    const cachedCourses = await courseService.getAllCourses();
                    assert.equal(cachedCourses[0].id, "111001");

                    const freshness = await freshnessTool.handler({});
                    assert.ok(freshness.courses.total_cached_keys > 0);
                    assert.equal(freshness.regulations.last_fetch_source, "stale_live");
                }
            );
        } finally {
            apiClient.destroy();
        }
    });
});

describe("ToolRegistry and response utilities", () => {
    it("rejects non-object tool arguments and handles undefined, notices, and sanitized INTERNAL_ERROR", async () => {
        const registry = new ToolRegistry();
        registry.register({
            name: "echo",
            description: "Echo tool",
            inputSchema: { type: "object", properties: {} },
            handler: async (args) => args
        });
        registry.register({
            name: "returns_undefined",
            description: "Undefined return",
            inputSchema: { type: "object", properties: {} },
            handler: async () => undefined
        });
        registry.register({
            name: "throws_secret",
            description: "Throws raw Error",
            inputSchema: { type: "object", properties: {} },
            handler: async () => {
                throw new Error("SENSITIVE_DB_PASSWORD_LEAK");
            }
        });

        // Non-object arguments rejected
        for (const badArgs of [null, [], "str", 42, true, new Date()]) {
            const resp = await registry.execute("echo", badArgs);
            assert.equal(resp.isError, true);
            const body = JSON.parse(resp.content[0].text);
            assert.equal(body.error_code, "INVALID_PARAMETER");
        }

        // undefined & Object.create(null) accepted
        const undefArgsResp = await registry.execute("echo", undefined);
        assert.equal(undefArgsResp.isError, undefined);
        assert.deepEqual(JSON.parse(undefArgsResp.content[0].text), {});

        const nullProto = Object.assign(Object.create(null), { k: 1 });
        const nullProtoResp = await registry.execute("echo", nullProto);
        assert.deepEqual(JSON.parse(nullProtoResp.content[0].text), { k: 1 });

        // Unknown tool
        const unknownResp = await registry.execute("does_not_exist", {});
        assert.equal(unknownResp.isError, true);
        assert.equal(JSON.parse(unknownResp.content[0].text).error_code, "TOOL_NOT_FOUND");

        // undefined handler return serializes safely to "null"
        const undefReturnResp = await registry.execute("returns_undefined", {});
        assert.equal(undefReturnResp.content[0].text, "null");

        // Unexpected Error is sanitized (no secret leakage)
        const origConsoleError = console.error;
        console.error = () => {};
        try {
            const errResp = await registry.execute("throws_secret", {});
            assert.equal(errResp.isError, true);
            assert.equal(errResp.content[0].text.includes("SENSITIVE_DB_PASSWORD_LEAK"), false);
            assert.equal(JSON.parse(errResp.content[0].text).error_code, "INTERNAL_ERROR");
        } finally {
            console.error = origConsoleError;
        }

        // createSuccessResponse & attachResponseNotice & createErrorResponse(McpError)
        const noticed = createSuccessResponse(attachResponseNotice({ ok: true }, "Custom notice"));
        assert.deepEqual(JSON.parse(noticed.content[0].text), { ok: true });
        assert.ok(noticed.content[1].text.includes("Custom notice"));
        assert.ok(noticed.content[1].text.includes(DATA_SOURCE_NOTICE));

        assert.equal(createSuccessResponse(undefined).content[0].text, "null");
        assert.equal(createSuccessResponse("plain text").content[0].text, "plain text");

        const valErrResp = createErrorResponse(new ValidationError("year", "bad year"));
        assert.equal(valErrResp.isError, true);
        assert.equal(JSON.parse(valErrResp.content[0].text).error_code, "INVALID_PARAMETER");
    });
});

describe("scripts/check-licenses.mjs", () => {
    it("fails on empty/missing packages, missing licenses, and disallowed licenses, and passes on allowed licenses", () => {
        assert.equal(validateLockfileLicenses({ packages: {} }).ok, false);
        assert.equal(validateLockfileLicenses({ packages: { "": { name: "root" } } }).ok, false);
        assert.equal(validateLockfileLicenses({}).ok, false);
        assert.equal(
            validateLockfileLicenses({ packages: { "node_modules/a": {} } }).ok,
            false
        );
        assert.equal(
            validateLockfileLicenses({ packages: { "node_modules/a": { license: "GPL-3.0" } } }).ok,
            false
        );
        const good = validateLockfileLicenses({
            packages: {
                "": { name: "root" },
                "node_modules/a": { license: "MIT" },
                "node_modules/b": { license: "Apache-2.0" }
            }
        });
        assert.equal(good.ok, true);
        assert.equal(good.packageCount, 2);

        // CLI subprocess check against an empty temporary lockfile
        withTempDir((tmp) => {
            const emptyLock = path.join(tmp, "empty-lock.json");
            fs.writeFileSync(emptyLock, JSON.stringify({ packages: { "": { name: "root" } } }), "utf8");
            const scriptPath = path.resolve(process.cwd(), "scripts", "check-licenses.mjs");
            assert.throws(() => {
                execFileSync(process.execPath, [scriptPath, emptyLock], { stdio: "pipe" });
            });
        });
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
