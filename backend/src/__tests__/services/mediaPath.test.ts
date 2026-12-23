import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { resolveMediaFile } from '../../services/transcodeManager';

it('only opens regular files inside the configured media directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'lda-media-'));
  try {
    const localPath = join(root, 'movies');
    const mapping = { plexPath: '/movies', localPath };
    mkdirSync(localPath);
    writeFileSync(join(localPath, 'film.mp4'), '');
    writeFileSync(join(root, 'private'), '');
    symlinkSync(join(root, 'private'), join(localPath, 'link'));
    expect(resolveMediaFile('/movies/film.mp4', mapping)).toBe(realpathSync(join(localPath, 'film.mp4')));
    expect(resolveMediaFile('/movies/../private', mapping)).toBeUndefined();
    expect(resolveMediaFile('/movies/link', mapping)).toBeUndefined();
    expect(resolveMediaFile('/movies-other/film.mp4', mapping)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true });
  }
});
