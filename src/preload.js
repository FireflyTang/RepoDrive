'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');
const uploadAvailable = process.platform === 'darwin' || process.platform === 'linux';

const api = {
  info: () => ipcRenderer.invoke('app:info'),
  clearFiles:(repository)=>ipcRenderer.invoke('repo:clearFiles',repository),
  clearHistory:(repository)=>ipcRenderer.invoke('repo:clearHistory',repository),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (value) => ipcRenderer.invoke('settings:save', value),
  connect: () => ipcRenderer.invoke('repo:connect'),
  listClipboard: () => ipcRenderer.invoke('clipboard:list'),
  previewClipboard: (id, full = false) => ipcRenderer.invoke('clipboard:preview', id, full),
  showClipboardImage: (id) => ipcRenderer.invoke('clipboard:showImage', id),
  copyClipboard: (id) => ipcRenderer.invoke('clipboard:copy', id),
  deleteClipboard: (id) => ipcRenderer.invoke('clipboard:delete', id),
  sync: () => ipcRenderer.invoke('repo:sync'),
  retryPush: () => ipcRenderer.invoke('repo:retryPush'),
  list: (path) => ipcRenderer.invoke('repo:list', path),
  copyText: (item) => ipcRenderer.invoke('repo:copyText', item),
  download: (item) => ipcRenderer.invoke('repo:download', item),
  delete: (item) => ipcRenderer.invoke('repo:delete', item),
  onTransferProgress: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('transfer:progress', listener);
    return () => ipcRenderer.removeListener('transfer:progress', listener);
  }
};

// Windows preload never exposes any upload function to renderer code.
if (uploadAvailable) {
  api.uploadFiles = (path) => ipcRenderer.invoke('repo:uploadFiles', path);
  api.uploadDirectory = (path) => ipcRenderer.invoke('repo:uploadDirectory', path);
  api.getPathForFile = (file) => webUtils.getPathForFile(file);
  api.uploadDropped = (paths) => ipcRenderer.invoke('repo:uploadDropped', paths);
  api.cancelUpload = () => ipcRenderer.invoke('repo:cancelUpload');
  api.uploadClipboard = (path) => ipcRenderer.invoke('repo:uploadClipboard', path);
  api.deleteBatch = (items) => ipcRenderer.invoke('repo:deleteBatch', items);
  api.rename = (item, newName) => ipcRenderer.invoke('repo:rename', item, newName);
}

contextBridge.exposeInMainWorld('repoDrive', Object.freeze(api));
