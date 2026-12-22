'use strict';
const { app } = require('../lib/app.js');
const { toVercel } = require('../lib/handler.js');
module.exports = toVercel(req => app().hook(req), { raw: true });
module.exports.config = { api: { bodyParser: false } };
