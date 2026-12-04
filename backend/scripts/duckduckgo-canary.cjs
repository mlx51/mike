// Public, fixed queries only. Use the app's normal result parsing and pacing.
require("tsx/cjs");
const { searchWeb } = require("../src/lib/webSearch/search.ts");
const { version } = require("duck-duck-scrape/package.json");

async function run() {
    const queries = ["UK Supreme Court", "Library of Congress", "National Park Service"];
    let failures = 0;
    for (const [index, query] of queries.entries()) {
        try {
            const results = await searchWeb(query, { account: { backend: "duckduckgo" } });
            if (!results.length) throw new Error("No results");
            console.log(`DuckDuckGo check ${index + 1}/${queries.length} returned ${results.length} results.`);
        } catch (error) {
            const reason = error.cause?.kind ?? "no results or unavailable";
            console.error(`DuckDuckGo check ${index + 1}/${queries.length} failed (${reason}, duck-duck-scrape ${version}).`);
            failures++;
        }
    }
    if (failures) process.exitCode = 1;
}

void run();
