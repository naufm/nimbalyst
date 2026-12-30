import { existsSync } from 'fs';
import * as path from 'path';
import { basename, dirname } from 'path';
import { streamRipgrepLines } from '../services/ripgrepPath';
import { QUICKOPEN_FILE_TYPE_ARGS, RIPGREP_EXCLUDE_ARGS_ARRAY } from '../utils/fileFilters';
import { listIgnoredNestedRepositories } from '../utils/gitUtils';

// Binary file extensions to exclude from QuickOpen results
// Note: Images are NOT excluded - Nimbalyst can display them
// Note: PDFs are NOT excluded - extensions may add support
// Note: .mp4 is NOT excluded - the media viewer extension opens it
const BINARY_EXTENSIONS = new Set([
    // Audio/Video
    '.mp3', '.avi', '.mov', '.wmv', '.flac', '.wav', '.ogg', '.webm', '.mkv',
    // Archives
    '.zip', '.tar', '.gz', '.rar', '.7z', '.bz2', '.xz',
    // Binaries/Libraries
    '.exe', '.dll', '.so', '.dylib', '.o', '.a', '.lib', '.bin',
    // Documents (non-text)
    '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
    // Database/Lock files
    '.db', '.sqlite', '.sqlite3', '.lock',
    // Fonts
    '.ttf', '.otf', '.woff', '.woff2', '.eot',
    // Other binary
    '.pyc', '.pyo', '.class', '.jar', '.war', '.ear',
    '.node', '.wasm',
]);

const NIMBALYST_LOCAL_DIRNAME = 'nimbalyst-local';

const CONTENT_SEARCH_MAX_FILES = 50;

// `target` is relative to `rootPath`, which stays ripgrep's cwd so the exclude
// globs only see folders inside the workspace (#1349).
async function runRipgrepFiles(rootPath: string, target = '.', options?: { noIgnore?: boolean }): Promise<string[]> {
    const rgArgs = [
        '--files',
        '--hidden',  // Include dotfiles like .gitignore
        ...(options?.noIgnore ? ['--no-ignore'] : []),
        ...RIPGREP_EXCLUDE_ARGS_ARRAY,
        '--',
        target
    ];

    const files: string[] = [];
    await streamRipgrepLines(rgArgs, rootPath, line => {
        if (line.trim()) files.push(path.join(rootPath, line));
        return true;
    });
    return files;
}

/**
 * Quick-open index for one root: every file, plus every directory on the way
 * to one. Built per root rather than per workspace so attaching or detaching a
 * folder only reindexes that folder.
 */
export async function buildQuickOpenCacheForRoot(
    rootPath: string,
): Promise<Array<{ path: string; name: string; type: 'file' | 'directory' }>> {
    const files = await findWorkspaceFiles(rootPath);
    const cache: Array<{ path: string; name: string; type: 'file' | 'directory' }> = [];

    // Extract unique directories from file paths
    const dirs = new Set<string>();
    for (const file of files) {
        // Walk up the directory tree from each file
        let dir = dirname(file);
        while (dir.length > rootPath.length) {
            if (dirs.has(dir)) break; // Already seen this dir and its parents
            dirs.add(dir);
            dir = dirname(dir);
        }
    }

    for (const dir of dirs) {
        cache.push({ path: dir, name: basename(dir).toLowerCase(), type: 'directory' });
    }
    for (const file of files) {
        cache.push({ path: file, name: basename(file).toLowerCase(), type: 'file' });
    }

    return cache;
}

// Cross-platform file finder using ripgrep --files.
// Respects .gitignore for the general workspace scan, but explicitly includes
// nimbalyst-local/ so local plan files remain mentionable in @ typeahead, and
// clones nested in the root, which the root's ignore rules usually hide (#1449).
// Each clone is scanned under its own ignore rules.
export async function findWorkspaceFiles(dir: string): Promise<string[]> {
    const baseFiles = await runRipgrepFiles(dir);
    const nimbalystLocalPath = path.join(dir, NIMBALYST_LOCAL_DIRNAME);
    const extraFiles = existsSync(nimbalystLocalPath)
      ? await runRipgrepFiles(dir, NIMBALYST_LOCAL_DIRNAME, { noIgnore: true })
      : [];
    const nestedRepoFiles: string[] = [];
    for (const repo of await listIgnoredNestedRepositories(dir)) {
        nestedRepoFiles.push(...await runRipgrepFiles(dir, path.relative(dir, repo)));
    }

    return Array.from(new Set([...baseFiles, ...extraFiles, ...nestedRepoFiles]))
        .filter(file => {
            // Filter out binary files by extension
            const ext = path.extname(file).toLowerCase();
            return !BINARY_EXTENSIONS.has(ext);
        });
}

/** One workspace root and the directories to search in it, relative to it. */
export interface ContentSearchRoot {
    root: string;
    targets: string[];
}

/**
 * The directories a content search names on each root's ripgrep command line:
 * the root plus the clones its ignore rules hide (#1449), each once. ripgrep
 * searches a directory named explicitly even when an enclosing repo ignores it,
 * and a clone the user also attached as a root is not searched twice.
 */
export async function listContentSearchRoots(roots: string[]): Promise<ContentSearchRoot[]> {
    const uniqueRoots = Array.from(new Set(roots.map(root => path.resolve(root))));
    const nested = await Promise.all(uniqueRoots.map(root => listIgnoredNestedRepositories(root)));
    const seen = new Set(uniqueRoots);
    return uniqueRoots.map((root, index) => {
        const targets = ['.'];
        for (const repo of nested[index].map(dir => path.resolve(dir))) {
            if (seen.has(repo)) continue;
            seen.add(repo);
            targets.push(path.relative(root, repo));
        }
        return { root, targets };
    });
}

export interface ContentSearchResult {
    path: string;
    isContentMatch: true;
    matches: Array<{ line: number; text: string; start: number; end: number }>;
}

// ripgrep's --json output groups each file's matches together, so stopping at
// the first match in file N+1 keeps every match from the first N files.
async function searchRootContent(
    { root, targets }: ContentSearchRoot,
    query: string,
    typeArgs: string[],
    maxFiles: number,
): Promise<Map<string, ContentSearchResult>> {
    const rgArgs = [
        ...typeArgs,
        '-i',
        '--json',
        ...RIPGREP_EXCLUDE_ARGS_ARRAY,
        '--',
        query,
        ...targets,
    ];

    const resultsByFile = new Map<string, ContentSearchResult>();
    await streamRipgrepLines(rgArgs, root, line => {
        try {
            const item = JSON.parse(line);
            if (item.type !== 'match') return true;
            const filePath = path.join(root, item.data.path.text);
            let result = resultsByFile.get(filePath);
            if (!result) {
                if (resultsByFile.size >= maxFiles) return false;
                result = { path: filePath, isContentMatch: true, matches: [] };
                resultsByFile.set(filePath, result);
            }
            result.matches.push({
                line: item.data.line_number,
                text: item.data.lines.text.trim(),
                start: item.data.submatches[0]?.start || 0,
                end: item.data.submatches[0]?.end || item.data.lines.text.length,
            });
        } catch {
            // Skip invalid JSON lines and non-UTF-8 paths (reported as path.bytes)
        }
        return true;
    });
    return resultsByFile;
}

/**
 * One ripgrep run per root: ripgrep judges the exclude globs from a single
 * folder, which has to be the root being searched (#1349).
 */
export async function searchFileContent(
    roots: ContentSearchRoot[],
    query: string,
    { typeArgs = QUICKOPEN_FILE_TYPE_ARGS, maxFiles = CONTENT_SEARCH_MAX_FILES }: { typeArgs?: string[]; maxFiles?: number } = {},
): Promise<ContentSearchResult[]> {
    const settled = await Promise.allSettled(roots.map(root => searchRootContent(root, query, typeArgs, maxFiles)));
    // Keyed by path, so a file under two overlapping roots is listed once.
    const resultsByFile = new Map<string, ContentSearchResult>();
    const failures: unknown[] = [];
    for (const outcome of settled) {
        if (outcome.status === 'rejected') failures.push(outcome.reason);
        else for (const [file, result] of outcome.value) resultsByFile.set(file, result);
    }
    // An attached folder that is gone must not hide the other roots' matches.
    if (failures.length > 0) {
        if (failures.length === roots.length) throw failures[0];
        console.warn('[SEARCH] Content search failed for some workspace roots:', failures);
    }
    return Array.from(resultsByFile.values()).slice(0, maxFiles);
}

