// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import axios, { AxiosError } from "axios";
import { UpstreamNetworkError, SemesterNotFoundError } from "../types/errors.js";

export const BASE_URL = "https://gnehs.github.io/ntut-course-crawler-node";

interface CacheEntry {
    timestamp: number;
    data: any;
}

export class ApiClient {
    private cache = new Map<string, CacheEntry>();
    private cacheGeneration = 0;
    private inFlightFetches = new Map<string, Promise<any>>();
    private inFlightBackgroundUpdate: Promise<boolean> | null = null;
    private inFlightReplaceUpdate: Promise<boolean> | null = null;
    private availableSemestersCache: string[] = [];
    private availableSemestersTimestamp = 0;
    private updateIntervalTimer: NodeJS.Timeout | null = null;
    private readonly CACHE_TTL = 60 * 60 * 1000; // 1 hour
    private lastBackgroundUpdateStatus = {
        success: false,
        timestamp: 0,
        error: null as string | null
    };

    constructor(options: { autoStart?: boolean } = {}) {
        if (options.autoStart !== false) {
            // Start background updater
            this.backgroundUpdate().catch(() => {});
            this.updateIntervalTimer = setInterval(() => {
                this.backgroundUpdate().catch(() => {});
            }, 30 * 60 * 1000);
            this.updateIntervalTimer.unref?.();
        }
    }

    /**
     * Clear in-memory endpoint and semester list cache
     */
    public clearCache(): void {
        this.cacheGeneration++;
        this.cache.clear();
        this.availableSemestersCache = [];
        this.availableSemestersTimestamp = 0;
        this.inFlightFetches.clear();
        this.inFlightBackgroundUpdate = null;
        this.inFlightReplaceUpdate = null;
    }

    /**
     * Clear timer on shutdown
     */
    public destroy() {
        if (this.updateIntervalTimer) {
            clearInterval(this.updateIntervalTimer);
            this.updateIntervalTimer = null;
        }
    }

    /**
     * Fetch raw JSON from upstream endpoint with caching, timeouts, and structured error reporting.
     * @param path Relative path (e.g. "/112/1/main.json")
     * @param options { allow404?: boolean; maxRetries?: number }
     */
    public async fetchJson(path: string, options: { allow404?: boolean; maxRetries?: number } = {}): Promise<any> {
        const normalizedPath = path.startsWith("/") ? path : `/${path}`;
        const cached = this.cache.get(normalizedPath);
        if (cached && Date.now() - cached.timestamp < this.CACHE_TTL) {
            return cached.data;
        }

        const inFlightKey = `${normalizedPath}|${options.allow404 ? "1" : "0"}`;
        const existingPromise = this.inFlightFetches.get(inFlightKey);
        if (existingPromise) {
            return existingPromise;
        }

        const maxRetries =
            typeof options.maxRetries === "number" && Number.isFinite(options.maxRetries)
                ? Math.max(0, Math.min(5, Math.floor(options.maxRetries)))
                : 2;
        const gen = this.cacheGeneration;
        const requestPromise = (async () => {
            let lastError: any = null;

            for (let attempt = 0; attempt <= maxRetries; attempt++) {
                try {
                    const url = `${BASE_URL}${normalizedPath}`;
                    const res = await axios.get(url, {
                        timeout: 15000,
                        headers: {
                            "Cache-Control": "no-cache",
                            "Pragma": "no-cache",
                            "Expires": "0",
                            "User-Agent": "ntut-course-mcp/6.0.0"
                        }
                    });

                    if (res.data === null || typeof res.data !== "object") {
                        throw new Error(`Upstream returned non-JSON payload for ${normalizedPath}`);
                    }

                    if (gen === this.cacheGeneration) {
                        this.cache.set(normalizedPath, {
                            timestamp: Date.now(),
                            data: res.data
                        });
                    }

                    return res.data;
                } catch (err: any) {
                    lastError = err;
                    if (axios.isAxiosError(err)) {
                        // 404 Not Found
                        if (err.response?.status === 404) {
                            if (options.allow404) {
                                return null;
                            }
                            // Check if this looks like a semester path
                            const match = normalizedPath.match(/^\/(\d+)\/([123])/);
                            if (match) {
                                throw new SemesterNotFoundError(match[1], match[2], this.availableSemestersCache);
                            }
                            return null;
                        }

                        // Retry only on network errors or 5xx
                        const status = err.response?.status;
                        const isRetryable = !status || status >= 500 || err.code === "ECONNABORTED";
                        if (!isRetryable || attempt === maxRetries) {
                            break;
                        }
                    } else if (attempt === maxRetries) {
                        break;
                    }

                    // Short backoff before retry
                    await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
                }
            }

            // Serve stale cache on transient upstream failure only if cache was not explicitly cleared
            if (cached && gen === this.cacheGeneration) {
                return cached.data;
            }

            throw new UpstreamNetworkError(`${BASE_URL}${normalizedPath}`, lastError);
        })();

        this.inFlightFetches.set(inFlightKey, requestPromise);
        try {
            return await requestPromise;
        } finally {
            if (this.inFlightFetches.get(inFlightKey) === requestPromise) {
                this.inFlightFetches.delete(inFlightKey);
            }
        }
    }

    /**
     * Check if a specific path exists in cache
     */
    public getCached(path: string): any | null {
        const normalizedPath = path.startsWith("/") ? path : `/${path}`;
        const entry = this.cache.get(normalizedPath);
        if (!entry || Date.now() - entry.timestamp >= this.CACHE_TTL) {
            return null;
        }
        return entry.data;
    }

    /**
     * Get all currently available semesters registered in upstream crawler
     */
    public async getAvailableSemesters(): Promise<string[]> {
        if (
            this.availableSemestersCache.length > 0 &&
            Date.now() - this.availableSemestersTimestamp < this.CACHE_TTL
        ) {
            return [...this.availableSemestersCache];
        }

        const gen = this.cacheGeneration;
        try {
            const mainIndex = await this.fetchJson("/main.json", { maxRetries: 1 });
            if (mainIndex && typeof mainIndex === "object" && !Array.isArray(mainIndex)) {
                const list: string[] = [];
                const sortedYears = Object.keys(mainIndex).sort(
                    (a, b) => (parseInt(b, 10) || 0) - (parseInt(a, 10) || 0)
                );
                for (const year of sortedYears) {
                    const sems = Array.isArray(mainIndex[year])
                        ? [...mainIndex[year]].sort(
                              (a, b) => (parseInt(String(b), 10) || 0) - (parseInt(String(a), 10) || 0)
                          )
                        : [];
                    for (const sem of sems) {
                        list.push(`${year}/${sem}`);
                    }
                }
                if (gen === this.cacheGeneration) {
                    this.availableSemestersCache = list;
                    this.availableSemestersTimestamp = Date.now();
                }
                return [...list];
            }
        } catch {
            // Non-fatal, fallback to cached list if still valid
        }
        return [...this.availableSemestersCache];
    }

    /**
     * Background routine to update latest semesters and keep cache warm.
     * Stages all fetched entries before committing so failed refreshes preserve warm cache intact.
     * When `replaceCache` is true, atomically replaces the cache on success (evicting stale older entries).
     */
    public async backgroundUpdate(options: { replaceCache?: boolean } = {}): Promise<boolean> {
        const replaceCache = Boolean(options.replaceCache);
        if (replaceCache && this.inFlightReplaceUpdate) {
            return this.inFlightReplaceUpdate;
        }
        if (!replaceCache && this.inFlightBackgroundUpdate) {
            return this.inFlightBackgroundUpdate;
        }

        const requestHeaders = {
            "Cache-Control": "no-cache",
            "Pragma": "no-cache",
            "Expires": "0",
            "User-Agent": "ntut-course-mcp/6.0.0"
        };

        const gen = this.cacheGeneration;
        const run = (async () => {
            try {
                const stagedCache = new Map<string, CacheEntry>();
                const res = await axios.get(`${BASE_URL}/main.json`, {
                    timeout: 15000,
                    headers: requestHeaders
                });
                if (!res.data || typeof res.data !== "object" || Array.isArray(res.data)) {
                    throw new Error("Upstream main.json returned invalid payload");
                }

                const years = Object.keys(res.data).sort(
                    (a, b) => (parseInt(b, 10) || 0) - (parseInt(a, 10) || 0)
                );
                if (years.length === 0) {
                    throw new Error("Upstream main.json returned empty academic year index");
                }

                stagedCache.set("/main.json", { timestamp: Date.now(), data: res.data });

                try {
                    const calRes = await axios.get(`${BASE_URL}/calendar.json`, {
                        timeout: 15000,
                        headers: requestHeaders
                    });
                    if (Array.isArray(calRes.data)) {
                        stagedCache.set("/calendar.json", { timestamp: Date.now(), data: calRes.data });
                    }
                } catch {}

                const stagedSemesters: string[] = [];
                for (const y of years) {
                    const sortedSems = Array.isArray(res.data[y])
                        ? [...res.data[y]].sort(
                              (a: any, b: any) => (parseInt(String(b), 10) || 0) - (parseInt(String(a), 10) || 0)
                          )
                        : [];
                    for (const s of sortedSems) stagedSemesters.push(`${y}/${s}`);
                }

                if (stagedSemesters.length === 0) {
                    throw new Error("Upstream main.json contains no available semesters");
                }

                const latestYear = years[0];
                const sems = Array.isArray(res.data[latestYear]) ? res.data[latestYear] : [];
                const expectedSemsCount = sems.length;
                let fetchedMainSemCount = 0;
                const courseFiles = [
                    "main.json",
                    "進修部.json",
                    "研究所(日間部、進修部、週末碩士班).json"
                ];

                for (const sem of sems) {
                    if (gen !== this.cacheGeneration) break;
                    await Promise.all(
                        courseFiles.map(async (file) => {
                            const coursePath = `/${latestYear}/${sem}/${file}`;
                            try {
                                const courseRes = await axios.get(`${BASE_URL}${coursePath}`, {
                                    timeout: 15000,
                                    headers: requestHeaders
                                });
                                if (Array.isArray(courseRes.data)) {
                                    if (file === "main.json") fetchedMainSemCount++;
                                    stagedCache.set(coursePath, { timestamp: Date.now(), data: courseRes.data });
                                }
                            } catch {
                                // Division file might not exist in older/special sem
                            }
                        })
                    );
                    for (const metaFile of ["department.json", "mprogram.json"]) {
                        const metaPath = `/${latestYear}/${sem}/${metaFile}`;
                        try {
                            const metaRes = await axios.get(`${BASE_URL}${metaPath}`, {
                                timeout: 15000,
                                headers: requestHeaders
                            });
                            if (Array.isArray(metaRes.data)) {
                                stagedCache.set(metaPath, { timestamp: Date.now(), data: metaRes.data });
                            }
                        } catch {}
                    }
                }

                if (gen !== this.cacheGeneration) {
                    return false;
                }

                if (expectedSemsCount > 0 && fetchedMainSemCount === 0) {
                    throw new Error("Failed to fetch any semester course dataset for latest academic year");
                }

                if (replaceCache) {
                    this.cacheGeneration++;
                    this.inFlightFetches.clear();
                    this.cache = stagedCache;
                } else {
                    for (const [k, v] of stagedCache.entries()) {
                        this.cache.set(k, v);
                    }
                }
                this.availableSemestersCache = stagedSemesters;
                this.availableSemestersTimestamp = Date.now();
                this.lastBackgroundUpdateStatus = {
                    success: true,
                    timestamp: Date.now(),
                    error: null
                };
                return true;
            } catch (e: any) {
                if (gen === this.cacheGeneration) {
                    this.lastBackgroundUpdateStatus = {
                        success: false,
                        timestamp: Date.now(),
                        error: e.message || String(e)
                    };
                }
                return false;
            }
        })();

        if (replaceCache) {
            this.inFlightReplaceUpdate = run;
        } else {
            this.inFlightBackgroundUpdate = run;
        }
        try {
            return await run;
        } finally {
            if (replaceCache && this.inFlightReplaceUpdate === run) {
                this.inFlightReplaceUpdate = null;
            } else if (!replaceCache && this.inFlightBackgroundUpdate === run) {
                this.inFlightBackgroundUpdate = null;
            }
        }
    }

    /**
     * Diagnostic report of current cache entries and freshness
     */
    public getDataFreshnessReport(): Record<string, any> {
        const cacheEntries: Record<string, string> = {};
        for (const [key, value] of this.cache.entries()) {
            cacheEntries[key] = new Date(value.timestamp).toISOString();
        }

        return {
            total_cached_keys: this.cache.size,
            available_semesters: this.availableSemestersCache.slice(0, 10),
            last_background_sync: {
                success: this.lastBackgroundUpdateStatus.success,
                last_run: this.lastBackgroundUpdateStatus.timestamp
                    ? new Date(this.lastBackgroundUpdateStatus.timestamp).toISOString()
                    : "never",
                error: this.lastBackgroundUpdateStatus.error
            },
            cached_endpoints: cacheEntries
        };
    }
}

export const defaultApiClient = new ApiClient();
