const fs   = require("fs")
const path = require("path")
const { exec } = require("child_process")

const BINARY_EXTS = new Set([
    ".zip", ".gz", ".tar", ".rar", ".7z", ".bz2", ".xz",
    ".exe", ".dll", ".so", ".dylib", ".lib", ".a", ".o",
    ".bin", ".dat", ".db", ".sqlite", ".pak",
    ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".svg",
    ".mp3", ".mp4", ".wav", ".ogg", ".flac", ".mov", ".avi",
    ".pdf", ".wasm",
])

const IGNORED_DIRS = new Set([
    "node_modules", ".git", "bin", "obj", "dist", "build",
    ".DS_Store", "__pycache__", ".next", ".nuxt",
    ".idea", ".vs", ".vscode", "coverage", "out", "target",
    "vendor", "packages", ".gradle", "Pods",
    // Never source code.
    "Models", "Voices", "External",
    // Compiled and hashed artifacts, not source.
    "devbuild",
    // Compiled bundles and minified libraries, not source.
    "wwwroot", "assets",
])

const SOURCE_EXTS = new Set([
    ".cs", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
    ".json", ".jsonc",
    ".md", ".txt", ".rst",
    ".yaml", ".yml", ".toml", ".ini", ".conf", ".env",
    ".sh", ".bash", ".zsh", ".fish", ".ps1", ".psm1",
    ".css", ".scss", ".less", ".sass",
    ".html", ".htm", ".razor", ".cshtml", ".svelte", ".vue",
    ".xml", ".csproj", ".sln", ".props", ".targets",
    ".py", ".pyi", ".go", ".rs", ".cpp", ".cc", ".cxx",
    ".c", ".h", ".hpp", ".java", ".kt", ".kts", ".swift",
    ".rb", ".php", ".lua", ".ex", ".exs", ".hs", ".ml",
    ".sql", ".graphql", ".gql", ".proto",
    ".dockerfile", ".dockerignore", ".gitignore", ".gitattributes",
    ".editorconfig", ".eslintrc", ".prettierrc",
])

// An antivirus or indexer can briefly hold a file just touched.
function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
const TRANSIENT = new Set(["EACCES", "EPERM", "EBUSY", "ETXTBSY"])
function readFileSyncRetry(abs) {
    for (let attempt = 0; ; attempt++) {
        try { return fs.readFileSync(abs, "utf8") }
        catch (e) { if (attempt < 3 && TRANSIENT.has(e.code)) { sleepSync(40 * (attempt + 1)); continue } throw e }
    }
}
function writeFileSyncRetry(abs, data) {
    for (let attempt = 0; ; attempt++) {
        try { return fs.writeFileSync(abs, data, "utf8") }
        catch (e) { if (attempt < 3 && TRANSIENT.has(e.code)) { sleepSync(40 * (attempt + 1)); continue } throw e }
    }
}

const READ_MAX_BYTES = 24000


// So a project at /code/app doesn't let /code/app-other through.
function isInside(root, abs) {
    const absRoot = path.resolve(root)
    return abs === absRoot || abs.startsWith(absRoot + path.sep)
}

const NEVER_WRITABLE = [
    p => p.split(path.sep).includes(".ssh"),
    p => p.split(path.sep).includes("Keychains"),
    p => path.basename(p) === "secrets.env",
]

// So the app can ask the owner and try again with permission.
function writablePath(root, filePath, allowOutside = false) {
    const abs = path.resolve(root, filePath)
    if (isInside(root, abs)) return abs
    if (NEVER_WRITABLE.some(test => test(abs))) throw new Error(`ARI can't change ${abs}: it holds keys or secrets.`)
    if (!allowOutside) throw new Error(`OUTSIDE_PROJECT: ${abs} is outside the project folder, so changing it needs your permission.`)
    return abs
}

function displayPath(root, abs) {
    return isInside(root, abs) ? path.relative(path.resolve(root), abs) : abs
}

function readFile(root, filePath) {
    const abs = path.resolve(root, filePath)
    try {
        const stat = fs.statSync(abs)
        if (stat.isDirectory())
            return `'${filePath}' is a directory, not a file. Use list_directory to see what is in it.`
        const size = stat.size
        if (size > READ_MAX_BYTES)
            return `This file is too large to read (${size.toLocaleString()} bytes). Use search_files to locate the specific lines you need, then read a narrow range with start_line/end_line.`
    } catch { /* file not found — let readFileSyncRetry surface the error */ }
    return readFileSyncRetry(abs)
}

function writeFile(root, filePath, content, allowOutside = false) {
    const abs = writablePath(root, filePath, allowOutside)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSyncRetry(abs, content)
}

// So images and other binary files arrive intact.
function readBytes(root, filePath) {
    const abs = path.resolve(root, filePath)
    for (let attempt = 0; ; attempt++) {
        try { return fs.readFileSync(abs).toString("base64") }
        catch (e) { if (attempt < 3 && TRANSIENT.has(e.code)) { sleepSync(40 * (attempt + 1)); continue } throw e }
    }
}

function buildTree(dir, root, results = []) {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) }
    catch { return results }

    for (const entry of entries) {
        if (entry.name.startsWith(".") && entry.name !== ".env") continue
        if (IGNORED_DIRS.has(entry.name)) continue

        const abs = path.join(dir, entry.name)
        const rel = path.relative(root, abs)

        if (entry.isDirectory()) {
            buildTree(abs, root, results)
        } else {
            const ext = path.extname(entry.name).toLowerCase()
            if (SOURCE_EXTS.has(ext) || SOURCE_EXTS.has(entry.name.toLowerCase())) {
                results.push(rel)
            }
        }
    }
    return results
}

function getFileTree(root) {
    return buildTree(path.resolve(root), path.resolve(root))
}

function buildShallowTree(dir, root, maxDepth, currentDepth = 0, lines = []) {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) }
    catch { return lines }

    const indent = "  ".repeat(currentDepth)
    for (const entry of entries) {
        if (entry.name.startsWith(".") && entry.name !== ".env") continue
        if (IGNORED_DIRS.has(entry.name)) continue
        const abs = path.join(dir, entry.name)
        if (!entry.isDirectory()) continue
        let fileCount = 0
        try {
            const children = fs.readdirSync(abs, { withFileTypes: true })
            for (const c of children) {
                if (c.isDirectory()) continue
                if (c.name.startsWith(".") && c.name !== ".env") continue
                const ext = path.extname(c.name).toLowerCase()
                if (SOURCE_EXTS.has(ext) || SOURCE_EXTS.has(c.name.toLowerCase())) fileCount++
            }
        } catch { /* ignore */ }
        const countHint = fileCount > 0 ? `  (${fileCount} file${fileCount === 1 ? "" : "s"})` : ""
        lines.push(`${indent}${entry.name}/${countHint}`)
        if (currentDepth < maxDepth - 1) {
            buildShallowTree(abs, root, maxDepth, currentDepth + 1, lines)
        }
    }
    return lines
}

function getShallowTree(root, depth = 2) {
    return buildShallowTree(path.resolve(root), path.resolve(root), depth)
}

function listDirectory(root, dirPath, depth) {
    const abs = path.resolve(root, dirPath ?? ".")
    let entries
    try { entries = fs.readdirSync(abs, { withFileTypes: true }) }
    catch (e) { throw new Error(`Directory not found: ${dirPath}`) }

    const d = typeof depth === "number" && depth > 0 ? depth : 1
    if (d <= 1) {
        return entries
            .filter(e => !e.name.startsWith(".") || e.name === ".env")
            .sort((a, b) => a.name.localeCompare(b.name))
            .map(e => {
                if (!e.isDirectory()) return e.name
                const childAbs = path.join(abs, e.name)
                let fc = 0
                try {
                    const ch = fs.readdirSync(childAbs, { withFileTypes: true })
                    for (const c of ch) {
                        if (c.isDirectory()) continue
                        const ext = path.extname(c.name).toLowerCase()
                        if (SOURCE_EXTS.has(ext) || SOURCE_EXTS.has(c.name.toLowerCase())) fc++
                    }
                } catch { /* ignore */ }
                return fc > 0 ? `${e.name}/  (${fc} file${fc === 1 ? "" : "s"})` : `${e.name}/`
            })
    }
    const rootAbs = path.resolve(root)
    const results = []
    function recurse(dir, curDepth, indent) {
        let ents
        try { ents = fs.readdirSync(dir, { withFileTypes: true }) }
        catch { return }
        const sorted = ents
            .filter(e => !e.name.startsWith(".") || e.name === ".env")
            .sort((a, b) => a.name.localeCompare(b.name))
        for (const e of sorted) {
            if (IGNORED_DIRS.has(e.name)) continue
            if (e.isDirectory()) {
                results.push(`${indent}${e.name}/`)
                if (curDepth < d) recurse(path.join(dir, e.name), curDepth + 1, indent + "  ")
            } else {
                results.push(`${indent}${e.name}`)
            }
        }
    }
    recurse(abs, 1, "")
    return results
}

// Mirrors the C# SearchFiles tool so both behave alike.
function searchFiles(root, pattern, searchPath, glob, ignoreCase) {
    const absSearch = path.resolve(root, searchPath ?? ".")

    let regex
    try { regex = new RegExp(pattern, ignoreCase ? "i" : "") }
    catch (e) { return [`Invalid regular expression: ${e.message}`] }

    const results = []
    const globExt = (glob && glob !== "*" && glob.startsWith("*.")) ? glob.slice(1) : null
    let truncated = false

    function search(dir) {
        if (truncated) return
        let entries
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const entry of entries) {
            if (truncated) return
            if (entry.name.startsWith(".") && entry.name !== ".env") continue
            if (IGNORED_DIRS.has(entry.name)) continue
            const abs = path.join(dir, entry.name)
            if (entry.isDirectory()) {
                search(abs)
                continue
            }
            if (globExt && !entry.name.endsWith(globExt)) continue
            if (BINARY_EXTS.has(path.extname(entry.name).toLowerCase())) continue
            let lines
            try { lines = fs.readFileSync(abs, "utf8").split("\n") } catch { continue }
            for (let i = 0; i < lines.length; i++) {
                if (regex.test(lines[i])) {
                    results.push(`${displayPath(root, abs)}:${i + 1}: ${lines[i].trim()}`)
                    if (results.length >= 200) {
                        truncated = true
                        break
                    }
                }
            }
        }
    }
    search(absSearch)
    if (truncated) results.push("... (truncated at 200 matches — narrow with path or glob)")
    return results
}

const padLine = n => String(n).padStart(6)

// Models wrap numbers in stray quotes or whitespace.
function toLine(v) {
    if (v == null) return null
    const cleaned = String(v).replace(/[^0-9-]/g, "")
    if (cleaned === "" || cleaned === "-") return null
    const n = parseInt(cleaned, 10)
    return Number.isFinite(n) ? n : null
}

// A weaker model copies the line-number prefixes into its edits.
function stripLineNumberPrefix(s) {
    const re       = /^\s*\d+:\s?/
    const lines    = s.split("\n")
    const nonEmpty = lines.filter(l => l.trim().length > 0)
    if (nonEmpty.length === 0 || !nonEmpty.every(l => re.test(l))) return null
    return lines.map(l => l.replace(re, "")).join("\n")
}

function editFile(root, filePath, newString, options = {}) {
    const abs = writablePath(root, filePath, options.allowOutside === true)
    const content = readFileSyncRetry(abs)

    const rawEdits = Array.isArray(options.edits) && options.edits.length > 0
        ? options.edits
        : [{ new_string: newString, start_line: options.startLine, end_line: options.endLine }]

    const nl   = content.includes("\r\n") ? "\r\n" : "\n"
    const norm = s => String(s ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")
    const buf0 = norm(content)

    // So a 1-based line range maps to a character span.
    const lineStarts = [0]
    for (let i = 0; i < buf0.length; i++) if (buf0[i] === "\n") lineStarts.push(i + 1)
    const totalLines = lineStarts.length

    // Resolved against buf0.
    const spans = []
    let anyPrefixed = false
    const multi = rawEdits.length > 1

    for (let idx = 0; idx < rawEdits.length; idx++) {
        const e = rawEdits[idx]
        const label = multi ? ` (edit ${idx + 1} of ${rawEdits.length})` : ""

        const s  = toLine(e.start_line)
        const en = toLine(e.end_line) ?? s
        if (s === null)
            return { ok: false, error: `edit_file requires start_line and end_line${label} to edit ${filePath} — these are the 1-based line numbers shown by read_file. Re-read the file if you don't have them, then edit by line number.` }
        if (s < 1 || s > totalLines || en < s || en > totalLines)
            return { ok: false, error: `start_line/end_line ${s}-${en} is out of range${label} — ${filePath} has ${totalLines} lines. Re-read the file for current line numbers.` }
        const sNew = stripLineNumberPrefix(norm(e.new_string))
        let rep = sNew !== null ? sNew : norm(e.new_string)
        if (sNew !== null) anyPrefixed = true
        const offStart = lineStarts[s - 1]
        let offEnd, hadNL
        // Includes line en's newline.
        if (en < totalLines) { offEnd = lineStarts[en]; hadNL = true }
        else {
            offEnd = buf0.length
            hadNL = false
        }
        // Keeps the file line-delimited.
        if (rep.length > 0 && hadNL && !rep.endsWith("\n")) rep += "\n"
        spans.push({ start: offStart, len: offEnd - offStart, rep })
    }

    // All spans are against buf0, so offsets are comparable.
    spans.sort((a, b) => a.start - b.start)
    for (let i = 1; i < spans.length; i++)
        if (spans[i].start < spans[i - 1].start + spans[i - 1].len)
            return { ok: false, error: `Edits overlap in ${filePath} — two edits target the same region. Combine them into one edit.` }

    const firstStart  = spans.length ? spans[0].start : 0
    const firstRepLen = spans.length ? spans[0].rep.length : 0

    // Highest offset first, so lower offsets are unaffected.
    let buf = buf0
    for (const sp of [...spans].sort((a, b) => b.start - a.start))
        buf = buf.slice(0, sp.start) + sp.rep + buf.slice(sp.start + sp.len)

    writeFileSyncRetry(abs, buf.split("\n").join(nl))

    const uLines = buf.split("\n")
    const tags   = []
    if (anyPrefixed) tags.push("stripped line-number prefixes")
    const note   = tags.length ? ` (${tags.join("; ")})` : ""

    if (multi)
        return { ok: true, message: `Successfully edited ${filePath}.${note} Applied ${rawEdits.length} edits (${spans.length} replacements). File is now ${uLines.length} lines.` }

    const editLine = buf.slice(0, firstStart).split("\n").length - 1
    const newCount = firstRepLen === 0 ? 1 : buf.slice(firstStart, firstStart + firstRepLen).split("\n").length
    const from     = Math.max(0, editLine - 5)
    const to       = Math.min(uLines.length - 1, editLine + newCount + 4)
    const snippet  = uLines.slice(from, to + 1).map((l, i) => `${padLine(from + i + 1)}: ${l}`).join("\n")
    const replNote = spans.length > 1 ? ` (${spans.length} occurrences replaced)` : ""
    return {
        ok: true,
        message: `Successfully edited ${filePath}.${note}${replNote} File is now ${uLines.length} lines.\n\n` +
                 `[Updated context — lines ${from + 1}–${to + 1}]\n\`\`\`\n${snippet}\n\`\`\``
    }
}

// Never throws, so the caller always gets an answer to send back.
function runCommand(root, command, timeoutMs = 120000) {
    const cwd = path.resolve(root)
    return new Promise((resolve) => {
        exec(command, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
            (err, stdout, stderr) => {
                resolve({
                    code:     err && typeof err.code === "number" ? err.code : (err ? 1 : 0),
                    stdout:   stdout ?? "",
                    stderr:   stderr ?? "",
                    timedOut: !!(err && err.killed),
                })
            })
    })
}

function globToRegex(glob) {
    let re = "^"
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i]
        if (c === "*") { if (glob[i + 1] === "*") { re += ".*"; i++ } else re += "[^/]*" }
        else if (c === "?") re += "[^/]"
        else if (".()+|^$\\{}[]".includes(c)) re += "\\" + c
        else re += c
    }
    return new RegExp(re + "$", "i")
}

function findFiles(root, pattern, searchPath) {
    const absRoot = path.resolve(root)
    const base    = searchPath ? path.resolve(root, searchPath) : absRoot
    const inside  = isInside(root, base)
    const rx = globToRegex(pattern)
    const results = []
    for (const rel of buildTree(base, inside ? absRoot : base)) {
        const name = rel.split("/").pop()
        if (rx.test(rel) || rx.test(name)) {
            results.push(inside ? rel : path.join(base, rel))
            if (results.length >= 200) break
        }
    }
    return results.sort()
}

function deleteFile(root, filePath, allowOutside = false) {
    const abs = writablePath(root, filePath, allowOutside)
    if (!fs.existsSync(abs)) return { ok: false, error: `File not found: ${filePath}` }
    fs.rmSync(abs, { force: false })
    return { ok: true }
}

function moveFile(root, source, destination, allowOutside = false) {
    const absSrc  = writablePath(root, source, allowOutside)
    const absDst  = writablePath(root, destination, allowOutside)
    if (!fs.existsSync(absSrc)) return { ok: false, error: `Source not found: ${source}` }
    if (fs.existsSync(absDst))  return { ok: false, error: `Destination already exists: ${destination}` }
    fs.mkdirSync(path.dirname(absDst), { recursive: true })
    fs.renameSync(absSrc, absDst)
    return { ok: true }
}

module.exports = { readFile, readBytes, writeFile, getFileTree, getShallowTree, listDirectory, searchFiles, editFile, runCommand, findFiles, deleteFile, moveFile }
