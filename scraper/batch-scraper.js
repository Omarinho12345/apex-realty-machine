const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const AnonymizeUAPlugin = require('puppeteer-extra-plugin-anonymize-ua');
const fs = require('fs');
const path = require('path');

puppeteer.use(StealthPlugin());
puppeteer.use(AnonymizeUAPlugin());

(async () => {
  console.log('Starting Batch Zillow Scraper...');
  
  const browser = await puppeteer.launch({
    headless: false,
    defaultViewport: null,
    userDataDir: './user_data', // Persist session to save CAPTCHA solves
    args: [
      '--start-maximized',
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-setuid-sandbox'
    ]
  });

  const targets = [
    { city: 'Austin', state: 'TX' },
    { city: 'Dayton', state: 'OH' },
    { city: 'Savannah', state: 'GA' }
  ];

  // Helper function to auto-scroll
  async function autoScroll(page) {
    await page.evaluate(async () => {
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

  for (const target of targets) {
    const city = target.city.trim();
    const state = target.state.trim().toUpperCase();
    
    console.log(`\n==================================================`);
    console.log(`STARTING SCRAPE FOR: ${city}, ${state}`);
    console.log(`==================================================\n`);

    const citySlug = city.replace(/ /g, '-');
    const locationSlug = `${citySlug},-${state}_rb`;
    const usersSearchTerm = `${city}, ${state}`;
    
    const allProperties = new Map();
    const page = await browser.newPage();

    try {
      // Navigate to target city
      console.log(`Navigating to ${usersSearchTerm}...`);
      let baseState = null;
      let regionSelection = null;
      let mapBounds = null;

      try {
        // First navigate to the city page and wait for full load
        await page.goto(`https://www.zillow.com/${citySlug}-${state.toLowerCase()}/`, { waitUntil: 'networkidle2', timeout: 60000 });

        // Check for CAPTCHA
        const captchaSelector = '#px-captcha-wrapper, .px-captcha-container';
        if (await page.$(captchaSelector)) {
          console.log('CAPTCHA detected! Please solve it manually in the browser window.');
          await page.waitForFunction(() => !document.querySelector('#px-captcha-wrapper') && !document.querySelector('.px-captcha-container'), { timeout: 0 });
          console.log('CAPTCHA solved (or disappeared). Continuing...');
          await new Promise(r => setTimeout(r, 2000));
        }

        // Wait a bit more for page to stabilize
        await new Promise(r => setTimeout(r, 3000));

        // Try to extract searchQueryState, regionSelection and mapBounds from the page
        try {
          const pageData = await page.evaluate(() => {
            const nextData = document.getElementById('__NEXT_DATA__');
            if (nextData) {
              try {
                const json = JSON.parse(nextData.textContent);
                const pageProps = json?.props?.pageProps;
                return {
                  searchQueryState: pageProps?.searchQueryState || null,
                  regionSelection: pageProps?.searchQueryState?.regionSelection || null,
                  mapBounds: pageProps?.searchQueryState?.mapBounds || null
                };
              } catch (e) {
                console.error('Error parsing __NEXT_DATA__:', e);
              }
            }
            return { searchQueryState: null, regionSelection: null, mapBounds: null };
          });

          baseState = pageData.searchQueryState;
          regionSelection = pageData.regionSelection;
          mapBounds = pageData.mapBounds;

          if (baseState) {
            console.log('Successfully extracted searchQueryState from page.');
          }
        } catch (e) {
          console.log('Error attempting to extract state:', e.message);
        }
      } catch (e) {
        console.log('Error loading base page:', e.message);
      }

      // If we couldn't get a proper state, try navigating to the search URL directly
      if (!baseState || !regionSelection) {
        console.log('Trying direct search navigation...');
        try {
          await page.goto(`https://www.zillow.com/homes/${city.replace(/ /g, '-')}-${state}_rb/`, { waitUntil: 'networkidle2', timeout: 60000 });

          // Check for CAPTCHA again
          const captchaSelector = '#px-captcha-wrapper, .px-captcha-container';
          if (await page.$(captchaSelector)) {
            console.log('CAPTCHA detected! Please solve it manually in the browser window.');
            await page.waitForFunction(() => !document.querySelector('#px-captcha-wrapper') && !document.querySelector('.px-captcha-container'), { timeout: 0 });
            console.log('CAPTCHA solved (or disappeared). Continuing...');
            await new Promise(r => setTimeout(r, 2000));
          }

          await new Promise(r => setTimeout(r, 3000));

          const pageData = await page.evaluate(() => {
            const nextData = document.getElementById('__NEXT_DATA__');
            if (nextData) {
              try {
                const json = JSON.parse(nextData.textContent);
                const pageProps = json?.props?.pageProps;
                return {
                  searchQueryState: pageProps?.searchQueryState || null,
                  regionSelection: pageProps?.searchQueryState?.regionSelection || null,
                  mapBounds: pageProps?.searchQueryState?.mapBounds || null
                };
              } catch (e) { }
            }
            return { searchQueryState: null, regionSelection: null, mapBounds: null };
          });

          if (pageData.searchQueryState) {
            baseState = pageData.searchQueryState;
            regionSelection = pageData.regionSelection;
            mapBounds = pageData.mapBounds;
            console.log('Successfully extracted searchQueryState from search page.');
          }
        } catch (e) {
          console.log('Error with direct search navigation:', e.message);
        }
      }

      // Final fallback - create a minimal state
      if (!baseState) {
        console.log('WARNING: Using fallback searchQueryState - results may include other cities!');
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

      // Verify we're targeting the right city
      if (baseState.usersSearchTerm) {
        const targetCityLower = city.toLowerCase();
        const searchTermLower = baseState.usersSearchTerm.toLowerCase();
        if (!searchTermLower.includes(targetCityLower)) {
          console.log(`WARNING: Search term mismatch! Expected "${city}" but got "${baseState.usersSearchTerm}"`);
          baseState.usersSearchTerm = usersSearchTerm;
        }
      } else {
        baseState.usersSearchTerm = usersSearchTerm;
      }

      console.log(`Final search term for ${city}: ${baseState.usersSearchTerm}`);

      for (const range of priceRanges) {
        console.log(`\n--- [${city}, ${state}] Scraping range: $${range.min} - ${range.max ? '$' + range.max : 'Any'} ---`);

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

        // Build URL using the correct format
        const searchUrl = `https://www.zillow.com/homes/${city.replace(/ /g, '-')}-${state}_rb/?searchQueryState=${encodeURIComponent(JSON.stringify(currentState))}`;
        console.log('Navigating to:', searchUrl.substring(0, 120) + '...');

        try {
          await page.goto(searchUrl, { waitUntil: 'networkidle2', timeout: 60000 });
        } catch (e) {
          console.log(`Error navigating to range ${range.min}-${range.max}:`, e.message);
          continue;
        }

        // Wait for results with CAPTCHA handling
        try {
          let resultsFound = false;
          while (!resultsFound) {
            const captchaSelector = '#px-captcha-wrapper, .px-captcha-container';
            if (await page.$(captchaSelector)) {
              console.log('CAPTCHA detected! Please solve it manually in the browser window.');
              await page.waitForFunction(() => !document.querySelector('#px-captcha-wrapper') && !document.querySelector('.px-captcha-container'), { timeout: 0 });
              console.log('CAPTCHA solved (or disappeared). Resuming checks...');
              await new Promise(r => setTimeout(r, 2000));
            }

            if (await page.$('.search-page-list-header')) {
              resultsFound = true;
              console.log('Results found.');
            } else {
              try {
                await page.waitForSelector('.search-page-list-header', { timeout: 5000 });
                resultsFound = true;
              } catch (e) {
                console.log('Waiting for results or CAPTCHA...');
              }
            }
          }
        } catch (e) {
          console.log('Unexpected error in wait loop:', e.message);
          await page.screenshot({ path: `debug_error_${city}_${range.min}.png` });
          continue;
        }

        let hasNextPage = true;
        let pageCount = 0;
        const MAX_PAGES_PER_RANGE = 20;

        while (hasNextPage && pageCount < MAX_PAGES_PER_RANGE) {
          pageCount++;
          console.log(`  Page ${pageCount}...`);

          // Close any property details modal that might be covering the screen
          try {
            await page.keyboard.press('Escape');
            await new Promise(r => setTimeout(r, 500));
            const closedModal = await page.evaluate(() => {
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
              console.log('  Closed property details modal ("Back to search" or Close) to view search results.');
              await new Promise(r => setTimeout(r, 2000));
            }
          } catch (e) {
            // ignore
          }

          await autoScroll(page);
          await new Promise(r => setTimeout(r, 3000));

          const properties = await page.evaluate(() => {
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

          console.log(`  Found ${properties.length} properties.`);

          if (properties.length === 0) {
            console.log('  Saving debug files...');
            const html = await page.content();
            fs.writeFileSync(`debug_zero_results_${city}_${range.min}.html`, html);
            await page.screenshot({ path: `debug_zero_results_${city}_${range.min}.png` });
          }

          // Filter properties to only include those from the target location
          const targetCityLower = city.toLowerCase();
          const targetStateLower = state.toLowerCase();
          const isCountySearch = targetCityLower.includes('county');
          let filteredCount = 0;

          properties.forEach(p => {
            if (p.url && !allProperties.has(p.url)) {
              const addressLower = p.address ? p.address.toLowerCase() : '';
              const isValidLocation = isCountySearch
                ? addressLower.includes(targetStateLower)
                : (addressLower.includes(targetCityLower) && addressLower.includes(targetStateLower));

              if (isValidLocation) {
                allProperties.set(p.url, p);
              } else {
                filteredCount++;
              }
            }
          });

          if (filteredCount > 0) {
            console.log(`  Filtered out ${filteredCount} properties from other cities.`);
          }
          console.log(`  Total unique properties for ${city} so far: ${allProperties.size}`);

          // Incremental save to prevent data loss if script is stopped early
          const tempFilename = `properties_${city}_${state}.json`;
          fs.writeFileSync(tempFilename, JSON.stringify(Array.from(allProperties.values()), null, 2));

          // Check for Next button
          console.log('Looking for Next button...');
          await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
          await new Promise(r => setTimeout(r, 1000));

          await page.screenshot({ path: `debug_pagination_${city}_page_${pageCount}.png` });

          const nextButtonHandle = await page.evaluateHandle(() => {
            const nav = document.querySelector('nav[aria-label="Pagination"]') || document.querySelector('ul.pagination') || document.querySelector('div[class*="pagination"]');
            if (!nav) return null;

            let btn = nav.querySelector('a[title="Next page"], button[title="Next page"]');
            if (btn) return btn;

            const links = nav.querySelectorAll('a, button');
            for (const link of links) {
              if (link.innerText.includes('Next') || link.innerText.includes('>')) {
                return link;
              }
            }

            if (links.length > 0) {
              const lastLink = links[links.length - 1];
              if (isNaN(parseInt(lastLink.innerText))) {
                return lastLink;
              }
            }

            return null;
          });

          const nextButton = nextButtonHandle.asElement();

          if (nextButton) {
            const isDisabled = await page.evaluate(el => el.getAttribute('aria-disabled') === 'true' || el.classList.contains('disabled'), nextButton);
            if (isDisabled) {
              console.log('Next button is disabled. Reached end of results.');
              hasNextPage = false;
            } else {
              console.log('Clicking Next page...');
              try {
                const currentUrl = page.url();
                await nextButton.click();
                await page.waitForFunction((oldUrl) => window.location.href !== oldUrl, { timeout: 10000 }, currentUrl)
                  .catch(() => console.log('URL did not change, checking for content update...'));
                await new Promise(r => setTimeout(r, 5000));
              } catch (e) {
                console.log('Error navigating to next page:', e.message);
              }
            }
          } else {
            console.log('No Next button found.');
            hasNextPage = false;
          }
        }
      }

      const finalProperties = Array.from(allProperties.values());
      console.log(`Total unique properties extracted for ${city}: ${finalProperties.length}`);
      
      const filename = `properties_${city}_${state}.json`;
      fs.writeFileSync(filename, JSON.stringify(finalProperties, null, 2));
      console.log(`Saved properties to ${filename}`);

    } catch (err) {
      console.error(`Error scraping ${city}, ${state}:`, err.message);
    } finally {
      await page.close();
    }
  }

  await browser.close();
  console.log('\nBatch scrape completed successfully for all locations.');
})();
