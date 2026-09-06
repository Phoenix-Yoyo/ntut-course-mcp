// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { ToolDefinition } from "../types/index.js";
import { defaultApiClient } from "../services/apiClient.js";
import { defaultRegulationService } from "../services/regulationService.js";

export const cacheTools: ToolDefinition[] = [
    {
        name: "refresh_cache",
        description:
            "Manually trigger background fetch and refresh cached semesters and academic regulations from remote upstream crawler and NTUT OAA.",
        inputSchema: {
            type: "object",
            properties: {}
        },
        handler: async () => {
            const [courseSuccess, regulations] = await Promise.all([
                defaultApiClient.backgroundUpdate(),
                defaultRegulationService.getRegulations(true).catch(() => [])
            ]);

            const regSuccess = regulations.length > 0;
            const success = courseSuccess && regSuccess;

            return {
                status: success ? "SUCCESS" : courseSuccess || regSuccess ? "PARTIAL_SUCCESS" : "FAILED",
                message: success
                    ? `遠端課程、系所及教務處法規（共 ${regulations.length} 條）資料快取已成功刷新。`
                    : `課程刷新狀態：${courseSuccess ? "成功" : "失敗"}；法規刷新狀態：${regSuccess ? "成功" : "失敗"}。`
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
            const courseReport = defaultApiClient.getDataFreshnessReport();
            const regulationReport = defaultRegulationService.getFreshnessReport();

            return {
                courses: courseReport,
                regulations: regulationReport
            };
        }
    }
];
