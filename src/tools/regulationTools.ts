// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import { ToolDefinition } from "../types/index.js";
import { defaultRegulationService } from "../services/regulationService.js";
import { ValidationError } from "../types/errors.js";
import { toCleanString } from "../utils/courseHelpers.js";
import { attachResponseNotice } from "../utils/response.js";

export const regulationTools: ToolDefinition[] = [
    {
        name: "search_regulations",
        description:
            "Search NTUT academic affairs regulations (國立臺北科技大學教務處法規一覽表) by keyword, category, or administering unit. Returns regulation ID, title, revision date, administering office, and Chinese/English PDF download links.",
        inputSchema: {
            type: "object",
            properties: {
                keyword: {
                    type: "string",
                    description: "Keyword to search in regulation name or ID (e.g. '選課', '學則', '抵免', '休學', 'A1')"
                },
                category: {
                    type: "string",
                    description: "Category code (e.g. 'A', 'E', 'D') or category keyword (e.g. '學則與章程', '課程專區', '成績專區')"
                },
                unit: {
                    type: "string",
                    description: "Administering office / unit (e.g. '課務組', '註冊組', '教務處', '綜合企劃組', '教資中心')"
                },
                limit: {
                    type: "number",
                    description: "Maximum number of regulations to return (default: 50)"
                }
            }
        },
        handler: async (args: any) => {
            const keyword = toCleanString(args.keyword) || undefined;
            const category = toCleanString(args.category) || undefined;
            const unit = toCleanString(args.unit) || undefined;
            const { limit } = args;
            const { totalMatches, limit: safeLimit, regulations } =
                await defaultRegulationService.searchRegulationsWithMeta({
                    keyword,
                    category,
                    unit,
                    limit
                });

            const payload = {
                total_matches: totalMatches,
                returned_count: regulations.length,
                ...(totalMatches > regulations.length ? { truncated: true } : {}),
                regulations
            };

            if (totalMatches > regulations.length) {
                return attachResponseNotice(
                    payload,
                    `Notice: Showing ${regulations.length} of ${totalMatches} matching regulations (limit=${safeLimit}). Pass a higher limit (up to 500) or narrow your filters to see remaining regulations.`
                );
            }

            return payload;
        }
    },
    {
        name: "get_regulation_categories",
        description:
            "List all 14 categories of NTUT academic regulations (教務處法規分類清單) including category code (A to N), category title, and regulation count.",
        inputSchema: {
            type: "object",
            properties: {}
        },
        handler: async () => {
            const categories = await defaultRegulationService.getCategories();
            return {
                total_categories: categories.length,
                categories
            };
        }
    },
    {
        name: "get_regulation_details",
        description:
            "Get detailed information and official PDF download links (Chinese and English version) for a specific NTUT academic regulation by its ID (e.g. 'A1', 'E1') or title (e.g. '學則', '學生選課辦法').",
        inputSchema: {
            type: "object",
            properties: {
                id_or_name: {
                    type: "string",
                    description: "Regulation ID (e.g. 'A1', 'B6', 'E1') or exact/partial regulation name"
                }
            },
            required: ["id_or_name"]
        },
        handler: async (args: any) => {
            const id_or_name = toCleanString(args.id_or_name);
            if (!id_or_name) {
                throw new ValidationError("id_or_name", "請提供欲查詢之法規編號（如 'A1', 'E1'）或法規名稱。");
            }

            return defaultRegulationService.getRegulationDetails(id_or_name);
        }
    }
];
