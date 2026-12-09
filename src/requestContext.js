// Per-request context (client IP, user agent) available anywhere without threading `req` through calls.
const { AsyncLocalStorage } = require('async_hooks');
const als = new AsyncLocalStorage();
module.exports = {
  middleware: (req, _res, next) => als.run({ ip: req.ip || null, ua: String(req.get('user-agent') || '').slice(0, 200) || null }, next),
  get: () => als.getStore() || {},
};
