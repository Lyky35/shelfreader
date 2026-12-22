import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();

// Optional config.json at the project root; environment variables win.
let fileConfig = {};
try {
  fileConfig = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
} catch {
  // no config.json — fine, defaults apply
}

export const config = {
  port: Number(process.env.PORT || fileConfig.port || 3000),
  libraryDir: path.resolve(
    process.env.LIBRARY_DIR || fileConfig.libraryDir || path.join(root, 'library')
  ),
  dataDir: path.resolve(process.env.DATA_DIR || fileConfig.dataDir || path.join(root, 'data')),
  sessionDays: Number(process.env.SESSION_DAYS || fileConfig.sessionDays || 30),
  defaultCategories: ['Books', 'Comics', 'Manga'],
};