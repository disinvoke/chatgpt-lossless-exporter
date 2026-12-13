import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkSandboxCopies, assetIssues } from '../../src/provider/assets.ts';
import type { AssetRecord } from '../../src/model/types.ts';

const rec = (o: Partial<AssetRecord>): AssetRecord => ({
  id: 'x', category: 'attachment', server_id: null, pointer: null, library_file_id: null, sandbox_path: null, message_id: null,
  name: null, declared_mime: 'image/jpeg', declared_size: null, references: [], status: 'pending', ...o,
});

test('a sandbox copy of an archived upload is linked only on matching name and byte size', () => {
  const upload = rec({ id: 'asset_1', category: 'upload', name: '1000021021.jpg', declared_size: 150946, status: 'downloaded', size: 150946, sha256: 'aa', archive_path: 'c/files/uploads/1000021021.jpg' });
  const copy = rec({ id: 'asset_3', name: 'user-abc/b868/mnt/data/1000021021.jpg', declared_size: 150946, status: 'unavailable', status_detail: 'HTTP 404 File not found' });
  const wrongSize = rec({ id: 'asset_4', name: 'user-abc/b868/mnt/data/1000021021.jpg', declared_size: 1234, status: 'unavailable' });
  const noUpload = rec({ id: 'asset_5', name: 'user-abc/b868/mnt/data/other.jpg', declared_size: 150946, status: 'unavailable' });
  const assets = [upload, copy, wrongSize, noUpload];
  assert.equal(linkSandboxCopies(assets), 1);
  assert.equal(copy.copy_of?.asset_id, 'asset_1');
  assert.equal(copy.copy_of?.archive_path, 'c/files/uploads/1000021021.jpg');
  assert.equal(copy.status, 'unavailable', 'the real status is kept');
  assert.equal(wrongSize.copy_of, undefined, 'different size: not the same file');
  assert.equal(noUpload.copy_of, undefined);
  const issues = assetIssues(assets);
  assert.equal(issues.find(i => i.ref === 'asset_3')?.severity, 'info');
  assert.equal(issues.find(i => i.ref === 'asset_4')?.severity, 'warning');
  // two different archived files with that name: ambiguous, not linked
  const other = rec({ id: 'asset_9', category: 'upload', name: '1000021021.jpg', status: 'downloaded', size: 150946, sha256: 'bb' });
  const copy2 = rec({ id: 'asset_7', name: 'u/h/mnt/data/1000021021.jpg', declared_size: 150946, status: 'unavailable' });
  linkSandboxCopies([upload, other, copy2]);
  assert.equal(copy2.copy_of, undefined);
});
