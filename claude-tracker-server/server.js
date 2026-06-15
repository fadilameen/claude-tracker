'use strict';

require('dotenv').config();

const express = require('express');
const cookieParser = require('cookie-parser');
const passport = require('passport');
const { Strategy: GoogleStrategy } = require('passport-google-oauth20');
const path = require('path');

const { getDb } = require('./db/database');

const app = express();
const PORT = process.env.PORT || 3000;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

// Parse JSON and cookies
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Passport Google OAuth
passport.use(new GoogleStrategy(
  {
    clientID: process.env.GOOGLE_CLIENT_ID || 'dev',
    clientSecret: process.env.GOOGLE_CLIENT_SECRET || 'dev',
    callbackURL: `${BASE_URL}/auth/google/callback`,
  },
  (accessToken, refreshToken, profile, done) => done(null, profile)
));
app.use(passport.initialize());

// Routes
app.use('/auth', require('./routes/auth'));
app.use('/api/report', require('./routes/report'));
app.use('/api/devices', require('./routes/devices'));
app.use('/api/stats', require('./routes/api'));
app.use('/api/usage', require('./routes/data'));
app.use('/api/commands', require('./routes/commands'));
app.use('/api/events', require('./routes/events'));
app.use('/api/teams', require('./routes/teams'));
app.use('/api/admin', require('./routes/admin'));
app.use('/setup', require('./routes/setup'));

// Static files
app.use(express.static(path.join(__dirname, 'public')));

// Root → redirect to dashboard if already logged in, else login page
app.get('/', (req, res) => {
  const jwt = require('jsonwebtoken');
  const SECRET = process.env.SESSION_SECRET || 'dev-secret';
  try {
    if (req.cookies && req.cookies.token) {
      jwt.verify(req.cookies.token, SECRET);
      return res.redirect('/dashboard');
    }
  } catch (_) {}
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Initialise DB on startup
getDb();

app.listen(PORT, () => {
  console.log(`Claude Tracker server running on port ${PORT}`);
  console.log(`Dashboard: ${BASE_URL}`);
});

module.exports = app;
