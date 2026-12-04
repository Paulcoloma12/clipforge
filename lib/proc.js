import { spawn } from 'node:child_process';

/**
 * Run a child process and collect its output.
 * onLine is called with each stdout line (used for download/render progress).
 */
export function run(bin, args, { cwd, onLine, timeoutMs = 0, env } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        env: env ? { ...process.env, ...env } : process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let buffer = '';

    const timer = timeoutMs
      ? setTimeout(() => {
          if (!settled) child.kill('SIGKILL');
        }, timeoutMs)
      : null;

    child.stdout.on('data', (buf) => {
      const text = buf.toString();
      stdout += text;
      if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000);
      if (onLine) {
        buffer += text;
        const lines = buffer.split(/\r?\n|\r/);
        buffer = lines.pop() ?? '';
        for (const line of lines) if (line.trim()) onLine(line.trim());
      }
    });
    child.stderr.on('data', (buf) => {
      const text = buf.toString();
      stderr += text;
      if (stderr.length > 4_000_000) stderr = stderr.slice(-2_000_000);
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(err);
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

export function tail(text, lines = 12) {
  return text.trim().split('\n').slice(-lines).join('\n');
}
