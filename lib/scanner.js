'use strict';

// Direct port of ccusage Rust logic:
//   adapter/claude/mod.rs    — dedup, line filter, parsing
//   adapter/claude/paths.rs  — path discovery, session/project extraction
//   types.rs                 — token count helpers
//
// scanFull() returns the full dataset for the claude-usage dashboard UI:
//   all_models, daily_by_model, hourly_by_model, sessions_all, generated_at

const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawnSync } = require('child_process');

// ---------------------------------------------------------------------------
// Path discovery — port of paths.rs
// ---------------------------------------------------------------------------

function expandTilde(p) {
  if (p.startsWith('~')) return path.join(os.homedir(), p.slice(1));
  return p;
}

function claudePaths() {
  if (process.env.CLAUDE_CONFIG_DIR) {
    return process.env.CLAUDE_CONFIG_DIR
      .split(',')
      .map(p => path.join(expandTilde(p.trim()), 'projects'));
  }
  if (process.env.XDG_CONFIG_HOME) {
    return [path.join(process.env.XDG_CONFIG_HOME, 'claude', 'projects')];
  }
  return [path.join(os.homedir(), '.claude', 'projects')];
}

function collectJsonlFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        results.push(full);
      }
    }
  }
  return results;
}

// port of paths.rs extract_session_parts
// projects/{project}/{sessionId}.jsonl               → session=sessionId, project=project
// projects/{project}/{sessionId}/subagents/X.jsonl   → session=sessionId, project=project
function extractSessionParts(filePath) {
  const parts = filePath.split(path.sep);
  const projIdx = parts.lastIndexOf('projects');
  if (projIdx === -1) return { project: 'unknown', sessionId: 'unknown', projectPath: filePath };

  const rel = parts.slice(projIdx + 1);
  if (rel.length < 2) return { project: 'unknown', sessionId: 'unknown', projectPath: filePath };

  const fileName = rel[rel.length - 1];
  const secondLast = rel[rel.length - 2];

  if (secondLast === 'subagents') {
    const sessionId = rel.length >= 4 ? rel[rel.length - 3] : 'unknown';
    const project = rel.slice(0, rel.length - 3).join(path.sep) || 'unknown';
    const projectPath = path.join(...parts.slice(0, projIdx + 1), ...rel.slice(0, rel.length - 3));
    return { project, sessionId, projectPath };
  }

  const sessionId = fileName.replace(/\.jsonl$/, '');
  const project = rel.slice(0, rel.length - 1).join(path.sep) || 'unknown';
  const projectPath = path.join(...parts.slice(0, projIdx + 1), ...rel.slice(0, rel.length - 1));
  return { project, sessionId, projectPath };
}

// ---------------------------------------------------------------------------
// Git branch detection
// ---------------------------------------------------------------------------

const branchCache = new Map();

function getGitBranch(dir) {
  if (branchCache.has(dir)) return branchCache.get(dir);
  try {
    const result = spawnSync('git', ['-C', dir, 'branch', '--show-current'], {
      encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const branch = (result.stdout || '').trim();
    branchCache.set(dir, branch);
    return branch;
  } catch (_) {
    branchCache.set(dir, '');
    return '';
  }
}

// ---------------------------------------------------------------------------
// Token helpers — port of types.rs
// ---------------------------------------------------------------------------

function cacheCreationSplit(usage) {
  if (usage.cache_creation) {
    return {
      c5m: usage.cache_creation.ephemeral_5m_input_tokens || 0,
      c1h: usage.cache_creation.ephemeral_1h_input_tokens || 0,
    };
  }
  return { c5m: usage.cache_creation_input_tokens || 0, c1h: 0 };
}

function cacheCreationTokenCount(usage) {
  const { c5m, c1h } = cacheCreationSplit(usage);
  return c5m + c1h;
}

function tokenTotal(entry) {
  const u = entry.usage;
  return (u.input_tokens || 0)
       + (u.output_tokens || 0)
       + cacheCreationTokenCount(u)
       + (u.cache_read_input_tokens || 0);
}

// ---------------------------------------------------------------------------
// Dedup helpers — port of mod.rs:223–290
// ---------------------------------------------------------------------------

function isSidechain(entry) {
  return entry.isSidechain === true;
}

function shouldReplace(candidate, existing) {
  const candSide = isSidechain(candidate);
  const exisSide = isSidechain(existing);
  if (candSide !== exisSide) return exisSide;
  const candTotal = tokenTotal(candidate);
  const exisTotal = tokenTotal(existing);
  if (candTotal !== exisTotal) return candTotal > exisTotal;
  return candidate.speed != null && existing.speed == null;
}

function exactKey(messageId, requestId) {
  return `${messageId}::${requestId != null ? requestId : ''}`;
}

// ---------------------------------------------------------------------------
// File parsing — port of mod.rs read_usage_file
// ---------------------------------------------------------------------------

function parseFile(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (_) {
    return [];
  }

  const { project, sessionId, projectPath } = extractSessionParts(filePath);
  const entries = [];
  const lines = content.split('\n');

  for (const line of lines) {
    if (!line.includes('"usage":{') && !line.includes('"usage": {')) continue;

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (_) {
      continue;
    }

    const msg = parsed.message;
    if (!msg || !msg.id || !msg.model || !msg.usage) continue;
    if (!parsed.sessionId) continue;
    if (!parsed.timestamp) continue;

    const usage = msg.usage;

    entries.push({
      messageId: msg.id,
      requestId: parsed.requestId != null ? parsed.requestId : null,
      isSidechain: parsed.isSidechain === true,
      timestamp: parsed.timestamp,
      sessionId: parsed.sessionId,
      project,
      projectPath,
      model: msg.model,
      speed: usage.speed != null ? usage.speed : null,
      usage: {
        input_tokens: usage.input_tokens || 0,
        output_tokens: usage.output_tokens || 0,
        cache_creation_input_tokens: usage.cache_creation_input_tokens || 0,
        cache_read_input_tokens: usage.cache_read_input_tokens || 0,
        cache_creation: usage.cache_creation != null ? usage.cache_creation : null,
      },
    });
  }

  return entries;
}

// ---------------------------------------------------------------------------
// Dedup pass — port of load_entries_inner dedup loop
// ---------------------------------------------------------------------------

function dedup(allEntries) {
  const exactMap = new Map();
  const sidechainMap = new Map();

  for (const entry of allEntries) {
    const ek = exactKey(entry.messageId, entry.requestId);
    const existing = exactMap.get(ek);

    if (existing !== undefined) {
      if (shouldReplace(entry, existing)) {
        exactMap.set(ek, entry);
        sidechainMap.set(entry.messageId, entry);
      }
      continue;
    }

    const sidechainExisting = sidechainMap.get(entry.messageId);
    if (sidechainExisting !== undefined && (isSidechain(entry) || isSidechain(sidechainExisting))) {
      if (shouldReplace(entry, sidechainExisting)) {
        const oldEk = exactKey(sidechainExisting.messageId, sidechainExisting.requestId);
        exactMap.delete(oldEk);
        exactMap.set(ek, entry);
        sidechainMap.set(entry.messageId, entry);
      }
      continue;
    }

    exactMap.set(ek, entry);
    sidechainMap.set(entry.messageId, entry);
  }

  return Array.from(exactMap.values());
}

// ---------------------------------------------------------------------------
// Aggregation helpers
// ---------------------------------------------------------------------------

function getModel(entry) {
  return entry.speed === 'fast' ? `${entry.model}-fast` : entry.model;
}

// daily_by_model: [{day, model, input, output, cache_read, cache_creation, cache_creation_1h, turns}]
// cache_creation = 5m tokens, cache_creation_1h = 1h tokens (priced at 2× cache_write rate)
function buildDailyByModel(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const day = entry.timestamp.slice(0, 10);
    const model = getModel(entry);
    const key = `${day}::${model}`;
    let row = groups.get(key);
    if (!row) {
      row = { day, model, input: 0, output: 0, cache_read: 0, cache_creation: 0, cache_creation_1h: 0, turns: 0 };
      groups.set(key, row);
    }
    const u = entry.usage;
    const { c5m, c1h } = cacheCreationSplit(u);
    row.input += u.input_tokens;
    row.output += u.output_tokens;
    row.cache_read += u.cache_read_input_tokens;
    row.cache_creation += c5m;
    row.cache_creation_1h += c1h;
    row.turns += 1;
  }
  return Array.from(groups.values()).sort((a, b) => a.day.localeCompare(b.day) || a.model.localeCompare(b.model));
}

// hourly_by_model: [{day, hour(UTC 0-23), model, turns, input, output, cache_read, cache_creation, cache_creation_1h}]
function buildHourlyByModel(entries) {
  const groups = new Map();
  for (const entry of entries) {
    const day = entry.timestamp.slice(0, 10);
    // Extract UTC hour from ISO timestamp: "2026-06-10T14:30:00Z" → 14
    const hour = parseInt(entry.timestamp.slice(11, 13), 10) || 0;
    const model = getModel(entry);
    const key = `${day}::${hour}::${model}`;
    let row = groups.get(key);
    if (!row) {
      row = { day, hour, model, turns: 0, input: 0, output: 0, cache_read: 0, cache_creation: 0, cache_creation_1h: 0 };
      groups.set(key, row);
    }
    const u = entry.usage;
    const { c5m, c1h } = cacheCreationSplit(u);
    row.turns += 1;
    row.input += u.input_tokens;
    row.output += u.output_tokens;
    row.cache_read += u.cache_read_input_tokens;
    row.cache_creation += c5m;
    row.cache_creation_1h += c1h;
  }
  return Array.from(groups.values());
}

// minute_by_model: [{minute_slot, model, turns, input, output, cache_read, cache_creation, cache_creation_1h}]
// Only last 8 days — covers weekly window plus buffer, keeps payload small.
function buildMinuteReports(entries) {
  const cutoffMs = Date.now() - 8 * 24 * 60 * 60 * 1000;
  const groups = new Map();
  for (const entry of entries) {
    if (!entry.timestamp) continue;
    if (new Date(entry.timestamp).getTime() < cutoffMs) continue;
    const minute_slot = entry.timestamp.slice(0, 16).replace('T', ' ');
    const model = getModel(entry);
    const key = minute_slot + '::' + model;
    let row = groups.get(key);
    if (!row) {
      row = { minute_slot, model, turns: 0, input: 0, output: 0, cache_read: 0, cache_creation: 0, cache_creation_1h: 0 };
      groups.set(key, row);
    }
    const u = entry.usage;
    const { c5m, c1h } = cacheCreationSplit(u);
    row.turns += 1;
    row.input += u.input_tokens;
    row.output += u.output_tokens;
    row.cache_read += u.cache_read_input_tokens;
    row.cache_creation += c5m;
    row.cache_creation_1h += c1h;
  }
  return Array.from(groups.values());
}

// sessions_all: one entry per sessionId, keyed on (sessionId)
// Multiple files may share same sessionId (parent + subagents) — merge them
function buildSessions(entries) {
  const sessions = new Map();
  for (const entry of entries) {
    const sid = entry.sessionId;
    let s = sessions.get(sid);
    if (!s) {
      s = {
        session_id: sid,
        project: entry.project,
        projectPath: entry.projectPath,
        branch: '',
        first: entry.timestamp,
        last: entry.timestamp,
        last_date: entry.timestamp.slice(0, 10),
        model: getModel(entry),
        turns: 0,
        input: 0,
        output: 0,
        cache_read: 0,
        cache_creation: 0,
        cache_creation_1h: 0,
      };
      sessions.set(sid, s);
    }

    const u = entry.usage;
    const { c5m, c1h } = cacheCreationSplit(u);
    s.turns += 1;
    s.input += u.input_tokens;
    s.output += u.output_tokens;
    s.cache_read += u.cache_read_input_tokens;
    s.cache_creation += c5m;
    s.cache_creation_1h += c1h;

    if (entry.timestamp < s.first) s.first = entry.timestamp;
    if (entry.timestamp > s.last) {
      s.last = entry.timestamp;
      s.last_date = entry.timestamp.slice(0, 10);
      s.model = getModel(entry);  // use model of last turn
    }
  }

  // Format timestamps + compute duration + get git branch
  const result = [];
  for (const s of sessions.values()) {
    const firstMs = new Date(s.first).getTime();
    const lastMs  = new Date(s.last).getTime();
    const duration_min = Math.round((lastMs - firstMs) / 60000);

    // Format display timestamps
    const fmt = ts => {
      try { return ts.replace('T', ' ').slice(0, 16); } catch (_) { return ts; }
    };

    // Attempt git branch for the project directory
    const branch = s.projectPath ? getGitBranch(s.projectPath) : '';

    result.push({
      session_id: s.session_id,
      project: s.project,
      branch,
      first: fmt(s.first),
      last: fmt(s.last),
      last_date: s.last_date,
      model: s.model,
      turns: s.turns,
      input: s.input,
      output: s.output,
      cache_read: s.cache_read,
      cache_creation: s.cache_creation,
      cache_creation_1h: s.cache_creation_1h,
      duration_min,
    });
  }

  // Sort by last active descending
  result.sort((a, b) => b.last.localeCompare(a.last));
  return result;
}

// ---------------------------------------------------------------------------
// Session windows
// Detects rolling 5-hour session windows from entry timestamps.
// A new window starts whenever there's been 5+ hours of inactivity.
// window shape: { window_start, window_end, input, output, cache_read,
//                 cache_creation, cache_creation_1h, turns, by_model }
// ---------------------------------------------------------------------------
const SESSION_WINDOW_MS = 5 * 60 * 60 * 1000;

function buildUsagePeriods(entries) {
  if (!entries.length) return [];
  const sorted = entries.slice().sort(function(a, b) {
    return a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0;
  });

  const windows = [];
  var winStart = null;
  var winStartMs = 0;
  var current = null;

  function newWindow(ts) {
    const ms = new Date(ts).getTime();
    winStart = ts;
    winStartMs = ms;
    current = {
      window_start: ts,
      window_end: new Date(ms + SESSION_WINDOW_MS).toISOString(),
      input: 0, output: 0, cache_read: 0,
      cache_creation: 0, cache_creation_1h: 0, turns: 0,
      by_model: {},
    };
    windows.push(current);
  }

  for (var i = 0; i < sorted.length; i++) {
    var entry = sorted[i];
    var ts = entry.timestamp;
    var ms = new Date(ts).getTime();
    if (!current || ms >= winStartMs + SESSION_WINDOW_MS) {
      newWindow(ts);
    }
    var u = entry.usage;
    var split = cacheCreationSplit(u);
    current.input += u.input_tokens;
    current.output += u.output_tokens;
    current.cache_read += u.cache_read_input_tokens;
    current.cache_creation += split.c5m;
    current.cache_creation_1h += split.c1h;
    current.turns += 1;
    var model = getModel(entry);
    if (!current.by_model[model]) {
      current.by_model[model] = { input: 0, output: 0, cache_read: 0, cache_creation: 0, cache_creation_1h: 0, turns: 0 };
    }
    var bm = current.by_model[model];
    bm.input += u.input_tokens;
    bm.output += u.output_tokens;
    bm.cache_read += u.cache_read_input_tokens;
    bm.cache_creation += split.c5m;
    bm.cache_creation_1h += split.c1h;
    bm.turns += 1;
  }

  return windows.reverse(); // most recent first
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// scan() — legacy: returns simple daily aggregation (for reporter.js)
function scan() {
  const data = scanFull();
  return data.daily_by_model.map(r => ({
    date: r.day,
    model: r.model,
    input_tokens: r.input,
    output_tokens: r.output,
    cache_creation_tokens: r.cache_creation || 0,
    cache_creation_1h_tokens: r.cache_creation_1h || 0,
    cache_read_tokens: r.cache_read,
    total_tokens: r.input + r.output + r.cache_creation + (r.cache_creation_1h || 0) + r.cache_read,
    api_calls: r.turns,
  }));
}

// scanFull() — rich dataset for dashboard /api/data
function scanFull() {
  branchCache.clear();
  const dirs = claudePaths();
  const allEntries = [];

  for (const dir of dirs) {
    const files = collectJsonlFiles(dir);
    for (const file of files) {
      allEntries.push(...parseFile(file));
    }
  }

  const deduped = dedup(allEntries);

  const daily_by_model = buildDailyByModel(deduped);
  const hourly_by_model = buildHourlyByModel(deduped);
  const sessions_all = buildSessions(deduped);
  const usage_periods = buildUsagePeriods(deduped);

  const all_models = [...new Set(daily_by_model.map(r => r.model))].sort((a, b) => {
    const p = m => m.includes('opus') ? 0 : m.includes('sonnet') ? 1 : m.includes('haiku') ? 2 : 3;
    return p(a) - p(b) || a.localeCompare(b);
  });

  const now = new Date();
  const generated_at = now.toISOString().replace('T', ' ').slice(0, 19);

  const minute_reports = buildMinuteReports(deduped);
  return { all_models, daily_by_model, hourly_by_model, sessions_all, usage_periods, minute_reports, generated_at };
}

function mapSession(s) {
  return {
    session_id: s.session_id,
    project: s.project || '',
    branch: s.branch || '',
    model: s.model,
    first: s.first,
    last: s.last,
    duration_min: s.duration_min || 0,
    turns: s.turns || 0,
    input_tokens: s.input || 0,
    output_tokens: s.output || 0,
    cache_creation_tokens: s.cache_creation || 0,
    cache_creation_1h_tokens: s.cache_creation_1h || 0,
    cache_read_tokens: s.cache_read || 0,
  };
}

function buildReportData() {
  const data = scanFull();
  const dailyUsage = data.daily_by_model.map(function(r) {
    return {
      date: r.day, model: r.model,
      input_tokens: r.input, output_tokens: r.output,
      cache_creation_tokens: r.cache_creation || 0,
      cache_creation_1h_tokens: r.cache_creation_1h || 0,
      cache_read_tokens: r.cache_read,
      total_tokens: r.input + r.output + (r.cache_creation || 0) + (r.cache_creation_1h || 0) + r.cache_read,
      api_calls: r.turns,
    };
  });
  const hourlyUsage = data.hourly_by_model.map(function(r) {
    return {
      hour_slot: r.day + ' ' + String(r.hour).padStart(2, '0') + ':00',
      model: r.model,
      input_tokens: r.input || 0, output_tokens: r.output || 0,
      cache_creation_tokens: r.cache_creation || 0,
      cache_creation_1h_tokens: r.cache_creation_1h || 0,
      cache_read_tokens: r.cache_read || 0,
      total_tokens: (r.input || 0) + (r.output || 0) + (r.cache_creation || 0) + (r.cache_creation_1h || 0) + (r.cache_read || 0),
      api_calls: r.turns || 0,
    };
  });
  const sessionWindows = [];
  (data.usage_periods || []).forEach(function(w) {
    Object.keys(w.by_model).forEach(function(model) {
      var bm = w.by_model[model];
      sessionWindows.push({
        window_start: w.window_start, window_end: w.window_end, model: model,
        input_tokens: bm.input || 0, output_tokens: bm.output || 0,
        cache_creation_tokens: bm.cache_creation || 0,
        cache_creation_1h_tokens: bm.cache_creation_1h || 0,
        cache_read_tokens: bm.cache_read || 0,
        total_tokens: (bm.input || 0) + (bm.output || 0) + (bm.cache_creation || 0) + (bm.cache_creation_1h || 0) + (bm.cache_read || 0),
        api_calls: bm.turns || 0,
      });
    });
  });
  const sessions = (data.sessions_all || []).map(mapSession);
  const minuteReports = (data.minute_reports || []).map(function(r) {
    return {
      minute_slot: r.minute_slot,
      model: r.model,
      input_tokens: r.input || 0,
      output_tokens: r.output || 0,
      cache_creation_tokens: r.cache_creation || 0,
      cache_creation_1h_tokens: r.cache_creation_1h || 0,
      cache_read_tokens: r.cache_read || 0,
      total_tokens: (r.input||0)+(r.output||0)+(r.cache_creation||0)+(r.cache_creation_1h||0)+(r.cache_read||0),
      api_calls: r.turns || 0,
    };
  });
  return { dailyUsage, hourlyUsage, sessionWindows, sessions, minuteReports };
}

module.exports = { scan, scanFull, buildUsagePeriods, SESSION_WINDOW_MS, mapSession, buildReportData };
