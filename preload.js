'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('clipApi', {
  getState: () => ipcRenderer.invoke('clip:get-state'),
  saveState: (state) => ipcRenderer.invoke('clip:save-state', state),
  copy: (payload) => ipcRenderer.invoke('clip:copy', payload),
  readClipboardText: () => ipcRenderer.invoke('clip:read-clipboard-text'),
  exportData: () => ipcRenderer.invoke('clip:export'),
  importData: (mode) => ipcRenderer.invoke('clip:import', mode),
  openExternal: (url) => ipcRenderer.invoke('clip:open-external', url),
  onState: (callback) => {
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('clip:state', listener);
    return () => ipcRenderer.removeListener('clip:state', listener);
  },
});
