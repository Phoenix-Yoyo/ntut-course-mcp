// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Yoyo

import * as fs from "fs";
import * as path from "path";
import { ValidationError } from "../types/errors.js";

export const DEFAULT_EXPORT_DIR_NAME = "exports";
export const EXPORT_DIR_ENV_VAR = "NTUT_COURSE_EXPORT_DIR";

function normalizeForComparison(p: string): string {
    const resolved = path.resolve(p);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isSameOrInsideDir(baseDir: string, targetPath: string): boolean {
    const normBase = normalizeForComparison(baseDir);
    const normTarget = normalizeForComparison(targetPath);
    const rel = path.relative(normBase, normTarget);
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isStrictlyInsideDir(baseDir: string, targetPath: string): boolean {
    const normBase = normalizeForComparison(baseDir);
    const normTarget = normalizeForComparison(targetPath);
    return normBase !== normTarget && isSameOrInsideDir(normBase, normTarget);
}

/**
 * Resolve the designated export directory.
 * Defaults to `<cwd>/exports` unless overridden via argument or `NTUT_COURSE_EXPORT_DIR`.
 */
export function getExportDirectory(overrideDir?: string): string {
    return path.resolve(
        overrideDir || process.env[EXPORT_DIR_ENV_VAR] || path.join(process.cwd(), DEFAULT_EXPORT_DIR_NAME)
    );
}

/**
 * Safely write a Markdown export inside the designated export directory.
 * - Restricts destination strictly inside the export directory (blocks traversal and symlink escapes).
 * - Allows only `.md` files with a non-empty basename.
 * - Refuses to overwrite existing files (uses atomic `wx` flag).
 */
export function writeSafeMarkdownExport(
    filePath: string,
    content: string,
    options?: { exportDir?: string }
): string {
    if (typeof filePath !== "string") {
        throw new ValidationError("file_path", "檔案路徑必須為字串。");
    }

    const trimmed = filePath.trim();
    if (!trimmed) {
        throw new ValidationError("file_path", "檔案路徑不可為空。");
    }

    if (trimmed.includes("\0")) {
        throw new ValidationError("file_path", "檔案路徑不可包含空字元 (null byte)。");
    }

    if (!path.isAbsolute(trimmed) && trimmed.includes(":")) {
        throw new ValidationError("file_path", "不允許包含磁碟機代號或冒號的相對路徑。");
    }

    const exportDir = getExportDirectory(options?.exportDir);
    const resolvedTarget = path.resolve(exportDir, trimmed);

    if (!isStrictlyInsideDir(exportDir, resolvedTarget)) {
        throw new ValidationError(
            "file_path",
            `基於安全考量，僅允許寫入指定匯出資料夾 (${exportDir}) 內部，已拒絕路徑：${filePath}。`
        );
    }

    const ext = path.extname(resolvedTarget);
    const baseName = path.basename(resolvedTarget, ext);
    if (ext.toLowerCase() !== ".md" || !baseName || baseName === "." || baseName === "..") {
        throw new ValidationError(
            "file_path",
            `僅允許匯出具有有效檔名的 .md Markdown 檔案，已拒絕路徑：${filePath}。`
        );
    }

    fs.mkdirSync(exportDir, { recursive: true });
    const realExportDir = fs.realpathSync(exportDir);

    const parentDir = path.dirname(resolvedTarget);
    let ancestor = parentDir;
    while (!fs.existsSync(ancestor)) {
        const next = path.dirname(ancestor);
        if (next === ancestor) break;
        ancestor = next;
    }

    if (!fs.existsSync(ancestor)) {
        throw new ValidationError("file_path", `無法驗證目標上層資料夾：${parentDir}。`);
    }

    const realAncestor = fs.realpathSync(ancestor);
    if (!isSameOrInsideDir(realExportDir, realAncestor)) {
        throw new ValidationError(
            "file_path",
            `偵測到目標路徑透過符號連結逸出匯出資料夾 (${realExportDir})，已拒絕寫入。`
        );
    }

    fs.mkdirSync(parentDir, { recursive: true });
    const realParentDir = fs.realpathSync(parentDir);
    if (!isSameOrInsideDir(realExportDir, realParentDir)) {
        throw new ValidationError(
            "file_path",
            `偵測到目標上層資料夾逸出匯出資料夾 (${realExportDir})，已拒絕寫入。`
        );
    }

    const finalPath = path.join(realParentDir, path.basename(resolvedTarget));
    if (!isStrictlyInsideDir(realExportDir, finalPath)) {
        throw new ValidationError(
            "file_path",
            `基於安全考量，僅允許寫入指定匯出資料夾 (${realExportDir}) 內部。`
        );
    }

    try {
        fs.writeFileSync(finalPath, content, { encoding: "utf8", flag: "wx" });
    } catch (err: any) {
        if (err?.code === "EEXIST") {
            throw new ValidationError(
                "file_path",
                `目標檔案已存在，為避免覆蓋既有檔案已拒絕寫入：${finalPath}。請改用其他檔名。`
            );
        }
        throw err;
    }

    return finalPath;
}
