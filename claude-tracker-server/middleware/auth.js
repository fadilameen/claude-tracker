'use strict';

const jwt = require('jsonwebtoken');

const SECRET = process.env.SESSION_SECRET || 'dev-secret';
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || '').split(',').map(e => e.trim()).filter(Boolean);

function signToken(user) {
  return jwt.sign({ id: user.id, email: user.email, is_admin: user.is_admin }, SECRET, { expiresIn: '7d' });
}

function requireAuth(req, res, next) {
  const token = req.cookies && req.cookies.token;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  try {
    req.user = jwt.verify(token, SECRET);
    next();
  } catch (_) {
    res.clearCookie('token');
    res.status(401).json({ error: 'Session expired' });
  }
}

// Super admin = is_admin (controlled by ADMIN_EMAILS env var)
function requireAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (!req.user.is_admin) return res.status(403).json({ error: 'Forbidden' });
    next();
  });
}
const requireSuperAdmin = requireAdmin;

// Team admin: must be a member with role='admin', or super admin
function requireTeamAdmin(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.is_admin) return next();
    const teamId = parseInt(req.params.id, 10);
    if (!teamId) return res.status(400).json({ error: 'Bad team id' });
    const { getDb } = require('../db/database');
    const m = getDb().prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get(teamId, req.user.id);
    if (!m || m.role !== 'admin') return res.status(403).json({ error: 'Forbidden' });
    next();
  });
}

// Any team member (or super admin) can access
function requireTeamMember(req, res, next) {
  requireAuth(req, res, () => {
    if (req.user.is_admin) return next();
    const teamId = parseInt(req.params.id, 10);
    if (!teamId) return res.status(400).json({ error: 'Bad team id' });
    const { getDb } = require('../db/database');
    const m = getDb().prepare('SELECT role FROM team_members WHERE team_id = ? AND user_id = ?').get(teamId, req.user.id);
    if (!m) return res.status(403).json({ error: 'Forbidden' });
    next();
  });
}

function isAdminEmail(email) {
  return ADMIN_EMAILS.includes(email);
}

module.exports = { signToken, requireAuth, requireAdmin, requireSuperAdmin, requireTeamAdmin, requireTeamMember, isAdminEmail };
