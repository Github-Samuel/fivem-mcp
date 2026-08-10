import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { captureWindow } from './desktop.js';

const run = promisify(execFile);

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_DIR = path.join(HERE, '..', 'baselines');

/**
 * Visual regression against a stored baseline.
 *
 * "Does it still look right" is not a question a language model answers well
 * from two screenshots - the eye that spots a four-pixel shift is not the same
 * eye that reads a menu. Comparing pixels is, so the model gets a number and a
 * highlighted difference image instead of two pictures and a hunch.
 *
 * The comparison runs in System.Drawing rather than Node because the capture is
 * already a JPEG on the Windows side and decoding it here would mean a
 * dependency for something PowerShell can already do.
 */

async function ensureDir() {
  await fs.mkdir(BASELINE_DIR, { recursive: true });
}

function baselinePath(name) {
  return path.join(BASELINE_DIR, `${name.replace(/[^\w.\-]/g, '_')}.jpg`);
}

async function writeCapture(file, options) {
  const capture = await captureWindow({ scale: options.scale ?? 0.5, quality: options.quality ?? 80 });

  await fs.writeFile(file, Buffer.from(capture.data, 'base64'));

  return capture;
}

export async function saveBaseline(name, options = {}) {
  await ensureDir();

  const file = baselinePath(name);
  const capture = await writeCapture(file, options);

  return { name, file, method: capture.captured.method, size: capture.captured.scaledTo };
}

export async function listBaselines() {
  await ensureDir();

  const files = (await fs.readdir(BASELINE_DIR)).filter((entry) => entry.endsWith('.jpg'));

  return Promise.all(
    files.map(async (entry) => {
      const stat = await fs.stat(path.join(BASELINE_DIR, entry));

      return { name: path.basename(entry, '.jpg'), takenAt: stat.mtime.toISOString(), bytes: stat.size };
    }),
  );
}

/**
 * Compare a fresh capture against a baseline.
 *
 * Sampling every pixel of a 1920x1080 frame through GetPixel is unusably slow,
 * so the comparison walks a stride. At the default that is still ~50k samples,
 * which catches anything a person would notice and misses only changes smaller
 * than they would.
 */
export async function compareToBaseline(name, options = {}) {
  await ensureDir();

  const baseline = baselinePath(name);

  try {
    await fs.access(baseline);
  } catch {
    const known = (await listBaselines()).map((entry) => entry.name);

    throw new Error(`No baseline named ${name}.${known.length ? ` Known: ${known.join(', ')}` : ' Save one first.'}`);
  }

  const current = path.join(BASELINE_DIR, `.current-${Date.now()}.jpg`);
  const diffImage = path.join(BASELINE_DIR, `${name}-diff.jpg`);

  await writeCapture(current, options);

  const tolerance = Math.max(0, Math.min(255, options.tolerance ?? 24));
  const stride = Math.max(1, Math.min(16, options.stride ?? 4));

  const script = `
Add-Type -AssemblyName System.Drawing
$a = [System.Drawing.Bitmap]::FromFile('${baseline.replaceAll('\\', '\\\\')}')
$b = [System.Drawing.Bitmap]::FromFile('${current.replaceAll('\\', '\\\\')}')

if ($a.Width -ne $b.Width -or $a.Height -ne $b.Height) {
  $a.Dispose(); $b.Dispose()
  Write-Output (@{ sizeMismatch = $true } | ConvertTo-Json -Compress)
  exit 0
}

$diff = New-Object System.Drawing.Bitmap($b)
$changed = 0; $total = 0
$minX = $a.Width; $minY = $a.Height; $maxX = 0; $maxY = 0

for ($y = 0; $y -lt $a.Height; $y += ${stride}) {
  for ($x = 0; $x -lt $a.Width; $x += ${stride}) {
    $total++
    $pa = $a.GetPixel($x, $y); $pb = $b.GetPixel($x, $y)
    $delta = [Math]::Abs($pa.R - $pb.R) + [Math]::Abs($pa.G - $pb.G) + [Math]::Abs($pa.B - $pb.B)
    if ($delta -gt ${tolerance}) {
      $changed++
      if ($x -lt $minX) { $minX = $x }; if ($x -gt $maxX) { $maxX = $x }
      if ($y -lt $minY) { $minY = $y }; if ($y -gt $maxY) { $maxY = $y }
      for ($dy = 0; $dy -lt ${stride}; $dy++) {
        for ($dx = 0; $dx -lt ${stride}; $dx++) {
          if (($x + $dx) -lt $a.Width -and ($y + $dy) -lt $a.Height) {
            $diff.SetPixel($x + $dx, $y + $dy, [System.Drawing.Color]::Magenta)
          }
        }
      }
    }
  }
}

$diff.Save('${diffImage.replaceAll('\\', '\\\\')}', [System.Drawing.Imaging.ImageFormat]::Jpeg)
$a.Dispose(); $b.Dispose(); $diff.Dispose()

Write-Output (@{
  changed = $changed; total = $total
  percent = [Math]::Round(100.0 * $changed / [Math]::Max($total, 1), 2)
  region = @{ left = $minX; top = $minY; right = $maxX; bottom = $maxY }
} | ConvertTo-Json -Compress)
`;

  const { stdout } = await run(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { maxBuffer: 8 * 1024 * 1024, windowsHide: true },
  );

  await fs.rm(current, { force: true });

  const report = JSON.parse(stdout.trim());

  if (report.sizeMismatch) {
    throw new Error('The baseline and the current capture are different sizes - the game window was resized. Re-save the baseline.');
  }

  const image = await fs.readFile(diffImage);

  return {
    name,
    percentChanged: report.percent,
    sampled: report.total,
    changed: report.changed,
    region: report.changed > 0 ? report.region : null,
    diffImage,
    data: image.toString('base64'),
  };
}
