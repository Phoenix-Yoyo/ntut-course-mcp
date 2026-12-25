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
    const chosen =
        (typeof overrideDir === "string" ? overrideDir.trim() : "") ||
        (process.env[EXPORT_DIR_ENV_VAR] || "").trim() ||
        path.join(process.cwd(), DEFAULT_EXPORT_DIR_NAME);
    return path.resolve(chosen);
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

    if (typeof content !== "string") {
        throw new ValidationError("content", "匯出內容必須為字串。");
    }

    if (/[\x00-\x1f\x7f]/.test(filePath)) {
        throw new ValidationError("file_path", "檔案路徑不可包含空字元或控制字元。");
    }

    const trimmed = filePath.trim();
    if (!trimmed) {
        throw new ValidationError("file_path", "檔案路徑不可為空。");
    }

    if (/[\\/]$/.test(trimmed)) {
        throw new ValidationError("file_path", "檔案路徑不可為資料夾路徑（不可結尾為斜線）。");
    }

    // Allow a single Windows drive prefix (e.g. "C:\..." or "C:/...") only at the start of an absolute path,
    // blocking drive-relative paths ("C:evil.md") and Windows NTFS Alternate Data Streams ("file.txt:evil.md").
    const pathWithoutDrivePrefix =
        process.platform === "win32" && /^[A-Za-z]:[\\/]/.test(trimmed)
            ? trimmed.slice(2)
            : trimmed;
    if (pathWithoutDrivePrefix.includes(":")) {
        throw new ValidationError("file_path", "不允許包含磁碟機代號、冒號或 NTFS 替代資料流 (ADS) 的路徑。");
    }

    const exportDir = getExportDirectory(options?.exportDir);
    const resolvedTarget = path.resolve(exportDir, trimmed);

    if (!isStrictlyInsideDir(exportDir, resolvedTarget)) {
        throw new ValidationError(
            "file_path",
            `基於安全考量，僅允許寫入指定匯出資料夾 (${exportDir}) 內部，已拒絕路徑：${filePath}。`
        );
    }

    const relativeSegments = path.relative(exportDir, resolvedTarget).split(path.sep).filter(Boolean);
    const WINDOWS_RESERVED_NAME =
        /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[0-9\u00b2\u00b3\u00b9]|LPT[0-9\u00b2\u00b3\u00b9])\s*(?:\.|$)/i;
    for (const seg of relativeSegments) {
        if (!seg.trim() || /[ .]$/.test(seg)) {
            throw new ValidationError(
                "file_path",
                `檔案路徑區段不可為空白或結尾含空白／句點，已拒絕路徑：${filePath}。`
            );
        }
        if (WINDOWS_RESERVED_NAME.test(seg.trim())) {
            throw new ValidationError(
                "file_path",
                `檔案路徑不可包含系統保留裝置名稱（如 CON、PRN、AUX、NUL、CONIN$、CONOUT$、COM0-9、LPT0-9），已拒絕路徑：${filePath}。`
            );
        }
    }

    const ext = path.extname(resolvedTarget);
    const baseName = path.basename(resolvedTarget, ext);
    if (ext.toLowerCase() !== ".md" || !baseName.trim() || baseName === "." || baseName === "..") {
        throw new ValidationError(
            "file_path",
            `僅允許匯出具有有效檔名的 .md Markdown 檔案，已拒絕路徑：${filePath}。`
        );
    }

    let realExportDir: string;
    try {
        fs.mkdirSync(exportDir, { recursive: true });
        realExportDir = fs.realpathSync(exportDir);
    } catch {
        throw new ValidationError("file_path", "無法建立或存取指定匯出資料夾，請確認目錄權限與設定。");
    }

    // Walk and create parent directory segments one level at a time using lstatSync
    // to block dangling symlinks, symlink swaps (TOCTOU), and non-directory path collisions.
    const parentSegments = relativeSegments.slice(0, -1);
    let currentRealDir = realExportDir;
    for (const seg of parentSegments) {
        const nextPath = path.join(currentRealDir, seg);
        let stat: fs.Stats | null = null;
        try {
            stat = fs.lstatSync(nextPath);
        } catch (err: any) {
            if (err?.code !== "ENOENT") {
                throw new ValidationError("file_path", `無法驗證目標上層資料夾區段：${seg}。`);
            }
        }

        if (stat) {
            if (stat.isSymbolicLink()) {
                throw new ValidationError(
                    "file_path",
                    `偵測到目標路徑包含符號連結，已拒絕寫入。`
                );
            }
            if (!stat.isDirectory()) {
                throw new ValidationError(
                    "file_path",
                    `目標路徑的上層區段「${seg}」已存在且非資料夾，無法建立目錄。`
                );
            }
        } else {
            try {
                fs.mkdirSync(nextPath);
            } catch (err: any) {
                if (err?.code !== "EEXIST") {
                    throw new ValidationError("file_path", `無法建立目標上層資料夾區段：${seg}。`);
                }
                let raceStat: fs.Stats;
                try {
                    raceStat = fs.lstatSync(nextPath);
                } catch {
                    throw new ValidationError("file_path", `無法驗證目標上層資料夾區段：${seg}。`);
                }
                if (raceStat.isSymbolicLink() || !raceStat.isDirectory()) {
                    throw new ValidationError("file_path", `偵測到目標上層資料夾區段異常或為符號連結，已拒絕寫入。`);
                }
            }
        }

        try {
            currentRealDir = fs.realpathSync(nextPath);
        } catch {
            throw new ValidationError("file_path", `無法解析目標上層資料夾區段：${seg}。`);
        }

        if (!isSameOrInsideDir(realExportDir, currentRealDir)) {
            throw new ValidationError(
                "file_path",
                `偵測到目標上層資料夾逸出匯出資料夾 (${realExportDir})，已拒絕寫入。`
            );
        }
    }

    const finalPath = path.join(currentRealDir, path.basename(resolvedTarget));
    if (!isStrictlyInsideDir(realExportDir, finalPath)) {
        throw new ValidationError(
            "file_path",
            `基於安全考量，僅允許寫入指定匯出資料夾 (${realExportDir}) 內部。`
        );
    }

    // Explicitly check finalPath with lstatSync before opening so dangling symlinks
    // are reliably blocked even on platforms without O_NOFOLLOW (e.g. Windows).
    try {
        const existingFinalStat = fs.lstatSync(finalPath);
        if (existingFinalStat.isSymbolicLink()) {
            throw new ValidationError(
                "file_path",
                `偵測到目標檔案為符號連結，已拒絕寫入。`
            );
        }
        throw new ValidationError(
            "file_path",
            `目標檔案已存在，為避免覆蓋既有檔案已拒絕寫入：${finalPath}。請改用其他檔名。`
        );
    } catch (err: any) {
        if (err instanceof ValidationError) throw err;
        if (err?.code !== "ENOENT") {
            throw new ValidationError("file_path", `無法驗證目標檔案路徑（${err?.code || "IO_ERROR"}）。`);
        }
    }

    const openFlags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW ?? 0);

    let fd: number | null = null;
    let createdFile = false;
    try {
        fd = fs.openSync(finalPath, openFlags, 0o600);
        createdFile = true;
        fs.writeFileSync(fd, content, { encoding: "utf8" });
    } catch (err: any) {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            } catch {}
            fd = null;
        }
        if (createdFile) {
            try {
                fs.unlinkSync(finalPath);
            } catch {}
        }
        if (err?.code === "EEXIST") {
            throw new ValidationError(
                "file_path",
                `目標檔案已存在，為避免覆蓋既有檔案已拒絕寫入：${finalPath}。請改用其他檔名。`
            );
        }
        if (err?.code === "ELOOP") {
            throw new ValidationError(
                "file_path",
                `偵測到目標檔案為符號連結，已拒絕寫入。`
            );
        }
        throw new ValidationError("file_path", `匯出檔案寫入失敗（${err?.code || "IO_ERROR"}）。`);
    } finally {
        if (fd !== null) {
            try {
                fs.closeSync(fd);
            } catch {}
        }
    }

    return finalPath;
}
