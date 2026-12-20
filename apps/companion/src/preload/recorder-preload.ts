import { contextBridge, ipcRenderer } from 'electron';
import type { NetschoolRecorderBridge } from './recorder-bridge.ts';

const bridge: NetschoolRecorderBridge = {
  onStop: (cb) => ipcRenderer.on('recorder:stop', cb),
  stopped: () => ipcRenderer.send('recorder:stopped'),
  onStart: (cb) => {
    ipcRenderer.on('recorder:start', (_event, opts) => cb(opts));
  },
  started: () => ipcRenderer.send('recorder:started'),
  failed: (reason: string) => ipcRenderer.send('recorder:failed', reason),
  segment: (seg) => ipcRenderer.send('recorder:segment', seg),
};

contextBridge.exposeInMainWorld('netschoolRecorder', bridge);
