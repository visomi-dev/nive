const { subscribe } = require('node:diagnostics_channel');
const { Server } = require('node:http');

subscribe('tracing:net.server.listen:asyncEnd', ({ server }) => {
  if (server instanceof Server) {
    // Run after the executable's listening callback has reported startup.
    server.once('listening', () => {
      const address = server.address();

      if (address && typeof address !== 'string') {
        process.send(address.port);
      }
    });
  }
});
