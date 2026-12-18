const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("oncall", {
  refreshNow: () => ipcRenderer.invoke("refresh-now"),
  getStatus: () => ipcRenderer.invoke("get-status"),
  onStatus: (callback) => ipcRenderer.on("status", (_event, status) => callback(status)),
  getConfig: () => ipcRenderer.invoke("get-config"),
  getData: () => ipcRenderer.invoke("get-data"),
  lookupUser: (userId) => ipcRenderer.invoke("lookup-user", userId),
  lookupTeams: () => ipcRenderer.invoke("lookup-teams"),
  saveProfile: (profile) => ipcRenderer.invoke("save-profile", profile),
  moveIssue: (id, status) => ipcRenderer.invoke("move-issue", { id, status }),
  getUpdate: () => ipcRenderer.invoke("get-update"),
  installUpdate: () => ipcRenderer.invoke("install-update"),
  onUpdateReady: (callback) => ipcRenderer.on("update-ready", (_event, version) => callback(version)),
});
