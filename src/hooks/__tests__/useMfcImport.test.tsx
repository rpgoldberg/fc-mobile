// runImport's guards: what it refuses before anything is sent, and how long it pulls for the
// import's own transaction.
import { afterEach, describe, expect, it } from 'vitest';
import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { ImportMfcExportResponseSchema, SyncOp, importMarkerKey } from '@figurecollecting/fc-api-contract';
import { localRig } from '../../local/__tests__/localHarness';
import { localSession } from '../../local/session';
import { serverVersion } from '../../sync/__tests__/engineSupport';
import { T0 } from '../../sync/__tests__/harness';
import { ACCOUNT_EPOCH_KEY } from '../../local/accountWrites';
import { reloadHeld } from '../../pwa/versionSkew';
import { ImportRefusedError, runImport } from '../useMfcImport';

afterEach(() => {
  localSession.value = undefined;
});

describe('runImport', () => {
  it('refuses an export date that is not YYYY-MM-DD, sending nothing', async () => {
    const r = await localRig();
    await expect(runImport(r.session, 'ID,Status\n', '10/05/2026')).rejects.toThrow(/YYYY-MM-DD/);
    expect(r.server.calls).toEqual([]);
  });

  it('refuses when the server cannot be reached, with nothing waiting', async () => {
    const r = await localRig();
    r.server.fault('status', { kind: 'throw', error: new ConnectError('down', Code.Unavailable) });
    await expect(runImport(r.session, 'ID,Status\n', '2026-10-05')).rejects.toThrow(/can't reach the server/i);
    expect(r.clients.importMfcExport).not.toHaveBeenCalled();
  });

  it('pulls until the marker reaches the import, and at most five times past it', async () => {
    const r = await localRig();
    r.clients.importMfcExport.mockResolvedValue(create(ImportMfcExportResponseSchema, { importNumber: 3 }));
    const statusesBefore = () => r.server.count('status');
    await runImport(r.session, 'ID,Status\n', '2026-10-05');
    // No marker ever came: one sync before the import, then five pulls.
    expect(statusesBefore()).toBe(6);
  });

  it('stops pulling once the marker reaches the import', async () => {
    const r = await localRig();
    r.clients.importMfcExport.mockImplementation(async () => {
      r.server.write([{ facetKey: importMarkerKey('mfc'), version: serverVersion(T0, 3, '00000000000000000000000000000000'), op: SyncOp.UPSERT, payload: JSON.stringify({ import: 2, export_date: '2026-10-05' }) }]);
      return create(ImportMfcExportResponseSchema, { importNumber: 2 });
    });
    await runImport(r.session, 'ID,Status\n', '2026-10-05');
    // One sync before the import, one pull that applies its marker.
    expect(r.server.count('status')).toBe(2);
  });

  // ACCT-SWITCH: the CSV a person picked on A's page never goes once another page changed the device's account
  it("refuses on a page whose account another page changed, sending nothing (A's CSV never goes as B)", async () => {
    const r = await localRig();
    const was = localStorage.getItem(ACCOUNT_EPOCH_KEY);
    localStorage.setItem(ACCOUNT_EPOCH_KEY, `${was ?? ''}moved`);
    try {
      await expect(runImport(r.session, 'ID,Status\n', '2026-10-05')).rejects.toBeInstanceOf(ImportRefusedError);
      expect(r.clients.importMfcExport).not.toHaveBeenCalled();
      expect(r.server.calls).toEqual([]);
    } finally {
      if (was === null) localStorage.removeItem(ACCOUNT_EPOCH_KEY);
      else localStorage.setItem(ACCOUNT_EPOCH_KEY, was);
    }
  });

  it('sends the import as the account whose page asked it', async () => {
    const r = await localRig();
    await runImport(r.session, 'ID,Status\n', '2026-10-05');
    expect(r.clients.importAs).toEqual(['user-a']);
  });

  // VERSION-SKEW (PWA-464): no automatic reload while an import runs (src/pwa/versionSkew.ts); released after it, even failed
  it('holds the automatic reload while the import runs, and releases it after, also when it fails', async () => {
    const r = await localRig();
    let heldDuring: boolean | undefined;
    r.clients.importMfcExport.mockImplementation(async () => {
      heldDuring = reloadHeld();
      throw new ConnectError('down', Code.Unavailable);
    });
    await expect(runImport(r.session, 'ID,Status\n', '2026-10-05')).rejects.toThrow();
    expect(heldDuring).toBe(true);
    expect(reloadHeld()).toBe(false);
  });

  it('reads an unreadable marker as no import yet', async () => {
    const r = await localRig();
    r.server.write([{ facetKey: importMarkerKey('mfc'), version: serverVersion(T0, 1, '00000000000000000000000000000000'), op: SyncOp.UPSERT, payload: '{not json' }]);
    r.clients.importMfcExport.mockResolvedValue(create(ImportMfcExportResponseSchema, { importNumber: 1 }));
    await runImport(r.session, 'ID,Status\n', '2026-10-05');
    expect(r.server.count('status')).toBe(6);
  });
});
