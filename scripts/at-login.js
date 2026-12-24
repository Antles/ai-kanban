// Starts a program at login and again when it crashes, on a Mac: with launchd, which is part of macOS. One file in
// ~/Library/LaunchAgents for each program, and nothing that needs an administrator.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// The job of a project's lead. The port is in it, because two boards can have a project with one name.
export const labelOf = (key, url) => `ai-kanban.lead.${key.toLowerCase()}.${new URL(url).port || '80'}`;

// Where this Node is on the PATH. Its own idea of that is where the links lead to, which an update takes away.
export function nodePath(env = process.env, exact = process.execPath) {
  const real = (file) => {
    try {
      return fs.realpathSync(file);
    } catch {
      return null;
    }
  };
  return (env.PATH ?? '').split(':').filter(Boolean).map((dir) => path.join(dir, 'node')).find((file) => real(file) === real(exact)) ?? exact;
}

export function plistOf({ label, args, cwd, log, env }) {
  const strings = (list, indent) => list.map((s) => `${indent}<string>${xml(s)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xml(label)}</string>
  <key>ProgramArguments</key>
  <array>
${strings(args, '    ')}
  </array>
  <key>WorkingDirectory</key>
  <string>${xml(cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([name, value]) => `    <key>${xml(name)}</key>\n    <string>${xml(value)}</string>`).join('\n')}
  </dict>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>60</integer>
</dict>
</plist>
`;
}

export class Login {
  // exec runs a command and throws when it fails, like execChild in loop-bridge.js.
  constructor({ exec, folder = path.join(os.homedir(), 'Library', 'LaunchAgents'), uid = process.getuid?.() ?? 0, platform = process.platform }) {
    this.exec = exec;
    this.folder = folder;
    this.domain = `gui/${uid}`;
    this.works = platform === 'darwin';
  }

  file(label) {
    return path.join(this.folder, `${label}.plist`);
  }

  isOn(label) {
    return this.works && fs.existsSync(this.file(label));
  }

  async loaded(label) {
    return this.exec('launchctl', ['print', `${this.domain}/${label}`]).then(() => true, () => false);
  }

  // Ends the job if it runs, and waits until launchd is done with it.
  async unload(label) {
    if (!(await this.loaded(label))) return;
    await this.exec('launchctl', ['bootout', `${this.domain}/${label}`]).catch(() => {});
    for (let i = 0; i < 100 && (await this.loaded(label)); i++) await pause(100);
  }

  // Writes the job and starts it, now and at every login. One that is there already is replaced.
  async turnOn(job) {
    await this.unload(job.label);
    fs.mkdirSync(this.folder, { recursive: true });
    fs.writeFileSync(this.file(job.label), plistOf(job), { mode: 0o600 });
    await this.exec('launchctl', ['enable', `${this.domain}/${job.label}`]).catch(() => {});
    try {
      await this.exec('launchctl', ['bootstrap', this.domain, this.file(job.label)]);
    } catch (err) {
      fs.rmSync(this.file(job.label), { force: true });
      throw err;
    }
  }

  // Ends it, also for the next logins. Whether there was one.
  async turnOff(label) {
    if (!this.isOn(label)) return false;
    fs.rmSync(this.file(label), { force: true });
    await this.unload(label);
    return true;
  }
}
