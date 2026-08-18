const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const AnonymizeUAPlugin = require('puppeteer-extra-plugin-anonymize-ua');
const fs = require('fs');
const path = require('path');

puppeteer.use(StealthPlugin());
puppeteer.use(AnonymizeUAPlugin());

class ScraperCore {
    constructor() {
        this.progressCallback = null;
        this.browser = null;
        this.page = null;
        this.allProperties = new Map();
    }

    onProgress(callback) {
        this.progressCallback = callback;
    }

    sendProgress(data) {
        if (this.progressCallback) {
            this.progressCallback(data);
        }
    }

    async run(city, state) {
        state = state.toUpperCase();
        const citySlug = city.replace(/ /g, '-');
        const usersSearchTerm = `${city}, ${state}`;

        this.sendProgress({
            status: 'Starting browser...',
            progress: 0,
            properties: 0
        });

        // Get user data directory - use app path for packaged app
        const userDataDir = path.join(
            process.env.PORTABLE_EXECUTABLE_DIR || process.cwd(),
            'user_data'
        );

        const executablePath = this.findChromePath();
        if (!executablePath) {
            throw new Error('Chrome executable not found! Please check chromium folder.');
        }

        this.browser = await puppeteer.launch({
            headless: false,
            defaultViewport: null,
            userDataDir: userDataDir,
            executablePath: executablePath,
            args: [
                '--start-maximized',
                '--disable-blink-features=AutomationControlled',
                '--no-sandbox',
                '--disable-setuid-sandbox'
            ]
        });

        this.page = await this.browser.newPage();

        // Price ranges to iterate over
        const priceRanges = [
            { min: 0, max: 100000 },
            { min: 100000, max: 200000 },
            { min: 200000, max: 300000 },
            { min: 300000, max: 400000 },
            { min: 400000, max: 500000 },
            { min: 500000, max: 600000 },
            { min: 600000, max: 800000 },
            { min: 800000, max: 1000000 },
            { min: 1000000, max: null }
        ];

        this.allProperties = new Map();
        let baseState = null;
        let regionSelection = null;

        // Navigate to city page
        this.sendProgress({
            status: `Navigating to ${usersSearchTerm}...`,
            progress: 5,
            properties: 0
        });

        try {
            await this.page.goto(`https://www.zillow.com/${citySlug}-${state.toLowerCase()}/`, {
                waitUntil: 'networkidle2',
                timeout: 60000
            });

            // Check for CAPTCHA
            await this.handleCaptcha();
            await new Promise(r => setTimeout(r, 3000));

            // Extract searchQueryState
            const pageData = await this.page.evaluate(() => {
                const nextData = document.getElementById('__NEXT_DATA__');
                if (nextData) {
                    try {
                        const json = JSON.parse(nextData.textContent);
                        const pageProps = json?.props?.pageProps;
                        return {
                            searchQueryState: pageProps?.searchQueryState || null,
                            regionSelection: pageProps?.searchQueryState?.regionSelection || null
                        };
                    } catch (e) { }
                }
                return { searchQueryState: null, regionSelection: null };
            });

            baseState = pageData.searchQueryState;
            regionSelection = pageData.regionSelection;

            if (baseState) {
                this.sendProgress({
                    status: 'Successfully extracted search state',
                    progress: 10,
                    properties: 0
                });
            }
        } catch (e) {
            this.sendProgress({
                status: `Error loading page: ${e.message}`,
                progress: 5,
                properties: 0
            });
        }

        // Try direct search if needed
        if (!baseState || !regionSelection) {
            this.sendProgress({
                status: 'Trying direct search...',
                progress: 8,
                properties: 0
            });

            try {
                await this.page.goto(`https://www.zillow.com/homes/${city.replace(/ /g, '-')}-${state}_rb/`, {
                    waitUntil: 'networkidle2',
                    timeout: 60000
                });

                await this.handleCaptcha();
                await new Promise(r => setTimeout(r, 3000));

                const pageData = await this.page.evaluate(() => {
                    const nextData = document.getElementById('__NEXT_DATA__');
                    if (nextData) {
                        try {
                            const json = JSON.parse(nextData.textContent);
                            const pageProps = json?.props?.pageProps;
                            return {
                                searchQueryState: pageProps?.searchQueryState || null,
                                regionSelection: pageProps?.searchQueryState?.regionSelection || null
                            };
                        } catch (e) { }
                    }
                    return { searchQueryState: null, regionSelection: null };
                });

                if (pageData.searchQueryState) {
                    baseState = pageData.searchQueryState;
                    regionSelection = pageData.regionSelection;
                }
            } catch (e) {
                console.log('Error with direct search:', e.message);
            }
        }

        // Fallback state
        if (!baseState) {
            baseState = {
                "pagination": {},
                "usersSearchTerm": usersSearchTerm,
                "isMapVisible": true,
                "filterState": {
                    "sort": { "value": "days" },
                    "isAllHomes": { "value": true }
                },
                "isListVisible": true
            };
        }

        baseState.usersSearchTerm = usersSearchTerm;

        // Scrape each price range
        for (let i = 0; i < priceRanges.length; i++) {
            const range = priceRanges[i];
            const rangeProgress = 10 + Math.floor((i / priceRanges.length) * 80);

            this.sendProgress({
                status: `Scraping $${range.min.toLocaleString()} - ${range.max ? '$' + range.max.toLocaleString() : 'Any'}`,
                progress: rangeProgress,
                properties: this.allProperties.size
            });

            const currentState = JSON.parse(JSON.stringify(baseState));
            currentState.filterState = currentState.filterState || {};
            currentState.filterState.price = { min: range.min };
            if (range.max) {
                currentState.filterState.price.max = range.max;
            }
            currentState.filterState.mp = { min: Math.floor(range.min / 300) };
            if (range.max) {
                currentState.filterState.mp.max = Math.ceil(range.max / 150);
            }
            currentState.pagination = {};

            const searchUrl = `https://www.zillow.com/homes/${city.replace(/ /g, '-')}-${state}_rb/?searchQueryState=${encodeURIComponent(JSON.stringify(currentState))}`;

            try {
                await this.page.goto(searchUrl, { waitUntil: 'networkidle2', timeout: 60000 });
            } catch (e) {
                continue;
            }

            // Wait for results with CAPTCHA handling
            await this.waitForResults();

            // Paginate through results
            let hasNextPage = true;
            let pageCount = 0;
            const MAX_PAGES_PER_RANGE = 20;

            while (hasNextPage && pageCount < MAX_PAGES_PER_RANGE) {
                pageCount++;
                console.log(`  Page ${pageCount}...`);

                // Close any property details modal that might be covering the screen
                try {
                    await this.page.keyboard.press('Escape');
                    await new Promise(r => setTimeout(r, 500));
                    const closedModal = await this.page.evaluate(() => {
                        const buttons = Array.from(document.querySelectorAll('button, a, span, div'));
                        const backBtn = buttons.find(b => {
                           const text = (b.innerText || '').toLowerCase();
                           const aria = (b.getAttribute('aria-label') || '').toLowerCase();
                           return text.includes('back to search') || aria.includes('back to search');
                        });
                        if (backBtn) {
                            backBtn.click();
                            return true;
                        }
                        const closeBtn = buttons.find(b => (b.getAttribute('aria-label') || '').toLowerCase() === 'close');
                        if (closeBtn) {
                           closeBtn.click();
                           return true;
                        }
                        return false;
                    });
                    if (closedModal) {
                        await new Promise(r => setTimeout(r, 2000));
                    }
                } catch (e) {
                    // ignore
                }

                await this.autoScroll();
                await new Promise(r => setTimeout(r, 3000));

                const properties = await this.extractProperties();

                // Filter by city
                const targetCityLower = city.toLowerCase();
                const targetStateLower = state.toLowerCase();

                for (const p of properties) {
                    if (p.url && !this.allProperties.has(p.url)) {
                        const addressLower = p.address ? p.address.toLowerCase() : '';
                        if (addressLower.includes(targetCityLower) && addressLower.includes(targetStateLower)) {
                            this.allProperties.set(p.url, p);
                        }
                    }
                }

                this.sendProgress({
                    status: `Page ${pageCount} - Found ${properties.length} properties`,
                    progress: rangeProgress,
                    properties: this.allProperties.size
                });

                // Incremental save
                const fs = require('fs');
                const tempFilename = `properties_${city}_${state}.json`.replace(/ /g, '_');
                fs.writeFileSync(tempFilename, JSON.stringify(Array.from(this.allProperties.values()), null, 2));

                // Check for next page
                hasNextPage = await this.goToNextPage();
            }
        }

        // Save results
        this.sendProgress({
            status: 'Saving results...',
            progress: 95,
            properties: this.allProperties.size
        });

        const finalProperties = Array.from(this.allProperties.values());
        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        const filename = `properties_${timestamp}.json`;

        // Save to same directory as executable (works for both node and pkg)
        const execDir = process.pkg ? path.dirname(process.execPath) : __dirname;
        const savePath = path.join(execDir, filename);

        fs.writeFileSync(savePath, JSON.stringify(finalProperties, null, 2));

        this.sendProgress({
            status: `Complete! Saved ${finalProperties.length} properties`,
            progress: 100,
            properties: finalProperties.length,
            filename: filename
        });

        await this.browser.close();

        return {
            count: finalProperties.length,
            filename: filename
        };
    }

    // Helper to find Chrome executable
    findChromePath() {
        // Check common locations based on environment
        let basePath;
        if (process.resourcesPath) {
            // Packaged app
            basePath = path.join(process.resourcesPath, 'chromium');
        } else {
            // Development
            basePath = path.join(__dirname, 'chromium');
        }

        if (!fs.existsSync(basePath)) return null;

        // Recursive search for chrome.exe
        const findFile = (dir, filename) => {
            const files = fs.readdirSync(dir);
            for (const file of files) {
                const fullPath = path.join(dir, file);
                const stat = fs.statSync(fullPath);
                if (stat.isDirectory()) {
                    const result = findFile(fullPath, filename);
                    if (result) return result;
                } else if (file === filename) {
                    return fullPath;
                }
            }
            return null;
        };

        return findFile(basePath, 'chrome.exe');
    }

    async handleCaptcha() {
        const captchaSelector = '#px-captcha-wrapper, .px-captcha-container';
        if (await this.page.$(captchaSelector)) {
            this.sendProgress({
                status: '⚠️ CAPTCHA detected! Please solve it in the browser...',
                progress: -1,
                properties: this.allProperties.size
            });

            await this.page.waitForFunction(
                () => !document.querySelector('#px-captcha-wrapper') && !document.querySelector('.px-captcha-container'),
                { timeout: 0 }
            );

            this.sendProgress({
                status: 'CAPTCHA solved! Continuing...',
                progress: -1,
                properties: this.allProperties.size
            });

            await new Promise(r => setTimeout(r, 2000));
        }
    }

    async waitForResults() {
        let resultsFound = false;
        while (!resultsFound) {
            await this.handleCaptcha();

            if (await this.page.$('.search-page-list-header')) {
                resultsFound = true;
            } else {
                try {
                    await this.page.waitForSelector('.search-page-list-header', { timeout: 5000 });
                    resultsFound = true;
                } catch (e) {
                    // Keep waiting
                }
            }
        }
    }

    async autoScroll() {
        await this.page.evaluate(async () => {
            await new Promise((resolve) => {
                var distance = 150;
                var totalHeight = 0;
                
                var scrollers = [
                    document.querySelector('#search-page-list-container'),
                    document.querySelector('#grid-search-results'),
                    document.querySelector('#grid-search-results')?.parentElement,
                    document.querySelector('.search-page-list-container'),
                    document.querySelector('.result-list-container')?.parentElement,
                    window
                ].filter(Boolean);

                var timer = setInterval(() => {
                  let maxScrollHeight = 0;
                  
                  scrollers.forEach(scroller => {
                      try {
                        if (scroller === window) {
                          window.scrollBy(0, distance);
                          maxScrollHeight = Math.max(maxScrollHeight, document.body.scrollHeight);
                        } else {
                          scroller.scrollBy(0, distance);
                          maxScrollHeight = Math.max(maxScrollHeight, scroller.scrollHeight);
                        }
                      } catch(e) {}
                  });
                  
                  totalHeight += distance;
                  if (totalHeight >= maxScrollHeight + 1000 || totalHeight > 50000) {
                    clearInterval(timer);
                    resolve();
                  }
                }, 100);
            });
        });
    }

    async extractProperties() {
        return await this.page.evaluate(() => {
            const results = [];
            const selectors = [
                'article',
                'li[class*="ListItem"]',
                '[data-test="property-card"]',
                '[data-testid="property-card"]',
                '[data-c11n-component="PropertyCard.Root"]'
            ];
            // Query all possible card selectors. querySelectorAll returns unique elements.
            let cards = Array.from(document.querySelectorAll(selectors.join(', ')));

            cards.forEach(card => {
                let priceElement = card.querySelector('[data-test="property-card-price"]') || 
                                   card.querySelector('[data-testid="property-card-price"]') || 
                                   card.querySelector('span[class*="PropertyCardWrapper__StyledPrice"]') || 
                                   card.querySelector('div[class*="list-card-price"]') || 
                                   card.querySelector('[data-testid="data-price-row"]');

                let addressElement = card.querySelector('address') || 
                                     card.querySelector('[data-test="property-card-addr"]') || 
                                     card.querySelector('[data-testid="property-card-title-link"]') || 
                                     card.querySelector('[data-testid="property-card-address-link"]');

                const linkElement = card.querySelector('a[data-testid="property-card-title-link"]') || card.querySelector('a');

                let price = priceElement ? priceElement.innerText.trim() : null;
                if (!price) {
                    const textElements = Array.from(card.querySelectorAll('[data-c11n-component="Text"]'));
                    for(const el of textElements) {
                        if (el.innerText && el.innerText.includes('$')) {
                            price = el.innerText.trim();
                            break;
                        }
                    }
                }

                let address = null;
                if (addressElement) {
                    address = addressElement.innerText.trim();
                } else {
                    let img = card.querySelector('img[alt]');
                    if (img && img.alt && img.alt.length > 5 && !img.alt.includes('Zillow')) {
                        address = img.alt.trim();
                    } else {
                        const textElements = Array.from(card.querySelectorAll('[data-c11n-component="Text"]'));
                        for(const el of textElements) {
                            if (el.innerText && el.innerText.match(/[A-Z]{2}\s\d{5}/)) {
                                address = el.innerText.trim();
                                break;
                            }
                        }
                    }
                }

                if (price && address) {
                    const url = linkElement ? linkElement.href : null;
                    let beds = null, baths = null, sqft = null;

                    const detailsList = card.querySelector('ul');
                    if (detailsList) {
                        const lis = detailsList.querySelectorAll('li');
                        lis.forEach(li => {
                            const text = li.innerText.toLowerCase();
                            if (text.includes('bds') || text.includes('bd')) beds = li.innerText;
                            if (text.includes('ba')) baths = li.innerText;
                            if (text.includes('sqft')) sqft = li.innerText;
                        });
                    } else {
                        // Fallback for beds/baths/sqft if not in a UL list
                        const textElements = Array.from(card.querySelectorAll('[data-c11n-component="Text"]'));
                        textElements.forEach(el => {
                            const text = el.innerText.toLowerCase();
                            if (text.includes('bd') && !beds) beds = el.innerText;
                            else if (text.includes('ba') && !baths) baths = el.innerText;
                            else if (text.includes('sqft') && !sqft) sqft = el.innerText;
                        });
                    }

                    results.push({ price, address, url, beds, baths, sqft });
                }
            });
            return results;
        });
    }

    async goToNextPage() {
        await this.page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
        await new Promise(r => setTimeout(r, 1000));

        const nextButtonHandle = await this.page.evaluateHandle(() => {
            const nav = document.querySelector('nav[aria-label="Pagination"]') ||
                document.querySelector('ul.pagination') ||
                document.querySelector('div[class*="pagination"]');
            if (!nav) return null;

            let btn = nav.querySelector('a[title="Next page"], button[title="Next page"]');
            if (btn) return btn;

            const links = nav.querySelectorAll('a, button');
            for (const link of links) {
                if (link.innerText.includes('Next') || link.innerText.includes('>')) {
                    return link;
                }
            }
            return null;
        });

        const nextButton = nextButtonHandle.asElement();

        if (nextButton) {
            const isDisabled = await this.page.evaluate(
                el => el.getAttribute('aria-disabled') === 'true' || el.classList.contains('disabled'),
                nextButton
            );

            if (isDisabled) {
                return false;
            }

            try {
                const currentUrl = this.page.url();
                await nextButton.click();
                await this.page.waitForFunction(
                    (oldUrl) => window.location.href !== oldUrl,
                    { timeout: 10000 },
                    currentUrl
                ).catch(() => { });
                await new Promise(r => setTimeout(r, 5000));
                return true;
            } catch (e) {
                return false;
            }
        }

        return false;
    }
}

module.exports = ScraperCore;
