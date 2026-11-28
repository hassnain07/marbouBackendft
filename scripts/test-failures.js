const fs = require('fs');
let r;
try { r = JSON.parse(fs.readFileSync('.test-results.json', 'utf8')); } catch { console.log('no results file'); process.exit(1); }
console.log(`passed ${r.numPassedTests}, failed ${r.numFailedTests}, total ${r.numTotalTests}`);
for (const f of r.testResults) for (const t of f.assertionResults)
  if (t.status === 'failed') console.log(`\nFAIL ${f.name.split(/[\\/]/).pop()} :: ${t.fullName}\n  ${(t.failureMessages[0] || '').split('\n')[0].slice(0, 200)}`);