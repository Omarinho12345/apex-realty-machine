const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const path = require('path');
const fs = require('fs');
const ScraperCore = require('./scraper-core');

const app = express();
const PORT = 3000;

app.use(cors());
app.use(bodyParser.json());
app.use(express.static(path.join(__dirname, 'renderer')));

let scraperInstance = null;
let currentProgress = { status: 'Ready', progress: 0, properties: 0 };

// SSE endpoint for progress updates
app.get('/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const sendUpdate = (data) => {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    // Send current state immediately
    sendUpdate(currentProgress);

    // Poll for updates (simple way to bridge ScraperCore callbacks to SSE)
    const interval = setInterval(() => {
        sendUpdate(currentProgress);
    }, 500);

    req.on('close', () => {
        clearInterval(interval);
    });
});


app.post('/api/scrape', async (req, res) => {
    const { city, state } = req.body;

    if (scraperInstance) {
        return res.status(409).json({ error: 'Scraper already running' });
    }

    try {
        scraperInstance = new ScraperCore();

        // reset progress
        currentProgress = { status: 'Starting...', progress: 0, properties: 0 };

        scraperInstance.onProgress((data) => {
            currentProgress = data;
        });

        // Run in background
        scraperInstance.run(city, state)
            .then((result) => {
                scraperInstance = null;
                currentProgress = {
                    status: `✅ Complete! Found ${result.count} properties`,
                    progress: 100,
                    properties: result.count,
                    filename: result.filename
                };
            })
            .catch((err) => {
                scraperInstance = null;
                currentProgress = {
                    status: `❌ Error: ${err.message}`,
                    progress: 0,
                    properties: 0
                };
            });

        res.json({ success: true, message: 'Scraping started' });

    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

app.get('/api/files', (req, res) => {
    const dir = path.dirname(process.execPath);
    // If running from source, use cwd
    const searchDir = process.pkg ? dir : __dirname;

    try {
        const files = fs.readdirSync(searchDir)
            .filter(f => f.startsWith('properties_') && f.endsWith('.json'))
            .sort()
            .reverse();
        res.json(files);
    } catch (e) {
        res.json([]);
    }
});

app.get('/api/open-folder', (req, res) => {
    const dir = path.dirname(process.execPath);
    const searchDir = process.pkg ? dir : __dirname;
    require('child_process').exec(`start "" "${searchDir}"`);
    res.json({ success: true });
});

app.listen(PORT, () => {
    const url = `http://localhost:${PORT}`;
    console.log('\n==================================================');
    console.log(` SERVER STARTED AT: ${url}`);
    console.log('==================================================\n');

    // Native Windows browser open - safer for pkg
    if (process.platform === 'win32') {
        require('child_process').exec(`start ${url}`);
    }

    console.log('\n--------------------------------------------------');
    console.log(`IF BROWSER DOES NOT OPEN AUTOMATICALLY:`);
    console.log(`PLEASE OPEN THIS URL IN YOUR BROWSER: ${url}`);
    console.log('--------------------------------------------------\n');
});
