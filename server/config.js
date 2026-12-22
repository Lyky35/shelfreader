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
  // Folder names that are always treated as grouping folders (recursed into),
  // even when they directly contain image-folder series. Comma-separated, e.g.
  // GROUP_FOLDERS="letters,numbers" or { "groupFolders": ["letters"] }.
  groupFolders: String(
    process.env.GROUP_FOLDERS || fileConfig.groupFolders || ''
  )
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  // Pause between titles during the background scan / metadata passes
  // (ms). The site stays responsive; this only paces the workers.
  titleDelayMs: Number(process.env.TITLE_DELAY_MS ?? fileConfig.titleDelayMs ?? 1000),
  // Automatically look up description+cover for titles that have none,
  // right after they are scanned. AUTO_METADATA=false disables it.
  autoMetadata: String(process.env.AUTO_METADATA ?? fileConfig.autoMetadata ?? 'true') !== 'false',
};