import { describe, expect, it } from 'vitest';
import { liveSceneSignature, mergeBoardFiles, userFiles, type BoardElementLike, type BoardFileLike } from '../src/board/board-files.js';

const file = (id: string, dataURL = `data:image/png;base64,${id}`): BoardFileLike => ({
  id,
  dataURL,
  mimeType: 'image/png',
  created: 1,
});

describe('board file persistence helpers', () => {
  it('excludes page:* pictures and keeps user images', () => {
    const out = userFiles({
      'page:paper:1': file('page:paper:1'),
      img1: file('img1'),
    });
    expect(Object.keys(out)).toEqual(['img1']);
  });

  it('merges remote, known, and local user files without dropping images on conflict', () => {
    const merged = mergeBoardFiles(
      { 'page:p:1': file('page:p:1'), remoteImg: file('remoteImg') },
      { knownImg: file('knownImg') },
      { localImg: file('localImg') },
    );
    expect(Object.keys(merged).sort()).toEqual(['knownImg', 'localImg', 'remoteImg']);
  });

  it('ignores deleted elements so onChange matches save() after a delete', () => {
    const live: BoardElementLike[] = [{ id: 'p1', type: 'image', version: 1, versionNonce: 10, fileId: 'page:p:1' }];
    const withDeleted: BoardElementLike[] = [
      ...live,
      { id: 'd1', type: 'rectangle', version: 5, versionNonce: 99, isDeleted: true },
    ];
    expect(liveSceneSignature(live, {})).toBe(liveSceneSignature(withDeleted, {}));
  });

  it('changes signature when an inserted image file finishes loading or is replaced', () => {
    const imgEl: BoardElementLike = { id: 'i1', type: 'image', version: 2, versionNonce: 7, fileId: 'abc123' };
    const beforeFileLoaded = liveSceneSignature([imgEl], {});
    const afterFileLoaded = liveSceneSignature([imgEl], { abc123: file('abc123') });
    expect(afterFileLoaded).not.toBe(beforeFileLoaded);

    const swappedEl: BoardElementLike = { id: 'i1', type: 'image', version: 2, versionNonce: 7, fileId: 'def456' };
    const afterSwap = liveSceneSignature([swappedEl], { def456: file('def456') });
    expect(afterSwap).not.toBe(afterFileLoaded);
  });
});
