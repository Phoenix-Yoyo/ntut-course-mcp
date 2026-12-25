// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { ToolDefinition } from "../types/index.js";
import { ApiClient, defaultApiClient } from "../services/apiClient.js";
import { CourseService, defaultCourseService } from "../services/courseService.js";
import { RegulationService, defaultRegulationService } from "../services/regulationService.js";

export function createCacheTools(
    apiClient: ApiClient = defaultApiClient,
    courseService: CourseService = defaultCourseService,
    regulationService: RegulationService = defaultRegulationService
): ToolDefinition[] {
    return [
        {
            name: "refresh_cache",
            description:
                "Manually trigger background fetch and refresh cached semesters and academic regulations from remote upstream crawler and NTUT OAA.",
            inputSchema: {
                type: "object",
                properties: {}
            },
            handler: async () => {
                // Stage refresh before replacing cache so failed remote fetches preserve any warm cache intact
                const [courseSuccess, regulations] = await Promise.all([
                    apiClient.backgroundUpdate({ replaceCache: true }),
                    regulationService.getRegulations(true).catch(() => [])
                ]);

                if (courseSuccess) {
                    courseService.clearAllCoursesCache();
                }

                const courseReport = apiClient.getDataFreshnessReport();
                const regReport = regulationService.getFreshnessReport();
                const regSuccess =
                    regulations.length > 0 && regReport.last_fetch_source === "live" && !regReport.last_error;
                const success = courseSuccess && regSuccess;
                const courseCachePreserved = !courseSuccess && (courseReport.total_cached_keys || 0) > 0;

                return {
                    status: success ? "SUCCESS" : courseSuccess || regSuccess ? "PARTIAL_SUCCESS" : "FAILED",
                    course_refresh_success: courseSuccess,
                    course_cache_preserved: courseCachePreserved,
                    course_error: courseReport.last_background_sync?.error ?? null,
                    regulation_refresh_success: regSuccess,
                    regulation_source: regReport.last_fetch_source,
                    regulation_error: regReport.last_error,
                    message: success
                        ? `遠端課程、系所、微學程及教務處法規（共 ${regulations.length} 條，來源：live）資料快取已成功刷新。`
                        : `課程刷新狀態：${courseSuccess ? "成功" : courseCachePreserved ? "失敗（已保留既有快取）" : "失敗"}；法規刷新狀態：${regSuccess ? "成功 (live)" : `失敗/降級 (${regReport.last_fetch_source})`}。`
                };
            }
        },
        {
            name: "get_data_freshness",
            description:
                "Check data freshness timestamps, available semesters, and cached endpoint status for both courses and academic regulations.",
            inputSchema: {
                type: "object",
                properties: {}
            },
            handler: async () => {
                const courseReport = apiClient.getDataFreshnessReport();
                const regulationReport = regulationService.getFreshnessReport();

                return {
                    courses: courseReport,
                    regulations: regulationReport
                };
            }
        }
    ];
}

export const cacheTools: ToolDefinition[] = createCacheTools();
