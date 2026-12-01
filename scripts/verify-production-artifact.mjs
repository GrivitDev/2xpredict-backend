import { access, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const root = process.cwd();
const requiredFiles = [
  'dist/main.js',
  'package.json',
  'package-lock.json',
];

for (const relativePath of requiredFiles) {
  const absolutePath = path.join(root, relativePath);
  try {
    await access(absolutePath);
    const details = await stat(absolutePath);
    if (!details.isFile() || details.size === 0) {
      throw new Error(`${relativePath} is empty or is not a file.`);
    }
    console.log(`PASS ${relativePath}`);
  } catch {
    console.error(`FAIL ${relativePath} is missing or empty.`);
    process.exitCode = 1;
  }
}

const packageJson = JSON.parse(
  await readFile(path.join(root, 'package.json'), 'utf8'),
);

if (packageJson.scripts?.['start:prod'] !== 'node dist/main') {
  console.error('FAIL backend start:prod script differs from the expected runtime entry.');
  process.exitCode = 1;
} else {
  console.log('PASS start:prod points to dist/main');
}

if (process.exitCode === 0) {
  console.log('Backend production build artifact is structurally ready.');
}
