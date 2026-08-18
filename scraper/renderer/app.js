// Zillow Property Scraper - UI Logic

// DOM Elements
const cityInput = document.getElementById('city-input');
const stateInput = document.getElementById('state-input');
const startBtn = document.getElementById('start-btn');
const statusText = document.getElementById('status-text');
const progressFill = document.getElementById('progress-fill');
const progressPercent = document.getElementById('progress-percent');
const propertiesCount = document.getElementById('properties-count');
const elapsedTime = document.getElementById('elapsed-time');
const resultsSection = document.getElementById('results-section');
const resultsList = document.getElementById('results-list');
const openFolderBtn = document.getElementById('open-folder-btn');
const refreshFilesBtn = document.getElementById('refresh-files');
const toast = document.getElementById('toast');
const toastMessage = document.getElementById('toast-message');

// State
let isRunning = false;
let startTime = null;
let timerInterval = null;

// Initialize
document.addEventListener('DOMContentLoaded', () => {
    loadResultsFiles();
    setupEventListeners();
    setupProgressStream();
});

function setupProgressStream() {
    const evtSource = new EventSource('/events');
    evtSource.onmessage = (event) => {
        const data = JSON.parse(event.data);
        handleProgress(data);
    };
}

function setupEventListeners() {
    // Start button
    startBtn.addEventListener('click', startScraping);

    // Enter key support
    cityInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') stateInput.focus();
    });

    stateInput.addEventListener('keypress', (e) => {
        if (e.key === 'Enter') startScraping();
    });

    // State input - auto uppercase
    stateInput.addEventListener('input', (e) => {
        e.target.value = e.target.value.toUpperCase();
    });

    // Open folder
    openFolderBtn.addEventListener('click', () => {
        fetch('/api/open-folder');
    });

    // Refresh files
    refreshFilesBtn.addEventListener('click', loadResultsFiles);
}

async function startScraping() {
    const city = cityInput.value.trim();
    const state = stateInput.value.trim().toUpperCase();

    // Validation
    if (!city) {
        showToast('Please enter a city name');
        cityInput.focus();
        return;
    }

    if (!state || state.length !== 2) {
        showToast('Please enter a 2-letter state code (e.g. OH)');
        stateInput.focus();
        return;
    }

    // Update UI for running state
    setRunningState(true);
    resetProgress();
    startTimer();

    try {
        const response = await fetch('/api/scrape', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ city, state })
        });

        const result = await response.json();

        if (result.success) {
            showToast('Scraping started! Check the other window for CAPTCHAs.');
        } else {
            updateStatus(`❌ Error: ${result.error}`, 'error');
            setRunningState(false);
            stopTimer();
        }
    } catch (error) {
        updateStatus(`❌ Error: ${error.message}`, 'error');
        setRunningState(false);
        stopTimer();
    }
}

function handleProgress(data) {
    updateStatus(data.status);
    updateProperties(data.properties);

    if (data.progress >= 0 && data.progress <= 100) {
        updateProgress(data.progress);
    }

    // Completion check
    if (data.progress === 100 || (data.status && data.status.includes('Error'))) {
        setRunningState(false);
        stopTimer();
        if (data.progress === 100) {
            loadResultsFiles();
            showToast('Scraping completed successfully!');
        }
    }

    // Handle CAPTCHA warning
    if (data.status && data.status.includes('CAPTCHA')) {
        statusText.classList.add('warning');
    } else {
        statusText.classList.remove('warning');
    }
}

function setRunningState(running) {
    isRunning = running;

    cityInput.disabled = running;
    stateInput.disabled = running;
    startBtn.disabled = running;

    if (running) {
        document.body.classList.add('scraping');
        startBtn.innerHTML = '<span class="btn-icon">⏳</span> Scraping...';
    } else {
        document.body.classList.remove('scraping');
        startBtn.innerHTML = '<span class="btn-icon">▶</span> Start Scraping';
    }
}

function resetProgress() {
    updateProgress(0);
    updateProperties(0);
    updateStatus('Starting...');
}

function updateStatus(text, type = '') {
    statusText.textContent = text;
    statusText.className = 'status-text';
    if (type) {
        statusText.classList.add(type);
    }
}

function updateProgress(percent) {
    progressFill.style.width = `${percent}%`;
    progressPercent.textContent = `${Math.round(percent)}%`;
}

function updateProperties(count) {
    propertiesCount.textContent = count.toLocaleString();
}

function startTimer() {
    startTime = Date.now();
    timerInterval = setInterval(updateTimer, 1000);
}

function stopTimer() {
    if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
    }
}

function updateTimer() {
    if (!startTime) return;

    const elapsed = Math.floor((Date.now() - startTime) / 1000);
    const minutes = Math.floor(elapsed / 60);
    const seconds = elapsed % 60;

    elapsedTime.textContent = `${minutes}:${seconds.toString().padStart(2, '0')}`;
}

async function loadResultsFiles() {
    try {
        const response = await fetch('/api/files');
        const files = await response.json();

        if (files.length > 0) {
            resultsSection.style.display = 'block';
            resultsList.innerHTML = files.slice(0, 5).map(file => `
        <div class="result-item">
          <span class="result-filename">${file}</span>
        </div>
      `).join('');
        } else {
            resultsSection.style.display = 'none';
        }
    } catch (error) {
        console.error('Error loading files:', error);
    }
}

// Removing CSV export from UI for now as it adds complexity to file serving
// Users can open the JSON files directly


function showToast(message, duration = 3000) {
    toastMessage.textContent = message;
    toast.classList.remove('hidden');
    toast.classList.add('show');

    setTimeout(() => {
        toast.classList.remove('show');
        toast.classList.add('hidden');
    }, duration);
}
