const { contextBridge, ipcRenderer } = require("electron")

contextBridge.exposeInMainWorld("electronBridge", {
    platform:     process.platform,
    readFile:     (root, path)          => ipcRenderer.invoke("fs:read",           root, path),
    readBytes:    (root, path)          => ipcRenderer.invoke("fs:read-bytes",     root, path),
    writeFile:    (root, path, content, allowOutside) => ipcRenderer.invoke("fs:write", root, path, content, allowOutside),
    pickFolder:   ()                    => ipcRenderer.invoke("fs:pick-folder"),
    getFileTree:      (root)                => ipcRenderer.invoke("fs:tree",           root),
    getShallowTree:   (root, depth)         => ipcRenderer.invoke("fs:shallow-tree",   root, depth),
    getEndpoint:  ()                    => ipcRenderer.invoke("cfg:get-endpoint"),
    setEndpoint:  (url)                 => ipcRenderer.invoke("cfg:set-endpoint",  url),
    getLocalPath:  (projectId)                       => ipcRenderer.invoke("project:get-path",  projectId),
    setLocalPath:  (projectId, path)                 => ipcRenderer.invoke("project:set-path",  projectId, path),
    listDirectory: (root, dirPath, depth)             => ipcRenderer.invoke("fs:list-dir",        root, dirPath, depth),
    searchFiles:   (root, pattern, searchPath, glob, ignoreCase) => ipcRenderer.invoke("fs:search", root, pattern, searchPath, glob, ignoreCase),
    editFile:      (root, filePath, newStr, options) => ipcRenderer.invoke("fs:edit",     root, filePath, newStr, options),
    runCommand:          (root, command) => ipcRenderer.invoke("fs:run",            root, command),
    findFiles:           (root, pattern, searchPath) => ipcRenderer.invoke("fs:find",   root, pattern, searchPath),
    deleteFile:          (root, filePath, allowOutside)            => ipcRenderer.invoke("fs:delete", root, filePath, allowOutside),
    moveFile:            (root, source, destination, allowOutside) => ipcRenderer.invoke("fs:move",   root, source, destination, allowOutside),
    getCommandAllowlist: ()              => ipcRenderer.invoke("cmd:get-allowlist"),
    setCommandAllowlist: (list)          => ipcRenderer.invoke("cmd:set-allowlist", list),
    moveWindowBy:   (dx, dy) => ipcRenderer.invoke("window:move-by",  dx, dy),
    closeWindow:    ()       => ipcRenderer.invoke("window:close"),
    minimizeWindow: ()       => ipcRenderer.invoke("window:minimize"),
    maximizeWindow: ()       => ipcRenderer.invoke("window:maximize"),
    markReady:    ()                    => ipcRenderer.invoke("app:ready"),
    getVersion:   ()                    => ipcRenderer.invoke("app:version"),
    syncStatus:   (args)                => ipcRenderer.invoke("sync:status", args),
    syncRun:      (args)                => ipcRenderer.invoke("sync:run",    args),
    syncWatch:    (args)                => ipcRenderer.invoke("sync:watch",  args),
    // The page answers sync's requests through its encrypted fetch, since only the page holds this device's key.
    onSealedFetch: (handler) => {
        ipcRenderer.on("e2ee:fetch", async (_e, id, req) => {
            try { ipcRenderer.send("e2ee:fetch-reply", id, { ok: true, ...(await handler(req)) }) }
            catch (err) { ipcRenderer.send("e2ee:fetch-reply", id, { ok: false, error: String(err && err.message || err) }) }
        })
    },
    // Returns a function that stops listening.
    onSyncChanged: (callback) => {
        const listener = (_e, data) => callback(data)
        ipcRenderer.on("sync:changed", listener)
        return () => ipcRenderer.removeListener("sync:changed", listener)
    },
})
