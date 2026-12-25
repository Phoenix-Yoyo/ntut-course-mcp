// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { McpError } from "../types/errors.js";

export const DATA_SOURCE_NOTICE = "Data source: gnehs/ntut-course-crawler-node (https://github.com/gnehs/ntut-course-crawler-node), served from https://gnehs.github.io/ntut-course-crawler-node. The upstream course JSON and its contents are NOT licensed under this project's MIT License. Data is provided for reference; verify official information with NTUT. Users must independently confirm rights before saving, redistributing, modifying, publicly displaying, or commercially using the data.";

const RESPONSE_NOTICE_SYMBOL = Symbol("ntutResponseNotice");

interface ResponseWithNotice<T> {
    [RESPONSE_NOTICE_SYMBOL]: string;
    data: T;
}

/**
 * Attach a human-readable notice to a tool result without polluting content[0].text JSON.
 */
export function attachResponseNotice<T>(data: T, notice: string): ResponseWithNotice<T> {
    return {
        [RESPONSE_NOTICE_SYMBOL]: notice,
        data
    };
}

function isResponseWithNotice(value: unknown): value is ResponseWithNotice<any> {
    return typeof value === "object" && value !== null && RESPONSE_NOTICE_SYMBOL in value;
}

/**
 * Creates standard MCP tool success response.
 * Returns data in the primary content block and attribution notice in a secondary block.
 * This preserves clean JSON parsing for content[0].text while complying with licensing notice requirements.
 */
export function createSuccessResponse(input: any) {
    const notice = isResponseWithNotice(input) ? input[RESPONSE_NOTICE_SYMBOL] : null;
    const data = isResponseWithNotice(input) ? input.data : input;
    const text = typeof data === "string" ? data : (JSON.stringify(data, null, 2) ?? "null");
    const metaText = notice ? `\n\n---\n${notice}\n\n---\n${DATA_SOURCE_NOTICE}` : `\n\n---\n${DATA_SOURCE_NOTICE}`;
    return {
        content: [
            { type: "text" as const, text },
            { type: "text" as const, text: metaText }
        ]
    };
}

/**
 * Creates standard MCP tool error response with structured diagnostic fields.
 */
export function createErrorResponse(error: unknown) {
    if (error instanceof McpError) {
        return {
            isError: true,
            content: [
                {
                    type: "text" as const,
                    text: JSON.stringify(error.toResponseObject(), null, 2)
                }
            ]
        };
    }

    console.error("[NTUT Course MCP] Unexpected internal error:", error);
    return {
        isError: true,
        content: [
            {
                type: "text" as const,
                text: JSON.stringify({
                    success: false,
                    error_code: "INTERNAL_ERROR",
                    message: "執行工具時發生未預期之內部錯誤，詳細資訊已記錄於伺服器日誌。",
                    suggestion: "請檢查傳入參數是否正確，或確認遠端網路連線後重試。"
                }, null, 2)
            }
        ]
    };
}
