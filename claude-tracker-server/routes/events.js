'use strict';

const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { addClient } = require('../lib/sse');

const router = express.Router();

router.get('/', requireAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  addClient(res);

  const ping = setInterval(() => {
    try { res.write(':ping\n\n'); } catch (_) { clearInterval(ping); }
  }, 25000);

  res.on('close', () => clearInterval(ping));
});

module.exports = router;
