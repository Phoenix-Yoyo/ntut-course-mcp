// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Phoenix-Yoyo

import axios from "axios";
import { AcademicRegulation, RegulationCategorySummary } from "../types/index.js";
import { RegulationNotFoundError } from "../types/errors.js";
import { FALLBACK_REGULATIONS } from "../data/regulationsFallback.js";
import { toCleanString } from "../utils/courseHelpers.js";

export const REGULATIONS_URL = "https://oaa.ntut.edu.tw/p/412-1008-12780.php?Lang=zh-tw";

export class RegulationService {
    private cache: AcademicRegulation[] | null = null;
    private lastFetchTime = 0;
    private lastFailureTime = 0;
    private fetchGeneration = 0;
    private lastFetchSource: "live" | "stale_live" | "fallback" = "fallback";
    private lastError: string | null = null;
    private inFlightFetch: Promise<AcademicRegulation[]> | null = null;
    private readonly CACHE_TTL = 60 * 60 * 1000; // 1 hour
    private readonly FAILURE_BACKOFF_MS = 5 * 60 * 1000; // 5 minutes

    private decodeHtmlEntities(input: string): string {
        // Single-pass entity decoding guarantees sequences like &amp;lt; or &#38;amp; are never double-decoded.
        return input.replace(/&(?:nbsp|lt|gt|quot|apos|amp|#x[0-9a-f]+|#\d+);/gi, (entity) => {
            const lower = entity.toLowerCase();
            if (lower === "&nbsp;") return " ";
            if (lower === "&lt;") return "<";
            if (lower === "&gt;") return ">";
            if (lower === "&quot;") return "\"";
            if (lower === "&apos;") return "'";
            if (lower === "&amp;") return "&";
            const cp = lower.startsWith("&#x")
                ? parseInt(lower.slice(3, -1), 16)
                : parseInt(lower.slice(2, -1), 10);
            if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
                return "";
            }
            return String.fromCodePoint(cp);
        });
    }

    /**
     * Parse HTML table from NTUT Academic Affairs Regulations page
     */
    public parseRegulationsHtml(html: string): AcademicRegulation[] {
        if (typeof html !== "string" || !html) {
            return [];
        }
        const rows = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
        let currentCategory = "";
        const list: AcademicRegulation[] = [];

        const cleanCellText = (cellHtml: string): string =>
            this.decodeHtmlEntities(cellHtml.replace(/<[^>]+>/g, " "))
                .replace(/\s+/g, " ")
                .trim();

        const extractLink = (cellHtml: string): string | null => {
            for (const anchorMatch of cellHtml.matchAll(/<a\b((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi)) {
                const attrs = anchorMatch[1];
                for (const attrMatch of attrs.matchAll(
                    /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g
                )) {
                    if (attrMatch[1].toLowerCase() !== "href") continue;
                    const rawAttr = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? "";
                    const rawLink = this.decodeHtmlEntities(rawAttr).trim();
                    if (!rawLink) continue;
                    try {
                        const resolved = new URL(rawLink, REGULATIONS_URL);
                        if (resolved.protocol === "http:" || resolved.protocol === "https:") {
                            return resolved.toString();
                        }
                    } catch {
                        // Try next anchor in cell
                    }
                    break;
                }
            }
            return null;
        };

        for (const row of rows) {
            const tds = [...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => m[1]);
            if (tds.length === 0) continue;

            // Find regulation ID cell first (e.g. A1, B2, D10) so category detection never misreads regulation titles
            let idIndex = -1;
            let regId = "";
            if (tds.length >= 5) {
                for (let i = 0; i < tds.length; i++) {
                    const text = cleanCellText(tds[i]);
                    const m = text.match(/^([A-Za-z]\d+)$/);
                    if (m) {
                        regId = m[1].toUpperCase();
                        idIndex = i;
                        break;
                    }
                }
            }

            // Update category only from full-width header rows (tds.length < 5) or cells preceding the ID column
            const catScanEnd = idIndex >= 0 ? idIndex : tds.length < 5 ? tds.length : 0;
            for (let i = 0; i < catScanEnd; i++) {
                const text = cleanCellText(tds[i]);
                if (/^（[A-Za-z\uFF21-\uFF3A]）/.test(text)) {
                    currentCategory = text;
                    break;
                }
            }

            if (!regId || idIndex === -1) continue;

            const nameCell = tds[idIndex + 1] || "";
            const dateCell = tds[idIndex + 2] || "";
            const unitCell = tds[idIndex + 3] || "";
            const zhCell = tds[idIndex + 4] || "";
            const enCell = tds[idIndex + 5] || "";

            const name = cleanCellText(nameCell);
            const date = cleanCellText(dateCell);
            const unit = cleanCellText(unitCell);

            // Normalize category code (handle fullwidth characters like （Ｂ） -> B)
            const catCodeMatch = currentCategory.match(/^（([A-Za-z\uFF21-\uFF3A])）/);
            let categoryCode = "";
            if (catCodeMatch) {
                const charCode = catCodeMatch[1].charCodeAt(0);
                categoryCode =
                    charCode >= 0xff21 && charCode <= 0xff3a
                        ? String.fromCharCode(charCode - 0xfee0)
                        : catCodeMatch[1].toUpperCase();
            }

            list.push({
                id: regId,
                category: currentCategory,
                category_code: categoryCode,
                name,
                updated_at: date,
                unit,
                url_zh: extractLink(zhCell),
                url_en: extractLink(enCell),
                source_url: REGULATIONS_URL
            });
        }

        return list;
    }

    /**
     * Retrieve all regulations.
     * Tries live fetch from NTUT Academic Affairs Office with caching and failure backoff.
     * Automatically falls back to bundled static snapshot if offline or upstream is unreachable.
     */
    public async getRegulations(forceRefresh = false): Promise<AcademicRegulation[]> {
        const now = Date.now();
        if (
            !forceRefresh &&
            this.cache &&
            ((this.lastFetchTime > 0 && now - this.lastFetchTime < this.CACHE_TTL) ||
                (this.lastFailureTime > 0 && now - this.lastFailureTime < this.FAILURE_BACKOFF_MS))
        ) {
            return this.cache;
        }

        if (!forceRefresh && this.inFlightFetch) {
            return this.inFlightFetch;
        }

        if (forceRefresh) {
            this.fetchGeneration++;
        }
        const gen = this.fetchGeneration;

        const runFetch = (async () => {
            let fetchError: string | null = null;
            try {
                const res = await axios.get(REGULATIONS_URL, {
                    timeout: 10000,
                    responseType: "text",
                    headers: {
                        "User-Agent": "ntut-course-mcp/6.0.0 (https://github.com/Phoenix-Yoyo/ntut-course-mcp)",
                        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
                    }
                });

                if (typeof res.data !== "string") {
                    fetchError = "上游法規網頁回應格式異常（非 HTML 文字內容）。";
                } else {
                    const parsed = this.parseRegulationsHtml(res.data);
                    if (parsed.length >= 50) {
                        if (gen === this.fetchGeneration) {
                            this.cache = parsed;
                            this.lastFetchTime = Date.now();
                            this.lastFailureTime = 0;
                            this.lastFetchSource = "live";
                            this.lastError = null;
                        }
                        return parsed;
                    }
                    fetchError = `上游法規網頁解析筆數異常（僅解析出 ${parsed.length} 條，低於預期門檻 50 條），可能網頁格式已異動。`;
                }
            } catch (err: any) {
                fetchError = err.message || String(err);
            }

            if (gen === this.fetchGeneration) {
                this.lastError = fetchError;
                // Record failure time so subsequent calls back off for FAILURE_BACKOFF_MS instead of hammering upstream
                this.lastFailureTime = Date.now();

                // Graceful fallback to static snapshot or previously fetched live cache
                // Do NOT set lastFetchTime on fallback so cold-start fallback retries after FAILURE_BACKOFF_MS (5m), not CACHE_TTL (60m).
                if (!this.cache || this.cache.length === 0) {
                    this.cache = FALLBACK_REGULATIONS;
                    this.lastFetchSource = "fallback";
                } else if (this.lastFetchSource === "live") {
                    this.lastFetchSource = "stale_live";
                }
            }

            return this.cache || FALLBACK_REGULATIONS;
        })();

        this.inFlightFetch = runFetch;
        try {
            return await runFetch;
        } finally {
            if (this.inFlightFetch === runFetch) {
                this.inFlightFetch = null;
            }
        }
    }

    /**
     * List all 14 regulation categories with code, clean name, and counts
     */
    public async getCategories(): Promise<RegulationCategorySummary[]> {
        const regulations = await this.getRegulations();
        const map = new Map<string, { code: string; name: string; fullName: string; count: number }>();

        for (const reg of regulations) {
            const code = reg.category_code || "OTHER";
            if (!map.has(code)) {
                // Strip parentheses prefix like "（A）" to obtain clean title
                const cleanName = reg.category.replace(/（[A-Za-z\uFF21-\uFF3A]）\s*/, "").trim();
                map.set(code, {
                    code,
                    name: cleanName || reg.category,
                    fullName: reg.category,
                    count: 0
                });
            }
            map.get(code)!.count++;
        }

        return Array.from(map.values()).sort((a, b) => a.code.localeCompare(b.code));
    }

    /**
     * Search regulations by keyword, category, and/or unit, returning both total matches and sliced results.
     */
    public async searchRegulationsWithMeta(options: {
        keyword?: string;
        category?: string;
        unit?: string;
        limit?: number;
    } = {}): Promise<{ totalMatches: number; limit: number; regulations: AcademicRegulation[] }> {
        const { limit = 50 } = options;
        const keyword = toCleanString(options.keyword);
        const category = toCleanString(options.category);
        const unit = toCleanString(options.unit);
        const safeLimit =
            typeof limit === "number" && Number.isFinite(limit) && limit >= 1
                ? Math.min(500, Math.floor(limit))
                : 50;
        let list = await this.getRegulations();

        // 1. Filter by category (code e.g. "A" or name substring e.g. "選課")
        if (category) {
            const catQuery = category.toUpperCase();
            list = list.filter(
                (r) =>
                    r.category_code.toUpperCase() === catQuery ||
                    r.category.toUpperCase().includes(catQuery)
            );
        }

        // 2. Filter by unit (e.g. "課務組", "註冊組")
        if (unit) {
            const unitQuery = unit.toLowerCase();
            list = list.filter((r) => r.unit && r.unit.toLowerCase().includes(unitQuery));
        }

        // 3. Filter and score by keyword
        if (keyword) {
            const kw = keyword.toLowerCase();
            const scored: Array<{ reg: AcademicRegulation; score: number }> = [];

            for (const r of list) {
                const idLower = r.id.toLowerCase();
                const nameLower = r.name.toLowerCase();
                let score = 0;

                if (idLower === kw) {
                    score += 100;
                } else if (idLower.startsWith(kw)) {
                    score += 80;
                } else if (idLower.includes(kw)) {
                    score += 50;
                }

                if (nameLower === kw) {
                    score += 90;
                } else if (nameLower.startsWith(kw)) {
                    score += 70;
                } else if (nameLower.includes(kw)) {
                    score += 40;
                }

                if (r.category.toLowerCase().includes(kw)) {
                    score += 15;
                }
                if (r.unit.toLowerCase().includes(kw)) {
                    score += 10;
                }

                if (score > 0) {
                    scored.push({ reg: r, score });
                }
            }

            scored.sort((a, b) => b.score - a.score);
            return {
                totalMatches: scored.length,
                limit: safeLimit,
                regulations: scored.slice(0, safeLimit).map((s) => s.reg)
            };
        }

        return {
            totalMatches: list.length,
            limit: safeLimit,
            regulations: list.slice(0, safeLimit)
        };
    }

    /**
     * Search regulations by keyword, category, and/or unit
     */
    public async searchRegulations(options: {
        keyword?: string;
        category?: string;
        unit?: string;
        limit?: number;
    } = {}): Promise<AcademicRegulation[]> {
        const result = await this.searchRegulationsWithMeta(options);
        return result.regulations;
    }

    /**
     * Get details and download URLs for a specific regulation by ID or name
     */
    public async getRegulationDetails(idOrName: string): Promise<
        AcademicRegulation & {
            multiple_matches_found?: boolean;
            other_matches?: Array<{ id: string; name: string; unit: string }>;
            warning?: string;
        }
    > {
        const query = toCleanString(idOrName);
        if (!query) {
            throw new RegulationNotFoundError(toCleanString(idOrName));
        }

        const queryUpper = query.toUpperCase();
        const regulations = await this.getRegulations();

        // 1. Exact ID match (case-insensitive)
        const exactIdMatch = regulations.find((r) => r.id.toUpperCase() === queryUpper);
        if (exactIdMatch) {
            return exactIdMatch;
        }

        // 2. Exact Name match (case-insensitive)
        const queryLower = query.toLowerCase();
        const exactNameMatch = regulations.find((r) => r.name.trim().toLowerCase() === queryLower);
        if (exactNameMatch) {
            return exactNameMatch;
        }

        // 3. Name contains query
        const partialNameMatches = regulations.filter((r) => r.name.toLowerCase().includes(queryLower));
        if (partialNameMatches.length === 1) {
            return partialNameMatches[0];
        } else if (partialNameMatches.length > 1) {
            return {
                ...partialNameMatches[0],
                multiple_matches_found: true,
                other_matches: partialNameMatches.slice(1).map((r) => ({
                    id: r.id,
                    name: r.name,
                    unit: r.unit
                })),
                warning: `關鍵字「${query}」共符合 ${partialNameMatches.length} 條教務法規，目前回傳第一筆 [${partialNameMatches[0].id}] ${partialNameMatches[0].name}；其餘相符法規已列於 other_matches，建議改傳精確法規編號。`
            };
        }

        // If not found, gather candidate suggestions
        const suggestions = regulations
            .filter(
                (r) =>
                    r.name.includes(query.slice(0, 2)) ||
                    r.id.toUpperCase().startsWith(queryUpper.slice(0, 1))
            )
            .slice(0, 5)
            .map((r) => `${r.name} (${r.id})`);

        throw new RegulationNotFoundError(idOrName, suggestions);
    }

    /**
     * Get diagnostic status of regulation cache
     */
    public getFreshnessReport() {
        return {
            is_cached: this.cache !== null,
            total_regulations: this.cache ? this.cache.length : FALLBACK_REGULATIONS.length,
            last_fetch_source: this.lastFetchSource,
            last_updated: this.lastFetchTime ? new Date(this.lastFetchTime).toISOString() : null,
            last_error: this.lastError,
            source_url: REGULATIONS_URL
        };
    }
}

export const defaultRegulationService = new RegulationService();
