// Chromium resolves *.localhost itself. Give the Node HTTP fixtures the same loopback hosts.
const dns = require('node:dns');
const { syncBuiltinESMExports } = require('node:module');

const hostnameFor = (hostname) =>
  hostname === 'nive.localhost' || hostname === 'vault.nive.localhost' ? '127.0.0.1' : hostname;

const lookup = dns.lookup;
const lookupPromise = dns.promises.lookup;

dns.lookup = (hostname, ...args) => lookup(hostnameFor(hostname), ...args);
dns.promises.lookup = (hostname, ...args) => lookupPromise(hostnameFor(hostname), ...args);
syncBuiltinESMExports();
