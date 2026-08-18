const path = require('path');

module.exports = {
    // Download Chrome for Testing to the cache directory
    cacheDirectory: path.join(__dirname, 'chromium'),
};
