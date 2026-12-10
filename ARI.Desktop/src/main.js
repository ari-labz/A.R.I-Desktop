// ── Bootstrap: install deps before requiring anything from node_modules ───────
const fs   = require("fs")
const path = require("path")

const appDir      = path.join(__dirname, "..")
const needsInstall = !fs.existsSync(path.join(appDir, "node_modules", "electron-store"))

if (needsInstall) {
    const { execSync } = require("child_process")
    const bunPath = process.platform === "win32"
        ? path.join(process.env.USERPROFILE ?? "", ".bun", "bin", "bun.exe")
        : path.join(process.env.HOME ?? "", ".bun", "bin", "bun")
    const installer = fs.existsSync(bunPath) ? `"${bunPath}"` : "npm"
    console.log("[ARI.Desktop] Installing dependencies…")
    execSync(`${installer} install`, { cwd: appDir, stdio: "inherit" })
    console.log("[ARI.Desktop] Dependencies ready.")
}

// ── Main ──────────────────────────────────────────────────────────────────────
const { app, BrowserWindow, ipcMain, dialog, session } = require("electron")
const Store = require("electron-store")
const { readFile, readBytes, writeFile, getFileTree, getShallowTree, listDirectory, searchFiles, editFile, runCommand, findFiles, deleteFile, moveFile } = require("./fs")
const { syncProject, getStatus: getSyncStatus, setFetch: setSyncFetch } = require("./sync")
const { createAutoSync } = require("./autosync")

// The user can extend this at runtime.
const DEFAULT_COMMAND_ALLOWLIST = [
    "dotnet build", "dotnet test", "dotnet restore", "dotnet format",
    "npm run build", "npm run test", "npm test", "npm run lint",
]
const { init: initLogger, makeLogger, getLogPath } = require("./logger")

const store = new Store()
const isDev = process.env.NODE_ENV === "development"

let win
let splash
let picker
let pickerResolve = null
let currentEndpoint = null
let appReadyResolve
const appReady = new Promise(resolve => { appReadyResolve = resolve })

// So everything is captured.
initLogger(app.getPath("userData"))
const log = makeLogger("ARI.Desktop")

log.info(`ARI client starting  (electron ${process.versions.electron}, node ${process.versions.node})`)
log.info(`Platform: ${process.platform} ${process.arch}`)
log.info(`Log file: ${getLogPath()}`)
log.info(`User data: ${app.getPath("userData")}`)
log.info(`isDev: ${isDev}`)

// ── Global error capture ──────────────────────────────────────────────────────
process.on("uncaughtException", err => {
    log.error("Uncaught exception in main process", err)
})
process.on("unhandledRejection", (reason) => {
    log.error("Unhandled promise rejection in main process", reason instanceof Error ? reason : new Error(String(reason)))
})

// ── Helpers ───────────────────────────────────────────────────────────────────
function createSplash() {
    log.info("Creating splash window")
    splash = new BrowserWindow({
        width:  400,
        height: 220,
        frame:  false,
        center: true,
        resizable:       false,
        alwaysOnTop:     true,
        backgroundColor: "#223742",
        webPreferences:  { nodeIntegration: false },
    })
    splash.loadFile(path.join(__dirname, "splash.html"))
    splash.webContents.on("did-fail-load", (_e, code, desc) => {
        // Cosmetic: the main window opens whether or not it shows.
        log.warn(`Splash failed to load: ${desc} (${code})`)
    })
}

const WAIT_TIMEOUT_MS = 60_000

async function waitForAri(endpoint) {
    log.info(`Waiting for ARI server at ${endpoint} (timeout ${WAIT_TIMEOUT_MS / 1000}s) …`)
    const deadline = Date.now() + WAIT_TIMEOUT_MS
    let attempt = 0
    while (true) {
        attempt++
        try {
            const ctrl = new AbortController()
            const timer = setTimeout(() => ctrl.abort(), 4000)
            const res = await fetch(`${endpoint}/api/v1/info/ready`, { signal: ctrl.signal })
            clearTimeout(timer)
            log.info(`Health check attempt ${attempt}: HTTP ${res.status} — server reachable, loading`)
            // Any HTTP response means the origin is up; App.tsx handles the 503 boot wait.
            return
        } catch (err) {
            if (attempt === 1 || attempt % 5 === 0)
                log.info(`Health check attempt ${attempt}: ${err.name === "AbortError" ? "timed out" : "connection refused"} — ARI not up yet`)
        }

        if (Date.now() >= deadline) {
            log.warn(`ARI server did not become reachable after ${WAIT_TIMEOUT_MS / 1000}s — loading anyway`)
            return
        }
        await new Promise(r => setTimeout(r, 1000))
    }
}

async function createWindow(endpoint) {
    log.info(`Endpoint: ${endpoint}`)

    createSplash()
    // The splash keeps a window open, so the picker can close.
    if (picker && !picker.isDestroyed()) {
        picker.destroy()
        picker = null
    }
    await waitForAri(endpoint)

    log.info("Creating main window")
    win = new BrowserWindow({
        width:       1280,
        height:      800,
        minWidth:    800,
        minHeight:   600,
        titleBarStyle: "hidden",
        trafficLightPosition: { x: 12, y: 16 },
        icon: path.join(__dirname, "../assets/icon.png"),
        show: false,
        webPreferences: {
            preload:          path.join(__dirname, "preload.js"),
            contextIsolation: true,
            nodeIntegration:  false,
        },
    })

    // ── Renderer process diagnostics ──────────────────────────────────────────
    const wlog = makeLogger("ARI.Renderer")

    win.webContents.on("did-start-loading",  () => wlog.info(`Loading ${endpoint} …`))
    win.webContents.on("did-finish-load",    () => wlog.info("Page loaded successfully"))
    win.webContents.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
        wlog.error(`Page failed to load: ${desc} (${code}) — ${url}`)
        // So another server can be chosen.
        if (isMainFrame && code !== -3 && !isDev) {
            wlog.warn("Main frame failed to load — returning to server picker")
            returnToPicker()
        }
    })
    win.webContents.on("render-process-gone", (_e, details) => {
        wlog.error(`Renderer process gone: reason=${details.reason}  exitCode=${details.exitCode}`)
    })
    win.webContents.on("unresponsive", () => wlog.warn("Renderer process is unresponsive"))
    win.webContents.on("responsive",   () => wlog.info("Renderer process is responsive again"))
    win.webContents.on("console-message", (_e, level, message, line, sourceId) => {
        // 0 verbose, 1 info, 2 warning, 3 error.
        if (level >= 2) {
            const label = level === 3 ? "console.error" : "console.warn"
            wlog.warn(`[${label}] ${message}  (${sourceId}:${line})`)
        }
    })

    log.info(`Loading URL: ${endpoint}`)
    win.loadURL(endpoint)

    appReady.then(() => {
        log.info("App signalled ready — showing main window and closing splash")
        win.show()
        if (splash && !splash.isDestroyed()) {
            splash.destroy()
            splash = null
        }
    })

    // In case the app never signals ready.
    setTimeout(() => {
        log.warn("App never signalled ready after 15 s — showing window anyway (fallback)")
        appReadyResolve()
    }, 15_000)
}

// ── Server picker (choose which ARI server to connect to) ─────────────────────

function genServerId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

function loadServers() {
    let servers = store.get("servers", null)
    if (!Array.isArray(servers)) servers = []
    if (servers.length === 0) {
        const legacy = store.get("endpoint", "") || "https://a-r-i.ai"
        servers = [{ id: genServerId(), name: "My Server", url: legacy }]
    }
    if (isDev && !servers.some(s => s.url === "http://localhost:5074")) {
        servers.unshift({ id: genServerId(), name: "Local dev", url: "http://localhost:5074" })
    }
    store.set("servers", servers)
    return servers
}

function chooseEndpoint() {
    const servers = loadServers()
    if (store.get("rememberLast", false)) {
        const last = servers.find(s => s.id === store.get("lastServerId", null))
        if (last) {
            log.info(`Auto-connecting to remembered server: ${last.url}`)
            return Promise.resolve(last.url)
        }
    }
    return showPicker()
}

function showPicker() {
    log.info("Showing server picker")
    return new Promise(resolve => {
        pickerResolve = resolve
        picker = new BrowserWindow({
            width: 460, height: 480, resizable: false,
            titleBarStyle: "hidden", trafficLightPosition: { x: 16, y: 16 },
            backgroundColor: "#1b2e38",
            icon: path.join(__dirname, "../assets/icon.png"),
            webPreferences: {
                preload: path.join(__dirname, "picker-preload.js"),
                contextIsolation: true,
            },
        })
        picker.loadFile(path.join(__dirname, "picker.html"))
        picker.on("closed", () => {
            // There is nothing to fall back to.
            if (pickerResolve) {
                log.info("Picker closed without a selection — quitting")
                app.quit()
            }
            picker = null
        })
    })
}

async function returnToPicker() {
    store.set("rememberLast", false)
    if (win && !win.isDestroyed()) {
        win.destroy()
        win = null
    }
    currentEndpoint = await showPicker()
    createWindow(currentEndpoint)
    autoSync.start()
}

ipcMain.handle("servers:list", () => loadServers())
ipcMain.handle("servers:save", (_e, servers) => {
    store.set("servers", servers)
    return true
})
ipcMain.handle("servers:connect", (_e, { id, url, remember }) => {
    log.info(`servers:connect → ${url} (remember=${!!remember})`)
    store.set("lastServerId", id)
    store.set("rememberLast", !!remember)
    const resolve = pickerResolve
    pickerResolve = null
    if (picker && !picker.isDestroyed()) picker.hide()
    resolve?.(url)
})

app.whenReady().then(async () => {
    // Author credit, required on every run by ADDITIONAL-TERMS.md (Term 3). Forks keep it and may add their own after it.
    log.info(`A·R·I Desktop ${app.getVersion()} — created by Xywren — the original project: https://github.com/ari-labz/A.R.I`)
    log.info("Electron app ready")
    currentEndpoint = await chooseEndpoint()
    createWindow(currentEndpoint)
    autoSync.start()
    app.on("activate", () => {
        if (BrowserWindow.getAllWindows().filter(w => w !== splash && w !== picker).length === 0) {
            log.info("Re-creating window on activate")
            createWindow(currentEndpoint)
        }
    })
})

app.on("window-all-closed", () => {
    log.info("All windows closed")
    if (process.platform !== "darwin") {
        log.info("Quitting (non-macOS)")
        app.quit()
    }
})

// ── IPC: filesystem ───────────────────────────────────────
ipcMain.handle("fs:read", (_e, root, filePath) => {
    log.info(`fs:read  root=${root}  path=${filePath}`)
    return readFile(root, filePath)
})

ipcMain.handle("fs:read-bytes", (_e, root, filePath) => {
    log.info(`fs:read-bytes  root=${root}  path=${filePath}`)
    return readBytes(root, filePath)
})

ipcMain.handle("fs:write", (_e, root, filePath, content, allowOutside) => {
    log.info(`fs:write  root=${root}  path=${filePath}  bytes=${content?.length ?? 0}${allowOutside ? "  (outside the project, allowed)" : ""}`)
    return writeFile(root, filePath, content, allowOutside === true)
})

ipcMain.handle("fs:pick-folder", async () => {
    log.info("fs:pick-folder  opening dialog")
    const result = await dialog.showOpenDialog(win, {
        properties: ["openDirectory"],
        title:      "Select project folder",
    })
    if (result.canceled) {
        log.info("fs:pick-folder  cancelled")
        return null
    }
    log.info(`fs:pick-folder  selected: ${result.filePaths[0]}`)
    return result.filePaths[0]
})

ipcMain.handle("fs:tree", (_e, root) => {
    log.info(`fs:tree  root=${root}`)
    return getFileTree(root)
})

ipcMain.handle("fs:shallow-tree", (_e, root, depth) => {
    log.info(`fs:shallow-tree  root=${root}  depth=${depth ?? 2}`)
    return getShallowTree(root, depth ?? 2)
})

ipcMain.handle("fs:list-dir", (_e, root, dirPath, depth) => {
    log.info(`fs:list-dir  root=${root}  path=${dirPath ?? "."}  depth=${depth ?? 1}`)
    return listDirectory(root, dirPath, depth)
})

ipcMain.handle("fs:search", (_e, root, pattern, searchPath, glob, ignoreCase) => {
    log.info(`fs:search  root=${root}  pattern=${pattern}  path=${searchPath ?? "."}  glob=${glob ?? "*"}  ic=${!!ignoreCase}`)
    return searchFiles(root, pattern, searchPath, glob, ignoreCase)
})

ipcMain.handle("fs:edit", (_e, root, filePath, newString, options) => {
    const n = options && Array.isArray(options.edits) ? options.edits.length : 1
    log.info(`fs:edit  root=${root}  path=${filePath}  edits=${n}`)
    return editFile(root, filePath, newString, options)
})

ipcMain.handle("fs:run", (_e, root, command) => {
    log.info(`fs:run  root=${root}  command=${command}`)
    return runCommand(root, command)
})

ipcMain.handle("fs:find", (_e, root, pattern, searchPath) => {
    log.info(`fs:find  root=${root}  pattern=${pattern}`)
    return findFiles(root, pattern, searchPath)
})

ipcMain.handle("fs:delete", (_e, root, filePath, allowOutside) => {
    log.info(`fs:delete  root=${root}  path=${filePath}${allowOutside ? "  (outside the project, allowed)" : ""}`)
    return deleteFile(root, filePath, allowOutside === true)
})

ipcMain.handle("fs:move", (_e, root, source, destination, allowOutside) => {
    log.info(`fs:move  root=${root}  ${source} -> ${destination}${allowOutside ? "  (outside the project, allowed)" : ""}`)
    return moveFile(root, source, destination, allowOutside === true)
})

// ── IPC: command allowlist (persisted per-machine) ────────────────────────────
ipcMain.handle("cmd:get-allowlist", () => {
    const list = store.get("commandAllowlist", DEFAULT_COMMAND_ALLOWLIST)
    return Array.isArray(list) ? list : DEFAULT_COMMAND_ALLOWLIST
})
ipcMain.handle("cmd:set-allowlist", (_e, list) => {
    if (Array.isArray(list)) {
        store.set("commandAllowlist", list)
        log.info(`cmd:set-allowlist → ${list.length} entr${list.length === 1 ? "y" : "ies"}`)
    }
})

// ── IPC: config ───────────────────────────────────────────
ipcMain.handle("cfg:get-endpoint", () => {
    const ep = store.get("endpoint", "")
    log.info(`cfg:get-endpoint → "${ep}"`)
    return ep
})
ipcMain.handle("cfg:set-endpoint", (_e, url) => {
    log.info(`cfg:set-endpoint → "${url}"`)
    store.set("endpoint", url)
})

// ── IPC: project local paths (stored per-machine, not on server) ──────────────
ipcMain.handle("project:get-path", (_e, projectId) => {
    const path = store.get(`projectPaths.${projectId}`, null)
    log.info(`project:get-path  id=${projectId} → ${path ?? "null"}`)
    return path
})
ipcMain.handle("project:set-path", (_e, projectId, path) => {
    if (path === null || path === undefined) {
        store.delete(`projectPaths.${projectId}`)
        log.info(`project:set-path  id=${projectId} → cleared`)
    } else {
        store.set(`projectPaths.${projectId}`, path)
        log.info(`project:set-path  id=${projectId} → ${path}`)
    }
})

// ── IPC: window controls ──────────────────────────────────
ipcMain.handle("window:close", () => {
    log.info("IPC window:close received")
    win?.close()
})

ipcMain.handle("window:minimize", () => {
    log.info("IPC window:minimize received")
    win?.minimize()
})

ipcMain.handle("window:maximize", () => {
    if (!win) return
    if (win.isMaximized()) {
        log.info("IPC window:maximize — restoring")
        win.unmaximize()
    }
    else {
        log.info("IPC window:maximize — maximizing")
        win.maximize()
    }
})

ipcMain.handle("app:ready", () => {
    log.info("IPC app:ready received")
    appReadyResolve()
})

ipcMain.handle("app:version", () => app.getVersion())

// ── IPC: project sync ─────────────────────────────────────────────────────────
// localPath — the project's local folder (from project:get-path).

// Sync's requests are made by the window's page, which seals them with this device's key; nothing goes from here unencrypted.
// The auth headers are no longer needed: the page sends its own session cookie.
async function syncAuth() { return {} }

let sealedFetchId = 0
const sealedFetchWaiting = new Map()
ipcMain.on("e2ee:fetch-reply", (_e, id, reply) => {
    const waiting = sealedFetchWaiting.get(id)
    if (!waiting) return
    sealedFetchWaiting.delete(id)
    if (!reply.ok) return waiting.reject(new Error(reply.error || "The window could not make the request."))
    const body = reply.body ? Buffer.from(reply.body) : Buffer.alloc(0)
    waiting.resolve({
        ok: reply.status >= 200 && reply.status < 300,
        status: reply.status,
        headers: { get: name => name.toLowerCase() === "content-type" ? reply.contentType : null },
        arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
        json: async () => JSON.parse(body.toString("utf8")),
        text: async () => body.toString("utf8"),
    })
})
function windowFetch(url, init = {}) {
    if (!win || win.isDestroyed()) return Promise.reject(new Error("Sync needs the A·R·I window open."))
    const id = ++sealedFetchId
    return new Promise((resolve, reject) => {
        sealedFetchWaiting.set(id, { resolve, reject })
        setTimeout(() => { if (sealedFetchWaiting.delete(id)) reject(new Error("The window did not answer the sync request.")) }, 120000)
        const headers = { ...(init.headers || {}) }
        delete headers.Authorization; delete headers.Cookie
        win.webContents.send("e2ee:fetch", id, { url, method: init.method || "GET", headers, body: init.body ? new Uint8Array(init.body) : null })
    })
}
setSyncFetch(windowFetch)

ipcMain.handle("sync:status", async (_e, { projectId, localPath }) => {
    log.info(`sync:status  id=${projectId}  local=${localPath}`)
    if (!localPath) return { state: "no-local-path" }
    return getSyncStatus({ localPath, projectId, endpoint: currentEndpoint, auth: await syncAuth() })
})

ipcMain.handle("sync:run", async (_e, { projectId, localPath }) => {
    log.info(`sync:run  id=${projectId}  local=${localPath}`)
    if (!localPath) return { state: "no-local-path" }
    return syncProject({ localPath, projectId, endpoint: currentEndpoint, auth: await syncAuth() })
})

const autoSync = createAutoSync({
    store, log,
    endpoint: () => currentEndpoint,
    auth:     () => syncAuth(),
    notify:   (projectId, result) => { if (win && !win.isDestroyed()) win.webContents.send("sync:changed", { projectId, ...result }) },
})

ipcMain.handle("sync:watch", (_e, { projectId, localPath, on }) => {
    log.info(`sync:watch  id=${projectId}  on=${!!on}  local=${localPath}`)
    autoSync.set(projectId, localPath, !!on)
    return autoSync.isOn(projectId)
})

ipcMain.handle("window:move-by", (_e, dx, dy) => {
    const [x, y] = win.getPosition()
    win.setPosition(x + Math.round(dx), y + Math.round(dy))
})
