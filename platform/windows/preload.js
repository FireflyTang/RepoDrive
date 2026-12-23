'use strict';

const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('repoDrive', Object.freeze({
  getSettings:()=>ipcRenderer.invoke('settings:get'),
  saveSettings:(value)=>ipcRenderer.invoke('settings:save',value),
  connect:()=>ipcRenderer.invoke('repo:connect'),
  listClipboard:()=>ipcRenderer.invoke('clipboard:list'),
  previewClipboard: (id, full = false) => ipcRenderer.invoke('clipboard:preview', id, full),
  showClipboardImage: (id) => ipcRenderer.invoke('clipboard:showImage', id),
  copyClipboard:(id)=>ipcRenderer.invoke('clipboard:copy',id),
  sync:()=>ipcRenderer.invoke('repo:sync'),
  list:(remotePath)=>ipcRenderer.invoke('repo:list',remotePath),
  copyText: (item) => ipcRenderer.invoke('repo:copyText', item),
  download:(item)=>ipcRenderer.invoke('repo:download',item),
  onProgress:(callback)=>{const listener=(_event,value)=>callback(value);ipcRenderer.on('download:progress',listener);return()=>ipcRenderer.removeListener('download:progress',listener);}
}));
