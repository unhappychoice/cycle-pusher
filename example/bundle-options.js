module.exports = {
  entryPoints: ['src/index.ts'],
  bundle: true,
  outfile: 'dist/app.js',
  sourcemap: true,
  target: ['es2015'],
  platform: 'browser',
};
