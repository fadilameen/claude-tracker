'use strict';

const express = require('express');
const passport = require('passport');
const { getDb } = require('../db/database');
const { signToken, isAdminEmail } = require('../middleware/auth');

const router = express.Router();

router.get('/google', (req, res, next) => {
  if (req.query.returnTo) {
    res.cookie('returnTo', req.query.returnTo, { httpOnly: true, maxAge: 10 * 60 * 1000, sameSite: 'lax' });
  }
  passport.authenticate('google', { scope: ['profile', 'email'] })(req, res, next);
});

router.get('/google/callback',
  passport.authenticate('google', { session: false, failureRedirect: '/?error=auth_failed' }),
  (req, res) => {
    const profile = req.user;
    const db = getDb();

    const email = profile.emails[0].value;
    const name = profile.displayName;
    const avatar = profile.photos && profile.photos[0] ? profile.photos[0].value : null;
    const googleId = profile.id;
    const isAdmin = isAdminEmail(email) ? 1 : 0;

    db.prepare(`
      INSERT INTO users (google_id, email, name, avatar, is_admin)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(google_id) DO UPDATE SET
        email = excluded.email,
        name = excluded.name,
        avatar = excluded.avatar,
        is_admin = CASE WHEN excluded.is_admin = 1 THEN 1 ELSE users.is_admin END
    `).run(googleId, email, name, avatar, isAdmin);

    const user = db.prepare('SELECT * FROM users WHERE google_id = ?').get(googleId);
    const token = signToken(user);

    res.cookie('token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      maxAge: 7 * 24 * 60 * 60 * 1000,
      sameSite: 'lax',
    });

    const returnTo = req.cookies.returnTo || '/dashboard.html';
    res.clearCookie('returnTo');
    res.redirect(returnTo);
  }
);

router.get('/logout', (req, res) => {
  res.clearCookie('token');
  res.redirect('/');
});

module.exports = router;
