const fs = require('fs');
const path = require('path');
const p = path.join(__dirname, '..', 'apps', 'carsmoto_arview', 'carsmoto_arview@1.0.0.tgz');
if (!fs.existsSync(p)) throw new Error('Missing package: ' + p);
