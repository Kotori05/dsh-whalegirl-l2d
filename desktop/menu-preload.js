'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('petMenuAPI', {
  getState: () => ipcRenderer.invoke('pet-menu:state'),
  setSize: (percent) => ipcRenderer.invoke('pet-menu:size', percent),
  setPresentation: (patch) => ipcRenderer.invoke('pet-menu:presentation', patch),
  setAppearance: (patch) => ipcRenderer.invoke('pet-menu:appearance', patch),
  runAction: (name) => ipcRenderer.invoke('pet-menu:action', name),
  fit: (height) => ipcRenderer.invoke('pet-menu:fit', height),
  close: () => ipcRenderer.send('pet-menu:close'),
})
