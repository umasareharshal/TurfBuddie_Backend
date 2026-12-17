#!/usr/bin/env node
/**
 * Turns a scanner's JSON report into something developers can act on, and decides whether the
 * check fails.
 *
 *   node .github/scripts/security-report.mjs <semgrep|trivy|gitleaks|npm-audit> <report.json>
 *
 * - Writes a Markdown table (severity, location, rule, how to fix) to the job summary.
 * - Emits GitHub annotations, which show inline on the PR's "Files changed" tab.
 * - Exits 1 when a finding is at or above FAIL_SEVERITY (default HIGH). Secrets always fail.
 *
 * Needs no packages, so it runs right after checkout.
 */
/* eslint-disable no-console */
import fs from 'node:fs';

const LEVELS = ['UNKNOWN', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
const ICON = { CRITICAL: '🟥', HIGH: '🟧', MEDIUM: '🟨', LOW: '⬜', UNKNOWN: '⬜' };
const MAX_ROWS = 100;

const [tool, file] = process.argv.slice(2);
const threshold = (process.env.FAIL_SEVERITY || 'HIGH').toUpperCase();
if (!LEVELS.includes(threshold) || threshold === 'UNKNOWN') {
  console.error(`FAIL_SEVERITY must be one of LOW, MEDIUM, HIGH, CRITICAL (got "${threshold}")`);
  process.exit(2);
}

const rank = (severity) => Math.max(0, LEVELS.indexOf(severity));
const blocks = (finding) => finding.alwaysBlocks || rank(finding.severity) >= rank(threshold);

function readReport() {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`Cannot read ${tool} report "${file}": ${err.message}`);
    process.exit(2);
  }
}

/** Keeps text on one line and short. */
function clean(text, max = 300) {
  const s = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Semgrep: ERROR/WARNING/INFO, or the newer CRITICAL..LOW labels. */
function fromSemgrep(report) {
  const map = { ERROR: 'HIGH', WARNING: 'MEDIUM', INFO: 'LOW' };
  for (const e of report.errors ?? []) {
    if (e.level === 'error') console.log(`::warning title=Semgrep::${clean(e.message ?? e.type)}`);
  }
  return (report.results ?? []).map((r) => {
    const raw = String(r.extra?.severity ?? 'UNKNOWN').toUpperCase();
    const fix = r.extra?.fix ? `Suggested fix: ${r.extra.fix}` : '';
    const ref = r.extra?.metadata?.references?.[0] ?? r.extra?.metadata?.source ?? '';
    return {
      severity: map[raw] ?? (LEVELS.includes(raw) ? raw : 'UNKNOWN'),
      file: r.path,
      line: r.start?.line,
      rule: r.check_id,
      message: r.extra?.message ?? '',
      fix: [fix, ref].filter(Boolean).join(' ') || 'See the rule documentation.',
    };
  });
}

/** Trivy: vulnerabilities, licenses and misconfigurations. */
function fromTrivy(report) {
  const findings = [];
  for (const result of report.Results ?? []) {
    for (const v of result.Vulnerabilities ?? []) {
      findings.push({
        severity: v.Severity,
        file: result.Target,
        rule: v.VulnerabilityID,
        message: `${v.PkgName}@${v.InstalledVersion}: ${v.Title ?? 'known vulnerability'}`,
        fix: v.FixedVersion
          ? `Upgrade ${v.PkgName} to ${v.FixedVersion}. ${v.PrimaryURL ?? ''}`
          : `No fixed version yet. ${v.PrimaryURL ?? ''}`,
      });
    }
    for (const l of result.Licenses ?? []) {
      if (l.Severity === 'LOW') continue; // permissive and notice licenses
      findings.push({
        severity: l.Severity,
        file: l.FilePath || result.Target,
        rule: `license:${l.Name}`,
        message: `${l.PkgName || 'package'} uses ${l.Name} (${l.Category})`,
        fix:
          l.Severity === 'UNKNOWN'
            ? 'Check the license; if it is acceptable, add it to trivy.yaml.'
            : 'Replace the package or get approval (see docs/SECURITY_POLICY.md).',
      });
    }
    for (const m of result.Misconfigurations ?? []) {
      if (m.Status && m.Status !== 'FAIL') continue;
      findings.push({
        severity: m.Severity,
        file: result.Target,
        line: m.CauseMetadata?.StartLine,
        rule: m.ID,
        message: m.Title ?? m.Message,
        fix: `${m.Resolution ?? ''} ${m.PrimaryURL ?? ''}`.trim(),
      });
    }
  }
  return findings;
}

/** Gitleaks: every leaked secret blocks, whatever FAIL_SEVERITY says. */
function fromGitleaks(report) {
  return (Array.isArray(report) ? report : []).map((l) => ({
    severity: 'CRITICAL',
    alwaysBlocks: true,
    file: l.File,
    line: l.StartLine,
    rule: l.RuleID,
    message: `${l.Description}${l.Commit ? ` (commit ${l.Commit.slice(0, 8)})` : ''}`,
    fix: 'Revoke and rotate the secret first, then remove it. See docs/VULNERABILITY_MANAGEMENT.md.',
  }));
}

/** npm audit (npm 7+ JSON). */
function fromNpmAudit(report) {
  const map = { critical: 'CRITICAL', high: 'HIGH', moderate: 'MEDIUM', low: 'LOW', info: 'LOW' };
  if (report.error) {
    console.error(`npm audit failed: ${clean(report.error.summary ?? report.error.code)}`);
    process.exit(2);
  }
  return Object.values(report.vulnerabilities ?? {}).map((v) => {
    const advisory = (v.via ?? []).find((x) => typeof x === 'object');
    let fix = 'No automatic fix; see the advisory.';
    if (v.fixAvailable === true) fix = 'Run npm audit fix.';
    else if (v.fixAvailable && typeof v.fixAvailable === 'object') {
      const major = v.fixAvailable.isSemVerMajor ? ' (major version)' : '';
      fix = `Upgrade ${v.fixAvailable.name} to ${v.fixAvailable.version}${major}.`;
    }
    const via = (v.via ?? []).map((x) => (typeof x === 'string' ? x : x.name)).join(', ');
    return {
      severity: map[v.severity] ?? 'UNKNOWN',
      file: 'package-lock.json',
      rule: advisory?.url?.split('/').pop() ?? v.name,
      message: `${v.name} (${v.range}): ${advisory?.title ?? `via ${via}`}`,
      fix: `${fix} ${advisory?.url ?? ''}`.trim(),
    };
  });
}

const parsers = {
  semgrep: fromSemgrep,
  trivy: fromTrivy,
  gitleaks: fromGitleaks,
  'npm-audit': fromNpmAudit,
};
if (!parsers[tool]) {
  console.error(`Unknown tool "${tool}". Use one of: ${Object.keys(parsers).join(', ')}`);
  process.exit(2);
}

const cell = (text, max) => clean(text, max).replace(/\|/g, '\\|');
const escapeData = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const escapeProp = (s) => escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');

const findings = parsers[tool](readReport()).sort((a, b) => rank(b.severity) - rank(a.severity));
const blocking = findings.filter(blocks);

// Annotations: GitHub shows them on the PR's "Files changed" tab and in the check run.
for (const f of findings) {
  const kind = blocks(f) ? 'error' : 'warning';
  const props = [`title=${escapeProp(`${tool}: ${f.rule}`)}`];
  if (f.file && !f.file.includes(' ')) props.push(`file=${escapeProp(f.file)}`);
  if (f.line) props.push(`line=${f.line}`);
  const text = clean(`[${f.severity}] ${f.message} ${f.fix}`, 900);
  console.log(`::${kind} ${props.join(',')}::${escapeData(text)}`);
}

// Job summary table.
const counts = [...LEVELS]
  .reverse()
  .map((s) => [s, findings.filter((f) => f.severity === s).length])
  .filter(([, n]) => n > 0)
  .map(([s, n]) => `${ICON[s]} ${s}: ${n}`)
  .join(' · ');

const lines = [`### ${blocking.length ? '❌' : '✅'} ${tool}`, ''];
if (!findings.length) {
  lines.push('No findings.');
} else {
  const note = tool === 'gitleaks' ? '; secrets always block' : '';
  lines.push(
    `${counts}  `,
    `Blocking: **${blocking.length}** (threshold: ${threshold}${note})`,
    '',
    '| Severity | Location | Rule | Finding | How to fix |',
    '| --- | --- | --- | --- | --- |',
  );
  for (const f of findings.slice(0, MAX_ROWS)) {
    const where = f.line ? `${f.file}:${f.line}` : f.file;
    const sev = `${ICON[f.severity]} ${f.severity}${blocks(f) ? ' (blocks)' : ''}`;
    lines.push(
      `| ${sev} | \`${cell(where, 120)}\` | \`${cell(f.rule, 80)}\` | ${cell(f.message, 200)} | ${cell(f.fix, 250)} |`,
    );
  }
  if (findings.length > MAX_ROWS) {
    lines.push(
      '',
      `…and ${findings.length - MAX_ROWS} more; the report artifact has the full list.`,
    );
  }
}

const summary = `${lines.join('\n')}\n\n`;
if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
else console.log(summary);

console.log(
  `${tool}: ${findings.length} finding(s), ${blocking.length} blocking (threshold ${threshold}).`,
);
process.exit(blocking.length ? 1 : 0);
