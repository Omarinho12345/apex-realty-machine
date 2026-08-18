const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('scraperAPI', {
    startScraping: (city, state) => ipcRenderer.invoke('start-scraping', { city, state }),
    openResultsFolder: () => ipcRenderer.invoke('open-results-folder'),
    getResultsFiles: () => ipcRenderer.invoke('get-results-files'),
    exportToCsv: (jsonFile) => ipcRenderer.invoke('export-to-csv', jsonFile),

    // Listen for progress updates
    onProgress: (callback) => {
        ipcRenderer.on('scraping-progress', (event, data) => callback(data));
    },

    // Remove listener
    removeProgressListener: () => {
        ipcRenderer.removeAllListeners('scraping-progress');
    }
});
