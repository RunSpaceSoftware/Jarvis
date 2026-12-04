// Preloaded by the test script (node --import) before any server module loads:
// tests get a throwaway data dir, so they never touch the live database.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.JARVIS_DATA_DIR) {
 const dir = path.join(os.tmpdir(), 'jarvis-test-' + process.pid + '-' + Math.random().toString(36).slice(2, 8));
 fs.mkdirSync(dir, { recursive: true });
 process.env.JARVIS_DATA_DIR = dir;
}
