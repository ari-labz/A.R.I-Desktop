
const { execFile } = require("child_process")
const fs   = require("fs")
const os   = require("os")
const path = require("path")

// Every request goes through this, which main.js points at the window's encrypted fetch.
let fetch = globalThis.fetch
function setFetch(fn) { fetch = fn }

// ── Git helpers ───────────────────────────────────────────────────────────────

function runGit(workTree, args) {
    const ariDir = path.join(workTree, ".ariproject")
    const fullArgs = ["--git-dir", ariDir, "--work-tree", workTree, ...args]
    return new Promise((resolve, reject) => {
        execFile("git", fullArgs, { cwd: workTree }, (err, stdout, stderr) => {
            const output = (stdout + stderr).trim()
            if (err) reject(new Error(output || err.message))
            else resolve(output)
        })
    })
}

function hasAriProject(localPath) {
    return fs.existsSync(path.join(localPath, ".ariproject"))
}

// So git add --all honours it natively.
const ALWAYS_EXCLUDED = [".ariproject/", "**/.git", "**/.git-ari-hidden"]

function syncExcludeFile(localPath) {
    const ariIgnore = path.join(localPath, ".ariignore")
    const infoDir   = path.join(localPath, ".ariproject", "info")
    if (!fs.existsSync(path.join(localPath, ".ariproject"))) return
    fs.mkdirSync(infoDir, { recursive: true })
    const own = fs.existsSync(ariIgnore) ? fs.readFileSync(ariIgnore, "utf8") : ""
    fs.writeFileSync(path.join(infoDir, "exclude"), `${own}\n${ALWAYS_EXCLUDED.join("\n")}\n`)
}

async function initAriProject(localPath) {
    const ariDir = path.join(localPath, ".ariproject")
    if (fs.existsSync(ariDir)) return
    await runGit(localPath, ["init"])
    await runGit(localPath, ["commit", "--allow-empty", "-m", "Init"])
}

async function getHead(localPath) {
    try { return await runGit(localPath, ["rev-parse", "HEAD"]) }
    catch { return null }
}

// ── Commit local changes ──────────────────────────────────────────────────────

function findInnerGitDirs(dir, results = []) {
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return results }
    for (const e of entries) {
        if (!e.isDirectory()) continue
        const full = path.join(dir, e.name)
        if (e.name === ".ariproject") continue
        if (e.name === ".git") {
            results.push(full)
            continue
        }
        // Saves time.
        if (["node_modules", "bin", "obj", "dist", "devbuild"].includes(e.name)) continue
        findInnerGitDirs(full, results)
    }
    return results
}

async function commitLocalChanges(localPath) {
    syncExcludeFile(localPath)

    // git treats a folder holding .git as a submodule and won't add its files.
    const innerGitDirs = findInnerGitDirs(localPath)
    const hiddenGitDirs = innerGitDirs.map(g => g + "-ari-hidden")
    for (let i = 0; i < innerGitDirs.length; i++) {
        try { fs.renameSync(innerGitDirs[i], hiddenGitDirs[i]) } catch { /* already gone */ }
    }

    try {
        // So they don't shadow the real files.
        const lsOut = await runGit(localPath, ["ls-files", "--stage"]).catch(() => "")
        const submodulePaths = lsOut.split("\n")
            .filter(l => l.startsWith("160000"))
            .map(l => l.split("\t")[1]?.trim())
            .filter(Boolean)
        if (submodulePaths.length > 0)
            await runGit(localPath, ["rm", "--cached", "--", ...submodulePaths]).catch(() => {})

        const trackedIgnored = await runGit(localPath, ["ls-files", "--cached", "--ignored", "--exclude-standard"]).catch(() => "")
        if (trackedIgnored.trim()) {
            const paths = trackedIgnored.trim().split("\n").filter(Boolean)
            await runGit(localPath, ["rm", "--cached", "-r", "--", ...paths]).catch(() => {})
        }

        await runGit(localPath, ["add", "--all"])

        // The server refuses any push that contains one.
        for (let i = 0; i < hiddenGitDirs.length; i++) {
            try { fs.renameSync(hiddenGitDirs[i], innerGitDirs[i]) } catch { /* already restored */ }
        }

        const status = await runGit(localPath, ["status", "--porcelain"])
        // Nothing to commit.
        if (!status) return null

        const stamp = new Date().toISOString().replace("T", " ").slice(0, 16)
        await runGit(localPath, ["commit", "-m", `Sync ${stamp}`])
        return await getHead(localPath)
    } finally {
        // Even if something above threw.
        for (let i = 0; i < hiddenGitDirs.length; i++) {
            try { fs.renameSync(hiddenGitDirs[i], innerGitDirs[i]) } catch { /* already restored */ }
        }
    }
}

// ── Bundle operations ─────────────────────────────────────────────────────────

async function createBundle(localPath, serverSha) {
    const tmp = path.join(os.tmpdir(), `ari-push-${Date.now()}.bundle`)
    const rangeArgs = serverSha ? [`${serverSha}..HEAD`] : ["--all"]
    await runGit(localPath, ["bundle", "create", tmp, ...rangeArgs])
    return tmp
}

async function applyBundle(localPath, bundlePath) {
    // git refuses to fetch into the checked-out branch.
    await runGit(localPath, ["fetch", bundlePath, "HEAD:refs/heads/ari/incoming"])
    // Needed on the first sync, where no branch exists yet.
    await runGit(localPath, ["symbolic-ref", "HEAD", "refs/heads/main"])
    await runGit(localPath, ["reset", "--hard", "refs/heads/ari/incoming"])
    await runGit(localPath, ["branch", "-D", "ari/incoming"]).catch(() => {})
}

// ── Pull helper (shared by first-sync and normal behind-path) ────────────────

async function pullFromServer({ localPath, projectId, endpoint, auth, clientSha }) {
    const pullUrl = `${endpoint}/api/v1/projects/${projectId}/sync/pull${clientSha ? `?clientSha=${clientSha}` : ""}`
    const pullRes = await fetch(pullUrl, { headers: auth })
    if (!pullRes.ok) throw new Error(`Pull failed: ${pullRes.status}`)
    const arrayBuf = await pullRes.arrayBuffer()
    const tmpBundle = path.join(os.tmpdir(), `ari-pull-${Date.now()}.bundle`)
    try {
        fs.writeFileSync(tmpBundle, Buffer.from(arrayBuf))
        await applyBundle(localPath, tmpBundle)
        syncExcludeFile(localPath)
        const serverSha = await getHead(localPath)
        return { state: "pulled", serverSha }
    } finally {
        if (fs.existsSync(tmpBundle)) fs.unlinkSync(tmpBundle)
    }
}

// ── Merge (both sides changed) ────────────────────────────────────────────────

// Changes to different files merge cleanly; a clash is reported.
async function mergeFromServer({ localPath, projectId, endpoint, auth }) {
    // The server may not know our newest commits.
    const pullRes = await fetch(`${endpoint}/api/v1/projects/${projectId}/sync/pull`, { headers: auth })
    if (!pullRes.ok) throw new Error(`Pull failed: ${pullRes.status}`)
    const tmpBundle = path.join(os.tmpdir(), `ari-merge-${Date.now()}.bundle`)
    try {
        fs.writeFileSync(tmpBundle, Buffer.from(await pullRes.arrayBuffer()))
        await runGit(localPath, ["fetch", tmpBundle, "HEAD:refs/heads/ari/incoming"])
        try {
            await runGit(localPath, ["merge", "--no-edit", "-m", "Merge Ari's changes from the server", "ari/incoming"])
            return { state: "merged" }
        } catch {
            const clashing = await runGit(localPath, ["diff", "--name-only", "--diff-filter=U"]).catch(() => "")
            await runGit(localPath, ["merge", "--abort"]).catch(() => {})
            return { state: "conflict", files: clashing.split("\n").map(f => f.trim()).filter(Boolean) }
        }
    } finally {
        await runGit(localPath, ["branch", "-D", "ari/incoming"]).catch(() => {})
        if (fs.existsSync(tmpBundle)) fs.unlinkSync(tmpBundle)
    }
}

// ── High-level sync ───────────────────────────────────────────────────────────

async function syncProject({ localPath, projectId, endpoint, auth }, merged = false) {
    if (!hasAriProject(localPath)) {
        await runGit(localPath, ["init"])
        return pullFromServer({ localPath, projectId, endpoint, auth, clientSha: null })
    }

    // So local work is part of the comparison.
    await commitLocalChanges(localPath)

    const clientSha = await getHead(localPath)

    const statusUrl = `${endpoint}/api/v1/projects/${projectId}/sync/status${clientSha ? `?clientSha=${clientSha}` : ""}`
    const statusRes = await fetch(statusUrl, { headers: auth })
    if (!statusRes.ok) throw new Error(`Status check failed: ${statusRes.status}`)
    const { serverSha, ahead, behind, hasContent } = await statusRes.json()

    if (!hasContent) {
        await commitLocalChanges(localPath)
        const allBundle = await createBundle(localPath, null)
        try {
            const bundleData = fs.readFileSync(allBundle)
            const pushRes = await fetch(`${endpoint}/api/v1/projects/${projectId}/sync/push`, {
                method:  "POST",
                headers: { ...auth, "Content-Type": "application/octet-stream" },
                body: bundleData,
            })
            if (!pushRes.ok) {
                const err = await pushRes.json().catch(() => ({}))
                throw new Error(err.error ?? `Push failed: ${pushRes.status}`)
            }
            const { serverSha: newSha } = await pushRes.json()
            return { state: "pushed", serverSha: newSha }
        } finally {
            if (fs.existsSync(allBundle)) fs.unlinkSync(allBundle)
        }
    }

    if (ahead === 0 && behind === 0) return { state: "up-to-date", serverSha }

    if (ahead > 0 && behind > 0) return mergeThenSync()

    async function mergeThenSync() {
        // Still diverged after a merge, so it stops rather than looping.
        if (merged) return { state: "conflict", files: [] }
        const result = await mergeFromServer({ localPath, projectId, endpoint, auth })
        if (result.state !== "merged") return result
        return syncProject({ localPath, projectId, endpoint, auth }, true)
    }

    let tmpBundle = null
    try {
        if (ahead > 0) {
            const haveServerTip = !serverSha || await runGit(localPath, ["cat-file", "-e", `${serverSha}^{commit}`]).then(() => true, () => false)
            if (!haveServerTip) return mergeThenSync()
            tmpBundle = await createBundle(localPath, serverSha)
            const bundleData = fs.readFileSync(tmpBundle)
            const pushRes = await fetch(`${endpoint}/api/v1/projects/${projectId}/sync/push`, {
                method:  "POST",
                headers: { ...auth, "Content-Type": "application/octet-stream" },
                body: bundleData,
            })
            if (pushRes.status === 409) return mergeThenSync()
            if (!pushRes.ok) {
                const err = await pushRes.json().catch(() => ({}))
                throw new Error(err.error ?? `Push failed: ${pushRes.status}`)
            }
            const { serverSha: newSha } = await pushRes.json()
            return { state: "pushed", serverSha: newSha }
        }

        if (behind > 0) {
            return pullFromServer({ localPath, projectId, endpoint, auth, clientSha })
        }

        return { state: "up-to-date", serverSha }
    } finally {
        if (tmpBundle && fs.existsSync(tmpBundle)) fs.unlinkSync(tmpBundle)
    }
}

async function getStatus({ localPath, projectId, endpoint, auth }) {
    if (!hasAriProject(localPath)) return { state: "uninitialized" }

    const clientSha = await getHead(localPath)
    const url = `${endpoint}/api/v1/projects/${projectId}/sync/status${clientSha ? `?clientSha=${clientSha}` : ""}`
    const res = await fetch(url, { headers: auth })
    if (!res.ok) return { state: "error", message: `HTTP ${res.status}` }

    const { serverSha, ahead, behind, hasContent } = await res.json()

    if (!hasContent) return { state: "uninitialized", serverSha, clientSha }

    if (ahead > 0 && behind > 0) return { state: "conflict", ahead, behind, serverSha, clientSha }
    if (ahead > 0)  return { state: "ahead",    ahead,  serverSha, clientSha }
    if (behind > 0) return { state: "behind",   behind, serverSha, clientSha }
    // The working tree may still hold uncommitted files.
    syncExcludeFile(localPath)
    const dirty = await runGit(localPath, ["status", "--porcelain"]).catch(() => "")
    if (dirty) return { state: "dirty", serverSha, clientSha }
    return { state: "up-to-date", serverSha, clientSha }
}

module.exports = { syncProject, getStatus, initAriProject, hasAriProject, setFetch }
