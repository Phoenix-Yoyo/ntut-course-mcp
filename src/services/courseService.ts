// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { ApiClient, BASE_URL, defaultApiClient } from "./apiClient.js";
import { Course, Department, MicroProgram } from "../types/index.js";
import {
    SemesterNotFoundError,
    DepartmentNotFoundError,
    ProgramNotFoundError,
    CourseNotFoundError,
    UpstreamNetworkError
} from "../types/errors.js";
import {
    extractProgramCourseIds,
    findMatchingCourses,
    findMatchingCoursesInLatestSemester,
    getCourseTypeLabel,
    matchesDepartment,
    normalizeYearSem,
    toCleanString
} from "../utils/courseHelpers.js";

const COURSE_DATASETS = [
    { file: "main.json", division: "日間部" },
    { file: "進修部.json", division: "進修部" },
    { file: "研究所(日間部、進修部、週末碩士班).json", division: "研究所" }
] as const;

export class CourseService {
    private apiClient: ApiClient;
    private allCoursesCache: { timestamp: number; courses: Course[] } | null = null;
    private allCoursesGeneration = 0;
    private inFlightAllCourses: Promise<Course[]> | null = null;
    private readonly ALL_COURSES_CACHE_TTL = 10 * 60 * 1000; // 10 minutes

    constructor(apiClient: ApiClient = defaultApiClient) {
        this.apiClient = apiClient;
    }

    /**
     * Clear aggregated historical courses cache
     */
    public clearAllCoursesCache(): void {
        this.allCoursesGeneration++;
        this.allCoursesCache = null;
        this.inFlightAllCourses = null;
    }

    /**
     * Fetch all division courses for a semester and merge them with deduplication.
     */
    public async getSemesterCourses(year: string, sem: string): Promise<Course[]> {
        const normalized = normalizeYearSem(year, sem);
        year = normalized.year;
        sem = normalized.sem;
        let anyDatasetFound = false;
        let lastNetworkError: UpstreamNetworkError | null = null;

        const datasets = await Promise.all(
            COURSE_DATASETS.map(async ({ file, division }) => {
                const coursePath = `/${year}/${sem}/${file}`;
                try {
                    const courses = await this.apiClient.fetchJson(coursePath, { allow404: true });
                    if (Array.isArray(courses) && courses.length > 0) {
                        anyDatasetFound = true;
                        return courses.map((course: any) => ({
                            ...course,
                            _division: division,
                            _yearSem: `${year}/${sem}`
                        }));
                    }
                } catch (err) {
                    if (err instanceof SemesterNotFoundError) throw err;
                    if (err instanceof UpstreamNetworkError) {
                        lastNetworkError = err;
                    } else {
                        throw err;
                    }
                }
                return [];
            })
        );

        if (lastNetworkError) {
            throw lastNetworkError;
        }

        if (!anyDatasetFound) {
            const availableSems = await this.apiClient.getAvailableSemesters();
            throw new SemesterNotFoundError(year, sem, availableSems);
        }

        const mergedByKey = new Map<string, Course>();

        for (const course of datasets.flat()) {
            const key = course.id || `${course.code}:${course.name?.zh}:${JSON.stringify(course.time)}`;
            const existing = mergedByKey.get(key);
            if (!existing) {
                mergedByKey.set(key, {
                    ...course,
                    _divisions: course._division ? [course._division] : []
                });
            } else if (course._division && !existing._divisions?.includes(course._division)) {
                existing._divisions = [...(existing._divisions || []), course._division];
            }
        }

        return Array.from(mergedByKey.values());
    }

    /**
     * Fetch all historical courses across all indexed semesters.
     * Cached with a TTL to prevent repeated heavy network calls.
     */
    public async getAllCourses(): Promise<Course[]> {
        if (
            this.allCoursesCache &&
            Date.now() - this.allCoursesCache.timestamp < this.ALL_COURSES_CACHE_TTL
        ) {
            return this.allCoursesCache.courses;
        }

        if (this.inFlightAllCourses) {
            return this.inFlightAllCourses;
        }

        const gen = this.allCoursesGeneration;
        const runLoad = (async () => {
            const mainIndex = await this.apiClient.fetchJson("/main.json");
            if (!mainIndex || typeof mainIndex !== "object" || Array.isArray(mainIndex)) {
                throw new UpstreamNetworkError(`${BASE_URL}/main.json`, new Error("Invalid main.json index payload"));
            }

            const sortedYears = Object.keys(mainIndex).sort(
                (a, b) => (parseInt(b, 10) || 0) - (parseInt(a, 10) || 0)
            );
            const targets: Array<{ year: string; sem: string }> = [];

            for (const year of sortedYears) {
                const sems = Array.isArray(mainIndex[year])
                    ? [...mainIndex[year]].sort(
                          (a, b) => (parseInt(String(b), 10) || 0) - (parseInt(String(a), 10) || 0)
                      )
                    : [];
                for (const sem of sems) {
                    targets.push({ year, sem: String(sem) });
                }
            }

            const results: Course[][] = new Array(targets.length);
            let nextIndex = 0;
            let lastNetworkError: UpstreamNetworkError | null = null;
            const concurrency = Math.min(8, Math.max(1, targets.length));

            const worker = async () => {
                while (nextIndex < targets.length) {
                    const idx = nextIndex++;
                    const { year, sem } = targets[idx];
                    try {
                        results[idx] = await this.getSemesterCourses(year, sem);
                    } catch (err) {
                        results[idx] = [];
                        if (err instanceof SemesterNotFoundError) {
                            // Ignore missing division or semester (404 / SemesterNotFoundError) in historical scan
                        } else if (err instanceof UpstreamNetworkError) {
                            lastNetworkError = err;
                        } else {
                            throw err;
                        }
                    }
                }
            };

            await Promise.all(Array.from({ length: concurrency }, () => worker()));
            if (lastNetworkError) {
                throw lastNetworkError;
            }
            const allCourses = results.flat();

            if (gen === this.allCoursesGeneration) {
                this.allCoursesCache = {
                    timestamp: Date.now(),
                    courses: allCourses
                };
            }

            return allCourses;
        })();

        this.inFlightAllCourses = runLoad;
        try {
            return await runLoad;
        } finally {
            if (this.inFlightAllCourses === runLoad) {
                this.inFlightAllCourses = null;
            }
        }
    }

    /**
     * Look up all matching course sections by 6-digit id or 7-char code across semester or history (latest semester).
     */
    public async findCourses(identifier: string, year?: string, sem?: string): Promise<Course[]> {
        if (year && sem) {
            const courses = await this.getSemesterCourses(year, sem);
            return findMatchingCourses(courses, identifier);
        }
        const allCourses = await this.getAllCourses();
        return findMatchingCoursesInLatestSemester(allCourses, identifier);
    }

    /**
     * Look up first matching course by 6-digit id or 7-char code across semester or history.
     */
    public async findCourse(code: string, year?: string, sem?: string): Promise<Course | undefined> {
        const matches = await this.findCourses(code, year, sem);
        return matches[0];
    }

    /**
     * Get department hierarchy for a semester
     */
    public async getDepartments(year: string, sem: string, keyword?: string): Promise<Department[]> {
        const normalized = normalizeYearSem(year, sem);
        year = normalized.year;
        sem = normalized.sem;
        const deptPath = `/${year}/${sem}/department.json`;
        const deps = await this.apiClient.fetchJson(deptPath, { allow404: true });

        if (!deps || !Array.isArray(deps)) {
            const availableSems = await this.apiClient.getAvailableSemesters();
            if (availableSems.length > 0 && !availableSems.includes(`${year}/${sem}`)) {
                throw new SemesterNotFoundError(year, sem, availableSems);
            }
            throw new DepartmentNotFoundError(keyword, year, sem);
        }

        const cleanKeyword = toCleanString(keyword);
        if (!cleanKeyword) {
            return deps;
        }

        const filtered = deps.filter((d: any) => matchesDepartment(d, cleanKeyword));

        if (filtered.length === 0) {
            throw new DepartmentNotFoundError(cleanKeyword, year, sem);
        }

        return filtered;
    }

    /**
     * Get micro-programs for a semester
     */
    public async getPrograms(year: string, sem: string): Promise<MicroProgram[]> {
        const normalized = normalizeYearSem(year, sem);
        year = normalized.year;
        sem = normalized.sem;
        const programPath = `/${year}/${sem}/mprogram.json`;
        const programs = await this.apiClient.fetchJson(programPath, { allow404: true });

        if (!programs || !Array.isArray(programs)) {
            const availableSems = await this.apiClient.getAvailableSemesters();
            if (availableSems.length > 0 && !availableSems.includes(`${year}/${sem}`)) {
                throw new SemesterNotFoundError(year, sem, availableSems);
            }
            throw new ProgramNotFoundError(undefined, year, sem);
        }

        return programs;
    }

    /**
     * Get courses for a specific micro-program
     */
    public async getProgramCourses(
        year: string,
        sem: string,
        programIdOrName: string
    ): Promise<{
        program_id: string;
        program_name: string;
        link?: string;
        upstream_course_count: number;
        matched_course_count: number;
        unmatched_course_ids?: string[];
        note?: string;
        multiple_programs_matched?: boolean;
        other_matched_programs?: Array<{ id: string; name: string }>;
        warning?: string;
        courses: Partial<Course>[];
    }> {
        const programs = await this.getPrograms(year, sem);
        const query = toCleanString(programIdOrName);
        if (!query) {
            throw new ProgramNotFoundError(programIdOrName, year, sem);
        }
        const queryUpper = query.toUpperCase();
        const queryLower = query.toLowerCase();

        const exactIdMatch = programs.find((p) => p.id && p.id.toUpperCase() === queryUpper);
        const exactNameMatch = !exactIdMatch
            ? programs.find((p) => p.name && p.name.trim().toLowerCase() === queryLower)
            : undefined;
        const partialMatches =
            !exactIdMatch && !exactNameMatch
                ? programs.filter((p) => p.name && p.name.toLowerCase().includes(queryLower))
                : [];

        const program = exactIdMatch || exactNameMatch || partialMatches[0];

        if (!program) {
            throw new ProgramNotFoundError(programIdOrName, year, sem);
        }

        const isMultiple = partialMatches.length > 1;
        const otherMatchedPrograms = isMultiple
            ? partialMatches.slice(1).map((p) => ({ id: p.id, name: p.name }))
            : undefined;
        const warning = isMultiple
            ? `關鍵字「${query}」共符合 ${partialMatches.length} 個微學程，目前回傳第一筆 [${program.id}] ${program.name}；其餘相符項目已列於 other_matched_programs，建議改傳精確微學程代碼。`
            : undefined;

        const { ids: rawIds, sourceField } = extractProgramCourseIds(program);
        const ids = rawIds.map(toCleanString).filter(Boolean);
        const courses = await this.getSemesterCourses(year, sem);
        const courseIdSet = new Set(ids.map((x) => x.toUpperCase()));
        const matched = courses.filter(
            (c) =>
                (Boolean(c.id) && courseIdSet.has(c.id.toUpperCase())) ||
                (Boolean(c.code) && courseIdSet.has(c.code.toUpperCase()))
        );

        const matchedKeySet = new Set<string>();
        for (const c of matched) {
            if (c.id) matchedKeySet.add(c.id.toUpperCase());
            if (c.code) matchedKeySet.add(c.code.toUpperCase());
        }
        const unmatchedCourseIds = ids.filter((id) => !matchedKeySet.has(id.toUpperCase()));

        let note: string | undefined;
        if (sourceField === "missing") {
            note = "上游 mprogram.json 此筆微學程缺少 courses 陣列欄位，可能為上游資料格式異動。";
        } else if (ids.length === 0) {
            note = "上游 mprogram.json 顯示此微學程於該學期無開課清單（courses 為空陣列）。";
        } else if (unmatchedCourseIds.length > 0) {
            note = `上游清單中有 ${unmatchedCourseIds.length} 筆課號未出現在該學期已抓取之部別課程資料中，已列於 unmatched_course_ids。`;
        }

        return {
            program_id: program.id,
            program_name: program.name,
            link: program.link,
            upstream_course_count: ids.length,
            matched_course_count: matched.length,
            ...(unmatchedCourseIds.length > 0 ? { unmatched_course_ids: unmatchedCourseIds } : {}),
            ...(note ? { note } : {}),
            ...(isMultiple
                ? {
                      multiple_programs_matched: true,
                      other_matched_programs: otherMatchedPrograms,
                      warning
                  }
                : {}),
            courses: matched.map((c) => ({
                id: c.id,
                code: c.code,
                name: c.name,
                credit: c.credit,
                courseType: c.courseType,
                courseTypeLabel: getCourseTypeLabel(c.courseType),
                classes: (c.class || []).map((cls) => cls.name),
                time: c.time,
                teacher: c.teacher,
                division: c._division
            }))
        };
    }
}

export const defaultCourseService = new CourseService();
