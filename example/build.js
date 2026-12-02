const esbuild = require('esbuild');
const bundleOptions = require('./bundle-options');

esbuild.build({...bundleOptions, minify: true}).catch(() => process.exit(1));
