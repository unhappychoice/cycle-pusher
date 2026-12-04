const esbuild = require('esbuild');
const bundleOptions = require('./bundle-options');

const startDevServer = async () => {
  const ctx = await esbuild.context(bundleOptions);

  await ctx.watch();
  console.log('Watching for changes...');

  const host = '127.0.0.1';
  const {port} = await ctx.serve({
    servedir: '.',
    host,
    port: Number(process.argv[2] ?? 4444),
    fallback: 'index.html',
  });

  console.log(`Dev server running at http://${host}:${port}`);
};

startDevServer().catch((err) => {
  console.error(err);
  process.exit(1);
});
