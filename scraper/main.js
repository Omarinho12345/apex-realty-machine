const electron = require('electron');
const app = electron.app;
const BrowserWindow = electron.BrowserWindow;
const ipcMain = electron.ipcMain;
const shell = electron.shell;
const path = require('path');
const fs = require('fs');

let mainWindow;

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 800,
        height: 700,
        minWidth: 600,
        minHeight: 500,
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false
        },
        backgroundColor: '#1a1a2e',
        icon: path.join(__dirname, 'icon.ico'),
        autoHideMenuBar: true,
        titleBarStyle: 'default',
        show: false
    });

    mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

    mainWindow.once('ready-to-show', () => {
        mainWindow.show();
    });

    mainWindow.on('closed', () => {
        mainWindow = null;
    });
}

// App lifecycle
if (app) {
    app.whenReady().then(createWindow);

    app.on('window-all-closed', () => {
        if (process.platform !== 'darwin') {
            app.quit();
        }
    });

    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) {
            createWindow();
        }
    });
} else {
    console.error("ELECTRON APP IS UNDEFINED - Check installation");
}


// IPC Handlers
ipcMain.handle('start-scraping', async (event, { city, state }) => {
    const ScraperCore = require('./scraper-core');
    const scraper = new ScraperCore();

    try {
        // Set up progress callback
        scraper.onProgress((data) => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('scraping-progress', data);
            }
        });

        const results = await scraper.run(city, state);
        return { success: true, results };
    } catch (error) {
        return { success: false, error: error.message };
    }
});

ipcMain.handle('open-results-folder', async () => {
    const resultsPath = app.isPackaged
        ? path.dirname(process.execPath)
        : __dirname;
    shell.openPath(resultsPath);
});

ipcMain.handle('get-results-files', async () => {
    const resultsPath = app.isPackaged
        ? path.dirname(process.execPath)
        : __dirname;

    if (!fs.existsSync(resultsPath)) return [];

    const files = fs.readdirSync(resultsPath)
        .filter(f => f.startsWith('properties_') && f.endsWith('.json'))
        .sort()
        .reverse();

    return files;
});

ipcMain.handle('export-to-csv', async (event, jsonFile) => {
    const resultsPath = app.isPackaged
        ? path.dirname(process.execPath)
        : __dirname;

    const jsonPath = path.join(resultsPath, jsonFile);
    const csvPath = jsonPath.replace('.json', '.csv');

    try {
        const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));

        if (data.length === 0) {
            return { success: false, error: 'No data to export' };
        }

        const headers = ['price', 'address', 'beds', 'baths', 'sqft', 'url'];
        const csvRows = [headers.join(',')];

        for (const item of data) {
            const row = headers.map(h => {
                const val = item[h] || '';
                return `"${String(val).replace(/"/g, '""')}"`;
            });
            csvRows.push(row.join(','));
        }

        fs.writeFileSync(csvPath, csvRows.join('\n'));
        return { success: true, path: csvPath };
    } catch (error) {
        return { success: false, error: error.message };
    }
});
