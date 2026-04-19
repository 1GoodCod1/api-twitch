/**
 * Nest + Webpack 5: ESM output (при `"type": "module"` в package.json).
 * externals как раньше — только эти пакеты не бандлятся.
 *
 * `ws` нельзя выносить в runtime ESM import: у пакета import=wrapper.mjs без .Server,
 * а engine.io/socket.io ждут CJS-вид (require('ws').Server). Бандлим ws через alias → index.js.
 */
const path = require('path');

module.exports = function (options, nestWebpack) {
  return {
    ...options,
    experiments: {
      ...(options.experiments || {}),
      outputModule: true,
    },
    output: {
      ...options.output,
      module: true,
      chunkFormat: 'module',
      environment: {
        ...(options.output?.environment || {}),
        module: true,
        dynamicImport: true,
      },
      library: {
        ...(typeof options.output?.library === 'object' && options.output.library !== null
          ? options.output.library
          : {}),
        type: 'module',
      },
    },
    externalsType: 'import',
    externals: {
      '@prisma/client': '@prisma/client',
      '@twurple/api': '@twurple/api',
      '@twurple/auth': '@twurple/auth',
      '@twurple/chat': '@twurple/chat',
      '@twurple/eventsub-ws': '@twurple/eventsub-ws',
    },
       resolve: {
      ...options.resolve,
      alias: {
        ...(options.resolve && options.resolve.alias ? options.resolve.alias : {}),
        ws: path.resolve(__dirname, 'node_modules/ws/index.js'),
      },
    },
    optimization: {
      ...options.optimization,
      minimize: process.env.NODE_ENV === 'production',
    },
    plugins: [
      ...options.plugins,
      new nestWebpack.ContextReplacementPlugin(/express[/\\]lib/, false, /$^/),
    ],
  };
};
